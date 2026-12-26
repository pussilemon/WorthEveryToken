import { describe, it, expect } from "vitest";
import { computeExecutionPlan } from "../src/scheduler/wave-planner.js";
import { classifyTopology } from "../src/scheduler/quota-topology.js";
import { WorkHoursSchema } from "../src/config/schema.js";
import { isWorkTime } from "../src/scheduler/work-hours.js";
import { bucket } from "./helpers.js";

/** Weekdays 22:00-08:00, the weekend, and any time in the last six hours before the reset */
const NIGHTS = WorkHoursSchema.parse({ weekdays: ["22:00-08:00"], weekend: ["00:00-24:00"], anytime_before_reset_hours: 6 });

describe("execution plan", () => {
  // Thursday noon; the hard stop is 20 minutes earlier, at 11:40
  const reset = new Date("2026-12-10T12:00:00Z");
  const topology = (weekly: number, sub: number, subReset: string | null = "2026-12-08T15:00:00.000Z") =>
    classifyTopology([
      bucket({ id: "sub", role: "sub_window", durationHours: 5, usedPct: sub, resetAt: subReset }),
      bucket({ id: "weekly", usedPct: weekly, resetAt: reset.toISOString() })
    ]);
  const plan = (params: {
    weekly: number;
    sub?: number;
    subReset?: string | null;
    now: string;
    config?: Record<string, unknown>;
    calibration?: { primaryPctPerSubWindow: number; primaryPctPerHour?: number };
  }) =>
    computeExecutionPlan({
      topology: topology(params.weekly, params.sub ?? 10, params.subReset),
      calibration: params.calibration ?? { primaryPctPerSubWindow: 10 },
      config: { timezone: "UTC", ...params.config },
      now: new Date(params.now)
    });
  const waves = (p: ReturnType<typeof plan>) => p.timeline.map((w) => [w.plannedStartAt.toISOString(), w.estimatedBurnPct, w.due ?? false]);

  it("starts as late as the working hours allow, with one rolling window of margin", () => {
    // 40 points left at 10 per 5h window: 20h of work, plus 5h of margin and the 15m buffer. Monday noon,
    // the working time before Thursday's hard stop is Mon 22-Tue 08, Tue 22-Wed 08 and Wed 22-Thu 11:40.
    const withMargin = plan({ weekly: 59, now: "2026-12-07T12:00:00Z", config: { workHours: NIGHTS } });
    expect(withMargin.action).toBe("WAIT_UNTIL_START");
    expect(withMargin.plannedStartAt.toISOString()).toBe("2026-12-08T06:25:00.000Z");
    expect(withMargin.nextWakeAt?.toISOString()).toBe("2026-12-08T06:25:00.000Z");
    expect(withMargin.hardStopAt.toISOString()).toBe("2026-12-10T11:40:00.000Z");
    // Each wave works only inside its own window and the working hours: the first one ends at 08:00
    expect(waves(withMargin)).toEqual([
      ["2026-12-08T06:25:00.000Z", 3.2, false],
      ["2026-12-08T22:00:00.000Z", 10, false],
      ["2026-12-09T03:02:00.000Z", 9.9, false],
      ["2026-12-09T22:00:00.000Z", 10, false],
      ["2026-12-10T03:02:00.000Z", 6.9, false]
    ]);
    expect(withMargin.timeline[0]!.endAt?.toISOString()).toBe("2026-12-08T08:00:00.000Z");
    // The last wave only burns what is missing, and the margin is left before the hard stop
    expect(withMargin.timeline[4]!.endAt?.toISOString()).toBe("2026-12-10T06:29:00.000Z");
    expect(withMargin.wavesNeeded).toBe(5);
    expect(withMargin.expectedUnusedPct).toBe(0);
    expect(withMargin.summary).toContain("(5 waves planned, 1 window of margin)");
    // No wave is planned in the hours left to the user
    for (const wave of withMargin.timeline) expect(isWorkTime(wave.plannedStartAt, NIGHTS, "UTC")).toBe(true);

    // Without the margin it starts later and fills the time up to the hard stop
    const noMargin = plan({ weekly: 59, now: "2026-12-07T12:00:00Z", config: { workHours: NIGHTS, marginWindows: 0 } });
    expect(noMargin.plannedStartAt.toISOString()).toBe("2026-12-09T01:25:00.000Z");
    expect(noMargin.timeline.at(-1)!.endAt?.toISOString()).toBe("2026-12-10T11:31:00.000Z");

    // Any time: one block of working time, counted back from the hard stop
    const always = plan({ weekly: 59, now: "2026-12-07T12:00:00Z" });
    expect(always.plannedStartAt.toISOString()).toBe("2026-12-09T10:25:00.000Z");
  });

  it("starts at the first working moment when even that leaves less than the margin", () => {
    // Tuesday noon: 23h40m of working time are left, less than the 25h15m wanted
    const tight = plan({ weekly: 59, now: "2026-12-08T12:00:00Z", config: { workHours: NIGHTS } });
    expect(tight.action).toBe("START_WAVE_NOW");
    expect(waves(tight)[0]).toEqual(["2026-12-08T22:00:00.000Z", 10, false]);
    // The quota itself still fits
    expect(tight.expectedUnusedPct).toBe(0);
    // It is not time to work yet, and the summary does not say so
    expect(tight.summary).toMatch(/^First wave at .+, in the working hours\. 5 waves to use the 40\.0% that is left\.$/);
  });

  it("starts once the planned start has passed and shows the waves from now on", () => {
    const onTime = plan({ weekly: 59, now: "2026-12-09T01:25:00Z", config: { workHours: NIGHTS, marginWindows: 0 } });
    expect(onTime.action).toBe("START_WAVE_NOW");
    expect(waves(onTime)).toEqual([
      ["2026-12-09T01:25:00.000Z", 10, true],
      ["2026-12-09T06:27:00.000Z", 3.1, false],
      ["2026-12-09T22:00:00.000Z", 10, false],
      ["2026-12-10T03:02:00.000Z", 10, false],
      ["2026-12-10T08:04:00.000Z", 6.9, false]
    ]);
    expect(onTime.wavesNeeded).toBe(5);
    expect(onTime.expectedUnusedPct).toBe(0);
    expect(onTime.summary).toBe("Time to work. 5 waves to use the 40.0% that is left.");
  });

  it("says how much will expire when it is too late to use everything", () => {
    // Thursday 03:00: a full window, then 3h38m until the hard stop (daytime, but less than six hours
    // before the reset)
    const late = plan({ weekly: 59, now: "2026-12-10T03:00:00Z", config: { workHours: NIGHTS } });
    expect(late.action).toBe("START_WAVE_NOW");
    expect(waves(late)).toEqual([
      ["2026-12-10T03:00:00.000Z", 10, true],
      ["2026-12-10T08:02:00.000Z", 7.3, false]
    ]);
    expect(late.expectedUnusedPct).toBe(22.7);
    expect(late.summary).toContain("Behind schedule: the 2 waves that still fit before the reset use about 17.3%, about 22.7% will expire unused.");

    // A wave never runs past the hard stop
    const lastHour = plan({ weekly: 59, now: "2026-12-10T11:00:00Z" });
    expect(waves(lastHour)).toEqual([["2026-12-10T11:00:00.000Z", 1.3, true]]);
    expect(lastHour.timeline[0]!.endAt?.toISOString()).toBe("2026-12-10T11:40:00.000Z");
    expect(lastHour.expectedUnusedPct).toBe(38.7);
  });

  it("counts only what is left of a rolling window that is already in use", () => {
    // 40% of the window is gone and it resets in two hours: two hours of work, then full windows
    const partial = plan({ weekly: 59, sub: 40, subReset: "2026-12-10T05:00:00.000Z", now: "2026-12-10T03:00:00Z" });
    expect(waves(partial)).toEqual([
      ["2026-12-10T03:00:00.000Z", 4, true],
      ["2026-12-10T05:02:00.000Z", 10, false],
      ["2026-12-10T10:04:00.000Z", 3.2, false]
    ]);
    expect(partial.expectedUnusedPct).toBe(22.8);
    // Nearly spent, the window holds less than two hours of work would burn
    const nearlyFull = plan({ weekly: 59, sub: 90, subReset: "2026-12-10T05:00:00.000Z", now: "2026-12-10T03:00:00Z" });
    expect(waves(nearlyFull)[0]).toEqual(["2026-12-10T03:00:00.000Z", 1, true]);

    // The last wave only burns what is still missing
    const nearlyDone = plan({ weekly: 84, sub: 0, subReset: null, now: "2026-12-10T01:50:00Z" });
    expect(waves(nearlyDone)).toEqual([
      ["2026-12-10T01:50:00.000Z", 10, true],
      ["2026-12-10T06:52:00.000Z", 5, false]
    ]);
    expect(nearlyDone.timeline[1]!.endAt?.toISOString()).toBe("2026-12-10T09:22:00.000Z");
    expect(nearlyDone.expectedUnusedPct).toBe(0);
  });

  it("waits for the next working hours on a working day", () => {
    // Wednesday 10:00: behind schedule, but these hours are the user's
    const daytime = plan({ weekly: 59, sub: 0, subReset: null, now: "2026-12-09T10:00:00Z", config: { workHours: NIGHTS, marginWindows: 0 } });
    expect(daytime.action).toBe("START_WAVE_NOW");
    expect(waves(daytime)).toEqual([
      ["2026-12-09T22:00:00.000Z", 10, false],
      ["2026-12-10T03:02:00.000Z", 10, false],
      ["2026-12-10T08:04:00.000Z", 7.2, false]
    ]);
    expect(daytime.expectedUnusedPct).toBe(12.8);
    // Any time: the same moment is still ahead of the planned start
    const anyHour = plan({ weekly: 59, sub: 0, subReset: null, now: "2026-12-09T10:00:00Z", config: { marginWindows: 0 } });
    expect(anyHour.action).toBe("WAIT_UNTIL_START");
    expect(waves(anyHour)[0]).toEqual(["2026-12-09T15:25:00.000Z", 10, false]);
  });

  it("re-plans later, with fewer waves, when the user consumed quota in the meantime", () => {
    const before = plan({ weekly: 59, now: "2026-12-08T12:00:00Z" });
    const after = plan({ weekly: 84, now: "2026-12-08T12:00:00Z" });
    expect(before.wavesNeeded).toBe(4);
    expect(after.wavesNeeded).toBe(2);
    expect(after.plannedStartAt.getTime()).toBeGreaterThan(before.plannedStartAt.getTime());
    expect(after.plannedStartAt.toISOString()).toBe("2026-12-09T22:55:00.000Z");
  });

  it("needs more hours for an agent measured slower than the windows allow", () => {
    // 15 points left. Filling each 5h window it needs 7.5h; measured at 1 point per hour it needs 15h
    const assumed = plan({ weekly: 84, sub: 0, subReset: null, now: "2026-12-08T12:00:00Z", config: { marginWindows: 0 } });
    expect(assumed.plannedStartAt.toISOString()).toBe("2026-12-10T03:55:00.000Z");
    const measured = plan({
      weekly: 84,
      sub: 0,
      subReset: null,
      now: "2026-12-08T12:00:00Z",
      config: { marginWindows: 0 },
      calibration: { primaryPctPerSubWindow: 10, primaryPctPerHour: 1 }
    });
    expect(measured.plannedStartAt.toISOString()).toBe("2026-12-09T20:25:00.000Z");
    expect(waves(measured).map(([, burn]) => burn)).toEqual([5, 5, 5]);
    // Measured faster than the windows allow, it is still capped by them
    const fast = plan({
      weekly: 84,
      sub: 0,
      subReset: null,
      now: "2026-12-08T12:00:00Z",
      config: { marginWindows: 0 },
      calibration: { primaryPctPerSubWindow: 10, primaryPctPerHour: 50 }
    });
    expect(fast.plannedStartAt.toISOString()).toBe(assumed.plannedStartAt.toISOString());
  });

  it("waits for the rolling window when it is (almost) used up", () => {
    const waiting = plan({ weekly: 59, sub: 96, now: "2026-12-10T02:00:00Z", subReset: "2026-12-10T03:00:00.000Z", config: { marginWindows: 0 } });
    expect(waiting.action).toBe("WAIT_WINDOW_UNLOCK");
    expect(waiting.nextWakeAt?.toISOString()).toBe("2026-12-10T03:02:00.000Z");
    // The plan starts when the window unlocks
    expect(waves(waiting)).toEqual([
      ["2026-12-10T03:02:00.000Z", 10, false],
      ["2026-12-10T08:04:00.000Z", 7.2, false]
    ]);

    // Before the planned start a full window is the user's business, not a reason to wait for it
    const early = plan({ weekly: 59, sub: 100, now: "2026-12-08T12:00:00Z", subReset: "2026-12-08T15:00:00.000Z", config: { marginWindows: 0 } });
    expect(early.action).toBe("WAIT_UNTIL_START");
    expect(early.nextWakeAt?.toISOString()).toBe("2026-12-09T15:25:00.000Z");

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
    // Four minutes before the hard stop (11:40) there is no time for a task: no wave is started
    expect(plan({ weekly: 59, sub: 0, subReset: null, now: "2026-12-10T11:36:00Z" }).action).toBe("STOP_BEFORE_RESET");
    expect(plan({ weekly: 59, sub: 0, subReset: null, now: "2026-12-10T11:30:00Z" }).action).toBe("START_WAVE_NOW");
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
  const plan = (used: number, now: string, config: Record<string, unknown> = {}) =>
    computeExecutionPlan({
      topology: daily(used),
      calibration: { primaryPctPerSubWindow: 10, primaryPctPerHour: 10 },
      config: { timezone: "UTC", ...config },
      now: new Date(now)
    });

  it("plans one continuous session that ends at the hard stop, with a margin", () => {
    // 59 points at 10 per hour: 5h54m of work, 5h of margin and the buffer, over by the hard stop (11:40)
    const waiting = plan(40, "2026-12-10T00:00:00Z");
    expect(waiting.action).toBe("WAIT_UNTIL_START");
    expect(waiting.plannedStartAt.toISOString()).toBe("2026-12-10T00:31:00.000Z");
    expect(waiting.timeline).toHaveLength(1);
    expect(waiting.timeline[0]).toMatchObject({ estimatedBurnPct: 59, workHours: 5.9 });
    expect(waiting.timeline[0]!.endAt?.toISOString()).toBe("2026-12-10T06:25:00.000Z");
    expect(waiting.timeline[0]!.due).toBeUndefined();
    expect(waiting.expectedUnusedPct).toBe(0);
    expect(plan(40, "2026-12-10T00:00:00Z", { marginWindows: 0 }).plannedStartAt.toISOString()).toBe("2026-12-10T05:31:00.000Z");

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
    // Opus: 9 points left, plus the margin (starts Thursday 01:55). Sonnet: 69 left (Tuesday 19:55).
    const early = plan(cascade(90, 30), "2026-12-08T00:00:00Z");
    expect(early.action).toBe("WAIT_UNTIL_START");
    expect(early.selectedModel).toBe("sonnet");
    expect(early.nextWakeAt?.toISOString()).toBe("2026-12-08T19:55:00.000Z");

    const sonnetDue = plan(cascade(90, 30), "2026-12-09T01:00:00Z");
    expect(sonnetDue.action).toBe("START_WAVE_NOW");
    expect(sonnetDue.selectedModel).toBe("sonnet");

    const opusDue = plan(cascade(90, 60), "2026-12-10T07:00:00Z");
    expect(opusDue.action).toBe("START_WAVE_NOW");
    expect(opusDue.selectedModel).toBe("opus");
  });

  it("plans each model pool with its own measured rate", () => {
    // Sonnet measured at 20 points per window needs half the hours: it starts on Wednesday
    const topology = cascade(90, 30);
    const measured = computeExecutionPlan({
      topology,
      calibration: { primaryPctPerSubWindow: 10, pools: { sonnet: { primaryPctPerSubWindow: 20 } } },
      config: { timezone: "UTC" },
      now: new Date("2026-12-08T00:00:00Z")
    });
    expect(measured.selectedModel).toBe("sonnet");
    expect(measured.nextWakeAt?.toISOString()).toBe("2026-12-09T13:10:00.000Z");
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

  describe("with hours shared with the user", () => {
    // Sunday: own hours until 06:00 and in the last 3h before the reset at 18:00, shared in between
    const SHARED = WorkHoursSchema.parse({
      weekdays: ["21:00-09:00"],
      weekend: ["21:00-06:00"],
      anytime_before_reset_hours: 3,
      shared: { weekend: ["06:00-15:00"], window_pct: 50 }
    });
    const sunday = (time: string) => `2026-12-27T${time}:00.000Z`;
    const waves = (p: ReturnType<typeof computeExecutionPlan>) =>
      p.timeline.map((w) => [w.plannedStartAt.toISOString(), w.estimatedBurnPct, w.due ?? false]);
    const planAt = (time: string, weekly: number, sub: number, subReset: string | null, pctPerWindow = 10) =>
      computeExecutionPlan({
        topology: classifyTopology([
          bucket({ id: "sub", role: "sub_window", durationHours: 5, usedPct: sub, resetAt: subReset && sunday(subReset) }),
          bucket({ id: "weekly", usedPct: weekly, resetAt: sunday("18:00") })
        ]),
        calibration: { primaryPctPerSubWindow: pctPerWindow },
        config: { timezone: "UTC", workHours: SHARED },
        now: new Date(sunday(time))
      });

    it("fills only its part of each window, and the rest once the hours are its own again", () => {
      const plan = planAt("06:00", 30, 0, null);
      expect(plan.action).toBe("START_WAVE_NOW");
      expect(waves(plan)).toEqual([
        [sunday("06:00"), 5, true],
        // 11:02-13:32 up to half of the window, then again from 15:00 to its end at 16:02
        [sunday("11:02"), 7.1, false],
        [sunday("16:04"), 3.2, false]
      ]);
      expect(plan.timeline[0]!.endAt?.toISOString()).toBe(sunday("08:30"));
      expect(plan.timeline[1]!.endAt?.toISOString()).toBe(sunday("16:02"));
    });

    it("waits when the window is used up to its part, whoever used it", () => {
      const nextWindow = planAt("09:00", 40, 55, "11:00");
      expect(nextWindow.action).toBe("START_WAVE_NOW");
      expect(waves(nextWindow)[0]).toEqual([sunday("11:02"), 7.1, false]);
      // The window outlives the shared hours, and even the reset: the rest of it is used from 15:00
      const sameWindow = planAt("14:00", 40, 60, "18:30");
      expect(sameWindow.action).toBe("START_WAVE_NOW");
      expect(waves(sameWindow)).toEqual([[sunday("15:00"), 4, false]]);
    });

    it("leaves the same part of the cycle quota, by the measured size of a window", () => {
      // One window is worth 30 points: 15 of the last ones stay with the user until 15:00
      const plan = planAt("06:00", 78, 0, null, 30);
      expect(waves(plan)).toEqual([
        [sunday("06:00"), 6, true],
        [sunday("15:00"), 15, false]
      ]);
      expect(waves(planAt("11:00", 85, 0, null, 30))[0]).toEqual([sunday("15:00"), 14, false]);
    });

    it("does not count where there is no rolling window to share", () => {
      const plan = computeExecutionPlan({
        topology: classifyTopology([bucket({ id: "weekly", usedPct: 30, resetAt: sunday("18:00") })]),
        calibration: { primaryPctPerSubWindow: 10, primaryPctPerHour: 4 },
        config: { timezone: "UTC", workHours: SHARED },
        now: new Date(sunday("10:00"))
      });
      expect(plan.timeline[0]!.plannedStartAt.toISOString()).toBe(sunday("15:00"));
    });
  });
});
