import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assessSchedule,
  findCycleBucket,
  fromLastKnownUsage,
  toLastKnownUsage,
  updatePassiveCalibration,
  waveModel
} from "../src/scheduler/planning.js";
import { CalibrationEngine } from "../src/scheduler/calibration-engine.js";
import { classifyTopology } from "../src/scheduler/quota-topology.js";
import { GlobalConfigSchema, MachineStateSchema, type CalibrationRef } from "../src/config/schema.js";
import { agyBuckets, bucket, twoTierBuckets, usageOf, removeDir } from "./helpers.js";

describe("schedule assessment", () => {
  let dir: string;
  let engine: CalibrationEngine;
  const now = new Date("2026-12-07T12:00:00Z"); // a Monday
  const config = GlobalConfigSchema.parse({
    provider: "claude",
    schedule: { work_hours: { weekdays: ["00:00-24:00"] } }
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
    // No hourly speed measured yet: a full window per 5 hours of work sets the pace
    expect(a.pctPerHour).toBeNull();
    // 39 points left plus one window of margin (12), at 2.4 points an hour: 21h15m of work
    // before the hard stop (20 minutes before the reset), plus the 15-minute buffer
    const hardStop = now.getTime() + 100 * 3600_000 - 20 * 60_000;
    expect(a.plan.action).toBe("WAIT_UNTIL_START");
    expect(a.plan.plannedStartAt.toISOString()).toBe(new Date(hardStop - (21.25 * 60 + 15) * 60_000).toISOString());
    // Four waves burn the 39 points; the window after them is the margin
    expect(a.plan.wavesNeeded).toBe(4);
    expect(a.cycleUsedPct).toBe(60);
    expect(a.cycleResetAt?.getTime()).toBe(now.getTime() + 100 * 3600_000);
  });

  it("starts earlier when the agent was measured burning slower than a window allows", () => {
    const usage = usageOf(twoTierBuckets({ now, weeklyUsedPct: 60, weeklyResetInHours: 100, subUsedPct: 10 }), "claude");
    // 6 points in 5 hours of work: 1.2 an hour, half of what a window would allow
    expect(engine.recordHourlyBurn({ provider: "claude", pctBefore: 10, pctAfter: 16, activeHours: 5 })).toBe(1.2);
    const a = assessSchedule({ globalConfig: config, usage, now, calibration: engine });
    expect(a.rateSource).toBe("preset");
    expect(a.pctPerHour).toBe(1.2);
    // 51 points at 1.2 an hour: 42h30m of work plus the buffer, and one more 15-minute step
    // back for the two minutes wet waits between one rolling window and the next
    const hardStop = now.getTime() + 100 * 3600_000 - 20 * 60_000;
    expect(a.plan.plannedStartAt.toISOString()).toBe(new Date(hardStop - (42.5 * 60 + 30) * 60_000).toISOString());
    // Too short or too little to learn from
    expect(engine.recordHourlyBurn({ provider: "claude", pctBefore: 10, pctAfter: 30, activeHours: 0.1 })).toBeNull();
    expect(engine.recordHourlyBurn({ provider: "claude", pctBefore: 10, pctAfter: 10.5, activeHours: 2 })).toBeNull();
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
        work_hours: { weekdays: ["00:00-24:00"] }
      }
    });
    const a = assessSchedule({ globalConfig: manual, usage: usageOf([], "gemini"), now, calibration: engine });
    expect(a.bucketsOrigin).toBe("manual_schedule");
    expect(a.topology.type).toBe("TWO_TIER_WINDOW");
    expect(a.cycleResetAt?.toISOString()).toBe("2026-12-08T09:00:00.000Z");
    expect(a.rate).toBe(14);
    // Nothing is known about usage, so the whole quota is assumed to be left: about 7 windows
    // would be needed and only 20h40m remain, so wet starts now and part of it will expire
    expect(a.plan.action).toBe("START_WAVE_NOW");
    expect(a.plan.wavesNeeded).toBe(5);
    expect(a.plan.expectedUnusedPct).toBeGreaterThan(35);
  });

  it("ends the cycle at the earliest reset when every model has its own cap", () => {
    const topology = classifyTopology([
      bucket({ id: "opus", model: "opus", usedPct: 10, resetAt: "2026-12-12T00:00:00.000Z" }),
      bucket({ id: "sonnet", model: "sonnet", usedPct: 10, resetAt: "2026-12-10T00:00:00.000Z" })
    ]);
    expect(findCycleBucket(topology)?.id).toBe("sonnet");
    expect(findCycleBucket(classifyTopology([]))).toBeNull();
  });

  it("plans on the quota of the model chosen in the settings, not on the best pool", () => {
    const agy = (model_override: string) => GlobalConfigSchema.parse({ ...config, provider: "agy", model_override });
    const usage = usageOf(agyBuckets({ gemini: 98.9, claude: 20 }, now), "agy");
    const chosen = assessSchedule({ globalConfig: agy("claude-opus-5-5-high"), usage, now, calibration: engine });
    expect(chosen.plan.action).toBe("START_WAVE_NOW");
    expect(chosen.cycleUsedPct).toBe(20);
    expect(waveModel(agy("claude-opus-5-5-high"), chosen.plan)).toBe("claude-opus-5-5-high");

    // The pool of that model is spent: the other one is not used behind the user's back
    const spent = usageOf(agyBuckets({ gemini: 10, claude: 99.5 }, now), "agy");
    expect(assessSchedule({ globalConfig: agy("claude-opus-5-5-high"), usage: spent, now, calibration: engine }).plan.action).toBe("QUOTA_ALREADY_BURNED");
    expect(assessSchedule({ globalConfig: agy("auto"), usage: spent, now, calibration: engine }).plan).toMatchObject({ action: "START_WAVE_NOW", selectedModel: "gemini" });
  });

  it("tells a quota never used since its reset from a reset it cannot read", () => {
    const agy = GlobalConfigSchema.parse({ ...config, provider: "agy" });
    const plan = (gemini: number | null, claude: number | null) =>
      assessSchedule({ globalConfig: agy, usage: usageOf(agyBuckets({ gemini, claude }, now), "agy"), now, calibration: engine }).plan;
    // The pool in use is spent, the other was never touched: the cycle is over, nothing is unknown
    expect(plan(99.5, null)).toMatchObject({ action: "QUOTA_ALREADY_BURNED" });
    expect(plan(99.5, null).summary).toContain("Claude and GPT models");
    const untouched = plan(null, null);
    expect(untouched).toMatchObject({ action: "FAIL_CLOSED_UNKNOWN_RESET", untouched: true });
    expect(untouched.summary).toContain("has not been used since its last reset");
    expect(plan(50, null)).toMatchObject({ selectedModel: "gemini" });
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

  const step = (ref: CalibrationRef | null | undefined, weekly: number, sub: number, subResetInHours = 3) =>
    updatePassiveCalibration({ provider: "claude", topology: topologyAt(weekly, sub, subResetInHours), refs: ref ? { "": ref } : {}, now: t0, engine })[""];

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

  it("measures every model pool on its own", () => {
    const at = (hours: number) => new Date(t0.getTime() + hours * 3600_000).toISOString();
    const pools = (gemini: [number, number], other: [number, number]) =>
      classifyTopology([
        bucket({ id: "gemini-week", model: "Gemini-Pro", role: "primary", usedPct: gemini[0], resetAt: at(100) }),
        bucket({ id: "gemini-5h", model: "Gemini-Pro", role: "sub_window", usedPct: gemini[1], resetAt: at(3) }),
        bucket({ id: "other-week", model: "claude-opus", role: "primary", usedPct: other[0], resetAt: at(120) }),
        bucket({ id: "other-5h", model: "claude-opus", role: "sub_window", usedPct: other[1], resetAt: at(4) })
      ]);
    const first = updatePassiveCalibration({ provider: "agy", topology: pools([10, 5], [20, 0]), refs: {}, now: t0, engine });
    expect(Object.keys(first).sort()).toEqual(["Gemini-Pro", "claude-opus"]);
    expect(first["Gemini-Pro"]).toMatchObject({ model: "Gemini-Pro", primaryUsedPct: 10 });

    const second = updatePassiveCalibration({ provider: "agy", topology: pools([16.5, 55], [20, 0]), refs: first, now: t0, engine });
    // Only the Gemini pool moved: its rate is learned, the other keeps waiting on its first reading
    expect(engine.getRateForProvider("agy", "auto", "Gemini-Pro")).toMatchObject({ source: "observed", rate: 13 });
    expect(engine.getRateForProvider("agy", "auto", "gemini-pro").source).toBe("observed");
    expect(engine.getRateForProvider("agy", "auto", "claude-opus").source).toBe("preset");
    expect(engine.getRateForProvider("agy").source).toBe("preset");
    expect(second["claude-opus"]).toBe(first["claude-opus"]);
  });

  it("needs both a cycle cap and a rolling window with known resets", () => {
    const single = classifyTopology([bucket({ id: "weekly", usedPct: 10, resetAt: "2026-12-12T00:00:00.000Z" })]);
    expect(updatePassiveCalibration({ provider: "claude", topology: single, refs: null, now: t0, engine })).toEqual({});
    const noSubReset = classifyTopology(twoTierBuckets({ now: t0, weeklyUsedPct: 10, weeklyResetInHours: 100, subUsedPct: 5, subResetInHours: null }));
    expect(updatePassiveCalibration({ provider: "claude", topology: noSubReset, refs: null, now: t0, engine })).toEqual({});
  });
});
