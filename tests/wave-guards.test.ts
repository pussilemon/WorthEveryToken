import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { createWaveGuards } from "../src/scheduler/wave-guards.js";
import { GlobalConfigSchema } from "../src/config/schema.js";
import { bucket, makeAdapter, twoTierBuckets, usageOf } from "./helpers.js";

const config = GlobalConfigSchema.parse({ provider: "custom", schedule: { work_hours: { weekdays: ["00:00-24:00"] } } });

function guardsFor(params: {
  weekly?: number;
  sub?: number;
  weeklyResetInHours?: number;
  subResetInHours?: number | null;
  probe?: () => ReturnType<typeof usageOf>;
  extra?: Partial<Parameters<typeof createWaveGuards>[0]>;
}) {
  const now = new Date();
  const initial = usageOf(
    twoTierBuckets({
      now,
      weeklyUsedPct: params.weekly ?? 40,
      weeklyResetInHours: params.weeklyResetInHours ?? 48,
      subUsedPct: params.sub ?? 10,
      subResetInHours: params.subResetInHours
    })
  );
  const adapter = makeAdapter({ probeUsage: async () => (params.probe ? params.probe() : initial) });
  const guards = createWaveGuards({
    adapter,
    globalConfig: config,
    repoPath: process.cwd(),
    activityGuard: false,
    initialUsage: initial,
    ...params.extra
  });
  return { guards, adapter, now, initial };
}

describe("wave guards", () => {
  it("lets the wave continue while there is quota and time", async () => {
    const { guards } = guardsFor({});
    expect(await guards.onBeforeTaskCheck()).toEqual({ allowed: true });
    expect(guards.live()).toMatchObject({ primaryUsedPct: 40, subUsedPct: 10, cycleUsedPct: 40, peakUsedPct: 40 });
  });

  it("stops before the rolling window runs dry and says when it unlocks", async () => {
    const { guards, now } = guardsFor({ sub: 95, subResetInHours: 2 });
    const check = await guards.onBeforeTaskCheck();
    expect(check.allowed).toBe(false);
    expect(check.outcome).toBe("RATE_LIMITED_5H");
    expect(check.reason).toContain("95.0%");
    expect(Date.parse(check.resetAt!)).toBe(now.getTime() + 2 * 3600_000);

    const unknownReset = await guardsFor({ sub: 99, subResetInHours: null }).guards.onBeforeTaskCheck();
    expect(unknownReset.outcome).toBe("RATE_LIMITED_5H");
    expect(unknownReset.resetAt).toBeUndefined();
  });

  it("ends the wave when the cycle target is reached", async () => {
    const check = await guardsFor({ weekly: 99, sub: 99 }).guards.onBeforeTaskCheck();
    expect(check).toMatchObject({ allowed: false, outcome: "TARGET_REACHED" });
    expect(check.reason).toContain("target 99%");
  });

  it("never starts work in the last minutes before the reset", async () => {
    // 20 minutes of hard stop plus a 6 minute task reserve: 25 minutes before the reset is too late
    const tooLate = await guardsFor({ weeklyResetInHours: 25 / 60 }).guards.onBeforeTaskCheck();
    expect(tooLate).toMatchObject({ allowed: false, outcome: "HARD_STOP_REACHED" });

    const explicit = await guardsFor({ extra: { hardStopAt: new Date(Date.now() + 2 * 60_000) } }).guards.onBeforeTaskCheck();
    expect(explicit.outcome).toBe("HARD_STOP_REACHED");

    // A manual session is not bound to the pre-reset window
    const manual = await guardsFor({ weeklyResetInHours: 25 / 60, extra: { preResetHardStop: false } }).guards.onBeforeTaskCheck();
    expect(manual.allowed).toBe(true);
  });

  it("notices that the quota was renewed while the wave was running", async () => {
    const now = new Date();
    const locked = new Date(now.getTime() + 48 * 3600_000);
    const renewed = usageOf(twoTierBuckets({ now, weeklyUsedPct: 1, weeklyResetInHours: 48 + 168, subUsedPct: 0 }));
    const { guards } = guardsFor({
      probe: () => renewed,
      extra: { lockedCycleResetAt: locked, cyclePeakUsedPct: 40, probeIntervalMs: 0 }
    });
    const check = await guards.onBeforeTaskCheck();
    expect(check).toMatchObject({ allowed: false, outcome: "EARLY_RESET_DETECTED" });

    const passed = await guardsFor({ extra: { lockedCycleResetAt: new Date(now.getTime() - 1000) } }).guards.onBeforeTaskCheck();
    expect(passed.outcome).toBe("EARLY_RESET_DETECTED");
  });

  it("re-reads the quota at most once per interval and keeps the last figures when a probe fails", async () => {
    let weekly = 40;
    let fail = false;
    const now = new Date();
    const probe = () => {
      if (fail) throw new Error("offline");
      return usageOf(twoTierBuckets({ now, weeklyUsedPct: weekly, weeklyResetInHours: 48, subUsedPct: 10 }));
    };

    const throttled = guardsFor({ probe });
    await throttled.guards.onBeforeTaskCheck();
    await throttled.guards.onBeforeTaskCheck();
    expect(throttled.adapter.calls.probes).toBe(0);

    const eager = guardsFor({ probe, extra: { probeIntervalMs: 0 } });
    weekly = 70;
    await eager.guards.onBeforeTaskCheck();
    expect(eager.adapter.calls.probes).toBe(1);
    expect(eager.guards.live().primaryUsedPct).toBe(70);

    fail = true;
    expect((await eager.guards.onBeforeTaskCheck()).allowed).toBe(true);
    expect(eager.guards.live().primaryUsedPct).toBe(70);

    fail = false;
    weekly = 99.5;
    await eager.guards.refresh(true);
    expect((await eager.guards.onBeforeTaskCheck()).outcome).toBe("TARGET_REACHED");
  });

  it("leaves the user a part of the window, and of the cycle quota, in the shared hours", async () => {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "wet-shared-"));
    const allDay = ["00:00-24:00"];
    const shared = GlobalConfigSchema.parse({
      provider: "custom",
      schedule: { work_hours: { weekdays: [], weekend: [], anytime_before_reset_hours: 3, shared: { weekdays: allDay, weekend: allDay, window_pct: 50 } } }
    });
    const check = (params: { weekly?: number; sub?: number; weeklyResetInHours?: number }) =>
      guardsFor({ ...params, extra: { globalConfig: shared, repoPath, activityGuard: true, pctPerWindow: 20 } }).guards.onBeforeTaskCheck();
    try {
      expect(await check({ sub: 49 })).toEqual({ allowed: true });
      // Not a rate limit: the wave must be able to go on in the same window later
      const full = await check({ sub: 50 });
      expect(full).toMatchObject({ allowed: false, outcome: "YIELDED_TO_USER" });
      expect(full.reason).toContain("rolling window at 50.0%, from 50% on it is left to you");
      // Half a window is worth 10 points of the cycle: from 89% on (target 99%) they are the user's
      expect((await check({ weekly: 88 })).allowed).toBe(true);
      expect((await check({ weekly: 89 })).reason).toContain("cycle quota at 89.0%, from 89.0% on it is left to you");
      // In the last hours before the reset nothing is held back
      expect((await check({ sub: 80, weekly: 95, weeklyResetInHours: 2 })).allowed).toBe(true);
    } finally {
      fs.rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it("uses the figures the provider reports while it works", async () => {
    const { guards, adapter, initial } = guardsFor({});
    const sub = initial.buckets.find((b) => b.role === "sub_window")!;
    const primary = initial.buckets.find((b) => b.role === "primary")!;
    guards.onUsageObserved([
      { ...sub, usedPct: 97, resetAt: null },
      { ...primary, usedPct: 55 }
    ]);
    const check = await guards.onBeforeTaskCheck();
    expect(check.outcome).toBe("RATE_LIMITED_5H");
    // The reset time known from the probe is kept when the live event does not carry one
    expect(check.resetAt).toBe(sub.resetAt);
    // Fresh figures from the provider make an extra probe unnecessary
    expect(adapter.calls.probes).toBe(0);
    expect(guards.live()).toMatchObject({ primaryUsedPct: 55, peakUsedPct: 55 });
  });

  it("skips quota thresholds when the provider reports nothing at all", async () => {
    const adapter = makeAdapter();
    const guards = createWaveGuards({ adapter, globalConfig: config, repoPath: process.cwd(), activityGuard: false, probeIntervalMs: 0 });
    expect(await guards.onBeforeTaskCheck()).toEqual({ allowed: true });
    expect(guards.live().primaryUsedPct).toBeNull();
  });

  it("watches the pool of the selected model on accounts with per-model caps", async () => {
    const now = new Date();
    const at = (h: number) => new Date(now.getTime() + h * 3600_000).toISOString();
    const buckets = [
      bucket({ id: "session", role: "sub_window", durationHours: 5, usedPct: 10, resetAt: at(3) }),
      bucket({ id: "weekly_all", usedPct: 30, resetAt: at(60) }),
      bucket({ id: "weekly_opus", model: "opus", usedPct: 99.4, resetAt: at(60) }),
      bucket({ id: "weekly_sonnet", model: "sonnet", usedPct: 30, resetAt: at(60) })
    ];
    const make = (selectedModel: string) =>
      createWaveGuards({
        adapter: makeAdapter(),
        globalConfig: config,
        repoPath: process.cwd(),
        activityGuard: false,
        initialUsage: usageOf(buckets),
        selectedModel
      });
    expect((await make("opus").onBeforeTaskCheck()).outcome).toBe("TARGET_REACHED");
    expect((await make("sonnet").onBeforeTaskCheck()).allowed).toBe(true);
  });

  it("stops as soon as the user pauses or disarms the project", async () => {
    let request: string | null = null;
    const { guards } = guardsFor({ extra: { shouldStop: () => request } });
    expect((await guards.onBeforeTaskCheck()).allowed).toBe(true);
    request = "The project was paused while the wave was running";
    expect(await guards.onBeforeTaskCheck()).toEqual({ allowed: false, outcome: "STOPPED", reason: request });
  });
});
