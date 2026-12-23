import { describe, it, expect } from "vitest";
import {
  classifyTopology,
  getPrimaryRemainingPct,
  synthesizeFallbackBuckets,
  calculateNextFallbackReset,
  poolForModel,
  restrictToModel
} from "../src/scheduler/quota-topology.js";
import { computeExecutionPlan } from "../src/scheduler/wave-planner.js";
import { GlobalConfigSchema, WorkHoursSchema, type QuotaBucket } from "../src/config/schema.js";
import { agyBuckets, bucket } from "./helpers.js";

describe("QuotaTopology Engine", () => {
  describe("classifyTopology", () => {
    it("should classify TWO_TIER_WINDOW with sub-windows of 3h, 5h, and 6h", () => {
      const subWindows = [3, 5, 6];
      for (const hours of subWindows) {
        const buckets: QuotaBucket[] = [
          {
            id: `sub_${hours}h`,
            role: "sub_window",
            scope: "account",
            model: null,
            windowType: "rolling",
            durationHours: hours,
            usedPct: 40,
            resetAt: new Date(Date.now() + hours * 3600_000).toISOString(),
            confidence: "high"
          },
          {
            id: "weekly_7d",
            role: "primary",
            scope: "account",
            model: null,
            windowType: "fixed",
            durationHours: 168,
            usedPct: 25,
            resetAt: new Date(Date.now() + 72 * 3600_000).toISOString(),
            confidence: "high"
          }
        ];

        const topology = classifyTopology(buckets);
        expect(topology.type).toBe("TWO_TIER_WINDOW");
        expect(topology.subWindowBucket?.durationHours).toBe(hours);
        expect(topology.primaryBucket?.durationHours).toBe(168);
      }
    });

    it("should classify SINGLE_CYCLE_CAP with 24h daily and 720h monthly caps", () => {
      // 24h Daily cap
      const dailyBuckets: QuotaBucket[] = [
        {
          id: "daily_24h",
          role: "primary",
          scope: "account",
          model: null,
          windowType: "fixed",
          durationHours: 24,
          usedPct: 15,
          resetAt: new Date(Date.now() + 12 * 3600_000).toISOString(),
          confidence: "high"
        }
      ];
      const dailyTopo = classifyTopology(dailyBuckets);
      expect(dailyTopo.type).toBe("SINGLE_CYCLE_CAP");
      expect(dailyTopo.primaryBucket?.durationHours).toBe(24);
      expect(dailyTopo.subWindowBucket).toBeNull();

      // 720h Monthly cap
      const monthlyBuckets: QuotaBucket[] = [
        {
          id: "monthly_720h",
          role: "primary",
          scope: "account",
          model: null,
          windowType: "fixed",
          durationHours: 720,
          usedPct: 50,
          resetAt: new Date(Date.now() + 300 * 3600_000).toISOString(),
          confidence: "high"
        }
      ];
      const monthlyTopo = classifyTopology(monthlyBuckets);
      expect(monthlyTopo.type).toBe("SINGLE_CYCLE_CAP");
      expect(monthlyTopo.primaryBucket?.durationHours).toBe(720);
    });

    it("should classify ROLLING_ONLY with 5h rolling window without primary", () => {
      const rollingBuckets: QuotaBucket[] = [
        {
          id: "rolling_5h",
          role: "sub_window",
          scope: "account",
          model: null,
          windowType: "rolling",
          durationHours: 5,
          usedPct: 60,
          resetAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
          confidence: "medium"
        }
      ];

      const topo = classifyTopology(rollingBuckets);
      expect(topo.type).toBe("ROLLING_ONLY");
      expect(topo.subWindowBucket?.durationHours).toBe(5);
      expect(topo.primaryBucket).toBeNull();
    });

    it("should classify MULTI_BUCKET_CASCADE with distinct model buckets and sort by quality", () => {
      const cascadeBuckets: QuotaBucket[] = [
        {
          id: "sonnet_bucket",
          role: "primary",
          scope: "model",
          model: "claude-3-5-sonnet",
          windowType: "fixed",
          durationHours: 168,
          usedPct: 10,
          resetAt: new Date(Date.now() + 48 * 3600_000).toISOString(),
          confidence: "high"
        },
        {
          id: "opus_bucket",
          role: "primary",
          scope: "model",
          model: "claude-3-7-opus",
          windowType: "fixed",
          durationHours: 168,
          usedPct: 95,
          resetAt: new Date(Date.now() + 48 * 3600_000).toISOString(),
          confidence: "high"
        }
      ];

      const topo = classifyTopology(cascadeBuckets);
      expect(topo.type).toBe("MULTI_BUCKET_CASCADE");
      expect(topo.modelBuckets.length).toBe(2);
      // Opus (quality 100) should be ranked higher than Sonnet (quality 80)
      expect(topo.modelBuckets[0]?.model).toBe("claude-3-7-opus");
      expect(topo.modelBuckets[1]?.model).toBe("claude-3-5-sonnet");
    });

    it("should classify empty or invalid buckets as UNKNOWN", () => {
      expect(classifyTopology([]).type).toBe("UNKNOWN");
    });

    it("should calculate primary remaining percentage correctly", () => {
      const topo = classifyTopology([
        {
          id: "p1",
          role: "primary",
          scope: "account",
          model: null,
          windowType: "fixed",
          durationHours: 168,
          usedPct: 45,
          resetAt: null,
          confidence: "high"
        }
      ]);
      expect(getPrimaryRemainingPct(topo, 99)).toBe(54);
    });
  });

  describe("computeExecutionPlan with All Topologies", () => {
    it("should compute execution plan for TWO_TIER_WINDOW", () => {
      const now = new Date("2026-11-20T10:00:00Z");
      const weeklyReset = new Date("2026-11-23T10:00:00Z"); // 72h ahead

      const topology = classifyTopology([
        {
          id: "sub",
          role: "sub_window",
          scope: "account",
          model: null,
          windowType: "rolling",
          durationHours: 5,
          usedPct: 10,
          resetAt: new Date("2026-11-20T14:00:00Z").toISOString(),
          confidence: "high"
        },
        {
          id: "weekly",
          role: "primary",
          scope: "account",
          model: null,
          windowType: "fixed",
          durationHours: 168,
          usedPct: 30,
          resetAt: weeklyReset.toISOString(),
          confidence: "high"
        }
      ]);

      const plan = computeExecutionPlan({
        topology,
        calibration: { primaryPctPerSubWindow: 12 },
        config: {
          targetWeeklyBurnPct: 99,
          windowHours: 5,
          waveBufferMinutes: 15,
          hardStopBeforeResetMinutes: 20
        },
        now
      });

      expect(plan.wavesNeeded).toBe(6); // Math.ceil((99 - 30) / 12) = 6
      expect(plan.remainingPct).toBe(69);
      expect(plan.action).toBe("WAIT_UNTIL_START");
      expect(plan.plannedStartAt.getTime()).toBeLessThan(plan.hardStopAt.getTime());
      expect(plan.timeline.length).toBe(6);
    });

    it("should compute execution plan for SINGLE_CYCLE_CAP", () => {
      const now = new Date("2026-11-20T10:00:00Z");
      const dailyReset = new Date("2026-11-21T00:00:00Z"); // 14h ahead

      const topology = classifyTopology([
        {
          id: "daily",
          role: "primary",
          scope: "account",
          model: null,
          windowType: "fixed",
          durationHours: 24,
          usedPct: 40,
          resetAt: dailyReset.toISOString(),
          confidence: "high"
        }
      ]);

      const plan = computeExecutionPlan({
        topology,
        calibration: { primaryPctPerSubWindow: 10, primaryPctPerHour: 8 },
        config: {
          targetWeeklyBurnPct: 99,
          hardStopBeforeResetMinutes: 20
        },
        now
      });

      expect(plan.wavesNeeded).toBe(1);
      expect(plan.remainingPct).toBe(59);
      expect(plan.hardStopAt.getTime()).toBe(dailyReset.getTime() - 20 * 60_000);
    });

    it("should compute execution plan for ROLLING_ONLY inside the working hours", () => {
      const now = new Date("2026-11-20T03:00:00Z"); // 3 AM on a Friday (within working hours 01:00-07:00)
      const topology = classifyTopology([
        {
          id: "sub",
          role: "sub_window",
          scope: "account",
          model: null,
          windowType: "rolling",
          durationHours: 5,
          usedPct: 10,
          resetAt: new Date("2026-11-20T07:00:00Z").toISOString(),
          confidence: "high"
        }
      ]);

      const plan = computeExecutionPlan({
        topology,
        calibration: { primaryPctPerSubWindow: 20 },
        config: {
          targetWeeklyBurnPct: 99,
          timezone: "UTC",
          workHours: WorkHoursSchema.parse({ weekdays: ["01:00-07:00"] })
        },
        now
      });

      expect(plan.action).toBe("START_WAVE_NOW");
      expect(plan.remainingPct).toBe(89);
    });

    it("should auto-cascade from exhausted model #1 to model #2 with quota in MULTI_BUCKET_CASCADE", () => {
      const now = new Date("2026-11-20T10:00:00Z");
      const resetAt = new Date("2026-11-22T10:00:00Z").toISOString();

      const topology = classifyTopology([
        {
          id: "opus",
          role: "primary",
          scope: "model",
          model: "claude-3-7-opus",
          windowType: "fixed",
          durationHours: 168,
          usedPct: 99, // Exhausted!
          resetAt,
          confidence: "high"
        },
        {
          id: "sonnet",
          role: "primary",
          scope: "model",
          model: "claude-3-5-sonnet",
          windowType: "fixed",
          durationHours: 168,
          usedPct: 20, // Has plenty of quota!
          resetAt,
          confidence: "high"
        }
      ]);

      const plan = computeExecutionPlan({
        topology,
        calibration: { primaryPctPerSubWindow: 15 },
        config: { targetWeeklyBurnPct: 99 },
        now
      });

      // Should automatically select Sonnet because Opus is exhausted
      expect(plan.selectedModel).toBe("claude-3-5-sonnet");
      expect(plan.remainingPct).toBe(79); // 99 - 20 = 79
    });

    it("should return QUOTA_ALREADY_BURNED when all models in cascade are exhausted", () => {
      const now = new Date("2026-11-20T10:00:00Z");
      const resetAt = new Date("2026-11-22T10:00:00Z").toISOString();

      const topology = classifyTopology([
        {
          id: "opus",
          role: "primary",
          scope: "model",
          model: "claude-3-7-opus",
          windowType: "fixed",
          durationHours: 168,
          usedPct: 99,
          resetAt,
          confidence: "high"
        },
        {
          id: "sonnet",
          role: "primary",
          scope: "model",
          model: "claude-3-5-sonnet",
          windowType: "fixed",
          durationHours: 168,
          usedPct: 98,
          resetAt,
          confidence: "high"
        }
      ]);

      const plan = computeExecutionPlan({
        topology,
        calibration: { primaryPctPerSubWindow: 15 },
        config: { targetWeeklyBurnPct: 99 },
        now
      });

      expect(plan.action).toBe("QUOTA_ALREADY_BURNED");
      expect(plan.selectedModel).toBeNull();
    });
  });

  describe("synthesizeFallbackBuckets & Fallback Scheduling", () => {
    const baseConfig = GlobalConfigSchema.parse({ provider: "agy", subscription_tier: "pro" });

    it("should calculate correct next fallback reset date", () => {
      const wednesday = new Date("2026-11-25T12:00:00Z");
      const nextMon = calculateNextFallbackReset(wednesday, "mon", "08:00");
      expect(nextMon.getDay()).toBe(1); // Monday
      expect(nextMon.getHours()).toBe(8);
      expect(nextMon.getMinutes()).toBe(0);
      expect(nextMon.getTime()).toBeGreaterThan(wednesday.getTime());
    });

    it("should return [] and maintain FAIL_CLOSED_UNKNOWN_RESET when unconfirmed and auto_detect is true", () => {
      const now = new Date("2026-11-25T12:00:00Z");
      const unconfirmedConfig = { ...baseConfig };
      const buckets = synthesizeFallbackBuckets(unconfirmedConfig, now, null);
      expect(buckets).toEqual([]);

      const topology = classifyTopology(buckets);
      expect(topology.type).toBe("UNKNOWN");

      const plan = computeExecutionPlan({
        topology,
        calibration: { primaryPctPerSubWindow: 12 },
        config: {
          targetWeeklyBurnPct: 99,
          windowHours: 5,
          waveBufferMinutes: 15,
          hardStopBeforeResetMinutes: 20,
          minTaskReserveMinutes: 6,
          workHours: baseConfig.schedule.work_hours
        },
        now
      });
      expect(plan.action).toBe("FAIL_CLOSED_UNKNOWN_RESET");
    });

    it("should synthesize TWO_TIER_WINDOW with strict pre-reset hard stop when confirmed", () => {
      const now = new Date("2026-11-25T12:00:00Z");
      const confirmedConfig = {
        ...baseConfig,
        schedule: {
          ...baseConfig.schedule,
          auto_detect_reset: false,
          fallback_schedule_confirmed: true,
          fallback_weekly_reset_day: "mon" as const,
          fallback_weekly_reset_time: "08:00"
        }
      };

      const buckets = synthesizeFallbackBuckets(confirmedConfig, now, null);
      expect(buckets.length).toBe(2);

      const topology = classifyTopology(buckets);
      expect(topology.type).toBe("TWO_TIER_WINDOW");
      expect(topology.primaryBucket).not.toBeNull();
      expect(topology.primaryBucket?.id).toBe("fallback_weekly");
      expect(topology.subWindowBucket?.id).toBe("fallback_sub_window");

      const plan = computeExecutionPlan({
        topology,
        calibration: { primaryPctPerSubWindow: 12 },
        config: {
          targetWeeklyBurnPct: 99,
          windowHours: 5,
          waveBufferMinutes: 15,
          hardStopBeforeResetMinutes: 20,
          minTaskReserveMinutes: 6,
          workHours: confirmedConfig.schedule.work_hours
        },
        now
      });

      expect(plan.action).not.toBe("FAIL_CLOSED_UNKNOWN_RESET");
      expect(plan.hardStopAt).toBeDefined();

      const resetTime = new Date(topology.primaryBucket!.resetAt!).getTime();
      const expectedHardStop = resetTime - 20 * 60 * 1000;
      expect(plan.hardStopAt.getTime()).toBe(expectedHardStop);
    });

    it("should compute fallback reset accurately across non-local timezones (UTC & America/New_York)", () => {
      const wed = new Date("2026-11-25T15:00:00Z"); // Wednesday
      const nextMonUtc = calculateNextFallbackReset(wed, "mon", "08:00", "UTC");
      expect(nextMonUtc.toISOString()).toBe("2026-11-30T08:00:00.000Z");

      // Nov 30 is EST (UTC-5): 08:00 EST === 13:00 UTC
      const nextMonNy = calculateNextFallbackReset(wed, "mon", "08:00", "America/New_York");
      expect(nextMonNy.toISOString()).toBe("2026-11-30T13:00:00.000Z");
    });

    it("should rank 2026 flagship models highest in MULTI_BUCKET_CASCADE", () => {
      const topo = classifyTopology([
        {
          id: "sonnet",
          role: "primary",
          scope: "model",
          model: "claude-sonnet-4-6",
          windowType: "fixed",
          durationHours: 168,
          usedPct: 10,
          resetAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
          confidence: "high"
        },
        {
          id: "xhigh",
          role: "primary",
          scope: "model",
          model: "gemini-4-hydrogen-xhigh",
          windowType: "fixed",
          durationHours: 168,
          usedPct: 20,
          resetAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
          confidence: "high"
        }
      ]);
      expect(topo.type).toBe("MULTI_BUCKET_CASCADE");
      expect(topo.modelBuckets[0]?.model).toBe("gemini-4-hydrogen-xhigh");
    });
  });

  describe("the pool of a model", () => {
    const topology = classifyTopology(agyBuckets({ gemini: 40, claude: 10 }));
    const idOf = (model: string | null) => poolForModel(topology, model)?.primary?.id ?? null;

    it("finds it by exact name, by family and by the label of the group", () => {
      expect(idOf("gemini")).toBe("gemini-weekly");
      expect(idOf("gemini-4-neon-xhigh")).toBe("gemini-weekly");
      expect(idOf("claude-opus-5-5-high")).toBe("3p-weekly");
      expect(idOf("GPT-6-codex")).toBe("3p-weekly");
      expect(idOf("llama-5")).toBeNull();
      expect(idOf("auto")).toBeNull();
      expect(idOf(null)).toBeNull();
    });

    it("leaves the other pools out once a model was chosen by hand", () => {
      expect(restrictToModel(topology, "claude-opus-5-5-high").pools?.map((p) => p.primary?.id)).toEqual(["3p-weekly"]);
      expect(restrictToModel(topology, "auto")).toBe(topology);
      expect(restrictToModel(topology, "llama-5")).toBe(topology);
      const single = classifyTopology([bucket({ id: "weekly_all", usedPct: 1, resetAt: new Date(Date.now() + 1e8).toISOString() })]);
      expect(restrictToModel(single, "opus")).toBe(single);
    });
  });
});
