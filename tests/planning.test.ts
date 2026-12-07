import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assessSchedule,
  findCycleBucket,
  fromLastKnownUsage,
  toLastKnownUsage,
  updatePassiveCalibration
} from "../src/scheduler/planning.js";
import { CalibrationEngine } from "../src/scheduler/calibration-engine.js";
import { classifyTopology } from "../src/scheduler/quota-topology.js";
import { GlobalConfigSchema, MachineStateSchema, type CalibrationRef } from "../src/config/schema.js";
import { bucket, twoTierBuckets, usageOf, removeDir } from "./helpers.js";

describe("schedule assessment", () => {
  let dir: string;
  let engine: CalibrationEngine;
  const now = new Date("2026-12-07T12:00:00Z"); // a Monday
  const config = GlobalConfigSchema.parse({
    provider: "claude",
    schedule: { quiet_hours: { enabled: false } }
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-planning-"));
    engine = new CalibrationEngine(dir);
  });
  afterEach(() => removeDir(dir));

  it("plans on live figures when the probe works", () => {
    const usage = usageOf(twoTierBuckets({ now, weeklyUsedPct: 60, weeklyResetInHours: 100, subUsedPct: 10 }), "claude");
    const a = assessSchedule({ globalConfig: config, usage, now, calibration: engine });
    expect(a.bucketsOrigin).toBe("live");
    expect(a.topology.type).toBe("TWO_TIER_WINDOW");
    expect(a.rateSource).toBe("preset");
    expect(a.rate).toBe(12);
    // 39 points left at 12 per window: 4 waves of 5 hours, plus the buffer
    expect(a.plan.wavesNeeded).toBe(4);
    expect(a.plan.action).toBe("WAIT_UNTIL_START");
    expect(a.plan.plannedStartAt.toISOString()).toBe(new Date(now.getTime() + (100 - 20) * 3600_000 - 15 * 60_000).toISOString());
    expect(a.cycleUsedPct).toBe(60);
    expect(a.cycleResetAt?.getTime()).toBe(now.getTime() + 100 * 3600_000);
  });

  it("uses the plan reported by the provider to pick a preset, and measured rates when available", () => {
    const usage = usageOf(twoTierBuckets({ now, weeklyUsedPct: 60, weeklyResetInHours: 100, subUsedPct: 10 }), "claude", { plan: "claude_pro" });
    expect(assessSchedule({ globalConfig: config, usage, now, calibration: engine }).rate).toBe(13);

    engine.recordObservedWave({ provider: "claude", weeklyPctBefore: 10, weeklyPctAfter: 30 });
    const measured = assessSchedule({ globalConfig: config, usage, now, calibration: engine });
    expect(measured.rateSource).toBe("observed");
    expect(measured.rate).toBe(20);
    expect(measured.rateSamples).toBe(1);
    expect(measured.plan.wavesNeeded).toBe(2);
  });

  it("falls back to the last successful probe when the provider cannot be read", () => {
    const earlier = new Date(now.getTime() - 2 * 3600_000);
    const state = MachineStateSchema.parse({
      lastKnownUsage: toLastKnownUsage({
        ...usageOf(twoTierBuckets({ now: earlier, weeklyUsedPct: 50, weeklyResetInHours: 90, subUsedPct: 80, subResetInHours: 1 }), "claude"),
        probedAt: earlier
      })
    });
    const a = assessSchedule({ globalConfig: config, machineState: state, usage: usageOf([], "claude"), now, calibration: engine });
    expect(a.bucketsOrigin).toBe("last_known");
    expect(a.topology.type).toBe("TWO_TIER_WINDOW");
    expect(a.cycleUsedPct).toBe(50);
    // The rolling window of the old reading has reset since: it starts again from zero
    const sub = a.buckets.find((b) => b.role === "sub_window")!;
    expect(sub.usedPct).toBe(0);
    expect(sub.resetAt).toBeNull();
    expect(a.buckets.every((b) => b.confidence !== "high")).toBe(true);
    expect(a.plan.action).not.toBe("FAIL_CLOSED_UNKNOWN_RESET");
  });

  it("does not trust old, foreign or expired readings and then fails closed", () => {
    const usage = usageOf([], "claude");
    const reading = (probedAt: Date, provider: "claude" | "agy", resetInHours: number) =>
      MachineStateSchema.parse({
        lastKnownUsage: toLastKnownUsage({
          ...usageOf(twoTierBuckets({ now: probedAt, weeklyUsedPct: 50, weeklyResetInHours: resetInHours, subUsedPct: 5 }), provider),
          probedAt
        })
      });

    const tooOld = reading(new Date(now.getTime() - 30 * 3600_000), "claude", 200);
    const otherProvider = reading(new Date(now.getTime() - 3600_000), "agy", 200);
    const cycleOver = reading(new Date(now.getTime() - 5 * 3600_000), "claude", 2);
    for (const state of [tooOld, otherProvider, cycleOver, null]) {
      const a = assessSchedule({ globalConfig: config, machineState: state, usage, now, calibration: engine });
      expect(a.bucketsOrigin).toBe("none");
      expect(a.topology.type).toBe("UNKNOWN");
      expect(a.plan.action).toBe("FAIL_CLOSED_UNKNOWN_RESET");
    }
  });

  it("plans on a confirmed manual schedule when nothing else is known", () => {
    const manual = GlobalConfigSchema.parse({
      provider: "gemini",
      schedule: {
        fallback_schedule_confirmed: true,
        fallback_weekly_reset_day: "tue",
        fallback_weekly_reset_time: "09:00",
        timezone: "UTC",
        quiet_hours: { enabled: false }
      }
    });
    const a = assessSchedule({ globalConfig: manual, usage: usageOf([], "gemini"), now, calibration: engine });
    expect(a.bucketsOrigin).toBe("manual_schedule");
    expect(a.topology.type).toBe("TWO_TIER_WINDOW");
    expect(a.cycleResetAt?.toISOString()).toBe("2026-12-08T09:00:00.000Z");
    expect(a.rate).toBe(14);
    // Nothing is known about usage, so the whole quota is assumed to be left: 8 windows are
    // needed and only 21 hours remain
    expect(a.plan.wavesNeeded).toBe(8);
    expect(a.plan.action).toBe("START_WAVE_NOW");
  });

  it("ends the cycle at the earliest reset when every model has its own cap", () => {
    const topology = classifyTopology([
      bucket({ id: "opus", model: "opus", usedPct: 10, resetAt: "2026-12-12T00:00:00.000Z" }),
      bucket({ id: "sonnet", model: "sonnet", usedPct: 10, resetAt: "2026-12-10T00:00:00.000Z" })
    ]);
    expect(findCycleBucket(topology)?.id).toBe("sonnet");
    expect(findCycleBucket(classifyTopology([]))).toBeNull();
  });

  it("round-trips a snapshot through the stored form", () => {
    const usage = usageOf(twoTierBuckets({ now, weeklyUsedPct: 33, weeklyResetInHours: 50, subUsedPct: 7 }), "agy", { plan: "pro", note: "hello" });
    const stored = toLastKnownUsage(usage);
    expect(stored.probedAt).toBe(usage.probedAt.toISOString());
    const back = fromLastKnownUsage(stored);
    expect(back.weeklyUsedPct).toBe(33);
    expect(back.window5hUsedPct).toBe(7);
    expect(back.weeklyResetAt?.getTime()).toBe(usage.weeklyResetAt?.getTime());
    expect(back.plan).toBe("pro");
    expect(back.note).toBe("hello");
    expect(back.buckets).toEqual(usage.buckets);
  });
});

describe("passive calibration", () => {
  let dir: string;
  let engine: CalibrationEngine;
  const t0 = new Date("2026-12-07T12:00:00Z");
  const topologyAt = (weekly: number, sub: number, subResetInHours = 3) =>
    classifyTopology(twoTierBuckets({ now: t0, weeklyUsedPct: weekly, weeklyResetInHours: 100, subUsedPct: sub, subResetInHours }));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-calibration-"));
    engine = new CalibrationEngine(dir);
  });
  afterEach(() => removeDir(dir));

  const step = (ref: CalibrationRef | null, weekly: number, sub: number, subResetInHours = 3) =>
    updatePassiveCalibration({ provider: "claude", topology: topologyAt(weekly, sub, subResetInHours), ref, now: t0, engine });

  it("learns how many cycle points one rolling window is worth from two probes of the same window", () => {
    const first = step(null, 10, 5);
    expect(first).toMatchObject({ provider: "claude", subUsedPct: 5, primaryUsedPct: 10 });
    expect(engine.getRateForProvider("claude").source).toBe("preset");

    // Too little of the window was used since the first sample: keep waiting
    const second = step(first, 11, 20);
    expect(second).toBe(first);
    expect(engine.getRateForProvider("claude").source).toBe("preset");

    // 50 points of the window cost 6.5 points of the week: a full window is worth 13
    const third = step(second, 16.5, 55);
    expect(third).toMatchObject({ subUsedPct: 55, primaryUsedPct: 16.5 });
    const rate = engine.getRateForProvider("claude");
    expect(rate.source).toBe("observed");
    expect(rate.rate).toBe(13);
    expect(rate.samples).toBe(1);
  });

  it("starts over when the window or the cycle changed, and never learns from a drop", () => {
    const first = step(null, 10, 60);
    // A new rolling window (different reset time): nothing to compare
    const newWindow = step(first, 30, 90, 4.5);
    expect(newWindow).toMatchObject({ subUsedPct: 90 });
    expect(newWindow).not.toBe(first);
    expect(engine.getRateForProvider("claude").source).toBe("preset");

    // Usage went down (reset in between): take a fresh reference
    const dropped = step(newWindow, 5, 10, 4.5);
    expect(dropped).toMatchObject({ primaryUsedPct: 5, subUsedPct: 10 });
    expect(engine.getRateForProvider("claude").source).toBe("preset");

    // Another provider's reference is not comparable
    const foreign = step({ ...dropped!, provider: "agy" }, 40, 90, 4.5);
    expect(foreign).toMatchObject({ provider: "claude", primaryUsedPct: 40 });
    expect(engine.getRateForProvider("claude").source).toBe("preset");
  });

  it("needs both a cycle cap and a rolling window with known resets", () => {
    const single = classifyTopology([bucket({ id: "weekly", usedPct: 10, resetAt: "2026-12-12T00:00:00.000Z" })]);
    expect(updatePassiveCalibration({ provider: "claude", topology: single, ref: null, now: t0, engine })).toBeNull();
    const noSubReset = classifyTopology(twoTierBuckets({ now: t0, weeklyUsedPct: 10, weeklyResetInHours: 100, subUsedPct: 5, subResetInHours: null }));
    expect(updatePassiveCalibration({ provider: "claude", topology: noSubReset, ref: null, now: t0, engine })).toBeNull();
  });
});
