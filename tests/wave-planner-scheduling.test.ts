import { describe, it, expect } from "vitest";
import { computeExecutionPlan, latestStartForLead } from "../src/scheduler/wave-planner.js";
import { classifyTopology } from "../src/scheduler/quota-topology.js";
import type { QuietHoursOptions } from "../src/scheduler/activity-guard.js";
import { bucket } from "./helpers.js";

const quiet: QuietHoursOptions = { enabled: true, start: "22:00", end: "08:00", allowDaytimeIfExpiringWithinHours: 6, timezone: "UTC" };
const HOUR = 3600_000;

describe("quiet-hours aware start time", () => {
  // Thursday noon: the hours before it are a working day
  const thursdayNoon = new Date("2026-12-10T12:00:00Z");
  const cycleStart = new Date(thursdayNoon.getTime() - 168 * HOUR);

  it("is a plain subtraction when quiet hours are off", () => {
    expect(latestStartForLead(thursdayNoon, 20 * HOUR, undefined, cycleStart).toISOString()).toBe("2026-12-09T16:00:00.000Z");
    expect(latestStartForLead(thursdayNoon, 20 * HOUR, { ...quiet, enabled: false }, cycleStart).toISOString()).toBe(
      "2026-12-09T16:00:00.000Z"
    );
  });

  it("counts only nights, weekends and the last hours before the reset", () => {
    // 6h before the reset are always allowed; the night before adds 4h more
    expect(latestStartForLead(thursdayNoon, 10 * HOUR, quiet, cycleStart).toISOString()).toBe("2026-12-10T02:00:00.000Z");
    // 20h of work: 6h + the whole night (8h) + 6h of the night before that
    expect(latestStartForLead(thursdayNoon, 20 * HOUR, quiet, cycleStart).toISOString()).toBe("2026-12-09T02:00:00.000Z");
  });

  it("uses the whole weekend", () => {
    const mondayMorning = new Date("2026-12-14T08:00:00Z");
    const lead = 40 * HOUR + 15 * 60_000;
    expect(latestStartForLead(mondayMorning, lead, quiet, new Date(mondayMorning.getTime() - 168 * HOUR)).toISOString()).toBe(
      "2026-12-12T15:45:00.000Z"
    );
  });

  it("never looks further back than the start of the cycle", () => {
    const start = latestStartForLead(thursdayNoon, 500 * HOUR, quiet, cycleStart);
    expect(start.getTime()).toBeLessThanOrEqual(cycleStart.getTime());
    expect(start.getTime()).toBeGreaterThanOrEqual(thursdayNoon.getTime() - 501 * HOUR);
  });
});

describe("execution plan", () => {
  const reset = new Date("2026-12-10T12:00:00Z");
  const topology = (weekly: number, sub: number, subReset: string | null = "2026-12-08T15:00:00.000Z") =>
    classifyTopology([
      bucket({ id: "sub", role: "sub_window", durationHours: 5, usedPct: sub, resetAt: subReset }),
      bucket({ id: "weekly", usedPct: weekly, resetAt: reset.toISOString() })
    ]);
  const plan = (params: { weekly: number; sub?: number; subReset?: string | null; now: string; config?: Record<string, unknown> }) =>
    computeExecutionPlan({
      topology: topology(params.weekly, params.sub ?? 10, params.subReset),
      calibration: { primaryPctPerSubWindow: 10 },
      config: { timezone: "UTC", ...params.config },
      now: new Date(params.now)
    });

  it("moves the start back so the waves fit into quiet time", () => {
    // 40 points left at 10 per window: 4 waves, 20h15m of work
    const withQuiet = plan({ weekly: 59, now: "2026-12-08T12:00:00Z", config: { quietHours: quiet } });
    expect(withQuiet.wavesNeeded).toBe(4);
    expect(withQuiet.action).toBe("WAIT_UNTIL_START");
    expect(withQuiet.plannedStartAt.toISOString()).toBe("2026-12-09T01:45:00.000Z");
    expect(withQuiet.nextWakeAt?.toISOString()).toBe("2026-12-09T01:45:00.000Z");
    expect(withQuiet.timeline.map((w) => w.plannedStartAt.toISOString())).toEqual([
      "2026-12-09T01:45:00.000Z",
      "2026-12-09T06:45:00.000Z",
      "2026-12-10T01:45:00.000Z",
      "2026-12-10T06:45:00.000Z"
    ]);
    expect(withQuiet.hardStopAt.toISOString()).toBe("2026-12-10T11:40:00.000Z");

    const always = plan({ weekly: 59, now: "2026-12-08T12:00:00Z" });
    expect(always.plannedStartAt.toISOString()).toBe("2026-12-09T15:45:00.000Z");
  });

  const waves = (p: ReturnType<typeof plan>) => p.timeline.map((w) => [w.plannedStartAt.toISOString(), w.estimatedBurnPct, w.due ?? false]);

  it("starts once the planned start has passed and shows the waves from now on", () => {
    // Wednesday 02:00, on schedule: one wave now, one before the working day, two the next night
    const onTime = plan({ weekly: 59, now: "2026-12-09T02:00:00Z", config: { quietHours: quiet } });
    expect(onTime.action).toBe("START_WAVE_NOW");
    expect(onTime.wavesNeeded).toBe(4);
    expect(waves(onTime)).toEqual([
      ["2026-12-09T02:00:00.000Z", 10, true],
      ["2026-12-09T07:02:00.000Z", 10, false],
      ["2026-12-09T22:00:00.000Z", 10, false],
      ["2026-12-10T03:02:00.000Z", 10, false]
    ]);
    expect(onTime.expectedUnusedPct).toBe(0);
    expect(onTime.summary).toBe("Time to work. 4 waves to use the 40.0% that is left.");
  });

  it("says how much will expire when it is too late to use everything", () => {
    // Nine hours before the reset with four windows of work left: two still fit
    const late = plan({ weekly: 59, now: "2026-12-10T03:00:00Z", config: { quietHours: quiet } });
    expect(late.action).toBe("START_WAVE_NOW");
    expect(late.wavesNeeded).toBe(4);
    expect(waves(late)).toEqual([
      ["2026-12-10T03:00:00.000Z", 10, true],
      // Thursday morning, but the reset is less than six hours away: daytime work is allowed
      ["2026-12-10T08:02:00.000Z", 10, false]
    ]);
    expect(late.expectedUnusedPct).toBe(20);
    expect(late.summary).toContain("Behind schedule: 2 of the 4 waves needed still fit before the reset, about 20% will expire unused.");

    // A wave never starts after the hard stop
    const lastHour = plan({ weekly: 59, now: "2026-12-10T11:00:00Z" });
    expect(waves(lastHour)).toEqual([["2026-12-10T11:00:00.000Z", 10, true]]);
    expect(lastHour.expectedUnusedPct).toBe(30);
  });

  it("counts only what is left of a rolling window that is already in use", () => {
    // 40% of the window is gone and it resets in two hours: 6 points now, then full windows
    const partial = plan({ weekly: 59, sub: 40, subReset: "2026-12-10T05:00:00.000Z", now: "2026-12-10T03:00:00Z" });
    expect(waves(partial)).toEqual([
      ["2026-12-10T03:00:00.000Z", 6, true],
      ["2026-12-10T05:02:00.000Z", 10, false],
      ["2026-12-10T10:04:00.000Z", 10, false]
    ]);
    expect(partial.expectedUnusedPct).toBe(14);

    // The last wave only burns what is still missing
    const nearlyDone = plan({ weekly: 84, sub: 0, subReset: null, now: "2026-12-10T01:50:00Z" });
    expect(waves(nearlyDone)).toEqual([
      ["2026-12-10T01:50:00.000Z", 10, true],
      ["2026-12-10T06:52:00.000Z", 5, false]
    ]);
    expect(nearlyDone.expectedUnusedPct).toBe(0);
  });

  it("moves the next wave to the following night during working hours", () => {
    // Wednesday 10:00: behind schedule, but it is a working day
    const daytime = plan({ weekly: 59, sub: 0, subReset: null, now: "2026-12-09T10:00:00Z", config: { quietHours: quiet } });
    expect(daytime.action).toBe("START_WAVE_NOW");
    expect(waves(daytime)).toEqual([
      ["2026-12-09T22:00:00.000Z", 10, false],
      ["2026-12-10T03:02:00.000Z", 10, false],
      ["2026-12-10T08:04:00.000Z", 10, false]
    ]);
    expect(daytime.expectedUnusedPct).toBe(10);
    // Without quiet hours every hour counts: the same moment is still ahead of the planned start
    const anyHour = plan({ weekly: 59, sub: 0, subReset: null, now: "2026-12-09T10:00:00Z" });
    expect(anyHour.action).toBe("WAIT_UNTIL_START");
    expect(waves(anyHour)[0]).toEqual(["2026-12-09T15:45:00.000Z", 10, false]);
  });

  it("re-plans with fewer waves when the user consumed quota in the meantime", () => {
    const before = plan({ weekly: 59, now: "2026-12-08T12:00:00Z" });
    const after = plan({ weekly: 84, now: "2026-12-08T12:00:00Z" });
    expect(before.wavesNeeded).toBe(4);
    expect(after.wavesNeeded).toBe(2);
    expect(after.plannedStartAt.getTime()).toBeGreaterThan(before.plannedStartAt.getTime());
    expect(after.plannedStartAt.toISOString()).toBe("2026-12-10T01:45:00.000Z");
  });

  it("waits for the rolling window when it is (almost) used up", () => {
    const waiting = plan({ weekly: 59, sub: 96, now: "2026-12-10T02:00:00Z", subReset: "2026-12-10T03:00:00.000Z" });
    expect(waiting.action).toBe("WAIT_WINDOW_UNLOCK");
    expect(waiting.nextWakeAt?.toISOString()).toBe("2026-12-10T03:02:00.000Z");
    // The plan starts when the window unlocks
    expect(waves(waiting)).toEqual([
      ["2026-12-10T03:02:00.000Z", 10, false],
      ["2026-12-10T08:04:00.000Z", 10, false]
    ]);

    // Before the planned start a full window is the user's business, not a reason to wait for it
    const early = plan({ weekly: 59, sub: 100, now: "2026-12-08T12:00:00Z", subReset: "2026-12-08T15:00:00.000Z" });
    expect(early.action).toBe("WAIT_UNTIL_START");
    expect(early.nextWakeAt?.toISOString()).toBe("2026-12-09T15:45:00.000Z");

    // A stricter or looser threshold is configurable
    const loose = plan({ weekly: 59, sub: 96, now: "2026-12-10T02:00:00Z", subReset: "2026-12-10T03:00:00.000Z", config: { subWindowStopPct: 98 } });
    expect(loose.action).toBe("START_WAVE_NOW");

    // The window reset already passed: the figure is stale, work can start
    const stale = plan({ weekly: 59, sub: 100, now: "2026-12-10T02:00:00Z", subReset: "2026-12-10T01:00:00.000Z" });
    expect(stale.action).toBe("START_WAVE_NOW");
  });

  it("looks again in half an hour when a full window gives no unlock time", () => {
    const unknown = plan({ weekly: 59, sub: 100, now: "2026-12-10T02:00:00Z", subReset: null });
    expect(unknown.action).toBe("WAIT_WINDOW_UNLOCK");
    expect(unknown.nextWakeAt?.toISOString()).toBe("2026-12-10T02:30:00.000Z");
  });

  it("gives up the cycle when the window only unlocks after the hard stop", () => {
    const late = plan({ weekly: 59, sub: 100, now: "2026-12-10T09:00:00Z", subReset: "2026-12-10T11:50:00.000Z" });
    expect(late.action).toBe("STOP_BEFORE_RESET");
    expect(late.nextWakeAt).toBeNull();
    const hardStop = plan({ weekly: 59, now: "2026-12-10T11:45:00Z" });
    expect(hardStop.action).toBe("STOP_BEFORE_RESET");
    const burned = plan({ weekly: 98.5, now: "2026-12-09T00:00:00Z" });
    expect(burned.action).toBe("QUOTA_ALREADY_BURNED");
  });

  it("fails closed without a reset time or with a low-confidence one", () => {
    const noReset = computeExecutionPlan({
      topology: classifyTopology([
        bucket({ id: "sub", role: "sub_window", durationHours: 5, usedPct: 10 }),
        bucket({ id: "weekly", usedPct: 20, resetAt: null })
      ]),
      calibration: { primaryPctPerSubWindow: 10 },
      config: {},
      now: new Date("2026-12-08T12:00:00Z")
    });
    expect(noReset.action).toBe("FAIL_CLOSED_UNKNOWN_RESET");
    const lowConfidence = computeExecutionPlan({
      topology: classifyTopology([
        bucket({ id: "sub", role: "sub_window", durationHours: 5, usedPct: 10 }),
        bucket({ id: "weekly", usedPct: 20, resetAt: reset.toISOString(), confidence: "low" })
      ]),
      calibration: { primaryPctPerSubWindow: 10 },
      config: {},
      now: new Date("2026-12-08T12:00:00Z")
    });
    expect(lowConfidence.action).toBe("FAIL_CLOSED_UNKNOWN_RESET");
    expect(computeExecutionPlan({ topology: classifyTopology([]), calibration: { primaryPctPerSubWindow: 10 }, config: {}, now: new Date() }).action).toBe(
      "FAIL_CLOSED_UNKNOWN_RESET"
    );
  });
});

describe("execution plan without a rolling window", () => {
  const reset = "2026-12-10T12:00:00.000Z";
  const daily = (used: number) => classifyTopology([bucket({ id: "daily", durationHours: 24, usedPct: used, resetAt: reset })]);
  const plan = (used: number, now: string) =>
    computeExecutionPlan({ topology: daily(used), calibration: { primaryPctPerSubWindow: 10, primaryPctPerHour: 10 }, config: { timezone: "UTC" }, now: new Date(now) });

  it("plans one continuous session that ends at the reset", () => {
    // 59 points at 10 per hour: 5h54m of work plus the buffer, over by the hard stop (11:40)
    const waiting = plan(40, "2026-12-10T00:00:00Z");
    expect(waiting.action).toBe("WAIT_UNTIL_START");
    expect(waiting.plannedStartAt.toISOString()).toBe("2026-12-10T05:31:00.000Z");
    expect(waiting.timeline).toHaveLength(1);
    expect(waiting.timeline[0]).toMatchObject({ estimatedBurnPct: 59 });
    expect(waiting.timeline[0]!.due).toBeUndefined();
    expect(waiting.expectedUnusedPct).toBe(0);

    const working = plan(40, "2026-12-10T05:40:00Z");
    expect(working.action).toBe("START_WAVE_NOW");
    expect(working.timeline[0]).toMatchObject({ estimatedBurnPct: 59, due: true });
    expect(working.timeline[0]!.plannedStartAt.toISOString()).toBe("2026-12-10T05:40:00.000Z");
    expect(working.expectedUnusedPct).toBe(0);
    expect(working.summary).toBe("Executing continuous burn session (59.0% remaining).");
  });

  it("says how much will expire when the session starts too late", () => {
    // Two hours and forty minutes before the hard stop: about 27 of the 59 points
    const late = plan(40, "2026-12-10T09:00:00Z");
    expect(late.action).toBe("START_WAVE_NOW");
    expect(late.timeline[0]!.estimatedBurnPct).toBeCloseTo(26.7, 1);
    expect(late.expectedUnusedPct).toBeCloseTo(32.3, 1);
    expect(late.summary).toContain("Behind schedule");
    expect(late.summary).toContain("will expire unused");
  });
});

describe("execution plan with per-model caps", () => {
  const reset = "2026-12-10T12:00:00.000Z";
  const cascade = (opus: number, sonnet: number, sub = 10) =>
    classifyTopology([
      bucket({ id: "session", role: "sub_window", durationHours: 5, usedPct: sub, resetAt: "2026-12-10T03:00:00.000Z" }),
      bucket({ id: "weekly_opus", model: "opus", usedPct: opus, resetAt: reset }),
      bucket({ id: "weekly_sonnet", model: "sonnet", usedPct: sonnet, resetAt: reset })
    ]);
  const plan = (topology: ReturnType<typeof cascade>, now: string) =>
    computeExecutionPlan({ topology, calibration: { primaryPctPerSubWindow: 10 }, config: { timezone: "UTC" }, now: new Date(now) });

  it("works with the best model that still has quota", () => {
    const both = plan(cascade(50, 50), "2026-12-10T02:00:00Z");
    expect(both.action).toBe("START_WAVE_NOW");
    expect(both.selectedModel).toBe("opus");
    expect(both.summary).toContain("[Model: opus]");

    const opusSpent = plan(cascade(98, 50), "2026-12-10T02:00:00Z");
    expect(opusSpent.action).toBe("START_WAVE_NOW");
    expect(opusSpent.selectedModel).toBe("sonnet");
  });

  it("starts with the pool that needs the most time and switches to the best model when it is due", () => {
    // Opus: 9 points left (1 wave, starts 5h15m before the reset). Sonnet: 69 left (7 waves).
    const early = plan(cascade(90, 30), "2026-12-08T00:00:00Z");
    expect(early.action).toBe("WAIT_UNTIL_START");
    expect(early.selectedModel).toBe("sonnet");
    expect(early.nextWakeAt?.toISOString()).toBe("2026-12-09T00:45:00.000Z");

    const sonnetDue = plan(cascade(90, 30), "2026-12-09T01:00:00Z");
    expect(sonnetDue.action).toBe("START_WAVE_NOW");
    expect(sonnetDue.selectedModel).toBe("sonnet");

    const opusDue = plan(cascade(90, 60), "2026-12-10T07:00:00Z");
    expect(opusDue.action).toBe("START_WAVE_NOW");
    expect(opusDue.selectedModel).toBe("opus");
  });

  it("waits for the shared rolling window and reports the cycle as done when every pool is spent", () => {
    const locked = plan(cascade(50, 50, 99), "2026-12-10T02:00:00Z");
    expect(locked.action).toBe("WAIT_WINDOW_UNLOCK");
    expect(locked.nextWakeAt?.toISOString()).toBe("2026-12-10T03:02:00.000Z");

    const spent = plan(cascade(99, 98), "2026-12-10T02:00:00Z");
    expect(spent.action).toBe("QUOTA_ALREADY_BURNED");
    expect(spent.selectedModel).toBeNull();
  });

  it("applies an account-wide cap to every model", () => {
    const topology = classifyTopology([
      bucket({ id: "session", role: "sub_window", durationHours: 5, usedPct: 10, resetAt: "2026-12-10T03:00:00.000Z" }),
      bucket({ id: "weekly_all", usedPct: 98.5, resetAt: reset }),
      bucket({ id: "weekly_opus", model: "opus", usedPct: 40, resetAt: reset }),
      bucket({ id: "weekly_sonnet", model: "sonnet", usedPct: 20, resetAt: reset })
    ]);
    expect(topology.pools!.map((p) => p.primary?.id)).toEqual(["weekly_all", "weekly_all"]);
    expect(plan(topology, "2026-12-10T02:00:00Z").action).toBe("QUOTA_ALREADY_BURNED");
  });
});
