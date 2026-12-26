import type { QuotaPool, QuotaTopology } from "./quota-topology.js";
import type { QuotaBucket, WorkHours } from "../config/schema.js";
import {
  ANY_TIME,
  addWorkTime,
  latestStartWithWork,
  nextWorkStart,
  previousWorkMoment,
  sharedCycleLimit,
  withoutShared,
  workIntervals,
  workTimeBetween,
  type Interval
} from "./work-hours.js";
import { formatWhen } from "../utils/time.js";

export interface WavePlannerConfig {
  targetWeeklyBurnPct: number;
  windowHours: number;
  waveBufferMinutes: number;
  hardStopBeforeResetMinutes: number;
  minTaskReserveMinutes?: number;
  /** Usage of the rolling sub-window from which no new work is started (default 95) */
  subWindowStopPct?: number;
  /** When wet may work (default: any time) */
  workHours?: WorkHours;
  /** Slack, in rolling windows: work starts that much earlier than the quota strictly needs (default 1) */
  marginWindows?: number;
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
  /** When the work of this wave is expected to end */
  endAt?: Date;
  /** Hours of work in this wave (the rest of its rolling window falls outside the working hours) */
  workHours?: number;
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
  /** Points of the cycle quota planned per hour of work (the window cap, or the measured speed if slower) */
  pctPerWorkHour?: number;
  /** The quota has not been used since its last reset: the next reset is set by the first use */
  untouched?: boolean;
}

export interface PlanCalibration {
  /** Points of the cycle quota that one full rolling window holds */
  primaryPctPerSubWindow: number;
  /** Points of the cycle quota the agent burns per hour of work, when measured */
  primaryPctPerHour?: number;
  avgActiveMinutesPerWave?: number;
}

export interface ExecutionPlanInput {
  topology: QuotaTopology;
  calibration: PlanCalibration & {
    /** Per model pool ("" for a provider with a single pool), when measured separately */
    pools?: Record<string, PlanCalibration>;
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

/** Providers start the clock of a quota at its first use: until then there is no reset to plan for. */
const isUntouched = (bucket: QuotaBucket | null): boolean => bucket !== null && bucket.resetAt === null && bucket.usedPct === 0;

function failClosed(now: Date, summary: string, untouched = false): WavePlan {
  return {
    ...(untouched ? { untouched } : {}),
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

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** A rolling window that has just reset is used two minutes later, never on the dot */
const WINDOW_RESET_GRACE_MS = 2 * MINUTE_MS;

/**
 * The working time from `from` to `to`, as intervals (any time when no working hours are set).
 * Shared hours count only where there is a rolling window to leave a part of.
 */
function workIntervalsFor(
  config: Partial<WavePlannerConfig>,
  from: Date,
  to: Date,
  expiryAt: Date | null,
  includeShared = false
): Interval[] {
  const hours = config.workHours ?? ANY_TIME;
  return workIntervals(from, to, includeShared ? hours : withoutShared(hours), config.timezone ?? "local", expiryAt);
}

/** Working time in which the rolling window may only be filled up to `limitShare`. */
interface SharedTime {
  /** The hours in which the whole window may be used */
  own: Interval[];
  limitShare: number;
  /** What may be burned of the cycle quota before the shared part stops (see sharedCycleLimit) */
  cycleRoomPct: number;
}

/**
 * What one window can burn when part of its working time is shared with the user: in the shared part
 * only until the window is used up to the limit, afterwards again as far as the window goes.
 */
function burnWithSharedTime(params: {
  start: number;
  end: number;
  intervals: Interval[];
  shared: SharedTime;
  usedShare: number;
  /** Already planned for the waves before this one; null when only the capacity matters */
  plannedPct: number | null;
  pctPerWindow: number;
  pctPerWorkHour: number;
}): { canBurn: number; startAt: number; pieces: Array<{ start: number; burn: number }> } {
  const { start, end, intervals, shared, pctPerWindow, pctPerWorkHour } = params;
  // Cut the working time where shared and own hours meet
  const edges = new Set<number>([start, end]);
  for (const { start: from, end: to } of [...intervals, ...shared.own]) for (const t of [from, to]) if (t > start && t < end) edges.add(t);
  const cuts = [...edges].sort((a, b) => a - b);

  let used = params.usedShare * pctPerWindow;
  const usedBefore = used;
  const pieces: Array<{ start: number; burn: number }> = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const from = cuts[i]!;
    const to = cuts[i + 1]!;
    if (workTimeBetween(intervals, from, to) === 0) continue;
    const own = workTimeBetween(shared.own, from, to) > 0;
    const room = own || params.plannedPct === null ? Number.POSITIVE_INFINITY : shared.cycleRoomPct - params.plannedPct - (used - usedBefore);
    const limit = own ? pctPerWindow : pctPerWindow * shared.limitShare;
    const burn = Math.min((pctPerWorkHour * (to - from)) / HOUR_MS, Math.max(0, limit - used), Math.max(0, room));
    if (burn < 0.05) continue;
    used += burn;
    pieces.push({ start: from, burn });
  }
  return { canBurn: pieces.reduce((sum, piece) => sum + piece.burn, 0), startAt: pieces[0]?.start ?? start, pieces };
}

interface WaveSimulation {
  waves: WaveTimelineEntry[];
  /** What the waves planned can burn at most, whatever is left of the quota */
  capacityPct: number;
  plannedPct: number;
}

function describeWave(waveIndex: number, startMs: number, endMs: number, busyMs: number, burnPct: number): WaveTimelineEntry {
  const plannedStartAt = new Date(startMs);
  const endAt = new Date(endMs);
  const estimatedBurnPct = Number(burnPct.toFixed(1));
  return {
    waveIndex,
    plannedStartAt,
    endAt,
    workHours: Number((busyMs / HOUR_MS).toFixed(1)),
    estimatedBurnPct,
    description: `Wave ${waveIndex}: ${formatWhen(plannedStartAt)} → ${formatWhen(endAt)} (burn ~${estimatedBurnPct}%)`
  };
}

/**
 * The waves that run from `from` on: each one starts at the first working moment after the previous
 * rolling window has reset, works during the working hours inside its own window and burns what that
 * work allows (`pctPerWorkHour`), never more than the window holds (`pctPerWindow`). A window that
 * is already in progress at `from` only has what is left of it.
 */
function simulateWaves(params: {
  from: number;
  hardStop: number;
  intervals: Interval[];
  windowMs: number;
  pctPerWindow: number;
  pctPerWorkHour: number;
  windowInProgress: { endsAt: number; usedShare: number } | null;
  /** Share of a window from which no new work starts */
  stopShare?: number;
  shared?: SharedTime | null;
  /** Stop planning once this much is planned */
  burnLimit: number;
}): WaveSimulation {
  const { hardStop, intervals, windowMs, pctPerWindow, pctPerWorkHour, windowInProgress, burnLimit } = params;
  const waves: WaveTimelineEntry[] = [];
  let capacityPct = 0;
  let plannedPct = 0;
  let start = nextWorkStart(intervals, params.from);

  while (start !== null && start < hardStop && plannedPct < burnLimit - 0.05 && waves.length < 200) {
    // The reading belongs to a window that has started by then (it cannot last longer than a window)
    const inProgress =
      waves.length === 0 && windowInProgress !== null && start < windowInProgress.endsAt && start >= windowInProgress.endsAt - windowMs;
    const windowEnd = inProgress ? windowInProgress.endsAt : start + windowMs;
    const spent = inProgress && windowInProgress.usedShare >= (params.stopShare ?? 1);
    const share = inProgress && !spent ? Math.max(0, 1 - windowInProgress.usedShare) : spent ? 0 : 1;
    const until = Math.min(windowEnd, hardStop);
    const workMs = workTimeBetween(intervals, start, until);
    const sharedBurn =
      params.shared && workTimeBetween(params.shared.own, start, until) < workMs
        ? burnWithSharedTime({
            start,
            end: until,
            intervals,
            shared: params.shared,
            usedShare: 1 - share,
            plannedPct: Number.isFinite(burnLimit) ? plannedPct : null,
            pctPerWindow,
            pctPerWorkHour
          })
        : null;
    if (sharedBurn && !inProgress && sharedBurn.canBurn >= 0.05 && sharedBurn.startAt > start) {
      // Nothing to do yet: the clock of a new window only starts with the first work in it
      start = sharedBurn.startAt;
      continue;
    }
    const canBurn = sharedBurn ? sharedBurn.canBurn : Math.min(pctPerWindow * share, (pctPerWorkHour * workMs) / HOUR_MS);

    if (sharedBurn && canBurn >= 0.05) {
      const burn = Math.min(canBurn, burnLimit - plannedPct);
      let left = burn;
      let endAt = sharedBurn.startAt;
      for (const piece of sharedBurn.pieces) {
        if (left <= 0) break;
        const part = Math.min(left, piece.burn);
        endAt = piece.start + (part / pctPerWorkHour) * HOUR_MS;
        left -= part;
      }
      waves.push(describeWave(waves.length + 1, sharedBurn.startAt, endAt, (burn / pctPerWorkHour) * HOUR_MS, burn));
      capacityPct += canBurn;
      plannedPct += burn;
    } else if (canBurn >= 0.05) {
      const burn = Math.min(canBurn, burnLimit - plannedPct);
      // A wave that only has to burn part of what it could ends earlier
      const busyMs = canBurn > 0 ? workMs * (burn / canBurn) : 0;
      const endAt = addWorkTime(intervals, start, busyMs) ?? Math.min(windowEnd, hardStop);
      waves.push(describeWave(waves.length + 1, start, endAt, busyMs, burn));
      capacityPct += canBurn;
      plannedPct += burn;
    }
    start = nextWorkStart(intervals, windowEnd + WINDOW_RESET_GRACE_MS);
  }
  return { waves, capacityPct, plannedPct };
}

/**
 * The latest moment from which the waves can still burn `targetPct` before the hard stop, or null
 * when even starting at `earliest` they cannot. A first guess from the working time needed, then
 * moved earlier while rolling windows cut by the hours left to the user make it fall short.
 */
function latestPlannedStart(params: {
  earliest: number;
  targetPct: number;
  simulate: (from: number) => WaveSimulation;
  intervals: Interval[];
  hardStop: number;
  pctPerWorkHour: number;
  bufferMs: number;
}): number | null {
  const { earliest, targetPct, simulate, intervals, hardStop } = params;
  const leadMs = (targetPct / params.pctPerWorkHour) * HOUR_MS + params.bufferMs;
  let start = latestStartWithWork(intervals, hardStop, leadMs);
  if (start === null || start <= earliest) return simulate(earliest).capacityPct >= targetPct ? earliest : null;
  for (let guard = 0; guard < 2000; guard++) {
    if (simulate(start).capacityPct >= targetPct) return start;
    const previous = previousWorkMoment(intervals, start, 15 * MINUTE_MS);
    if (previous === null || previous <= earliest) break;
    start = previous;
  }
  return simulate(earliest).capacityPct >= targetPct ? earliest : null;
}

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
  const marginWindows = input.config.marginWindows ?? 1;
  const bufferMs = bufferMins * 60_000;
  // Closer than this to the hard stop no task can be started: a wave would only be cut off
  const reserveMs = (input.config.minTaskReserveMinutes ?? 6) * 60_000;

  // 1. Unknown topology check (Level 5 fail-closed)
  if (topology.type === "UNKNOWN") {
    return failClosed(now, "Fail-closed: quota topology unknown or reset timestamp unavailable");
  }

  // 2. MULTI_BUCKET_CASCADE: every model pool is its own quota to burn, best model first
  if (topology.type === "MULTI_BUCKET_CASCADE") {
    const pools = cascadePools(topology);
    const open = pools.filter((pool) => pool.primary && pool.primary.usedPct < targetBurn - 2);

    const burned = (summary: string): WavePlan => {
      const resetAt = pools.find((pool) => pool.primary?.resetAt && !open.includes(pool))?.primary?.resetAt ?? topology.primaryBucket?.resetAt;
      const hardStop = resetAt ? new Date(Date.parse(resetAt) - hardStopMins * 60_000) : now;
      return {
        action: "QUOTA_ALREADY_BURNED",
        wavesNeeded: 0,
        remainingPct: 0,
        plannedStartAt: hardStop,
        hardStopAt: hardStop,
        nextWakeAt: null,
        waveIndex: 0,
        timeline: [],
        summary,
        selectedModel: null
      };
    };
    if (open.length === 0) return burned("All model cascade buckets have reached target burn limit.");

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
        // Each model pool has its own quota: its own measured rates when there are any
        calibration: calibration.pools?.[pool.model ?? ""] ?? calibration,
        config: input.config,
        now
      })
    }));

    const usable = plans.filter((p) => p.plan.action !== "FAIL_CLOSED_UNKNOWN_RESET");
    if (usable.length === 0 && open.length < pools.length && plans.every((p) => p.plan.untouched)) {
      const idle = open.map((pool) => pool.primary?.group ?? pool.model).join(", ");
      return burned(`The quota in use is spent. Not used yet in this cycle, so left alone: ${idle}.`);
    }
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
    if (isUntouched(primary)) {
      return failClosed(now, "This quota has not been used since its last reset: its next reset is set by the first use, and the plan starts from there", true);
    }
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

    // Hard stop check (including the last minutes before it, too short for a task)
    if (now.getTime() >= hardStopAt.getTime() - reserveMs) {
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

    const pctPerWindow = Math.max(1, calibration.primaryPctPerSubWindow);
    const wSubHours = sub.durationHours;
    const windowMs = wSubHours * HOUR_MS;
    // Never faster than the windows allow; an agent measured slower needs more hours of work
    const capPerHour = pctPerWindow / wSubHours;
    const pctPerWorkHour = Math.max(0.1, Math.min(capPerHour, calibration.primaryPctPerHour ?? capPerHour));
    const intervals = workIntervalsFor(input.config, now, hardStopAt, primaryResetAt, true);
    const sharedHours = input.config.workHours?.shared;
    const shared: SharedTime | null = sharedHours
      ? {
          own: workIntervalsFor(input.config, now, hardStopAt, primaryResetAt),
          limitShare: sharedHours.window_pct / 100,
          cycleRoomPct: sharedCycleLimit(targetBurn, sharedHours.window_pct, pctPerWindow) - primary.usedPct
        }
      : null;

    // A reading whose window reset has already passed is stale: that window is fresh again.
    const subStale = sub.resetAt !== null && Date.parse(sub.resetAt) <= now.getTime();
    const subUsedPct = subStale ? 0 : sub.usedPct;
    const subReset = sub.resetAt !== null && !subStale ? new Date(sub.resetAt) : null;
    const simulate = (from: number, burnLimit = Number.POSITIVE_INFINITY): WaveSimulation =>
      simulateWaves({
        from,
        hardStop: hardStopAt.getTime(),
        intervals,
        windowMs,
        pctPerWindow,
        pctPerWorkHour,
        windowInProgress: subReset ? { endsAt: subReset.getTime(), usedShare: subUsedPct / 100 } : null,
        stopShare: subStopPct / 100,
        shared,
        burnLimit
      });

    // As late as possible, so the quota stays available to the user, but with margin windows to spare
    const plannedStart =
      latestPlannedStart({
        earliest: now.getTime(),
        targetPct: remainingPct + marginWindows * pctPerWindow,
        simulate,
        intervals,
        hardStop: hardStopAt.getTime(),
        pctPerWorkHour,
        bufferMs
      }) ?? now.getTime();
    const plannedStartAt = new Date(plannedStart);
    const marginNote = marginWindows > 0 ? `, ${marginWindows} window${marginWindows === 1 ? "" : "s"} of margin` : "";

    // Not yet time: the waves that will use the whole quota
    if (now.getTime() < plannedStart) {
      const { waves } = simulate(plannedStart, remainingPct);
      return {
        action: "WAIT_UNTIL_START",
        wavesNeeded: waves.length,
        remainingPct,
        plannedStartAt,
        hardStopAt,
        nextWakeAt: plannedStartAt,
        waveIndex: 1,
        timeline: waves,
        summary: `Waiting for wave start at ${formatWhen(plannedStartAt)} (${waves.length} waves planned${marginNote}).`,
        expectedUnusedPct: 0,
        pctPerWorkHour: Number(pctPerWorkHour.toFixed(2))
      };
    }

    // Time to work: what can still be done before the reset
    const { waves: timeline, plannedPct } = simulate(now.getTime(), remainingPct);
    if (timeline[0] && timeline[0].plannedStartAt.getTime() <= now.getTime()) timeline[0].due = true;
    const wavesNeeded = timeline.length;
    const expectedUnusedPct = Math.max(0, Number((remainingPct - plannedPct).toFixed(1)));
    const outlook =
      expectedUnusedPct >= 1
        ? `Behind schedule: the ${wavesNeeded} wave${wavesNeeded === 1 ? "" : "s"} that still fit before the reset use about ${plannedPct.toFixed(1)}%, about ${expectedUnusedPct}% will expire unused.`
        : `${wavesNeeded} wave${wavesNeeded === 1 ? "" : "s"} to use the ${remainingPct.toFixed(1)}% that is left.`;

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
            expectedUnusedPct: Number(remainingPct.toFixed(1)),
            pctPerWorkHour: Number(pctPerWorkHour.toFixed(2))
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
          expectedUnusedPct,
          pctPerWorkHour: Number(pctPerWorkHour.toFixed(2))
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
          expectedUnusedPct,
          pctPerWorkHour: Number(pctPerWorkHour.toFixed(2))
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
      // Behind the margin but outside the working hours: the first wave waits for them
      summary:
        timeline[0] && !timeline[0].due
          ? `First wave at ${formatWhen(timeline[0].plannedStartAt)}, in the working hours. ${outlook}`
          : `Time to work. ${outlook}`,
      expectedUnusedPct,
      pctPerWorkHour: Number(pctPerWorkHour.toFixed(2))
    };
  }

  // 5. SINGLE_CYCLE_CAP (e.g. 24h daily, monthly credits, without sub-window)
  if (topology.type === "SINGLE_CYCLE_CAP") {
    const primary = topology.primaryBucket!;
    const primaryResetAt = new Date(primary.resetAt!);
    const hardStopAt = new Date(primaryResetAt.getTime() - hardStopMins * 60_000);
    const remainingPct = Math.max(0, targetBurn - primary.usedPct);

    if (now.getTime() >= hardStopAt.getTime() - reserveMs) {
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
    const intervals = workIntervalsFor(input.config, now, hardStopAt, primaryResetAt);
    // The margin is counted in windows of the configured length, as for windowed quotas
    const marginMs = marginWindows * (input.config.windowHours ?? 5) * HOUR_MS;
    const tNeedMs = (remainingPct / vPerHour) * HOUR_MS + marginMs + bufferMs;
    // The session has to be over at the hard stop, not at the reset
    const latest = latestStartWithWork(intervals, hardStopAt.getTime(), tNeedMs);
    const plannedStartAt = new Date(latest ?? now.getTime());

    const due = now.getTime() >= plannedStartAt.getTime();
    // Due outside the working hours, the session starts with the next of them
    const sessionStartMs = due ? (nextWorkStart(intervals, now.getTime()) ?? now.getTime()) : plannedStartAt.getTime();
    const sessionStart = new Date(sessionStartMs);
    // Started late, the session cannot burn more than the working time before the hard stop allows
    const availableMs = workTimeBetween(intervals, sessionStartMs, hardStopAt.getTime());
    const expectedBurnPct = Number(Math.min(remainingPct, (vPerHour * availableMs) / HOUR_MS).toFixed(1));
    const expectedUnusedPct = Math.max(0, Number((remainingPct - expectedBurnPct).toFixed(1)));
    const busyMs = Math.min(availableMs, (remainingPct / vPerHour) * HOUR_MS);
    const sessionEnd = new Date(addWorkTime(intervals, sessionStartMs, busyMs) ?? hardStopAt.getTime());
    const timeline: WaveTimelineEntry[] = [
      {
        waveIndex: 1,
        plannedStartAt: sessionStart,
        endAt: sessionEnd,
        workHours: Number((busyMs / HOUR_MS).toFixed(1)),
        estimatedBurnPct: expectedBurnPct,
        description: `Continuous session: ${formatWhen(sessionStart)} → ${formatWhen(sessionEnd)} (est. burn ~${expectedBurnPct}%)`,
        ...(sessionStartMs <= now.getTime() ? { due: true } : {})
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

    const intervals = workIntervalsFor(input.config, now, new Date(now.getTime() + 8 * 24 * HOUR_MS), null);
    const nextStart = nextWorkStart(intervals, now.getTime());

    if (nextStart !== null && nextStart <= now.getTime()) {
      return {
        action: "START_WAVE_NOW",
        wavesNeeded: 1,
        remainingPct,
        plannedStartAt: now,
        hardStopAt: rollingHardStop,
        nextWakeAt: null,
        waveIndex: 1,
        timeline: [],
        summary: `Working hours: executing a wave on the rolling quota.`
      };
    }

    const nextWorkAt = new Date(nextStart ?? now.getTime() + 24 * HOUR_MS);
    return {
      action: "WAIT_UNTIL_START",
      wavesNeeded: 1,
      remainingPct,
      plannedStartAt: nextWorkAt,
      hardStopAt: rollingHardStop,
      nextWakeAt: nextWorkAt,
      waveIndex: 1,
      timeline: [],
      summary: "Outside the working hours: standing by for the rolling quota."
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
      ...input.config,
      targetWeeklyBurnPct: targetBurn,
      windowHours,
      waveBufferMinutes: bufferMins,
      hardStopBeforeResetMinutes: hardStopMins
    },
    now
  });
}
