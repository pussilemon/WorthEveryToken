import { describe, it, expect } from "vitest";
import { computeWavePlan, computeExecutionPlan } from "../src/scheduler/wave-planner.js";
import { classifyTopology } from "../src/scheduler/quota-topology.js";
import { WorkHoursSchema } from "../src/config/schema.js";

describe("WavePlanner", () => {
  const weeklyResetAt = new Date("2026-11-30T08:00:00.000Z"); // Monday 08:00 UTC

  it("calculates exact user scenario: 27% quota left / 9% per wave -> 3 waves ending at the hard stop", () => {
    // 16 hours before reset
    const now = new Date(weeklyResetAt.getTime() - 16 * 3600_000);

    const plan = computeWavePlan({
      now,
      weeklyUsedPct: 72,
      weeklyResetAt,
      window5hUsedPct: 20,
      window5hResetAt: null,
      weeklyPctPer5hWave: 9,
      config: {
        targetWeeklyBurnPct: 99,
        windowHours: 5,
        waveBufferMinutes: 15,
        hardStopBeforeResetMinutes: 10,
        marginWindows: 0
      }
    });

    expect(plan.remainingPct).toBe(27);
    expect(plan.wavesNeeded).toBe(3);

    // Lead time: 3 * 5h + 15m = 15h 15m, counted back from the hard stop (10 minutes before the reset)
    const expectedPlannedStart = new Date(weeklyResetAt.getTime() - (15 * 3600_000 + 25 * 60_000));
    expect(plan.plannedStartAt.toISOString()).toBe(expectedPlannedStart.toISOString());

    // Since now (Reset - 16h) < plannedStartAt (Reset - 15h15m), action must be WAIT_UNTIL_START
    expect(plan.action).toBe("WAIT_UNTIL_START");
    expect(plan.nextWakeAt?.toISOString()).toBe(expectedPlannedStart.toISOString());
    expect(plan.timeline.length).toBe(3);
    expect(plan.timeline[0]?.waveIndex).toBe(1);
    expect(plan.timeline[1]?.waveIndex).toBe(2);
    expect(plan.timeline[2]?.waveIndex).toBe(3);

    // One window of margin (the default) asks for 9 points more: 5h earlier, already behind us here
    const withMargin = computeWavePlan({
      now,
      weeklyUsedPct: 72,
      weeklyResetAt,
      window5hUsedPct: 20,
      window5hResetAt: null,
      weeklyPctPer5hWave: 9,
      config: { hardStopBeforeResetMinutes: 10 }
    });
    expect(withMargin.action).toBe("START_WAVE_NOW");
    expect(withMargin.wavesNeeded).toBe(3);
  });

  it("triggers START_WAVE_NOW when now is between plannedStartAt and hardStopAt", () => {
    // Exactly at Reset - 15h (after plannedStartAt Reset - 15h15m)
    const now = new Date(weeklyResetAt.getTime() - 15 * 3600_000);

    const plan = computeWavePlan({
      now,
      weeklyUsedPct: 72,
      weeklyResetAt,
      window5hUsedPct: 10,
      window5hResetAt: null,
      weeklyPctPer5hWave: 9
    });

    expect(plan.action).toBe("START_WAVE_NOW");
    expect(plan.waveIndex).toBe(1);
    expect(plan.wavesNeeded).toBe(3);
  });

  it("triggers WAIT_WINDOW_UNLOCK when current 5-hour window is saturated (>= 98%)", () => {
    const now = new Date(weeklyResetAt.getTime() - 14 * 3600_000);
    const window5hResetAt = new Date(now.getTime() + 2 * 3600_000); // resets in 2 hours

    const plan = computeWavePlan({
      now,
      weeklyUsedPct: 75,
      weeklyResetAt,
      window5hUsedPct: 99,
      window5hResetAt,
      weeklyPctPer5hWave: 9
    });

    expect(plan.action).toBe("WAIT_WINDOW_UNLOCK");
    // Next wake is window5hResetAt + 2m
    expect(plan.nextWakeAt?.getTime()).toBe(window5hResetAt.getTime() + 2 * 60_000);
  });

  it("triggers STOP_BEFORE_RESET inside the 10-minute pre-reset buffer", () => {
    // 5 minutes before weekly reset
    const now = new Date(weeklyResetAt.getTime() - 5 * 60_000);

    const plan = computeWavePlan({
      now,
      weeklyUsedPct: 60,
      weeklyResetAt,
      window5hUsedPct: 0,
      window5hResetAt: null,
      weeklyPctPer5hWave: 9,
      config: {
        hardStopBeforeResetMinutes: 10
      }
    });

    expect(plan.action).toBe("STOP_BEFORE_RESET");
    expect(plan.wavesNeeded).toBe(0);
  });

  it("triggers QUOTA_ALREADY_BURNED when remaining quota is <= 1%", () => {
    const now = new Date(weeklyResetAt.getTime() - 12 * 3600_000);

    const plan = computeWavePlan({
      now,
      weeklyUsedPct: 98.5,
      weeklyResetAt,
      window5hUsedPct: 10,
      window5hResetAt: null,
      weeklyPctPer5hWave: 9,
      config: {
        targetWeeklyBurnPct: 99
      }
    });

    expect(plan.action).toBe("QUOTA_ALREADY_BURNED");
    expect(plan.wavesNeeded).toBe(0);
  });

  it("enforces FAIL_CLOSED_UNKNOWN_RESET on UNKNOWN topology", () => {
    const now = new Date("2026-12-07T10:00:00.000Z");
    const plan = computeExecutionPlan({
      topology: classifyTopology([]),
      calibration: { primaryPctPerSubWindow: 10 },
      config: {},
      now
    });

    expect(plan.action).toBe("FAIL_CLOSED_UNKNOWN_RESET");
    expect(plan.nextWakeAt).toBeNull();
  });

  it("handles ROLLING_ONLY saturated window and timezone-aware quiet hours accurately", () => {
    const rollingReset = new Date("2026-12-07T19:00:00.000Z");
    const daytimeNow = new Date("2026-12-07T14:00:00.000Z");

    // 1. Saturated rolling window -> WAIT_WINDOW_UNLOCK
    const satTopo = classifyTopology([
      {
        id: "rolling_5h",
        role: "sub_window",
        scope: "account",
        model: null,
        windowType: "rolling",
        durationHours: 5,
        usedPct: 99,
        resetAt: rollingReset.toISOString(),
        confidence: "high"
      }
    ]);
    const satPlan = computeExecutionPlan({
      topology: satTopo,
      calibration: { primaryPctPerSubWindow: 10 },
      config: { timezone: "UTC", hardStopBeforeResetMinutes: 10 },
      now: daytimeNow
    });
    expect(satPlan.action).toBe("WAIT_WINDOW_UNLOCK");
    expect(satPlan.nextWakeAt?.toISOString()).toBe("2026-12-07T19:02:00.000Z");

    // 2. Active rolling quota during the user's hours (UTC) -> WAIT_UNTIL_START until 22:00Z
    const availTopo = classifyTopology([
      {
        id: "rolling_5h",
        role: "sub_window",
        scope: "account",
        model: null,
        windowType: "rolling",
        durationHours: 5,
        usedPct: 25,
        resetAt: rollingReset.toISOString(),
        confidence: "high"
      }
    ]);
    const quietPlan = computeExecutionPlan({
      topology: availTopo,
      calibration: { primaryPctPerSubWindow: 10 },
      config: {
        timezone: "UTC",
        hardStopBeforeResetMinutes: 10,
        workHours: WorkHoursSchema.parse({ weekdays: ["22:00-08:00"], weekend: ["00:00-24:00"], anytime_before_reset_hours: 0 })
      },
      now: daytimeNow
    });
    expect(quietPlan.action).toBe("WAIT_UNTIL_START");
    expect(quietPlan.nextWakeAt?.toISOString()).toBe("2026-12-07T22:00:00.000Z");
    expect(quietPlan.hardStopAt.toISOString()).toBe("2026-12-07T18:50:00.000Z");
  });

  it("allows daytime execution in TWO_TIER_WINDOW when reset is within anytime_before_reset_hours", () => {
    const resetSoon = new Date("2026-12-07T17:00:00.000Z"); // 3 hours away
    const now = new Date("2026-12-07T14:00:00.000Z");
    const topo = classifyTopology([
      {
        id: "weekly_all",
        role: "primary",
        scope: "account",
        model: null,
        windowType: "fixed",
        durationHours: 168,
        usedPct: 70,
        resetAt: resetSoon.toISOString(),
        confidence: "high"
      },
      {
        id: "rolling_5h",
        role: "sub_window",
        scope: "account",
        model: null,
        windowType: "rolling",
        durationHours: 5,
        usedPct: 10,
        resetAt: new Date("2026-12-07T18:00:00.000Z").toISOString(),
        confidence: "high"
      }
    ]);

    const plan = computeExecutionPlan({
      topology: topo,
      calibration: { primaryPctPerSubWindow: 15 },
      config: {
        timezone: "UTC",
        workHours: WorkHoursSchema.parse({ weekdays: ["22:00-08:00"], weekend: ["00:00-24:00"], anytime_before_reset_hours: 6 })
      },
      now
    });

    expect(plan.action).toBe("START_WAVE_NOW");
  });
});
