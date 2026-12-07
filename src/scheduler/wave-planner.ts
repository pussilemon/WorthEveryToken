import type { QuotaPool, QuotaTopology } from "./quota-topology.js";
import { isInsideQuietHours, type QuietHoursOptions } from "./activity-guard.js";
import { formatWhen, getZonedDateParts, zonedWallTimeToUtc } from "../utils/time.js";

export interface WavePlannerConfig {
  targetWeeklyBurnPct: number;
  windowHours: number;
  waveBufferMinutes: number;
  hardStopBeforeResetMinutes: number;
  minTaskReserveMinutes?: number;
  /** Usage of the rolling sub-window from which no new work is started (default 95) */
  subWindowStopPct?: number;
  quietHours?: QuietHoursOptions;
  timezone?: string;
}

export type WaveAction =
  | "STOP_BEFORE_RESET"
  | "QUOTA_ALREADY_BURNED"
  | "WAIT_WINDOW_UNLOCK"
  | "START_WAVE_NOW"
  | "WAIT_UNTIL_START"
  | "FAIL_CLOSED_UNKNOWN_RESET";

export interface WaveTimelineEntry {
  waveIndex: number;
  plannedStartAt: Date;
  estimatedBurnPct: number;
  description: string;
  model?: string | null;
  /** True for the wave that is due right now */
  due?: boolean;
}

export interface WavePlan {
  action: WaveAction;
  wavesNeeded: number;
  remainingPct: number;
  plannedStartAt: Date;
  hardStopAt: Date;
  nextWakeAt: Date | null;
  waveIndex: number;
  /**
   * While waiting: the schedule that uses the whole quota. Once it is time to work: the waves
   * that still fit before the reset, starting from now.
   */
  timeline: WaveTimelineEntry[];
  summary: string;
  selectedModel?: string | null;
  /** Share of the cycle quota that will probably expire unused (started late, or burning slowly) */
  expectedUnusedPct?: number;
}

export interface ExecutionPlanInput {
  topology: QuotaTopology;
  calibration: {
    primaryPctPerSubWindow: number;
    primaryPctPerHour?: number;
    avgActiveMinutesPerWave?: number;
  };
  config: Partial<WavePlannerConfig>;
  now: Date;
}

export interface WavePlannerInput {
  now: Date;
  weeklyUsedPct: number;
  weeklyResetAt: Date;
  window5hUsedPct: number | null;
  window5hResetAt: Date | null;
  weeklyPctPer5hWave: number;
  config?: Partial<WavePlannerConfig>;
}

function failClosed(now: Date, summary: string): WavePlan {
  return {
    action: "FAIL_CLOSED_UNKNOWN_RESET",
    wavesNeeded: 0,
    remainingPct: 0,
    plannedStartAt: now,
    hardStopAt: now,
    nextWakeAt: null,
    waveIndex: 0,
    timeline: [],
    summary
  };
}

function resolveQuietHours(config: Partial<WavePlannerConfig>): QuietHoursOptions | undefined {
  if (!config.quietHours) return undefined;
  return { ...config.quietHours, timezone: config.quietHours.timezone ?? config.timezone ?? "local" };
}

/**
 * Latest moment to start so that `leadMs` of *usable* time fits before the deadline. Without quiet
 * hours every hour is usable; with them only nights, weekends and the last hours before the reset
 * count, so a start that would fall on a working day is moved back to the previous night.
 */
export function latestStartForLead(
  deadline: Date,
  leadMs: number,
  quietHours: QuietHoursOptions | undefined,
  earliest: Date,
  /** When the quota expires, if work has to end before that (default: the deadline itself) */
  expiry: Date = deadline
): Date {
  if (!quietHours || !quietHours.enabled) {
    return new Date(deadline.getTime() - leadMs);
  }
  const stepMs = 15 * 60_000;
  const floor = Math.min(earliest.getTime(), deadline.getTime() - leadMs);
  let usable = 0;
  let t = deadline.getTime();
  while (usable < leadMs && t > floor) {
    t -= stepMs;
    const hoursUntilExpiry = (expiry.getTime() - t) / 3600_000;
    if (isInsideQuietHours(new Date(t), quietHours, hoursUntilExpiry)) {
      usable += stepMs;
    }
  }
  return new Date(t);
}

/**
 * The waves that can still run from `now` on: the first in what is left of the rolling window in
 * progress (or once it unlocks), then one per window, as long as they start before the hard stop.
 * With quiet hours a wave that would start on a working day moves to the following night.
 */
export function projectFeasibleWaves(params: {
  now: Date;
  resetAt: Date;
  hardStopAt: Date;
  remainingPct: number;
  pctPerWindow: number;
  windowMs: number;
  subUsedPct: number;
  subResetAt: Date | null;
  subStopPct: number;
  quietHours?: QuietHoursOptions;
}): WaveTimelineEntry[] {
  const { now, resetAt, hardStopAt, quietHours } = params;
  const stepMs = 15 * 60_000;
  const allowed = (t: number): boolean =>
    !quietHours || !quietHours.enabled || isInsideQuietHours(new Date(t), quietHours, (resetAt.getTime() - t) / 3600_000);
  const nextAllowed = (from: number): number | null => {
    if (from >= hardStopAt.getTime()) return null;
    if (allowed(from)) return from;
    for (let t = from + stepMs; t < hardStopAt.getTime(); t += stepMs) {
      if (!allowed(t)) continue;
      // Found in coarse steps: move back to the minute the quiet time begins
      while (allowed(t - 60_000)) t -= 60_000;
      return t;
    }
    return null;
  };

  const saturated = params.subUsedPct >= params.subStopPct;
  const unlockAt = params.subResetAt ? params.subResetAt.getTime() + 2 * 60_000 : now.getTime() + 30 * 60_000;
  let start = nextAllowed(saturated ? unlockAt : now.getTime());
  let left = params.remainingPct;
  const entries: WaveTimelineEntry[] = [];

  while (start !== null && left > 0.05 && entries.length < 100) {
    // Only the first wave can fall into a window that somebody already used
    const inProgress = entries.length === 0 && !saturated && params.subResetAt !== null && start < params.subResetAt.getTime();
    const share = inProgress ? Math.max(0, 1 - params.subUsedPct / 100) : 1;
    const burn = Number(Math.min(left, params.pctPerWindow * share).toFixed(1));
    const startAt = new Date(start);
    entries.push({
      waveIndex: entries.length + 1,
      plannedStartAt: startAt,
      estimatedBurnPct: burn,
      description: `Wave ${entries.length + 1}: start ${formatWhen(startAt)} (burn ~${burn}%)`,
      ...(entries.length === 0 && start <= now.getTime() ? { due: true } : {})
    });
    left -= burn;
    const windowEnd = inProgress ? params.subResetAt!.getTime() : start + params.windowMs;
    start = nextAllowed(windowEnd + 2 * 60_000);
  }
  return entries;
}

/** Pools of a cascade topology, also for topologies assembled by hand without `pools`. */
function cascadePools(topology: QuotaTopology): QuotaPool[] {
  if (topology.pools && topology.pools.length > 0) return topology.pools;
  const primaries = topology.modelBuckets.filter((b) => b.role === "primary");
  const list = primaries.length > 0 ? primaries : topology.modelBuckets;
  return list.map((b) => ({ model: b.model, primary: b, subWindow: topology.subWindowBucket }));
}

export function computeExecutionPlan(input: ExecutionPlanInput): WavePlan {
  const { topology, calibration, now } = input;
  const targetBurn = input.config.targetWeeklyBurnPct ?? 99;
  const bufferMins = input.config.waveBufferMinutes ?? 15;
  const hardStopMins = input.config.hardStopBeforeResetMinutes ?? 20;
  const subStopPct = input.config.subWindowStopPct ?? 95;
  const quietHours = resolveQuietHours(input.config);
  const bufferMs = bufferMins * 60_000;

  // 1. Unknown topology check (Level 5 fail-closed)
  if (topology.type === "UNKNOWN") {
    return failClosed(now, "Fail-closed: quota topology unknown or reset timestamp unavailable");
  }

  // 2. MULTI_BUCKET_CASCADE: every model pool is its own quota to burn, best model first
  if (topology.type === "MULTI_BUCKET_CASCADE") {
    const pools = cascadePools(topology);
    const open = pools.filter((pool) => pool.primary && pool.primary.usedPct < targetBurn - 2);

    if (open.length === 0) {
      const hardStop = topology.primaryBucket?.resetAt
        ? new Date(new Date(topology.primaryBucket.resetAt).getTime() - hardStopMins * 60_000)
        : now;
      return {
        action: "QUOTA_ALREADY_BURNED",
        wavesNeeded: 0,
        remainingPct: 0,
        plannedStartAt: hardStop,
        hardStopAt: hardStop,
        nextWakeAt: null,
        waveIndex: 0,
        timeline: [],
        summary: "All model cascade buckets have reached target burn limit.",
        selectedModel: null
      };
    }

    const plans = open.map((pool) => ({
      pool,
      plan: computeExecutionPlan({
        topology: {
          type: pool.subWindow ? "TWO_TIER_WINDOW" : "SINGLE_CYCLE_CAP",
          primaryBucket: pool.primary,
          subWindowBucket: pool.subWindow,
          modelBuckets: [],
          buckets: topology.buckets
        },
        calibration,
        config: input.config,
        now
      })
    }));

    const usable = plans.filter((p) => p.plan.action !== "FAIL_CLOSED_UNKNOWN_RESET");
    const waiting = usable
      .filter((p) => p.plan.nextWakeAt !== null)
      .sort((a, b) => a.plan.nextWakeAt!.getTime() - b.plan.nextWakeAt!.getTime());
    // Work now with the best model that can; otherwise wait for whichever pool opens first
    const chosen = usable.find((p) => p.plan.action === "START_WAVE_NOW") ?? waiting[0] ?? usable[0] ?? plans[0]!;

    return {
      ...chosen.plan,
      selectedModel: chosen.pool.model,
      summary: `[Model: ${chosen.pool.model}] ${chosen.plan.summary}`
    };
  }

  // 3. Primary reset timestamp check (Level 5 fail-closed)
  if (topology.type !== "ROLLING_ONLY") {
    const primary = topology.primaryBucket;
    if (!primary || !primary.resetAt || primary.confidence === "low") {
      return failClosed(now, "Fail-closed: primary reset timestamp is null or low confidence");
    }
  }

  // 4. TWO_TIER_WINDOW
  if (topology.type === "TWO_TIER_WINDOW") {
    const primary = topology.primaryBucket!;
    const sub = topology.subWindowBucket!;
    const primaryResetAt = new Date(primary.resetAt!);
    const hardStopAt = new Date(primaryResetAt.getTime() - hardStopMins * 60_000);
    const remainingPct = Math.max(0, targetBurn - primary.usedPct);

    // Hard stop check
    if (now.getTime() >= hardStopAt.getTime()) {
      return {
        action: "STOP_BEFORE_RESET",
        wavesNeeded: 0,
        remainingPct,
        plannedStartAt: hardStopAt,
        hardStopAt,
        nextWakeAt: null,
        waveIndex: 0,
        timeline: [],
        summary: `Hard stop active (${hardStopMins}m before cycle reset). Quota protected.`
      };
    }

    if (remainingPct <= 1) {
      return {
        action: "QUOTA_ALREADY_BURNED",
        wavesNeeded: 0,
        remainingPct,
        plannedStartAt: hardStopAt,
        hardStopAt,
        nextWakeAt: null,
        waveIndex: 0,
        timeline: [],
        summary: `Target burn reached. Only ${remainingPct.toFixed(1)}% remaining.`
      };
    }

    const cSub = Math.max(1, calibration.primaryPctPerSubWindow);
    const wSubHours = sub.durationHours;
    const waveMs = wSubHours * 3600_000;
    const wavesNeeded = Math.ceil(remainingPct / cSub);
    const cycleStart = new Date(primaryResetAt.getTime() - Math.max(primary.durationHours, wSubHours) * 3600_000);
    const startForWavesLeft = (wavesLeft: number): Date =>
      latestStartForLead(primaryResetAt, wavesLeft * waveMs + bufferMs, quietHours, cycleStart);
    const plannedStartAt = startForWavesLeft(wavesNeeded);

    // Not yet time: show the schedule that uses the whole quota
    if (now.getTime() < plannedStartAt.getTime()) {
      const timeline: WaveTimelineEntry[] = [];
      for (let i = 1; i <= wavesNeeded; i++) {
        const waveStart = i === 1 ? plannedStartAt : startForWavesLeft(wavesNeeded - i + 1);
        const estBurn = Math.min(cSub, Number((remainingPct - (i - 1) * cSub).toFixed(1)));
        timeline.push({
          waveIndex: i,
          plannedStartAt: waveStart,
          estimatedBurnPct: estBurn,
          description: `Wave ${i}: start ${formatWhen(waveStart)} (burn ~${estBurn}%)`
        });
      }
      return {
        action: "WAIT_UNTIL_START",
        wavesNeeded,
        remainingPct,
        plannedStartAt,
        hardStopAt,
        nextWakeAt: plannedStartAt,
        waveIndex: 1,
        timeline,
        summary: `Waiting for wave start at ${formatWhen(plannedStartAt)} (${wavesNeeded} waves planned).`,
        expectedUnusedPct: 0
      };
    }

    // Time to work: what can still be done before the reset.
    // A reading whose window reset has already passed is stale: that window is fresh again.
    const subStale = sub.resetAt !== null && Date.parse(sub.resetAt) <= now.getTime();
    const subUsedPct = subStale ? 0 : sub.usedPct;
    const subReset = sub.resetAt !== null && !subStale ? new Date(sub.resetAt) : null;
    const timeline = projectFeasibleWaves({
      now,
      resetAt: primaryResetAt,
      hardStopAt,
      remainingPct,
      pctPerWindow: cSub,
      windowMs: waveMs,
      subUsedPct,
      subResetAt: subReset,
      subStopPct,
      quietHours
    });
    const expectedBurnPct = timeline.reduce((sum, wave) => sum + wave.estimatedBurnPct, 0);
    const expectedUnusedPct = Math.max(0, Number((remainingPct - expectedBurnPct).toFixed(1)));
    const outlook =
      expectedUnusedPct >= 1
        ? `Behind schedule: ${timeline.length} of the ${wavesNeeded} waves needed still fit before the reset, about ${expectedUnusedPct}% will expire unused.`
        : `${timeline.length} wave${timeline.length === 1 ? "" : "s"} to use the ${remainingPct.toFixed(1)}% that is left.`;

    // The rolling sub-window is (almost) spent: nothing useful can start until it resets
    if (subUsedPct >= subStopPct) {
      if (subReset) {
        const nextWake = new Date(subReset.getTime() + 2 * 60_000);

        // Level 4 Defense: block wakeups straddling reset
        if (nextWake.getTime() >= hardStopAt.getTime()) {
          return {
            action: "STOP_BEFORE_RESET",
            wavesNeeded,
            remainingPct,
            plannedStartAt,
            hardStopAt,
            nextWakeAt: null,
            waveIndex: 1,
            timeline: [],
            summary: `Sub-window unlocks after hard stop. Cycle marked complete.`,
            expectedUnusedPct: Number(remainingPct.toFixed(1))
          };
        }

        return {
          action: "WAIT_WINDOW_UNLOCK",
          wavesNeeded,
          remainingPct,
          plannedStartAt,
          hardStopAt,
          nextWakeAt: nextWake,
          waveIndex: 1,
          timeline,
          summary: `Sub-window (${wSubHours}h) saturated (${sub.usedPct.toFixed(0)}%). Waiting unlock at ${formatWhen(subReset)}. ${outlook}`,
          expectedUnusedPct
        };
      }

      // Saturated with no known unlock time: look again shortly instead of starting a wave that cannot work
      const retryAt = new Date(now.getTime() + 30 * 60_000);
      if (retryAt.getTime() < hardStopAt.getTime()) {
        return {
          action: "WAIT_WINDOW_UNLOCK",
          wavesNeeded,
          remainingPct,
          plannedStartAt,
          hardStopAt,
          nextWakeAt: retryAt,
          waveIndex: 1,
          timeline,
          summary: `Sub-window (${wSubHours}h) saturated (${sub.usedPct.toFixed(0)}%) with unknown unlock time. Checking again in 30m.`,
          expectedUnusedPct
        };
      }
    }

    return {
      action: "START_WAVE_NOW",
      wavesNeeded,
      remainingPct,
      plannedStartAt,
      hardStopAt,
      nextWakeAt: null,
      waveIndex: 1,
      timeline,
      summary: `Time to work. ${outlook}`,
      expectedUnusedPct
    };
  }

  // 5. SINGLE_CYCLE_CAP (e.g. 24h daily, monthly credits, without sub-window)
  if (topology.type === "SINGLE_CYCLE_CAP") {
    const primary = topology.primaryBucket!;
    const primaryResetAt = new Date(primary.resetAt!);
    const hardStopAt = new Date(primaryResetAt.getTime() - hardStopMins * 60_000);
    const remainingPct = Math.max(0, targetBurn - primary.usedPct);

    if (now.getTime() >= hardStopAt.getTime()) {
      return {
        action: "STOP_BEFORE_RESET",
        wavesNeeded: 0,
        remainingPct,
        plannedStartAt: hardStopAt,
        hardStopAt,
        nextWakeAt: null,
        waveIndex: 0,
        timeline: [],
        summary: `Hard stop active for single-cycle cap (${hardStopMins}m before reset).`
      };
    }

    if (remainingPct <= 1) {
      return {
        action: "QUOTA_ALREADY_BURNED",
        wavesNeeded: 0,
        remainingPct,
        plannedStartAt: hardStopAt,
        hardStopAt,
        nextWakeAt: null,
        waveIndex: 0,
        timeline: [],
        summary: `Single-cycle quota already burned (${primary.usedPct}% used).`
      };
    }

    const vPerHour = Math.max(0.1, calibration.primaryPctPerHour ?? (primary.durationHours <= 24 ? 15 : 4));
    const tNeedMs = (remainingPct / vPerHour) * 3600_000 + bufferMs;
    const cycleStart = new Date(primaryResetAt.getTime() - primary.durationHours * 3600_000);
    // The session has to be over at the hard stop, not at the reset
    const plannedStartAt = latestStartForLead(hardStopAt, tNeedMs, quietHours, cycleStart, primaryResetAt);

    const due = now.getTime() >= plannedStartAt.getTime();
    const sessionStart = due ? now : plannedStartAt;
    // Started late, the session cannot burn more than the time before the hard stop allows
    const hoursAvailable = Math.max(0, (hardStopAt.getTime() - sessionStart.getTime()) / 3600_000);
    const expectedBurnPct = Number(Math.min(remainingPct, vPerHour * hoursAvailable).toFixed(1));
    const expectedUnusedPct = Math.max(0, Number((remainingPct - expectedBurnPct).toFixed(1)));
    const timeline: WaveTimelineEntry[] = [
      {
        waveIndex: 1,
        plannedStartAt: sessionStart,
        estimatedBurnPct: expectedBurnPct,
        description: `Continuous session: start ${formatWhen(sessionStart)} (est. burn ~${expectedBurnPct}%)`,
        ...(due ? { due: true } : {})
      }
    ];

    if (due) {
      return {
        action: "START_WAVE_NOW",
        wavesNeeded: 1,
        remainingPct,
        plannedStartAt,
        hardStopAt,
        nextWakeAt: null,
        waveIndex: 1,
        timeline,
        summary:
          expectedUnusedPct >= 1
            ? `Behind schedule: the session can use about ${expectedBurnPct}% before the reset, about ${expectedUnusedPct}% will expire unused.`
            : `Executing continuous burn session (${remainingPct.toFixed(1)}% remaining).`,
        expectedUnusedPct
      };
    }

    return {
      action: "WAIT_UNTIL_START",
      wavesNeeded: 1,
      remainingPct,
      plannedStartAt,
      hardStopAt,
      nextWakeAt: plannedStartAt,
      waveIndex: 1,
      timeline,
      summary: `Waiting for continuous session launch at ${formatWhen(plannedStartAt)}.`,
      expectedUnusedPct
    };
  }

  // 6. ROLLING_ONLY (short rolling window <24h, night slots mode)
  if (topology.type === "ROLLING_ONLY") {
    const sub = topology.subWindowBucket ?? topology.buckets[0]!;
    const remainingPct = Math.max(0, targetBurn - sub.usedPct);

    const hasFutureReset = Boolean(sub.resetAt && new Date(sub.resetAt).getTime() > now.getTime());
    const rollingHardStop = hasFutureReset
      ? new Date(Math.max(now.getTime() + 60_000, new Date(sub.resetAt!).getTime() - hardStopMins * 60_000))
      : new Date(now.getTime() + Math.max(1, sub.durationHours) * 3600_000);

    // Saturated rolling sub-window with a known future reset waits for window unlock
    if (sub.usedPct >= subStopPct && hasFutureReset) {
      const subReset = new Date(sub.resetAt!);
      return {
        action: "WAIT_WINDOW_UNLOCK",
        wavesNeeded: 1,
        remainingPct,
        plannedStartAt: now,
        hardStopAt: rollingHardStop,
        nextWakeAt: new Date(subReset.getTime() + 2 * 60_000),
        waveIndex: 1,
        timeline: [],
        summary: `Rolling sub-window saturated (${sub.usedPct}%). Waiting unlock at ${formatWhen(subReset)}.`
      };
    }

    if (remainingPct <= 1) {
      return {
        action: "QUOTA_ALREADY_BURNED",
        wavesNeeded: 0,
        remainingPct,
        plannedStartAt: now,
        hardStopAt: rollingHardStop,
        nextWakeAt: null,
        waveIndex: 0,
        timeline: [],
        summary: `Rolling quota already consumed (${sub.usedPct}%).`
      };
    }

    const rollingQuiet: QuietHoursOptions = quietHours ?? {
      enabled: true,
      start: "01:00",
      end: "07:00",
      allowDaytimeIfExpiringWithinHours: 6,
      timezone: input.config.timezone ?? "local"
    };

    const inQuietHours = isInsideQuietHours(now, rollingQuiet);

    if (inQuietHours) {
      return {
        action: "START_WAVE_NOW",
        wavesNeeded: 1,
        remainingPct,
        plannedStartAt: now,
        hardStopAt: rollingHardStop,
        nextWakeAt: null,
        waveIndex: 1,
        timeline: [],
        summary: `Rolling-only night slot active. Executing wave.`
      };
    }

    const [startHStr, startMStr] = rollingQuiet.start.split(":");
    const startH = parseInt(startHStr ?? "22", 10);
    const startM = parseInt(startMStr ?? "0", 10);
    const tz = rollingQuiet.timezone ?? "local";
    const nowParts = getZonedDateParts(now, tz);
    let nextQuietStart = zonedWallTimeToUtc(nowParts.year, nowParts.month, nowParts.day, startH, startM, tz);
    if (nextQuietStart.getTime() <= now.getTime()) {
      nextQuietStart = zonedWallTimeToUtc(nowParts.year, nowParts.month, nowParts.day + 1, startH, startM, tz);
    }

    return {
      action: "WAIT_UNTIL_START",
      wavesNeeded: 1,
      remainingPct,
      plannedStartAt: nextQuietStart,
      hardStopAt: rollingHardStop,
      nextWakeAt: nextQuietStart,
      waveIndex: 1,
      timeline: [],
      summary: "Outside quiet hours slot for rolling-only quota. Standing by."
    };
  }

  return failClosed(now, "Unhandled topology state");
}

// Backward-compatible helper for existing code and tests
export function computeWavePlan(input: WavePlannerInput): WavePlan {
  const {
    now,
    weeklyUsedPct,
    weeklyResetAt,
    window5hUsedPct,
    window5hResetAt,
    weeklyPctPer5hWave
  } = input;

  const targetBurn = input.config?.targetWeeklyBurnPct ?? 99;
  const hardStopMins = input.config?.hardStopBeforeResetMinutes ?? 10;
  const bufferMins = input.config?.waveBufferMinutes ?? 15;
  const windowHours = input.config?.windowHours ?? 5;

  const topology: QuotaTopology = {
    type: window5hUsedPct !== null ? "TWO_TIER_WINDOW" : "SINGLE_CYCLE_CAP",
    primaryBucket: {
      id: "weekly_all",
      role: "primary",
      scope: "account",
      model: null,
      windowType: "fixed",
      durationHours: 168,
      usedPct: weeklyUsedPct,
      resetAt: weeklyResetAt.toISOString(),
      confidence: "high"
    },
    subWindowBucket:
      window5hUsedPct !== null
        ? {
            id: `rolling_${windowHours}h`,
            role: "sub_window",
            scope: "account",
            model: null,
            windowType: "rolling",
            durationHours: windowHours,
            usedPct: window5hUsedPct,
            resetAt: window5hResetAt ? window5hResetAt.toISOString() : null,
            confidence: "high"
          }
        : null,
    modelBuckets: [],
    buckets: []
  };

  return computeExecutionPlan({
    topology,
    calibration: {
      primaryPctPerSubWindow: weeklyPctPer5hWave,
      primaryPctPerHour: 4
    },
    config: {
      targetWeeklyBurnPct: targetBurn,
      windowHours,
      waveBufferMinutes: bufferMins,
      hardStopBeforeResetMinutes: hardStopMins
    },
    now
  });
}
