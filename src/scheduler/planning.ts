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
import { classifyTopology, restrictToModel, synthesizeFallbackBuckets, type QuotaTopology } from "./quota-topology.js";
import { computeExecutionPlan, type PlanCalibration, type WavePlan, type WavePlannerConfig } from "./wave-planner.js";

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
  /** Points of the primary quota the agent burns per hour of work, once measured */
  pctPerHour: number | null;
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
    workHours: globalConfig.schedule.work_hours,
    marginWindows: globalConfig.schedule.margin_windows,
    timezone: globalConfig.schedule.timezone
  };
}

/** The model a wave runs with: the one chosen by hand, otherwise the pool the plan picked. */
export function waveModel(globalConfig: WetGlobalConfig, plan: WavePlan): string | undefined {
  return globalConfig.model_override !== "auto" ? globalConfig.model_override : (plan.selectedModel ?? undefined);
}

/** When the current quota cycle began, as far as the provider's figures tell. */
export function cycleStartOf(assessment: Pick<ScheduleAssessment, "cycleBucket">): Date | null {
  const bucket = assessment.cycleBucket;
  return bucket?.resetAt ? new Date(Date.parse(bucket.resetAt) - bucket.durationHours * 3600_000) : null;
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

  const topology = restrictToModel(classifyTopology(buckets), globalConfig.model_override);
  const tier = globalConfig.subscription_tier !== "auto" ? globalConfig.subscription_tier : (usage.plan ?? "auto");
  const toPlan = (rate: ReturnType<CalibrationEngine["getRateForProvider"]>): PlanCalibration => ({
    primaryPctPerSubWindow: rate.rate,
    ...(rate.pctPerHour ? { primaryPctPerHour: rate.pctPerHour } : {})
  });
  const providerRate = engine.getRateForProvider(globalConfig.provider, tier);
  // A provider with one quota per model group has rates of its own for each group
  const poolRates = new Map<string, ReturnType<CalibrationEngine["getRateForProvider"]>>();
  if (topology.type === "MULTI_BUCKET_CASCADE") {
    for (const pool of topology.pools ?? []) {
      poolRates.set(pool.model ?? "", engine.getRateForProvider(globalConfig.provider, tier, pool.model));
    }
  }

  const plan = computeExecutionPlan({
    topology,
    calibration: {
      ...toPlan(providerRate),
      pools: Object.fromEntries([...poolRates].map(([key, rate]) => [key, toPlan(rate)]))
    },
    config: plannerConfigFrom(globalConfig),
    now
  });
  const calibration = (plan.selectedModel !== undefined ? poolRates.get(plan.selectedModel ?? "") : undefined) ?? providerRate;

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
    pctPerHour: calibration.pctPerHour ?? null,
    cycleBucket,
    cycleResetAt: cycleBucket?.resetAt ? new Date(cycleBucket.resetAt) : null,
    cycleUsedPct: cycleBucket ? cycleBucket.usedPct : null
  };
}

/** Sub-window usage that must accumulate between two probes before the ratio is trusted. */
const MIN_SUB_DELTA_PCT = 25;

/** The pools whose ratio can be measured, keyed as the planner looks their rates up. */
function calibrationPools(topology: QuotaTopology): Array<{ key: string; model: string | null; primary: QuotaBucket; sub: QuotaBucket }> {
  if (topology.type === "TWO_TIER_WINDOW" && topology.primaryBucket && topology.subWindowBucket) {
    return [{ key: "", model: null, primary: topology.primaryBucket, sub: topology.subWindowBucket }];
  }
  if (topology.type === "MULTI_BUCKET_CASCADE") {
    return (topology.pools ?? [])
      .filter((pool) => pool.primary && pool.subWindow)
      .map((pool) => ({ key: pool.model ?? "", model: pool.model, primary: pool.primary!, sub: pool.subWindow! }));
  }
  return [];
}

/**
 * Passive calibration. Two probes inside the same sub-window show how many primary points were
 * burned for how much of the window, whoever did the work (wet or the user): the ratio is exactly
 * the figure the planner needs. Each model pool is measured on its own. Returns the reference
 * samples to store for the next probe.
 */
export function updatePassiveCalibration(params: {
  provider: ProviderId;
  topology: QuotaTopology;
  refs: Record<string, CalibrationRef> | null | undefined;
  now: Date;
  engine: CalibrationEngine;
  emaAlpha?: number;
}): Record<string, CalibrationRef> {
  const { provider, topology, now, engine } = params;
  const next: Record<string, CalibrationRef> = {};

  for (const { key, model, primary, sub } of calibrationPools(topology)) {
    if (!primary.resetAt || !sub.resetAt) continue;
    const sample: CalibrationRef = {
      provider,
      model,
      at: now.toISOString(),
      subResetAt: sub.resetAt,
      subUsedPct: sub.usedPct,
      primaryResetAt: primary.resetAt,
      primaryUsedPct: primary.usedPct
    };
    const ref = params.refs?.[key];
    next[key] = sample;
    if (!ref || ref.provider !== provider || (ref.model ?? null) !== model) continue;

    const sameSubWindow = Math.abs(Date.parse(ref.subResetAt) - Date.parse(sub.resetAt)) < 5 * 60_000;
    const sameCycle = Math.abs(Date.parse(ref.primaryResetAt) - Date.parse(primary.resetAt)) < 60 * 60_000;
    if (!sameSubWindow || !sameCycle) continue;

    const subDelta = sub.usedPct - ref.subUsedPct;
    const primaryDelta = primary.usedPct - ref.primaryUsedPct;
    if (subDelta < 0 || primaryDelta < 0) continue;
    if (subDelta < MIN_SUB_DELTA_PCT) {
      // Too little yet: keep measuring from the older reading
      next[key] = ref;
      continue;
    }

    engine.recordObservedWave({
      provider,
      model,
      weeklyPctBefore: ref.primaryUsedPct,
      weeklyPctAfter: primary.usedPct,
      subWindowDeltaPct: subDelta,
      emaAlpha: params.emaAlpha
    });
  }
  return next;
}
