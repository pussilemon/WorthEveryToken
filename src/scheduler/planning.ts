import type { UsageSnapshot } from "../adapters/agent-adapter.js";
import type {
  CalibrationRef,
  LastKnownUsage,
  MachineState,
  ProviderId,
  QuotaBucket,
  WetGlobalConfig
} from "../config/schema.js";
import { buildSnapshot } from "../adapters/usage-parsers.js";
import { CalibrationEngine } from "./calibration-engine.js";
import { classifyTopology, synthesizeFallbackBuckets, type QuotaTopology } from "./quota-topology.js";
import { computeExecutionPlan, type WavePlan, type WavePlannerConfig } from "./wave-planner.js";

/** Where the quota figures used for planning come from. */
export type BucketsOrigin = "live" | "last_known" | "manual_schedule" | "none";

export interface ScheduleAssessment {
  usage: UsageSnapshot;
  buckets: QuotaBucket[];
  bucketsOrigin: BucketsOrigin;
  topology: QuotaTopology;
  plan: WavePlan;
  /** Points of the primary quota that one full sub-window burns */
  rate: number;
  rateSource: "observed" | "preset";
  rateSamples: number;
  /** The primary bucket whose reset ends the current cycle (the earliest one) */
  cycleBucket: QuotaBucket | null;
  cycleResetAt: Date | null;
  cycleUsedPct: number | null;
}

const LAST_KNOWN_MAX_AGE_MS = 24 * 3600_000;

export function plannerConfigFrom(globalConfig: WetGlobalConfig): Partial<WavePlannerConfig> {
  return {
    targetWeeklyBurnPct: globalConfig.schedule.target_weekly_burn_pct,
    windowHours: globalConfig.schedule.window_hours,
    waveBufferMinutes: globalConfig.schedule.wave_buffer_minutes,
    hardStopBeforeResetMinutes: globalConfig.schedule.hard_stop_before_reset_minutes,
    minTaskReserveMinutes: globalConfig.schedule.min_task_reserve_minutes,
    subWindowStopPct: globalConfig.schedule.sub_window_stop_pct,
    quietHours: globalConfig.schedule.quiet_hours,
    timezone: globalConfig.schedule.timezone
  };
}

export function toLastKnownUsage(usage: UsageSnapshot): LastKnownUsage {
  return {
    provider: usage.provider,
    probedAt: usage.probedAt.toISOString(),
    source: usage.source,
    buckets: usage.buckets,
    weeklyUsedPct: usage.weeklyUsedPct,
    weeklyResetAt: usage.weeklyResetAt ? usage.weeklyResetAt.toISOString() : null,
    window5hUsedPct: usage.window5hUsedPct,
    window5hResetAt: usage.window5hResetAt ? usage.window5hResetAt.toISOString() : null,
    detectedModel: usage.detectedModel ?? null,
    plan: usage.plan ?? null,
    note: usage.note ?? null
  };
}

export function fromLastKnownUsage(last: LastKnownUsage): UsageSnapshot {
  return {
    ...buildSnapshot(last.provider, last.source, last.buckets ?? [], {
      probedAt: new Date(last.probedAt),
      detectedModel: last.detectedModel ?? null,
      plan: last.plan ?? null,
      note: last.note ?? undefined
    }),
    weeklyUsedPct: last.weeklyUsedPct ?? null,
    weeklyResetAt: last.weeklyResetAt ? new Date(last.weeklyResetAt) : null,
    window5hUsedPct: last.window5hUsedPct ?? null,
    window5hResetAt: last.window5hResetAt ? new Date(last.window5hResetAt) : null
  };
}

/** The primary bucket that resets first: its reset is the end of the current cycle. */
export function findCycleBucket(topology: QuotaTopology): QuotaBucket | null {
  const candidates: QuotaBucket[] = [];
  for (const pool of topology.pools ?? []) {
    if (pool.primary) candidates.push(pool.primary);
  }
  if (topology.primaryBucket) candidates.push(topology.primaryBucket);
  const withReset = candidates.filter((b) => b.resetAt !== null);
  if (withReset.length === 0) return candidates[0] ?? null;
  return withReset.sort((a, b) => Date.parse(a.resetAt!) - Date.parse(b.resetAt!))[0]!;
}

/**
 * Reset timestamps are absolute, so the figures of an earlier probe remain a sound basis for
 * planning when the provider cannot be reached for a while.
 */
function recentKnownBuckets(provider: ProviderId, state: MachineState | null | undefined, now: Date): QuotaBucket[] {
  const last = state?.lastKnownUsage;
  if (!last || last.provider !== provider || !last.buckets || last.buckets.length === 0) return [];
  if (last.source === "fallback_manual" || last.source === "benchmark_preset") return [];
  if (now.getTime() - Date.parse(last.probedAt) > LAST_KNOWN_MAX_AGE_MS) return [];

  const buckets = last.buckets.map((b): QuotaBucket => {
    const expired = b.resetAt !== null && Date.parse(b.resetAt) <= now.getTime();
    // A window that has reset since the probe starts again from zero
    return expired && b.role === "sub_window"
      ? { ...b, usedPct: 0, resetAt: null, confidence: "medium" }
      : { ...b, confidence: b.confidence === "low" ? "low" : "medium" };
  });
  const cycle = findCycleBucket(classifyTopology(buckets));
  if (!cycle?.resetAt || Date.parse(cycle.resetAt) <= now.getTime()) return [];
  return buckets;
}

export function assessSchedule(params: {
  globalConfig: WetGlobalConfig;
  machineState?: MachineState | null;
  usage: UsageSnapshot;
  now?: Date;
  calibration?: CalibrationEngine;
}): ScheduleAssessment {
  const { globalConfig, usage } = params;
  const now = params.now ?? new Date();
  const engine = params.calibration ?? new CalibrationEngine();

  let buckets = usage.buckets;
  let bucketsOrigin: BucketsOrigin = buckets.length > 0 ? "live" : "none";
  if (buckets.length === 0) {
    buckets = recentKnownBuckets(globalConfig.provider, params.machineState, now);
    if (buckets.length > 0) bucketsOrigin = "last_known";
  }
  if (buckets.length === 0) {
    buckets = synthesizeFallbackBuckets(globalConfig, now, params.machineState);
    if (buckets.length > 0) bucketsOrigin = "manual_schedule";
  }

  const topology = classifyTopology(buckets);
  const tier = globalConfig.subscription_tier !== "auto" ? globalConfig.subscription_tier : (usage.plan ?? "auto");
  const calibration = engine.getRateForProvider(globalConfig.provider, tier);

  const plan = computeExecutionPlan({
    topology,
    calibration: {
      primaryPctPerSubWindow: calibration.rate,
      ...(calibration.pctPerHour ? { primaryPctPerHour: calibration.pctPerHour } : {})
    },
    config: plannerConfigFrom(globalConfig),
    now
  });

  const cycleBucket = findCycleBucket(topology);
  return {
    usage,
    buckets,
    bucketsOrigin,
    topology,
    plan,
    rate: calibration.rate,
    rateSource: calibration.source,
    rateSamples: calibration.samples,
    cycleBucket,
    cycleResetAt: cycleBucket?.resetAt ? new Date(cycleBucket.resetAt) : null,
    cycleUsedPct: cycleBucket ? cycleBucket.usedPct : null
  };
}

/** Sub-window usage that must accumulate between two probes before the ratio is trusted. */
const MIN_SUB_DELTA_PCT = 25;

/**
 * Passive calibration. Two probes inside the same sub-window show how many primary points were
 * burned for how much of the window, whoever did the work (wet or the user): the ratio is exactly
 * the figure the planner needs. Returns the reference sample to store for the next probe.
 */
export function updatePassiveCalibration(params: {
  provider: ProviderId;
  topology: QuotaTopology;
  ref: CalibrationRef | null | undefined;
  now: Date;
  engine: CalibrationEngine;
  emaAlpha?: number;
}): CalibrationRef | null {
  const { provider, topology, ref, now, engine } = params;
  const primary = topology.primaryBucket;
  const sub = topology.subWindowBucket;
  if (topology.type !== "TWO_TIER_WINDOW" || !primary?.resetAt || !sub?.resetAt) return null;

  const sample: CalibrationRef = {
    provider,
    at: now.toISOString(),
    subResetAt: sub.resetAt,
    subUsedPct: sub.usedPct,
    primaryResetAt: primary.resetAt,
    primaryUsedPct: primary.usedPct
  };
  if (!ref || ref.provider !== provider) return sample;

  const sameSubWindow = Math.abs(Date.parse(ref.subResetAt) - Date.parse(sub.resetAt)) < 5 * 60_000;
  const sameCycle = Math.abs(Date.parse(ref.primaryResetAt) - Date.parse(primary.resetAt)) < 60 * 60_000;
  if (!sameSubWindow || !sameCycle) return sample;

  const subDelta = sub.usedPct - ref.subUsedPct;
  const primaryDelta = primary.usedPct - ref.primaryUsedPct;
  if (subDelta < 0 || primaryDelta < 0) return sample;
  if (subDelta < MIN_SUB_DELTA_PCT) return ref;

  engine.recordObservedWave({
    provider,
    weeklyPctBefore: ref.primaryUsedPct,
    weeklyPctAfter: primary.usedPct,
    subWindowDeltaPct: subDelta,
    emaAlpha: params.emaAlpha
  });
  return sample;
}
