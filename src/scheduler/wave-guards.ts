import type { AgentAdapter, UsageSnapshot } from "../adapters/agent-adapter.js";
import type { QuotaBucket, WetGlobalConfig } from "../config/schema.js";
import type { SafetyCheckResult } from "../core/orchestrator.js";
import { classifyTopology, poolForModel, restrictToModel } from "./quota-topology.js";
import { findCycleBucket } from "./planning.js";
import { CycleGuard } from "./cycle-guard.js";
import { checkUserActivity } from "./activity-guard.js";
import { sharedCycleLimit, sharedLimitAt } from "./work-hours.js";
import { logger } from "../utils/logger.js";

export interface WaveGuardOptions {
  adapter: AgentAdapter;
  globalConfig: WetGlobalConfig;
  repoPath: string;
  /** Yield to the user (their own AI sessions, edits in the repo, working hours). Background mode only. */
  activityGuard: boolean;
  /** Usage read just before the wave */
  initialUsage?: UsageSnapshot | null;
  /** Buckets to start from when they differ from the probe (e.g. a confirmed manual schedule) */
  initialBuckets?: QuotaBucket[];
  /** Model pool the wave draws from, on accounts with per-model limits */
  selectedModel?: string | null;
  hardStopAt?: Date;
  /** Refuse to start work in the last minutes before the cycle reset (default true) */
  preResetHardStop?: boolean;
  lockedCycleResetAt?: Date | null;
  cyclePeakUsedPct?: number | null;
  /** How much of the cycle quota one full rolling window is worth, as measured so far */
  pctPerWindow?: number;
  /** Minimum time between two usage probes during the wave */
  probeIntervalMs?: number;
  /** Returns a reason when the wave must end because the user paused or disarmed the project */
  shouldStop?: () => string | null;
}

export interface LiveQuota {
  primaryUsedPct: number | null;
  primaryResetAt: Date | null;
  subUsedPct: number | null;
  subResetAt: Date | null;
  cycleUsedPct: number | null;
  cycleResetAt: Date | null;
  peakUsedPct: number | null;
}

export interface WaveGuards {
  onBeforeTaskCheck: () => Promise<SafetyCheckResult>;
  onUsageObserved: (buckets: QuotaBucket[]) => void;
  /** Re-reads the quota from the provider (throttled unless forced) */
  refresh: (force?: boolean) => Promise<void>;
  live: () => LiveQuota;
  /** The latest figures of every quota bucket */
  buckets: () => QuotaBucket[];
}

/**
 * The checks that run before every audit pass and every task of a wave: they keep the wave inside
 * the quota it is meant to burn, inside the current cycle and out of the user's way.
 */
export function createWaveGuards(options: WaveGuardOptions): WaveGuards {
  const { adapter, globalConfig } = options;
  const schedule = globalConfig.schedule;
  const probeIntervalMs = options.probeIntervalMs ?? 2 * 60_000;
  const buckets = new Map<string, QuotaBucket>();
  for (const b of options.initialBuckets ?? options.initialUsage?.buckets ?? []) buckets.set(b.id, b);

  let lastProbeMs = Date.now();
  let peakUsedPct = options.cyclePeakUsedPct ?? null;
  // Without any figure from the provider there is nothing to compare against: checks are skipped
  let probeWorks = (options.initialUsage?.buckets.length ?? 0) > 0;

  const snapshot = (): LiveQuota => {
    // The same view of the quota the plan was made with
    const topology = restrictToModel(classifyTopology([...buckets.values()]), globalConfig.model_override);
    const pool = poolForModel(topology, options.selectedModel) ?? { primary: topology.primaryBucket, subWindow: topology.subWindowBucket };
    const cycle = findCycleBucket(topology);
    const cycleUsedPct = cycle ? cycle.usedPct : null;
    if (cycleUsedPct !== null && (peakUsedPct === null || cycleUsedPct > peakUsedPct)) peakUsedPct = cycleUsedPct;
    return {
      primaryUsedPct: pool.primary ? pool.primary.usedPct : null,
      primaryResetAt: pool.primary?.resetAt ? new Date(pool.primary.resetAt) : null,
      subUsedPct: pool.subWindow ? pool.subWindow.usedPct : null,
      subResetAt: pool.subWindow?.resetAt ? new Date(pool.subWindow.resetAt) : null,
      cycleUsedPct,
      cycleResetAt: cycle?.resetAt ? new Date(cycle.resetAt) : null,
      peakUsedPct
    };
  };

  const refresh = async (force = false): Promise<void> => {
    if (!force && Date.now() - lastProbeMs < probeIntervalMs) return;
    lastProbeMs = Date.now();
    try {
      const usage = await adapter.probeUsage();
      if (usage.buckets.length > 0) {
        probeWorks = true;
        buckets.clear();
        for (const b of usage.buckets) buckets.set(b.id, b);
      }
    } catch (err) {
      logger.debug({ err }, "Mid-wave usage probe failed; keeping the last known figures");
    }
  };

  const onUsageObserved = (observed: QuotaBucket[]): void => {
    for (const b of observed) {
      const known = buckets.get(b.id);
      buckets.set(b.id, known ? { ...known, usedPct: b.usedPct, resetAt: b.resetAt ?? known.resetAt } : b);
    }
    // Fresh figures straight from the provider make a separate probe unnecessary for a while
    if (observed.some((b) => b.role === "primary") && observed.some((b) => b.role === "sub_window")) {
      probeWorks = true;
      lastProbeMs = Date.now();
    }
  };

  const onBeforeTaskCheck = async (): Promise<SafetyCheckResult> => {
    const stopRequest = options.shouldStop?.();
    if (stopRequest) {
      return { allowed: false, outcome: "STOPPED", reason: stopRequest };
    }
    await refresh();
    const now = new Date();
    const live = snapshot();
    const hardStopMs = schedule.hard_stop_before_reset_minutes * 60_000;

    // Level 1: never work into the last minutes before the reset (also if the reset moved closer)
    const stops = [
      options.hardStopAt?.getTime(),
      options.preResetHardStop !== false && live.cycleResetAt ? live.cycleResetAt.getTime() - hardStopMs : undefined
    ].filter((t): t is number => typeof t === "number");
    if (stops.length > 0) {
      const fit = CycleGuard.canStartNextTask({
        now,
        hardStopAt: new Date(Math.min(...stops)),
        minTaskReserveMinutes: schedule.min_task_reserve_minutes
      });
      if (!fit.allowed) {
        return { allowed: false, outcome: "HARD_STOP_REACHED", reason: fit.reason };
      }
    }

    // Level 3: the cycle rolled over while we were working
    if (options.lockedCycleResetAt) {
      const early = CycleGuard.checkEarlyReset({
        lockedCycleResetAt: options.lockedCycleResetAt,
        cyclePeakUsedPct: live.peakUsedPct,
        currentResetAt: live.cycleResetAt,
        currentUsedPct: live.cycleUsedPct,
        now
      });
      if (early.abort) {
        return { allowed: false, outcome: "EARLY_RESET_DETECTED", reason: early.reason };
      }
    }

    if (probeWorks) {
      if (live.primaryUsedPct !== null && live.primaryUsedPct >= schedule.target_weekly_burn_pct) {
        return {
          allowed: false,
          outcome: "TARGET_REACHED",
          reason: `Cycle quota at ${live.primaryUsedPct.toFixed(1)}% (target ${schedule.target_weekly_burn_pct}%)`
        };
      }
      if (live.subUsedPct !== null && live.subUsedPct >= schedule.sub_window_stop_pct) {
        return {
          allowed: false,
          outcome: "RATE_LIMITED_5H",
          reason: `Rolling window at ${live.subUsedPct.toFixed(1)}% (stop threshold ${schedule.sub_window_stop_pct}%): waiting for it to reset`,
          resetAt: live.subResetAt ? live.subResetAt.toISOString() : undefined
        };
      }
    }

    if (options.activityGuard) {
      const reference = live.cycleResetAt ?? options.lockedCycleResetAt ?? null;
      const hoursUntilReset = reference ? Math.max(0, (reference.getTime() - now.getTime()) / 3600_000) : null;
      // wet's own agent sessions write provider logs: only processes, edits and the clock count here
      const activity = await checkUserActivity(options.repoPath, globalConfig.provider, globalConfig, hoursUntilReset, {
        ignoreAiLogs: true
      });
      if (activity.active) {
        return { allowed: false, outcome: "YIELDED_TO_USER", reason: `YIELDED_TO_USER: ${activity.reason}` };
      }
      // Not a rate limit: the window goes on, and so may wet as soon as the shared hours are over
      const limit = sharedLimitAt(now, schedule.work_hours, schedule.timezone, hoursUntilReset);
      if (limit !== null && (live.subUsedPct === null || live.subUsedPct >= limit)) {
        const used = live.subUsedPct === null ? "unknown" : `${live.subUsedPct.toFixed(1)}%`;
        return {
          allowed: false,
          outcome: "YIELDED_TO_USER",
          reason: `YIELDED_TO_USER: Shared hours: rolling window at ${used}, from ${limit}% on it is left to you`
        };
      }
      const cycleLimit =
        limit !== null && options.pctPerWindow ? sharedCycleLimit(schedule.target_weekly_burn_pct, limit, options.pctPerWindow) : null;
      if (cycleLimit !== null && live.primaryUsedPct !== null && live.primaryUsedPct >= cycleLimit) {
        return {
          allowed: false,
          outcome: "YIELDED_TO_USER",
          reason: `YIELDED_TO_USER: Shared hours: cycle quota at ${live.primaryUsedPct.toFixed(1)}%, from ${cycleLimit.toFixed(1)}% on it is left to you`
        };
      }
    }

    return { allowed: true };
  };

  return { onBeforeTaskCheck, onUsageObserved, refresh, live: snapshot, buckets: () => [...buckets.values()] };
}
