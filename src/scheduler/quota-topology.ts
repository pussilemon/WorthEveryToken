import {
  type QuotaBucket,
  type QuotaTopologyType,
  type WetGlobalConfig,
  type MachineState,
  QuotaBucketSchema,
  QuotaTopologyTypeSchema
} from "../config/schema.js";
import { getZonedDateParts, zonedWallTimeToUtc } from "../utils/time.js";

export { QuotaBucketSchema, QuotaTopologyTypeSchema };

/**
 * One independently spendable quota: a cycle cap (primary) with the rolling window that throttles
 * it (sub-window). Accounts with per-model limits have one pool per model, best model first.
 */
export interface QuotaPool {
  /** Model (or model family) this pool pays for; null for an account-wide pool */
  model: string | null;
  primary: QuotaBucket | null;
  subWindow: QuotaBucket | null;
}

export interface QuotaTopology {
  type: QuotaTopologyType;
  primaryBucket: QuotaBucket | null;
  subWindowBucket: QuotaBucket | null;
  modelBuckets: QuotaBucket[];
  buckets: QuotaBucket[];
  /** Spendable pools in order of preference (absent on hand-built topologies) */
  pools?: QuotaPool[];
}

// Known model quality ranking (higher = better). Unknown names rank in the middle.
const MODEL_QUALITY_ORDER: Record<string, number> = {
  "gemini-4-hydrogen-xhigh": 105,
  "claude-opus-4-6-thinking": 102,
  "claude-opus-4-6": 100,
  opus: 100,
  "claude-3-7-opus": 100,
  "claude-3-opus": 95,
  "gpt-5": 96,
  o3: 95,
  "o3-mini": 90,
  o1: 90,
  "gemini-2.5-pro": 90,
  "claude-sonnet-4-6": 85,
  "gemini-4-hydrogen-high": 82,
  sonnet: 80,
  "claude-3-5-sonnet": 80,
  "gpt-4o": 80,
  "gemini-3.8-flash-high": 70,
  "gemini-2.5-flash": 70,
  haiku: 60
};

function modelQuality(model: string | null): number {
  return model ? (MODEL_QUALITY_ORDER[model.toLowerCase()] ?? 50) : 50;
}

/** Of two limits that apply at the same time, the fuller one is the one that binds. */
function bindingBucket(a: QuotaBucket | null, b: QuotaBucket | null): QuotaBucket | null {
  if (!a) return b;
  if (!b) return a;
  return b.usedPct > a.usedPct ? b : a;
}

export function classifyTopology(buckets: QuotaBucket[]): QuotaTopology {
  if (!buckets || buckets.length === 0) {
    return {
      type: "UNKNOWN",
      primaryBucket: null,
      subWindowBucket: null,
      modelBuckets: [],
      buckets: [],
      pools: []
    };
  }

  const accountPrimary = buckets.find((b) => b.scope === "account" && b.role === "primary") ?? null;
  const accountSub = buckets.find((b) => b.scope === "account" && b.role === "sub_window") ?? null;

  // 1. MULTI_BUCKET_CASCADE: limits for two or more distinct models
  const modelBuckets = buckets.filter((b) => b.scope === "model" && b.model !== null);
  const distinctModels = new Set(modelBuckets.map((b) => b.model!.toLowerCase()));

  if (distinctModels.size >= 2) {
    // Sort model buckets by quality priority (highest to lowest)
    const sortedModelBuckets = [...modelBuckets].sort((a, b) => modelQuality(b.model) - modelQuality(a.model));

    const pools: QuotaPool[] = [];
    for (const bucket of sortedModelBuckets) {
      const key = bucket.model!.toLowerCase();
      if (pools.some((p) => p.model?.toLowerCase() === key)) continue;
      const own = sortedModelBuckets.filter((b) => b.model!.toLowerCase() === key);
      pools.push({
        model: bucket.model,
        // An account-wide limit caps every model: the fuller of the two is the real limit
        primary: bindingBucket(own.find((b) => b.role === "primary") ?? null, accountPrimary),
        subWindow: bindingBucket(own.find((b) => b.role === "sub_window") ?? null, accountSub)
      });
    }

    const primary = sortedModelBuckets.find((b) => b.role === "primary") ?? sortedModelBuckets[0] ?? null;
    const firstPool = pools[0];

    return {
      type: "MULTI_BUCKET_CASCADE",
      primaryBucket: primary,
      subWindowBucket: firstPool?.subWindow ?? sortedModelBuckets.find((b) => b.role === "sub_window") ?? null,
      modelBuckets: sortedModelBuckets,
      buckets,
      pools
    };
  }

  // 2. Check for TWO_TIER_WINDOW: at least one primary and one sub_window
  const primaryBucket = buckets.find((b) => b.role === "primary") ?? null;
  const subWindowBucket = buckets.find((b) => b.role === "sub_window") ?? null;
  const singlePool = (primary: QuotaBucket | null, sub: QuotaBucket | null): QuotaPool[] => [
    { model: modelBuckets[0]?.model ?? null, primary, subWindow: sub }
  ];

  if (primaryBucket && subWindowBucket) {
    return {
      type: "TWO_TIER_WINDOW",
      primaryBucket,
      subWindowBucket,
      modelBuckets,
      buckets,
      pools: singlePool(primaryBucket, subWindowBucket)
    };
  }

  // 3. Single bucket checks
  if (buckets.length === 1) {
    const single = buckets[0]!;
    if (single.durationHours >= 24) {
      return {
        type: "SINGLE_CYCLE_CAP",
        primaryBucket: single,
        subWindowBucket: null,
        modelBuckets,
        buckets,
        pools: singlePool(single, null)
      };
    } else {
      return {
        type: "ROLLING_ONLY",
        primaryBucket: null,
        subWindowBucket: single,
        modelBuckets,
        buckets,
        pools: singlePool(null, single)
      };
    }
  }

  // 4. Fallback for multiple buckets with only primary (e.g. daily + weekly without sub-window)
  if (primaryBucket && !subWindowBucket) {
    return {
      type: "SINGLE_CYCLE_CAP",
      primaryBucket,
      subWindowBucket: null,
      modelBuckets,
      buckets,
      pools: singlePool(primaryBucket, null)
    };
  }

  // 5. Fallback for multiple buckets with only sub_window
  if (!primaryBucket && subWindowBucket) {
    return {
      type: "ROLLING_ONLY",
      primaryBucket: null,
      subWindowBucket,
      modelBuckets,
      buckets,
      pools: singlePool(null, subWindowBucket)
    };
  }

  return {
    type: "UNKNOWN",
    primaryBucket: null,
    subWindowBucket: null,
    modelBuckets,
    buckets,
    pools: []
  };
}

/**
 * The pool a model draws from: the pool of that name, or the one whose family (or group label, as in
 * "Claude and GPT models") the model's name contains. Null when it cannot be told.
 */
export function poolForModel(topology: QuotaTopology, model: string | null | undefined): QuotaPool | null {
  if (!model || model === "auto") return null;
  const name = model.toLowerCase();
  const pools = (topology.pools ?? []).filter((pool) => pool.model);
  const exact = pools.find((pool) => pool.model!.toLowerCase() === name);
  if (exact) return exact;
  const familyLength = (pool: QuotaPool): number => {
    const label = (pool.primary?.group ?? pool.subWindow?.group ?? "").toLowerCase().split(/[^a-z0-9.]+/);
    const families = [pool.model!.toLowerCase(), ...label.filter((word) => word.length >= 3 && !["and", "model", "models"].includes(word))];
    return Math.max(0, ...families.filter((family) => name.includes(family)).map((family) => family.length));
  };
  const [best] = pools.map((pool) => ({ pool, length: familyLength(pool) })).sort((a, b) => b.length - a.length);
  return best && best.length > 0 ? best.pool : null;
}

/** With a model chosen by hand only the pool that pays for it counts: the others are left to the user. */
export function restrictToModel(topology: QuotaTopology, model: string | null | undefined): QuotaTopology {
  if (topology.type !== "MULTI_BUCKET_CASCADE") return topology;
  const pool = poolForModel(topology, model);
  return pool ? { ...topology, pools: [pool], primaryBucket: pool.primary, subWindowBucket: pool.subWindow } : topology;
}

export function getPrimaryRemainingPct(topology: QuotaTopology, targetBurn = 99): number {
  if (topology.primaryBucket) {
    return Math.max(0, targetBurn - topology.primaryBucket.usedPct);
  }
  if (topology.subWindowBucket) {
    return Math.max(0, targetBurn - topology.subWindowBucket.usedPct);
  }
  return 0;
}

export function calculateNextFallbackReset(
  now: Date,
  targetDay: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun" = "mon",
  timeStr = "08:00",
  timezone = "local"
): Date {
  const [hStr, mStr] = timeStr.split(":");
  const hour = parseInt(hStr ?? "8", 10);
  const min = parseInt(mStr ?? "0", 10);
  const daysMap: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  const dayIndex = daysMap[targetDay] ?? 1;

  const nowParts = getZonedDateParts(now, timezone);
  let addDays = (dayIndex - nowParts.dayOfWeek + 7) % 7;
  let candidate = zonedWallTimeToUtc(
    nowParts.year,
    nowParts.month,
    nowParts.day + addDays,
    hour,
    min,
    timezone
  );
  if (addDays === 0 && candidate.getTime() <= now.getTime()) {
    addDays = 7;
    candidate = zonedWallTimeToUtc(
      nowParts.year,
      nowParts.month,
      nowParts.day + addDays,
      hour,
      min,
      timezone
    );
  }
  return candidate;
}

export function synthesizeFallbackBuckets(
  config: WetGlobalConfig,
  now: Date,
  state?: MachineState | null
): QuotaBucket[] {
  // Fail-closed rule: an unconfirmed schedule is a guess, and wet never burns tokens on a guess.
  // (`auto_detect_reset: false` is the legacy way of saying "use my manual schedule".)
  if (config.schedule.auto_detect_reset && !config.schedule.fallback_schedule_confirmed) {
    return [];
  }

  // User confirmed fallback schedule:
  const fallbackResetAt = calculateNextFallbackReset(
    now,
    config.schedule.fallback_weekly_reset_day,
    config.schedule.fallback_weekly_reset_time,
    config.schedule.timezone
  );

  const estimatedUsedPct =
    state?.activeProject?.cyclePeakUsedPct ??
    state?.activeProject?.lastWaveWeeklyPctBefore ??
    0;

  const buckets: QuotaBucket[] = [
    {
      id: "fallback_weekly",
      role: "primary",
      scope: "account",
      model: null,
      windowType: "fixed",
      durationHours: 168,
      usedPct: estimatedUsedPct,
      resetAt: fallbackResetAt.toISOString(),
      confidence: "medium"
    }
  ];

  if (config.schedule.window_hours > 0) {
    buckets.push({
      id: "fallback_sub_window",
      role: "sub_window",
      scope: "account",
      model: null,
      windowType: "rolling",
      durationHours: config.schedule.window_hours,
      usedPct: 0,
      resetAt: null,
      confidence: "medium"
    });
  }

  return buckets;
}

