import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MachineStateSchema, type MachineState } from "../src/config/schema.js";
import { loadBacklog } from "../src/config/loader.js";
import {
  fakeProviderConfig,
  git,
  initRepo,
  mockSystemTools,
  rawTask,
  readFakeState,
  removeDir,
  runWet,
  startWet,
  waitFor,
  writeFakeState,
  writeGlobalConfig,
  type FakeProviderState,
  type SystemTools,
  type WetRunOptions,
  type WetRunResult
} from "./helpers.js";

const HOUR = 3600_000;

/**
 * The whole product seen from outside: the real command line, started again and again the way the
 * systemd timer does, against a scripted provider with a quota that runs out, in a repository
 * whose developer has work in progress.
 */
describe("end to end through the command line", () => {
  let sandbox: string;
  let wetHome: string;
  let stateFile: string;
  let tools: SystemTools;
  let repo: string;

  const options = (): WetRunOptions => ({
    cwd: repo,
    wetHome,
    home: path.join(sandbox, "home"),
    binDirs: [tools.binDir],
    env: { FAKE_PROVIDER_STATE: stateFile },
    timeoutMs: 90_000
  });
  const wet = (...args: string[]): Promise<WetRunResult> => runWet(args, options());
  const tick = (): Promise<WetRunResult> => wet("watch", "--ignore-activity");
  const machineState = (): MachineState => MachineStateSchema.parse(JSON.parse(fs.readFileSync(path.join(wetHome, "state.json"), "utf-8")));
  const project = () => machineState().activeProject!;
  const fake = (): FakeProviderState => readFakeState(stateFile);
  const patchFake = (fields: Partial<FakeProviderState>) => fs.writeFileSync(stateFile, JSON.stringify({ ...fake(), ...fields }, null, 2));
  const backlog = () => loadBacklog(path.join(repo, ".wet", "tasks.json"))!;
  const statuses = () => backlog().tasks.map((t) => t.status);
  const tasks = (...items: Array<[string, string]>) => items.map(([title, file], i) => rawTask(title, [file], { id: `X-${i}` }));
  const minutesFromNow = (iso: string | null | undefined) => (new Date(iso!).getTime() - Date.now()) / 60_000;
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** Waits until the scripted provider has started working on a task and returns that run */
  const taskStarted = (taskId: string) =>
    waitFor(() => (fake().runs ?? []).find((r) => r.mode === "exec" && r.taskId === taskId), `${taskId} to start`, 60_000);

  /** The developer's side of the repository: branch, commit, uncommitted work */
  const developerView = async () => ({
    branch: await git(repo, "rev-parse", "--abbrev-ref", "HEAD"),
    head: await git(repo, "rev-parse", "HEAD"),
    main: await git(repo, "rev-parse", "main"),
    status: await git(repo, "status", "--porcelain"),
    stash: await git(repo, "stash", "list"),
    app: fs.readFileSync(path.join(repo, "src", "app.js"), "utf-8"),
    notes: fs.readFileSync(path.join(repo, "notes.txt"), "utf-8")
  });

  beforeEach(async () => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wet-e2e-")));
    wetHome = path.join(sandbox, "wet-home");
    fs.mkdirSync(path.join(sandbox, "home"), { recursive: true });
    stateFile = path.join(sandbox, "fake-provider.json");
    tools = mockSystemTools(sandbox);
    writeGlobalConfig(wetHome, fakeProviderConfig());
    writeFakeState(stateFile);

    // A developer in the middle of something: a feature branch, an edited file, an untracked one
    repo = await initRepo("wet-e2e-repo-");
    await git(repo, "checkout", "-q", "-b", "feature/user-wip");
    fs.writeFileSync(path.join(repo, "src", "feature.js"), "exports.feature = true;\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "wip: feature");
    fs.appendFileSync(path.join(repo, "src", "app.js"), "// UNCOMMITTED HUMAN WORK - NEVER TOUCH\n");
    fs.writeFileSync(path.join(repo, "notes.txt"), "remember to call the dentist\n");
  });

  afterEach(() => {
    removeDir(sandbox);
    removeDir(repo);
  });

  it(
    "uses up a quota cycle over several timer ticks and leaves the developer's checkout alone",
    async () => {
      const before = await developerView();
      expect(before.status).toBe("M src/app.js\n?? notes.txt");

      expect((await wet("arm")).exitCode).toBe(0);
      writeFakeState(stateFile, {
        weeklyUsedPct: 80,
        weeklyResetAtMs: Date.now() + 4 * HOUR,
        subUsedPct: 0,
        subResetAtMs: Date.now() + 1 * HOUR,
        burn: { weekly: 4, sub: 30 },
        audits: [
          {
            tasks: tasks(["Tidy util", "src/util.js"], ["Change add", "src/math.js"], ["Tidy app", "src/app.js"]),
            suggestions: [{ title: "Rename the package", area: "dx", impact: "low", rationale: "The name says nothing.", proposal: "Call it calc-kit." }]
          }
        ],
        // The second task breaks the test suite: the gate catches it and the agent repairs it
        behaviors: { "Change add": "break-tests" }
      });

      // --- Tick 1: audit, two tasks (one repaired), then the 5-hour window is used up
      const wave1 = await tick();
      expect(wave1.exitCode).toBe(0);
      expect(wave1.stdout).toMatch(/^RATE_LIMITED_5H: /);
      expect(fake().runs!.map((r) => (r.result ? r.result : `${r.mode}${r.taskId ? ` ${r.taskId}` : ""}`))).toEqual([
        "audit",
        "exec T-001",
        "exec T-002",
        "repair T-002",
        "rate_limited"
      ]);
      expect(statuses()).toEqual(["completed", "completed", "pending"]);
      expect(backlog().tasks[1]!.retries).toBe(1);
      expect(project()).toMatchObject({ status: "waiting_window_reset", auditPassCount: 1, lastRunError: null, breakerTrips: 0 });
      expect(minutesFromNow(project().nextWakeAt)).toBeGreaterThan(55);
      expect(minutesFromNow(project().nextWakeAt)).toBeLessThan(64);
      const branch = project().auditBranch!;
      expect(branch).toMatch(/^ai-weekend-audit-\d{8}$/);
      expect(wave1.stderr).toContain("Quality gate failed");
      expect(await developerView()).toEqual(before);

      // --- Tick 2: the window is still locked, nothing is attempted
      const waiting = await tick();
      expect(waiting.stdout).toMatch(/^WAIT_WINDOW_UNLOCK: /);
      expect(fake().runs).toHaveLength(5);
      expect((await wet("status")).stdout).toContain("waiting for the rolling window to reset");

      // --- The window rolls over. Tick 3 finishes the queue and runs into the weekly limit
      patchFake({ subResetAtMs: Date.now() - 1000 });
      const wave2 = await tick();
      expect(wave2.exitCode).toBe(0);
      expect(wave2.stdout).toMatch(/^RATE_LIMITED_WEEKLY: /);
      expect(statuses()).toEqual(["completed", "completed", "completed"]);
      expect(fake().weeklyUsedPct).toBe(100);
      expect(project()).toMatchObject({ status: "completed_cycle", auditBranch: branch, nextWakeAt: null });

      // --- Tick 4: nothing left to do in this cycle, and nothing is spent finding that out
      const runsSoFar = fake().runs!.length;
      const done = await tick();
      expect(done.stdout).toMatch(/^CYCLE_COMPLETED: /);
      expect(fake().runs).toHaveLength(runsSoFar);

      // --- What the developer finds in the morning
      const status = await wet("status");
      expect(status.stdout).toContain(`Scheduled Project: ${path.basename(repo)} — done for this cycle`);
      expect(status.stdout).toContain("Tasks: 3 total · 3 completed · 0 pending · 0 failed · 0 skipped");
      expect(status.stdout).toContain(`Audit Branch: ${branch} (1 audit pass(es))`);

      // Three commits on the audit branch, started from main (not from the feature branch)
      expect((await git(repo, "log", "--format=%s", `main..${branch}`)).split("\n")).toEqual([
        "audit(bug): Tidy app [T-003]",
        "audit(bug): Change add [T-002]",
        "audit(bug): Tidy util [T-001]"
      ]);
      expect(await git(repo, "merge-base", "main", branch)).toBe(before.main);
      // The repaired change is what was committed, and the project's tests pass on the branch
      expect(await git(repo, "show", `${branch}:src/math.js`)).toContain("repaired by fake provider");
      expect(await git(repo, "show", `${branch}:src/app.js`)).not.toContain("UNCOMMITTED HUMAN WORK");
      expect(await git(repo, "ls-tree", "-r", "--name-only", branch)).not.toContain("feature.js");

      const report = await wet("report");
      expect(report.exitCode).toBe(0);
      expect(report.stdout).toContain("**Completed Tasks:** 3 / 3");
      expect(report.stdout).toContain("### S-001 · Rename the package");
      expect(report.stdout).toContain("- **Proposal:** Call it calc-kit.");
      expect(report.stdout).toContain(`git merge ${branch}`);

      // Not a trace in the developer's checkout
      expect(await developerView()).toEqual(before);
      expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);
      expect(await git(repo, "branch", "--list", "wet-task-*")).toBe("");
      expect(fs.existsSync(path.join(wetHome, "run.lock"))).toBe(false);
      expect(machineState().activeRunPid).toBeNull();

      // --- The quota renews: a new cycle starts by itself with a fresh backlog and schedule
      patchFake({ weeklyUsedPct: 5, weeklyResetAtMs: Date.now() + 168 * HOUR, subUsedPct: 0, subResetAtMs: Date.now() + 5 * HOUR });
      const nextCycle = await tick();
      expect(nextCycle.stdout).toMatch(/^WAIT_UNTIL_START: /);
      expect(project()).toMatchObject({ status: "armed", auditBranch: null, auditPassCount: 0, cyclePeakUsedPct: 5 });
      expect(minutesFromNow(project().lockedCycleResetAt) / 60).toBeCloseTo(168, 0);
      expect(fs.existsSync(path.join(repo, ".wet", "tasks.json"))).toBe(false);
      expect(fs.readdirSync(path.join(repo, ".wet")).filter((f) => /^tasks-completed-.*\.json$/.test(f))).toHaveLength(1);
      // The report and the branch of the finished cycle are still there to be reviewed
      expect(fs.existsSync(path.join(repo, ".wet", `REPORT-${branch}.md`))).toBe(true);
      expect(await git(repo, "branch", "--list", branch)).toContain(branch);
      expect(await developerView()).toEqual(before);
    },
    240_000
  );

  it(
    "finishes the task in progress when the user pauses, and carries on after a resume",
    async () => {
      const before = await developerView();
      await wet("arm");
      writeFakeState(stateFile, {
        weeklyUsedPct: 50,
        burn: { weekly: 0, sub: 0 },
        audits: [{ tasks: tasks(["Tidy util", "src/util.js"], ["Change add", "src/math.js"], ["Tidy app", "src/app.js"]) }],
        behaviors: { "Tidy util": "slow" },
        slowMs: 8000
      });

      const wave = startWet(["watch", "--ignore-activity"], options());
      await taskStarted("T-001");
      expect(machineState()).toMatchObject({ activeRunPid: wave.pid, activeProject: { status: "running_wave" } });
      expect((await wet("status")).stdout).toContain("running a wave");

      // A second tick while the wave is running does nothing
      const overlapping = await tick();
      expect(overlapping.stdout).toBe(`RUNNING: PID ${wave.pid} holds run lock`);

      const paused = await wet("pause");
      expect(paused.stdout).toContain("✓ Paused");
      const stopped = await wave.done;
      expect(stopped.exitCode).toBe(0);
      expect(stopped.stdout).toBe("STOPPED: The project was paused while the wave was running");
      // The task that was running is finished and committed, the next ones wait
      expect(statuses()).toEqual(["completed", "pending", "pending"]);
      expect(project().status).toBe("paused");
      expect(machineState().activeRunPid).toBeNull();
      expect(fs.existsSync(path.join(wetHome, "run.lock"))).toBe(false);
      expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);

      expect((await tick()).stdout).toBe("PAUSED: Project paused");
      expect((fake().runs ?? []).filter((r) => r.mode === "exec")).toHaveLength(1);

      expect((await wet("resume")).stdout).toContain("✓ Resumed");
      const resumed = await tick();
      expect(resumed.stdout).toMatch(/^COMPLETED: /);
      expect(statuses()).toEqual(["completed", "completed", "completed"]);
      expect(project().status).toBe("completed_cycle");
      expect((await git(repo, "log", "--format=%s", `main..${project().auditBranch}`)).split("\n")).toHaveLength(3);
      expect(await developerView()).toEqual(before);
    },
    180_000
  );

  it(
    "stops at once and cleans up when the user disarms the project",
    async () => {
      const before = await developerView();
      await wet("arm");
      writeFakeState(stateFile, {
        weeklyUsedPct: 50,
        burn: { weekly: 0, sub: 0 },
        audits: [{ tasks: tasks(["Tidy util", "src/util.js"], ["Change add", "src/math.js"]) }],
        behaviors: { "Tidy util": "slow" },
        slowMs: 60_000
      });

      const wave = startWet(["watch", "--ignore-activity"], options());
      const run = await taskStarted("T-001");
      expect(isAlive(run.pid!)).toBe(true);
      expect(fs.existsSync(path.join(repo, ".wet", "worktrees", "T-001"))).toBe(true);

      const disarmed = await wet("disarm");
      expect(disarmed.stdout).toContain(`✓ Disarmed project: ${path.basename(repo)}`);

      // The wave ends within seconds, not after the minute the task would have taken
      const startedWaiting = Date.now();
      const stopped = await wave.done;
      expect(Date.now() - startedWaiting).toBeLessThan(20_000);
      expect(stopped.exitCode).toBe(0);
      expect(stopped.stderr).toContain("Received shutdown signal");

      // The agent is gone, and so is everything it was working in
      await waitFor(() => !isAlive(run.pid!), "the agent process to end", 10_000);
      expect(machineState()).toMatchObject({ activeProject: null, activeRunPid: null });
      expect(fs.existsSync(path.join(wetHome, "run.lock"))).toBe(false);
      expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);
      expect(await git(repo, "branch", "--list", "wet-task-*")).toBe("");
      expect(fs.existsSync(path.join(repo, ".wet", "worktrees", "T-001"))).toBe(false);
      // The interrupted task is queued again, nothing half-done was committed
      expect(statuses()).toEqual(["pending", "pending"]);
      expect(await git(repo, "rev-list", "--count", `main..${backlog().audit_branch}`)).toBe("0");
      expect(await developerView()).toEqual(before);

      expect((await tick()).stdout).toBe("NONE: No active project");
    },
    120_000
  );

  it(
    "picks up where it was after the wave process is killed",
    async () => {
      const before = await developerView();
      await wet("arm");
      writeFakeState(stateFile, {
        weeklyUsedPct: 50,
        burn: { weekly: 0, sub: 0 },
        audits: [{ tasks: tasks(["Tidy util", "src/util.js"], ["Change add", "src/math.js"]) }],
        behaviors: { "Tidy util": "slow" },
        slowMs: 1500
      });

      // Power cut, OOM killer, kill -9: no chance to clean up
      const wave = startWet(["watch", "--ignore-activity"], options());
      const run = await taskStarted("T-001");
      process.kill(wave.pid!, "SIGKILL");
      await wave.done;
      // (the orphaned agent finishes on its own, as it would outside a systemd unit)
      await waitFor(() => !isAlive(run.pid!), "the orphaned agent to end", 20_000);

      // What is left behind: a lock nobody holds, a task marked as running, its worktree
      expect(JSON.parse(fs.readFileSync(path.join(wetHome, "run.lock"), "utf-8")).pid).toBe(wave.pid);
      expect(machineState()).toMatchObject({ activeRunPid: wave.pid, activeProject: { status: "running_wave" } });
      expect(statuses()).not.toContain("completed");
      expect(fs.existsSync(path.join(repo, ".wet", "worktrees", "T-001"))).toBe(true);
      expect(await git(repo, "branch", "--list", "wet-task-*")).toContain("wet-task-T-001");

      patchFake({ behaviors: {} });
      const recovered = await tick();
      expect(recovered.exitCode).toBe(0);
      expect(recovered.stdout).toMatch(/^COMPLETED: /);
      expect(statuses()).toEqual(["completed", "completed"]);
      expect(project().status).toBe("completed_cycle");
      // The interrupted task was redone from a clean copy: its change is there exactly once
      const branch = project().auditBranch!;
      expect((await git(repo, "show", `${branch}:src/util.js`)).match(/improved by T-001/g)).toHaveLength(1);
      expect((await git(repo, "log", "--format=%s", `main..${branch}`)).split("\n")).toHaveLength(2);
      expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);
      expect(await git(repo, "branch", "--list", "wet-task-*")).toBe("");
      expect(fs.existsSync(path.join(wetHome, "run.lock"))).toBe(false);
      expect(machineState().activeRunPid).toBeNull();
      expect(await developerView()).toEqual(before);
    },
    180_000
  );
});
