import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectCycleRollover, isPidAlive, runWatchTick } from "../src/scheduler/watcher.js";
import {
  armProject,
  getRunLockPath,
  loadMachineState,
  tryAcquireRunLock,
  releaseRunLock,
  updateActiveProject
} from "../src/config/global-store.js";
import { getWetDir, loadBacklog, saveBacklog } from "../src/config/loader.js";
import { runManualSession } from "../src/core/manual-run.js";
import type { ActiveProject } from "../src/config/schema.js";
import {
  fakeProviderConfig,
  git,
  initRepo,
  makeBacklog,
  makeTask,
  rawTask,
  readFakeState,
  removeDir,
  writeFakeState,
  writeGlobalConfig,
  type FakeProviderState
} from "./helpers.js";

const HOUR = 3600_000;

describe("cycle rollover detection", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const project = (fields: Partial<ActiveProject>) =>
    ({ lockedCycleResetAt: null, cyclePeakUsedPct: null, status: "armed", nextWakeAt: null, ...fields }) as ActiveProject;

  it("keeps the cycle while its reset is still ahead and the figures are consistent", () => {
    const locked = project({ lockedCycleResetAt: "2026-12-08T12:00:00.000Z", cyclePeakUsedPct: 60 });
    expect(detectCycleRollover(locked, { resetAt: new Date("2026-12-08T12:00:00Z"), usedPct: 62 }, now)).toBeNull();
    // Small differences in the reported reset time and usage are noise
    expect(detectCycleRollover(locked, { resetAt: new Date("2026-12-08T12:40:00Z"), usedPct: 45 }, now)).toBeNull();
    expect(detectCycleRollover(locked, { resetAt: null, usedPct: null }, now)).toBeNull();
    expect(detectCycleRollover(project({}), { resetAt: new Date("2026-12-08T12:00:00Z"), usedPct: 10 }, now)).toBeNull();
  });

  it("recognises a new cycle by the clock, a later reset or a sharp drop in usage", () => {
    const locked = project({ lockedCycleResetAt: "2026-12-08T12:00:00.000Z", cyclePeakUsedPct: 60 });
    expect(detectCycleRollover(project({ lockedCycleResetAt: "2026-12-07T11:00:00.000Z" }), { resetAt: null, usedPct: null }, now)).toContain(
      "reset time of the previous cycle has passed"
    );
    expect(detectCycleRollover(locked, { resetAt: new Date("2026-12-15T12:00:00Z"), usedPct: 60 }, now)).toContain("renewed early");
    expect(detectCycleRollover(locked, { resetAt: new Date("2026-12-08T12:00:00Z"), usedPct: 40 }, now)).toContain("usage dropped sharply");
  });

  it("retries a finished cycle without a known reset once its stand-by period is over", () => {
    const standingBy = project({ status: "completed_cycle", nextWakeAt: "2026-12-07T18:00:00.000Z" });
    expect(detectCycleRollover(standingBy, { resetAt: null, usedPct: null }, now)).toBeNull();
    expect(detectCycleRollover(standingBy, { resetAt: null, usedPct: null }, new Date("2026-12-07T18:00:01Z"))).toContain("stand-by period");
    expect(detectCycleRollover(project({ status: "completed_cycle" }), { resetAt: null, usedPct: null }, now)).toContain("stand-by period");
    expect(detectCycleRollover(project({ status: "armed" }), { resetAt: null, usedPct: null }, now)).toBeNull();
  });
});

describe("watcher tick", () => {
  let wetHome: string;
  let repo: string;
  let stateFile: string;
  const saved: Record<string, string | undefined> = {};

  const project = (): ActiveProject => loadMachineState().activeProject!;
  const fake = (): FakeProviderState => readFakeState(stateFile);
  const patchFake = (fields: Partial<FakeProviderState>) => fs.writeFileSync(stateFile, JSON.stringify({ ...fake(), ...fields }, null, 2));
  /** Provider runs of one kind that actually did work (refused ones are recorded as "rate_limited") */
  const runsOf = (mode: string) => (fake().runs ?? []).filter((r) => r.mode === mode && r.result !== "rate_limited");
  const backlog = () => loadBacklog(path.join(repo, ".wet", "tasks.json"))!;
  const tick = (options: Parameters<typeof runWatchTick>[0] = {}) => runWatchTick({ ignoreActivity: true, ...options });
  const minutesFromNow = (iso: string | null | undefined) => (new Date(iso!).getTime() - Date.now()) / 60_000;
  const tasks = (...names: Array<[string, string]>) => names.map(([title, file], i) => rawTask(title, [file], { id: `X-${i}` }));

  beforeEach(async () => {
    for (const key of ["WET_HOME", "FAKE_PROVIDER_STATE"]) saved[key] = process.env[key];
    wetHome = fs.mkdtempSync(path.join(os.tmpdir(), "wet-watcher-home-"));
    process.env.WET_HOME = wetHome;
    stateFile = path.join(wetHome, "fake-provider.json");
    process.env.FAKE_PROVIDER_STATE = stateFile;
    writeGlobalConfig(wetHome, fakeProviderConfig());
    writeFakeState(stateFile);
    repo = await initRepo("wet-watcher-repo-");
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    removeDir(wetHome);
    removeDir(repo);
  });

  it("does nothing without an armed project, or while the project is paused", async () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(99999999)).toBe(false);
    expect(await tick()).toEqual({ executed: false, action: "NONE", reason: "No active project" });

    armProject(repo);
    updateActiveProject({ status: "paused" });
    expect(await tick()).toMatchObject({ executed: false, action: "PAUSED" });
    expect(project().lastTickAt).toBeNull();
    expect(fake().runs).toEqual([]);
  });

  it("never runs two waves at once", async () => {
    armProject(repo);
    // Another live wet process (here: our parent) holds the run lock
    fs.writeFileSync(getRunLockPath(), JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }));
    const result = await tick();
    expect(result).toMatchObject({ executed: false, action: "RUNNING" });
    expect(result.reason).toContain(String(process.ppid));
    expect(project().status).toBe("armed");
    expect(fs.existsSync(getRunLockPath())).toBe(true);

    // A lock left behind by a process that no longer exists is taken over
    fs.writeFileSync(getRunLockPath(), JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString() }));
    patchFake({ weeklyResetAtMs: Date.now() + 100 * HOUR });
    expect((await tick()).action).toBe("WAIT_UNTIL_START");
    expect(fs.existsSync(getRunLockPath())).toBe(false);
    expect(loadMachineState().activeRunPid).toBeNull();

    expect(tryAcquireRunLock(process.pid).acquired).toBe(true);
    releaseRunLock(process.pid);
  });

  it("reports a repository that disappeared", async () => {
    armProject(repo);
    fs.rmSync(repo, { recursive: true, force: true });
    const result = await tick();
    expect(result).toMatchObject({ executed: false, action: "ERROR" });
    expect(result.reason).toContain("does not exist");
    expect(project().lastRunError).toContain("does not exist");
  });

  it("burns nothing when neither the quota nor a confirmed schedule is known", async () => {
    armProject(repo);
    patchFake({ usageUnavailable: true });
    const result = await tick();
    expect(result).toMatchObject({ executed: false, action: "FAIL_CLOSED_UNKNOWN_RESET" });
    expect(result.reason).toContain("printed no recognisable quota figures");
    expect(project()).toMatchObject({ status: "armed", nextWakeAt: null, lockedCycleResetAt: null });
    expect(project().lastOutcome).toContain("FAIL_CLOSED_UNKNOWN_RESET");
    expect(fake().runs).toEqual([]);
  });

  it("waits for the planned start, for the rolling window, and stands by when nothing is left to burn", async () => {
    armProject(repo);

    // 60 points to burn plus one window of margin, at 10 per window (2 an hour): 35 hours of work
    // and the 15-minute buffer before the hard stop, 20 minutes before a reset 100 hours away
    patchFake({ weeklyUsedPct: 39, weeklyResetAtMs: Date.now() + 100 * HOUR });
    const waiting = await tick();
    expect(waiting).toMatchObject({ executed: false, action: "WAIT_UNTIL_START" });
    expect(project().status).toBe("armed");
    expect(minutesFromNow(project().nextWakeAt) / 60).toBeGreaterThan(64.25);
    expect(minutesFromNow(project().nextWakeAt) / 60).toBeLessThan(64.5);
    expect(minutesFromNow(project().lockedCycleResetAt) / 60).toBeCloseTo(100, 0);
    expect(project().cyclePeakUsedPct).toBe(39);
    expect(loadMachineState().lastKnownUsage?.buckets).toHaveLength(2);

    // The provider cannot be reached for a while: the last figures are still a sound basis
    patchFake({ usageUnavailable: true });
    expect((await tick()).action).toBe("WAIT_UNTIL_START");
    expect(loadMachineState().lastKnownUsage?.buckets).toHaveLength(2);
    patchFake({ usageUnavailable: false });

    // Time to work, but the 5-hour window is nearly used up by the user
    patchFake({ weeklyResetAtMs: Date.now() + 20 * HOUR, subUsedPct: 97, subResetAtMs: Date.now() + 1.5 * HOUR });
    const locked = await tick();
    expect(locked).toMatchObject({ executed: false, action: "WAIT_WINDOW_UNLOCK" });
    expect(project().status).toBe("waiting_window_reset");
    expect(minutesFromNow(project().nextWakeAt)).toBeGreaterThan(90);
    expect(minutesFromNow(project().nextWakeAt)).toBeLessThan(94);

    // Nothing left to burn in this cycle
    patchFake({ weeklyUsedPct: 99.5, subUsedPct: 0 });
    expect(await tick()).toMatchObject({ executed: false, action: "QUOTA_ALREADY_BURNED" });
    expect(project().status).toBe("completed_cycle");
    expect(await tick()).toMatchObject({ executed: false, action: "CYCLE_COMPLETED" });
    expect(fake().runs).toEqual([]);
  });

  it("does not start in the last minutes before the reset", async () => {
    armProject(repo);
    patchFake({ weeklyUsedPct: 50, weeklyResetAtMs: Date.now() + 12 * 60_000 });
    expect(await tick()).toMatchObject({ executed: false, action: "STOP_BEFORE_RESET" });
    expect(project().status).toBe("completed_cycle");
    expect(fake().runs).toEqual([]);
  });

  it("waits for the night on a working day, unless told to ignore it", async () => {
    writeGlobalConfig(
      wetHome,
      fakeProviderConfig({ schedule: { work_hours: { weekdays: ["22:00-08:00"], weekend: ["00:00-24:00"], anytime_before_reset_hours: 6 } } })
    );
    armProject(repo);
    // Next Wednesday at 10:00, twenty hours before the reset and far behind schedule
    const wednesday = new Date();
    wednesday.setDate(wednesday.getDate() + ((3 - wednesday.getDay() + 7) % 7 || 7));
    wednesday.setHours(10, 0, 0, 0);
    patchFake({ weeklyUsedPct: 40, weeklyResetAtMs: wednesday.getTime() + 20 * HOUR, subUsedPct: 0, subResetAtMs: wednesday.getTime() + 5 * HOUR });

    const waiting = await runWatchTick({ now: wednesday });
    expect(waiting).toMatchObject({ executed: false, action: "WAIT_WORKING_HOURS" });
    expect(waiting.reason).toContain("Outside the working hours: the next wave is planned for");
    const tonight = new Date(wednesday);
    tonight.setHours(22, 0, 0, 0);
    expect(project()).toMatchObject({ status: "armed", nextWakeAt: tonight.toISOString() });
    expect(project().lastOutcome).toContain("WAIT_WORKING_HOURS");
    expect(fake().runs).toEqual([]);

    // `wet watch --ignore-activity` works right away
    const forced = await runWatchTick({ now: wednesday, ignoreActivity: true });
    expect(forced).toMatchObject({ executed: true, action: "COMPLETED" });
    expect(runsOf("audit").length).toBeGreaterThan(0);
  });

  it("yields to the developer instead of working next to them", async () => {
    armProject(repo);
    // The repository was committed to seconds ago: someone is working here
    const result = await runWatchTick();
    expect(result).toMatchObject({ executed: false, action: "YIELDED_TO_USER" });
    expect(project().status).toBe("yielded_to_user");
    expect(minutesFromNow(project().nextWakeAt)).toBeGreaterThan(14);
    expect(minutesFromNow(project().nextWakeAt)).toBeLessThan(16);
    expect(fake().runs).toEqual([]);

    // It keeps count of how long it has been stepping aside, so a forgotten session gets noticed
    const since = project().yieldingSince!;
    expect(Math.abs(minutesFromNow(since))).toBeLessThan(1);
    const later = new Date(Date.now() + 30 * 60_000);
    expect((await runWatchTick({ now: later })).action).toBe("YIELDED_TO_USER");
    expect(project().yieldingSince).toBe(since);
    // Anything else ends the count
    patchFake({ weeklyResetAtMs: Date.now() + 100 * HOUR });
    expect((await runWatchTick()).action).toBe("WAIT_UNTIL_START");
    expect(project().yieldingSince).toBeNull();
  });

  it(
    "works through a whole quota cycle: wave, window limit, wait, resume, target reached, next cycle",
    async () => {
      armProject(repo);
      writeFakeState(stateFile, {
        weeklyUsedPct: 80,
        weeklyResetAtMs: Date.now() + 4 * HOUR,
        subUsedPct: 0,
        subResetAtMs: Date.now() + 1 * HOUR,
        burn: { weekly: 4, sub: 30 },
        audits: [
          { tasks: tasks(["Tidy util", "src/util.js"], ["Tidy app", "src/app.js"], ["Tidy math", "src/math.js"]), suggestions: [{ title: "Rename the package", area: "dx" }] },
          { tasks: tasks(["Add a util test", "src/util.js"]) }
        ]
      });
      const headBefore = await git(repo, "rev-parse", "HEAD");

      // --- Wave 1: audit, three tasks, then the 5-hour window is exhausted
      const wave1 = await tick();
      expect(wave1).toMatchObject({ executed: true, action: "RATE_LIMITED_5H" });
      expect(fake().runs!.map((r) => r.result ?? r.mode)).toEqual(["audit", "exec", "exec", "exec", "rate_limited"]);
      expect(runsOf("audit")[0]!.lens).toBe("Correctness & Security");
      let state = project();
      expect(state.status).toBe("waiting_window_reset");
      expect(minutesFromNow(state.nextWakeAt)).toBeGreaterThan(60);
      expect(minutesFromNow(state.nextWakeAt)).toBeLessThan(64);
      expect(state).toMatchObject({ auditPassCount: 1, breakerTrips: 0, lastRunError: null, lastWaveWeeklyPctBefore: 80, cyclePeakUsedPct: 96 });
      expect(state.auditBranch).toMatch(/^ai-weekend-audit-\d{8}$/);
      expect(state.lastOutcome).toContain("RATE_LIMITED_5H");
      expect(loadMachineState().activeRunPid).toBeNull();
      expect(fs.existsSync(getRunLockPath())).toBe(false);
      expect(backlog().tasks.map((t) => t.status)).toEqual(["completed", "completed", "completed"]);
      const branch = state.auditBranch!;
      expect((await git(repo, "log", "--format=%s", `main..${branch}`)).split("\n")).toHaveLength(3);

      // --- Still locked: the next ticks only wait, and learn how much a full window burns
      const waiting = await tick();
      expect(waiting).toMatchObject({ executed: false, action: "WAIT_WINDOW_UNLOCK" });
      expect(project().status).toBe("waiting_window_reset");
      expect(fake().runs).toHaveLength(5);
      const calibration = JSON.parse(fs.readFileSync(path.join(wetHome, "calibration.json"), "utf-8"));
      expect(calibration.rates.custom).toMatchObject({ weeklyPctPer5hWave: 16, source: "observed", samples: 1 });

      // --- The window rolls over. Wave 2 audits through the next lens and stops at the weekly target
      patchFake({ subResetAtMs: Date.now() - 1000 });
      const wave2 = await tick({ probeIntervalMs: 0 });
      expect(wave2).toMatchObject({ executed: true, action: "TARGET_REACHED" });
      expect(wave2.reason).toContain("target 99%");
      expect(runsOf("audit").map((r) => r.lens)).toEqual(["Correctness & Security", "Tests & Maintainability"]);
      state = project();
      expect(state).toMatchObject({ status: "completed_cycle", auditPassCount: 2, nextWakeAt: null, auditBranch: branch });
      expect(backlog().tasks.map((t) => [t.title, t.status])).toEqual([
        ["Tidy util", "completed"],
        ["Tidy app", "completed"],
        ["Tidy math", "completed"],
        ["Add a util test", "pending"]
      ]);
      expect(fake().weeklyUsedPct).toBe(100);

      // --- Cycle done: stand by without touching the provider's tokens
      const runsSoFar = fake().runs!.length;
      expect(await tick()).toMatchObject({ executed: false, action: "CYCLE_COMPLETED" });
      expect(fake().runs).toHaveLength(runsSoFar);

      // The report of the cycle is waiting, the user's checkout was never touched
      const report = fs.readFileSync(path.join(repo, ".wet", `REPORT-${branch}.md`), "utf-8");
      expect(report).toContain("Rename the package");
      expect(report).toContain("Tidy math");
      expect(await git(repo, "rev-parse", "HEAD")).toBe(headBefore);
      expect(await git(repo, "status", "--porcelain", "--", ".", ":(exclude).wet")).toBe("");
      expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);

      // --- The weekly quota renews: fresh backlog, fresh schedule, by itself
      patchFake({ weeklyUsedPct: 5, weeklyResetAtMs: Date.now() + 168 * HOUR, subUsedPct: 0, subResetAtMs: Date.now() + 5 * HOUR });
      const nextCycle = await tick();
      expect(nextCycle).toMatchObject({ executed: false, action: "WAIT_UNTIL_START" });
      state = project();
      expect(state).toMatchObject({ status: "armed", auditPassCount: 0, auditBranch: null, cyclePeakUsedPct: 5, breakerTrips: 0 });
      expect(minutesFromNow(state.lockedCycleResetAt) / 60).toBeCloseTo(168, 0);
      // The second window was measured too (4 points for 30% of a window) and refined the estimate:
      // 94 points plus one window of margin, at about 15 per window (3 an hour), are about 36h30m
      // of work, started before the hard stop with the 15-minute buffer
      const refined = JSON.parse(fs.readFileSync(path.join(wetHome, "calibration.json"), "utf-8")).rates.custom;
      expect(refined.samples).toBe(2);
      expect(refined.weeklyPctPer5hWave).toBeCloseTo(16 * 0.6 + (4 / 30) * 100 * 0.4, 1);
      const perWindow = refined.weeklyPctPer5hWave as number;
      const leadHours = (94 + perWindow) / (perWindow / 5) + 0.25;
      expect(minutesFromNow(state.nextWakeAt) / 60).toBeCloseTo(168 - 20 / 60 - leadHours, 0);
      expect(fs.existsSync(path.join(repo, ".wet", "tasks.json"))).toBe(false);
      expect(fs.readdirSync(path.join(repo, ".wet")).some((f) => /^tasks-completed-.*\.json$/.test(f))).toBe(true);
      expect(fs.existsSync(path.join(repo, ".wet", `REPORT-${branch}.md`))).toBe(true);
    },
    120_000
  );

  it(
    "ends the cycle when the weekly limit is hit mid-wave",
    async () => {
      armProject(repo);
      writeFakeState(stateFile, {
        weeklyUsedPct: 92,
        weeklyResetAtMs: Date.now() + 3 * HOUR,
        burn: { weekly: 4, sub: 5 },
        audits: [{ tasks: tasks(["Tidy util", "src/util.js"], ["Tidy app", "src/app.js"]) }]
      });
      // audit -> 96, first task -> 100, second task refused by the provider
      const result = await tick();
      expect(result).toMatchObject({ executed: true, action: "RATE_LIMITED_WEEKLY" });
      expect(project().status).toBe("completed_cycle");
      expect(backlog().tasks.map((t) => t.status)).toEqual(["completed", "pending"]);
      expect(await tick()).toMatchObject({ executed: false, action: "CYCLE_COMPLETED" });
    },
    60_000
  );

  it(
    "works from a confirmed manual schedule when the provider reports no quota",
    async () => {
      const reset = new Date(Date.now() + 10 * HOUR);
      const day = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][reset.getDay()]!;
      const time = `${String(reset.getHours()).padStart(2, "0")}:${String(reset.getMinutes()).padStart(2, "0")}`;
      writeGlobalConfig(
        wetHome,
        fakeProviderConfig({
          schedule: {
            fallback_schedule_confirmed: true,
            fallback_weekly_reset_day: day,
            fallback_weekly_reset_time: time,
            work_hours: { weekdays: ["00:00-24:00"], weekend: ["00:00-24:00"] }
          }
        })
      );
      armProject(repo);
      writeFakeState(stateFile, { usageUnavailable: true, burn: { weekly: 0, sub: 0 }, audits: [{ tasks: tasks(["Tidy util", "src/util.js"]) }] });

      const result = await tick();
      expect(result).toMatchObject({ executed: true, action: "COMPLETED" });
      expect(result.reason).toBe("The last two audit passes found nothing left to improve");
      expect(project().status).toBe("completed_cycle");
      expect(Math.abs(minutesFromNow(project().lockedCycleResetAt) - 600)).toBeLessThan(2);
      expect(backlog().tasks.map((t) => t.status)).toEqual(["completed"]);
      expect(runsOf("audit")).toHaveLength(3);
    },
    60_000
  );

  it(
    "stops a wave when the user pauses the project, and carries on after a resume",
    async () => {
      armProject(repo);
      writeFakeState(stateFile, {
        weeklyUsedPct: 50,
        burn: { weekly: 0, sub: 0 },
        audits: [{ tasks: tasks(["Tidy util", "src/util.js"], ["Tidy app", "src/app.js"], ["Tidy math", "src/math.js"]) }],
        behaviors: { "T-002": "pause" }
      });

      const paused = await tick();
      expect(paused).toMatchObject({ executed: true, action: "STOPPED" });
      expect(paused.reason).toContain("paused while the wave was running");
      // The task in progress was finished, the next one was not started, and the pause is kept
      expect(backlog().tasks.map((t) => t.status)).toEqual(["completed", "completed", "pending"]);
      expect(project().status).toBe("paused");
      expect(project().lastRunError).toBeNull();
      expect(await tick()).toMatchObject({ executed: false, action: "PAUSED" });
      expect(runsOf("exec")).toHaveLength(2);

      updateActiveProject({ status: "armed", nextWakeAt: null });
      patchFake({ behaviors: {} });
      const resumed = await tick();
      expect(resumed).toMatchObject({ executed: true, action: "COMPLETED" });
      expect(backlog().tasks.map((t) => t.status)).toEqual(["completed", "completed", "completed"]);
      expect(project().status).toBe("completed_cycle");
    },
    90_000
  );

  it(
    "stops a wave when the project is disarmed and does not bring it back",
    async () => {
      armProject(repo);
      writeFakeState(stateFile, {
        weeklyUsedPct: 50,
        burn: { weekly: 0, sub: 0 },
        audits: [{ tasks: tasks(["Tidy util", "src/util.js"], ["Tidy app", "src/app.js"]) }],
        behaviors: { "T-001": "disarm" }
      });
      const result = await tick();
      expect(result).toMatchObject({ executed: true, action: "STOPPED" });
      expect(result.reason).toContain("disarmed while the wave was running");
      expect(loadMachineState()).toMatchObject({ activeProject: null, activeRunPid: null });
      expect(fs.existsSync(getRunLockPath())).toBe(false);
      expect(backlog().tasks.map((t) => t.status)).toEqual(["completed", "pending"]);
      expect(await tick()).toMatchObject({ action: "NONE" });
    },
    60_000
  );

  it(
    "cools down after a failed wave, longer each time, and gives up for the cycle after three",
    async () => {
      armProject(repo);
      const failing = Array.from({ length: 9 }, (_, i) => [`Doomed task ${i + 1}`, `src/file${i}.js`] as [string, string]);
      writeFakeState(stateFile, {
        weeklyUsedPct: 50,
        burn: { weekly: 0, sub: 0 },
        audits: [{ tasks: tasks(...failing) }],
        behaviors: Object.fromEntries(failing.map(([title]) => [title, "fail"]))
      });

      const first = await tick();
      expect(first).toMatchObject({ executed: true, action: "CIRCUIT_BREAKER" });
      let state = project();
      expect(state).toMatchObject({ status: "cooling_down", breakerTrips: 1 });
      expect(state.lastRunError).toContain("Circuit Breaker OPEN");
      expect(minutesFromNow(state.nextWakeAt)).toBeGreaterThan(29);
      expect(minutesFromNow(state.nextWakeAt)).toBeLessThan(31);

      // While cooling down nothing is attempted
      const cooling = await tick();
      expect(cooling).toMatchObject({ executed: false, action: "COOLING_DOWN" });
      expect(cooling.reason).toContain("Circuit Breaker OPEN");
      expect(runsOf("exec")).toHaveLength(3);

      updateActiveProject({ nextWakeAt: new Date(Date.now() - 1000).toISOString() });
      expect(await tick()).toMatchObject({ executed: true, action: "CIRCUIT_BREAKER" });
      state = project();
      expect(state).toMatchObject({ status: "cooling_down", breakerTrips: 2 });
      expect(minutesFromNow(state.nextWakeAt)).toBeGreaterThan(59);
      expect(minutesFromNow(state.nextWakeAt)).toBeLessThan(61);

      updateActiveProject({ nextWakeAt: new Date(Date.now() - 1000).toISOString() });
      expect(await tick()).toMatchObject({ executed: true, action: "CIRCUIT_BREAKER" });
      state = project();
      expect(state).toMatchObject({ status: "completed_cycle", breakerTrips: 3 });
      expect(state.lastRunError).toContain("Stopped for this cycle after 3 failed waves in a row");
      expect(runsOf("exec")).toHaveLength(9);
      expect(await tick()).toMatchObject({ executed: false, action: "CYCLE_COMPLETED" });
    },
    120_000
  );

  it("does not end a new cycle on the finished backlog of an old one", async () => {
    const tasksPath = path.join(getWetDir(repo), "tasks.json");
    const archives = () => fs.readdirSync(getWetDir(repo)).filter((f) => f.startsWith("tasks-completed-"));
    const old = new Date(Date.now() - 30 * 24 * HOUR).toISOString();
    saveBacklog(tasksPath, makeBacklog([makeTask("T-007", ["src/util.js"])], { generated_at: old, audit_passes: 6, audit_branch: "ai-weekend-audit-20261101" }));
    patchFake({ weeklyUsedPct: 92, burn: { weekly: 1, sub: 1 }, audits: [{ tasks: [] }, { tasks: [] }, { tasks: [] }] });

    // Armed again after weeks: that backlog is set aside, and the task it still had is carried over
    armProject(repo);
    expect(await tick()).toMatchObject({ executed: true, action: "COMPLETED" });
    expect(archives()).toHaveLength(1);
    expect(backlog().audit_branch).not.toBe("ai-weekend-audit-20261101");
    expect(backlog()).toMatchObject({ audit_passes: 3, tasks: [{ id: "T-007", status: "completed" }] });

    // `wet arm --force` starts over in the middle of a cycle as well
    armProject(repo, { forceReplace: true });
    patchFake({ weeklyUsedPct: 10, weeklyResetAtMs: Date.now() + 100 * HOUR });
    expect((await tick()).action).toBe("WAIT_UNTIL_START");
    expect(archives()).toHaveLength(2);
    expect(fs.existsSync(tasksPath)).toBe(false);
    expect(project().startOver).toBe(false);

    // A session asked for by hand works too, instead of saying that everything was done already
    saveBacklog(tasksPath, makeBacklog([], { audit_passes: 6 }));
    patchFake({ audits: [{ tasks: tasks(["Tidy app", "src/app.js"]) }], auditCalls: 0 });
    expect(await runManualSession(repo, { maxAuditPasses: 1 })).toMatchObject({ tasksCompletedThisWave: 1, auditPassesThisWave: 1 });
    expect(archives()).toHaveLength(3);
  }, 60_000);

  it("records a wave that could not even start and retries later", async () => {
    const empty = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wet-watcher-empty-")));
    try {
      await git(empty, "init", "-q", "-b", "main");
      armProject(empty);
      const result = await tick();
      expect(result).toMatchObject({ executed: false, action: "ERROR" });
      expect(result.reason).toContain("no commits yet");
      expect(project()).toMatchObject({ status: "cooling_down", breakerTrips: 1 });
      expect(project().lastRunError).toContain("no commits yet");
      expect(minutesFromNow(project().nextWakeAt)).toBeGreaterThan(29);
      expect(fake().runs).toEqual([]);
      expect(fs.existsSync(getRunLockPath())).toBe(false);
    } finally {
      removeDir(empty);
    }
  });
});
