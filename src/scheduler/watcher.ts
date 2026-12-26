import fs from "node:fs";
import path from "node:path";
import {
  loadGlobalConfig,
  loadMachineState,
  updateMachineState,
  tryAcquireRunLock,
  releaseRunLock
} from "../config/global-store.js";
import type { ActiveProject } from "../config/schema.js";
import { getAdapter } from "../adapters/registry.js";
import { CalibrationEngine } from "./calibration-engine.js";
import { assessSchedule, cycleStartOf, toLastKnownUsage, updatePassiveCalibration, waveModel } from "./planning.js";
import { poolForModel } from "./quota-topology.js";
import { retireFinishedBacklog } from "../core/cycle.js";
import { createWaveGuards } from "./wave-guards.js";
import { CycleGuard } from "./cycle-guard.js";
import { sharedLimitAt } from "./work-hours.js";
import { checkUserActivity } from "./activity-guard.js";
import { loadConfig, getWetDir, loadBacklog, archiveBacklog } from "../config/loader.js";
import { Orchestrator, type WaveRunResult } from "../core/orchestrator.js";
import { logger } from "../utils/logger.js";
import { formatWhen } from "../utils/time.js";

export interface WatchTickResult {
  executed: boolean;
  action: string;
  reason: string;
}

export interface WatchTickOptions {
  /** Skip the user-activity and working-hours guards (manual runs and tests) */
  ignoreActivity?: boolean;
  now?: Date;
  /** Minimum time between two quota probes while a wave runs (default: two minutes) */
  probeIntervalMs?: number;
}

/** Consecutive circuit-breaker stops after which wet gives up on the current cycle. */
const MAX_BREAKER_TRIPS = 3;

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Why the cycle that was being worked on is over, or null while it is still the current one. */
export function detectCycleRollover(
  project: Pick<ActiveProject, "lockedCycleResetAt" | "cyclePeakUsedPct" | "status" | "nextWakeAt">,
  current: { resetAt: Date | null; usedPct: number | null },
  now: Date
): string | null {
  if (project.lockedCycleResetAt) {
    const locked = new Date(project.lockedCycleResetAt);
    if (now.getTime() >= locked.getTime()) {
      return "the reset time of the previous cycle has passed";
    }
    if (current.resetAt && current.resetAt.getTime() - locked.getTime() > 60 * 60_000) {
      return "the provider reports a later reset: the quota was renewed early";
    }
    if (
      project.cyclePeakUsedPct !== null &&
      current.usedPct !== null &&
      project.cyclePeakUsedPct - current.usedPct >= 20
    ) {
      return "usage dropped sharply: the quota was renewed";
    }
    return null;
  }
  // A cycle that ended without a known reset time is retried once its stand-by period is over
  if (project.status === "completed_cycle") {
    if (!project.nextWakeAt || now.getTime() >= new Date(project.nextWakeAt).getTime()) {
      return "stand-by period after an undated cycle is over";
    }
  }
  return null;
}

function describeResult(result: WaveRunResult): string {
  return `${result.outcome}: ${result.stopReason}`.slice(0, 500);
}

/**
 * Updates the armed project, but only while it is still the project this tick started with: the
 * user may disarm it, arm another repository or pause it while a wave is running. A pause is the
 * user's decision and is never overwritten by the tick.
 */
function updateArmedProject(repoPath: string, fields: Partial<ActiveProject>): ActiveProject | null {
  let updated: ActiveProject | null = null;
  updateMachineState((s) => {
    const current = s.activeProject;
    if (!current || current.repoPath !== repoPath) return;
    const next = { ...fields };
    if (current.status === "paused") {
      delete next.status;
      delete next.nextWakeAt;
    }
    Object.assign(current, next);
    updated = current;
  });
  return updated;
}

/** Why a running wave must end early because of something the user did, or null. */
function userStopRequest(repoPath: string): string | null {
  const current = loadMachineState().activeProject;
  if (!current || current.repoPath !== repoPath) return "The project was disarmed while the wave was running";
  if (current.status === "paused") return "The project was paused while the wave was running";
  return null;
}

export async function runWatchTick(options: WatchTickOptions = {}): Promise<WatchTickResult> {
  const globalConfig = loadGlobalConfig();
  const machineState = loadMachineState();
  const now = options.now ?? new Date();

  // 1. Guard: no active project
  if (!machineState.activeProject) {
    logger.debug("No active project scheduled. Watcher tick complete.");
    return { executed: false, action: "NONE", reason: "No active project" };
  }

  let project = machineState.activeProject;

  // 2. Guard: project paused
  if (project.status === "paused") {
    logger.debug({ project: project.repoName }, "Active project is paused. Skipping tick.");
    return { executed: false, action: "PAUSED", reason: "Project paused" };
  }

  // 3. One wet process at a time (ticks, manual runs). Taken before any slow I/O.
  const lock = tryAcquireRunLock(process.pid);
  if (!lock.acquired) {
    return { executed: false, action: "RUNNING", reason: `PID ${lock.holderPid ?? "unknown"} holds run lock` };
  }
  updateMachineState((s) => {
    s.activeRunPid = process.pid;
    s.activeRunRepo = s.activeProject?.repoPath ?? null;
  });

  const repoPath = project.repoPath;
  const update = (fields: Partial<ActiveProject>): ActiveProject | null => updateArmedProject(repoPath, fields);
  const finish = (result: WatchTickResult, fields: Partial<ActiveProject> = {}): WatchTickResult => {
    // How long wet has been stepping aside, so that a session left open by mistake gets noticed
    const yieldingSince = result.action === "YIELDED_TO_USER" ? (project.yieldingSince ?? now.toISOString()) : null;
    update({ ...fields, yieldingSince, lastOutcome: `${result.action}: ${result.reason}`.slice(0, 500) });
    return result;
  };

  try {
    if (!fs.existsSync(project.repoPath)) {
      const reason = `Repository path does not exist: ${project.repoPath}`;
      return finish({ executed: false, action: "ERROR", reason }, { lastRunError: reason });
    }

    const projectConfig = loadConfig(project.repoPath);
    const adapter = getAdapter(globalConfig.provider, globalConfig, projectConfig);

    // 4. Read the quota (free: no tokens are spent by a probe)
    logger.info({ provider: globalConfig.provider }, "Probing provider usage for scheduled wave check...");
    const usage = await adapter.probeUsage();
    const calibrationEngine = new CalibrationEngine();
    const assessment = assessSchedule({ globalConfig, machineState, usage, now, calibration: calibrationEngine });
    const { topology, plan } = assessment;

    updateMachineState((s) => {
      // A failed probe must not wipe out the figures of the last good one
      if (usage.buckets.length > 0 || !s.lastKnownUsage) s.lastKnownUsage = toLastKnownUsage(usage);
      if (assessment.bucketsOrigin === "live") {
        s.calibrationRefs = updatePassiveCalibration({
          provider: globalConfig.provider,
          topology,
          refs: s.calibrationRefs,
          now,
          engine: calibrationEngine,
          emaAlpha: globalConfig.calibration.ema_alpha
        });
      }
    });

    // 5. Cycle bookkeeping: a new quota cycle means a fresh audit and a fresh schedule
    const rollover = detectCycleRollover(project, { resetAt: assessment.cycleResetAt, usedPct: assessment.cycleUsedPct }, now);
    if (rollover) {
      logger.info({ project: project.repoName, rollover }, "New quota cycle: archiving the previous backlog and re-arming");
      try {
        const archived = archiveBacklog(project.repoPath);
        if (archived) logger.info({ archived }, "Archived previous cycle backlog");
      } catch (err) {
        logger.warn({ err }, "Failed to archive previous cycle backlog");
      }
      project =
        update({
          status: "armed",
          lockedCycleResetAt: null,
          cyclePeakUsedPct: null,
          auditPassCount: 0,
          auditBranch: null,
          nextWakeAt: null,
          breakerTrips: 0,
          lastRunError: null
        }) ?? project;
    } else if (project.startOver) {
      const archived = archiveBacklog(project.repoPath);
      logger.info({ project: project.repoName, archived }, "Starting this repository's cycle over, as asked");
    } else if (!project.lockedCycleResetAt) {
      // Just armed: the backlog on disk may be what is left of an earlier time it was
      retireFinishedBacklog(projectConfig, {
        maxAuditPasses: globalConfig.execution.max_audit_passes_per_cycle,
        cycleStart: cycleStartOf(assessment)
      });
    }
    if (project.startOver) project = update({ startOver: false }) ?? project;

    let lockedResetAt = project.lockedCycleResetAt ? new Date(project.lockedCycleResetAt) : null;
    if (assessment.cycleResetAt) {
      // Lock the cycle as soon as its end is known; follow the provider if the end moves closer
      if (!lockedResetAt || assessment.cycleResetAt.getTime() < lockedResetAt.getTime() - 60 * 60_000) {
        lockedResetAt = assessment.cycleResetAt;
      }
    }
    const peakUsedPct =
      assessment.cycleUsedPct !== null
        ? Math.max(project.cyclePeakUsedPct ?? 0, assessment.cycleUsedPct)
        : project.cyclePeakUsedPct;
    project =
      update({
        lockedCycleResetAt: lockedResetAt ? lockedResetAt.toISOString() : null,
        cyclePeakUsedPct: peakUsedPct
      }) ?? project;

    logger.info(
      { action: plan.action, wavesNeeded: plan.wavesNeeded, summary: plan.summary, topology: topology.type, quota: assessment.bucketsOrigin },
      "Adaptive execution plan assessment"
    );

    // 6. Status gates
    if (project.status === "completed_cycle") {
      const until = lockedResetAt ?? (project.nextWakeAt ? new Date(project.nextWakeAt) : null);
      return {
        executed: false,
        action: "CYCLE_COMPLETED",
        reason: `Cycle completed. Standing by until ${until ? formatWhen(until) : "the next cycle"}.`
      };
    }
    const wakeAt = project.nextWakeAt ? new Date(project.nextWakeAt) : null;
    if (project.status === "cooling_down" && wakeAt && now.getTime() < wakeAt.getTime()) {
      return {
        executed: false,
        action: "COOLING_DOWN",
        reason: `Cooling down after a failed wave until ${formatWhen(wakeAt)}${project.lastRunError ? ` (${project.lastRunError})` : ""}`
      };
    }
    const subWindowObserved = assessment.bucketsOrigin === "live" && topology.subWindowBucket?.resetAt != null;
    if (project.status === "waiting_window_reset" && wakeAt && now.getTime() < wakeAt.getTime() && !subWindowObserved) {
      // The provider does not report its rolling window: trust the wake-up time learned from the rate limit
      return { executed: false, action: "WAIT_WINDOW_UNLOCK", reason: `Rolling window locked until ${formatWhen(wakeAt)}` };
    }

    // 7. Act on the plan
    if (plan.action === "FAIL_CLOSED_UNKNOWN_RESET") {
      const hint = usage.note ? ` ${usage.note}` : "";
      logger.warn({ summary: plan.summary }, "Fail-closed enforced: standing by without burning tokens");
      return finish(
        { executed: false, action: "FAIL_CLOSED_UNKNOWN_RESET", reason: `${plan.summary}.${hint}` },
        { status: "armed", nextWakeAt: null }
      );
    }

    if (plan.action === "WAIT_UNTIL_START" || plan.action === "WAIT_WINDOW_UNLOCK") {
      return finish(
        { executed: false, action: plan.action, reason: plan.summary },
        {
          nextWakeAt: plan.nextWakeAt ? plan.nextWakeAt.toISOString() : null,
          status: plan.action === "WAIT_WINDOW_UNLOCK" ? "waiting_window_reset" : "armed"
        }
      );
    }

    if (plan.action === "STOP_BEFORE_RESET" || plan.action === "QUOTA_ALREADY_BURNED") {
      return finish(
        { executed: false, action: plan.action, reason: plan.summary },
        { status: "completed_cycle", nextWakeAt: lockedResetAt ? null : new Date(now.getTime() + 24 * 3600_000).toISOString() }
      );
    }

    // START_WAVE_NOW: only if the user is not around
    const hoursUntilReset = assessment.cycleResetAt
      ? Math.max(0, (assessment.cycleResetAt.getTime() - now.getTime()) / 3600_000)
      : null;
    const nextWave = plan.timeline[0];
    if (!options.ignoreActivity && nextWave && !nextWave.due && nextWave.plannedStartAt.getTime() > now.getTime()) {
      // Working hours: the schedule itself says when the next wave may start
      const sharedLimit = sharedLimitAt(now, globalConfig.schedule.work_hours, globalConfig.schedule.timezone, hoursUntilReset);
      return finish(
        {
          executed: false,
          action: "WAIT_WORKING_HOURS",
          reason: `${
            sharedLimit !== null ? `Shared hours: ${100 - sharedLimit}% of a rolling window is left to you` : "Outside the working hours"
          }: the next wave is planned for ${formatWhen(nextWave.plannedStartAt)}`
        },
        { status: "armed", nextWakeAt: nextWave.plannedStartAt.toISOString() }
      );
    }
    if (!options.ignoreActivity) {
      const activity = await checkUserActivity(project.repoPath, globalConfig.provider, globalConfig, hoursUntilReset);
      if (activity.active) {
        logger.info({ reason: activity.reason, detail: activity.detail }, "User activity detected. Yielding execution quietly.");
        const reason = activity.reason ?? "User active";
        return finish(
          { executed: false, action: "YIELDED_TO_USER", reason: activity.detail ? `${reason}: ${activity.detail}` : reason },
          {
            status: "yielded_to_user",
            nextWakeAt: new Date(now.getTime() + globalConfig.schedule.watcher_interval_minutes * 60_000).toISOString()
          }
        );
      }
    }

    logger.info({ project: project.repoPath, model: plan.selectedModel ?? "default" }, "Starting scheduled wave execution!");
    const waveStartedMs = Date.now();
    update({
      status: "running_wave",
      yieldingSince: null,
      lastWaveStartedAt: new Date(waveStartedMs).toISOString(),
      lastWaveWeeklyPctBefore: assessment.cycleUsedPct,
      nextWakeAt: null
    });

    const guards = createWaveGuards({
      adapter,
      globalConfig,
      repoPath: project.repoPath,
      activityGuard: !options.ignoreActivity,
      initialUsage: usage,
      initialBuckets: assessment.buckets,
      selectedModel: waveModel(globalConfig, plan),
      hardStopAt: plan.hardStopAt,
      lockedCycleResetAt: lockedResetAt,
      cyclePeakUsedPct: peakUsedPct,
      pctPerWindow: assessment.rate,
      shouldStop: () => userStopRequest(repoPath),
      ...(options.probeIntervalMs !== undefined ? { probeIntervalMs: options.probeIntervalMs } : {})
    });

    let waveResult: WaveRunResult;
    try {
      const orchestrator = new Orchestrator(projectConfig, adapter, globalConfig);
      waveResult = await orchestrator.runWave({
        hardStopAt: plan.hardStopAt,
        selectedModel: waveModel(globalConfig, plan),
        onBeforeTaskCheck: guards.onBeforeTaskCheck,
        onUsageObserved: guards.onUsageObserved
      });
    } catch (err: any) {
      const reason = err?.message || String(err);
      logger.error({ err }, "Error during wave execution");
      const trips = project.breakerTrips + 1;
      return finish(
        { executed: false, action: "ERROR", reason },
        trips >= MAX_BREAKER_TRIPS
          ? { status: "completed_cycle", breakerTrips: trips, lastRunError: reason, nextWakeAt: lockedResetAt ? null : new Date(Date.now() + 24 * 3600_000).toISOString() }
          : {
              status: "cooling_down",
              breakerTrips: trips,
              lastRunError: reason,
              nextWakeAt: new Date(Date.now() + 30 * 60_000 * 2 ** (trips - 1)).toISOString()
            }
      );
    }

    logger.info({ outcome: waveResult.outcome, reason: waveResult.stopReason }, "Wave execution finished");

    // 8. Record what the wave did
    await guards.refresh(true);
    const live = guards.live();
    const backlog = loadBacklog(path.join(getWetDir(project.repoPath), "tasks.json"));
    const fields: Partial<ActiveProject> = {
      auditBranch: backlog?.audit_branch ?? project.auditBranch,
      auditPassCount: backlog?.audit_passes ?? project.auditPassCount,
      cyclePeakUsedPct: live.peakUsedPct ?? peakUsedPct,
      lastRunError: null
    };
    const undatedStandBy = lockedResetAt ? null : new Date(Date.now() + 24 * 3600_000).toISOString();
    const productive = waveResult.tasksCompletedThisWave > 0;
    if (productive) fields.breakerTrips = 0;

    // How fast the agent really burned its pool: the planner needs more hours when it is slower than the windows allow
    const selectedPool = poolForModel(topology, plan.selectedModel);
    const poolUsedBefore = (selectedPool?.primary ?? topology.primaryBucket)?.usedPct ?? null;
    if (topology.type !== "SINGLE_CYCLE_CAP" && poolUsedBefore !== null && live.primaryUsedPct !== null) {
      calibrationEngine.recordHourlyBurn({
        provider: globalConfig.provider,
        model: topology.type === "MULTI_BUCKET_CASCADE" ? (plan.selectedModel ?? null) : null,
        pctBefore: poolUsedBefore,
        pctAfter: live.primaryUsedPct,
        activeHours: (Date.now() - waveStartedMs) / 3600_000,
        emaAlpha: globalConfig.calibration.ema_alpha
      });
    }

    if (
      topology.type === "SINGLE_CYCLE_CAP" &&
      assessment.cycleUsedPct !== null &&
      live.cycleUsedPct !== null &&
      live.cycleUsedPct > assessment.cycleUsedPct
    ) {
      // No sub-window to measure against: learn the hourly burn of a continuous session instead
      calibrationEngine.recordObservedWave({
        provider: globalConfig.provider,
        weeklyPctBefore: assessment.cycleUsedPct,
        weeklyPctAfter: live.cycleUsedPct,
        activeHours: (Date.now() - waveStartedMs) / 3600_000,
        emaAlpha: globalConfig.calibration.ema_alpha
      });
    }

    switch (waveResult.outcome) {
      case "RATE_LIMITED_5H": {
        const reported = waveResult.rateLimitReset ? new Date(waveResult.rateLimitReset) : null;
        const candidates = [live.subResetAt, reported].filter(
          (d): d is Date => d !== null && Number.isFinite(d.getTime()) && d.getTime() > Date.now()
        );
        const resetAt = candidates[0] ?? new Date(Date.now() + globalConfig.schedule.window_hours * 3600_000);
        if (!CycleGuard.shouldScheduleWakeup(resetAt, plan.hardStopAt)) {
          Object.assign(fields, { status: "completed_cycle", nextWakeAt: undatedStandBy });
        } else {
          Object.assign(fields, { status: "waiting_window_reset", nextWakeAt: new Date(resetAt.getTime() + 2 * 60_000).toISOString() });
        }
        break;
      }
      case "YIELDED_TO_USER":
        Object.assign(fields, {
          status: "yielded_to_user",
          nextWakeAt: new Date(Date.now() + globalConfig.schedule.watcher_interval_minutes * 60_000).toISOString()
        });
        break;
      case "CIRCUIT_BREAKER": {
        const trips = productive ? 1 : project.breakerTrips + 1;
        if (trips >= MAX_BREAKER_TRIPS) {
          Object.assign(fields, {
            status: "completed_cycle",
            breakerTrips: trips,
            nextWakeAt: undatedStandBy,
            lastRunError: `Stopped for this cycle after ${trips} failed waves in a row: ${waveResult.stopReason}`
          });
        } else {
          Object.assign(fields, {
            status: "cooling_down",
            breakerTrips: trips,
            lastRunError: waveResult.stopReason,
            nextWakeAt: new Date(Date.now() + 30 * 60_000 * 2 ** (trips - 1)).toISOString()
          });
        }
        break;
      }
      case "BUDGET_REACHED":
        Object.assign(fields, {
          status: "cooling_down",
          nextWakeAt: new Date(Date.now() + globalConfig.schedule.window_hours * 3600_000).toISOString()
        });
        break;
      case "STOPPED":
        // Interrupted on request (pause, disarm, signal): not an error, the next tick carries on
        Object.assign(fields, { status: "armed", nextWakeAt: null });
        break;
      default:
        // COMPLETED, TARGET_REACHED, RATE_LIMITED_WEEKLY, HARD_STOP_REACHED, EARLY_RESET_DETECTED:
        // nothing more to do in this cycle. The next cycle re-arms the project by itself.
        Object.assign(fields, { status: "completed_cycle", nextWakeAt: undatedStandBy });
        if (waveResult.outcome === "TARGET_REACHED" || waveResult.outcome === "RATE_LIMITED_WEEKLY") {
          // One quota per model group: with this one spent, the next check goes on with another that has a wave to run
          const next = assessSchedule({
            globalConfig,
            usage: { ...usage, buckets: guards.buckets() },
            calibration: calibrationEngine
          }).plan;
          const hasWork = next.action === "START_WAVE_NOW" || next.action === "WAIT_UNTIL_START" || next.action === "WAIT_WINDOW_UNLOCK";
          if (hasWork && next.selectedModel && next.selectedModel !== plan.selectedModel) {
            logger.info({ spent: plan.selectedModel, next: next.selectedModel }, "This model group is spent: going on with the next one");
            Object.assign(fields, { status: "armed", nextWakeAt: next.nextWakeAt ? next.nextWakeAt.toISOString() : null });
          }
        }
    }

    update({ ...fields, lastOutcome: describeResult(waveResult) });
    return { executed: true, action: waveResult.outcome, reason: waveResult.stopReason };
  } catch (err: any) {
    const reason = err?.message || String(err);
    logger.error({ err }, "Watcher tick failed");
    update({ lastRunError: reason, lastOutcome: `ERROR: ${reason}`.slice(0, 500) });
    return { executed: false, action: "ERROR", reason };
  } finally {
    updateMachineState((s) => {
      if (s.activeRunPid === process.pid) s.activeRunPid = null;
      if (s.activeProject && s.activeProject.repoPath === repoPath) s.activeProject.lastTickAt = new Date().toISOString();
    });
    releaseRunLock(process.pid);
  }
}
