import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MachineStateSchema, type MachineState } from "../src/config/schema.js";
import { describeNextSteps } from "../src/ui/interactive-menu.js";
import type { WavePlan } from "../src/scheduler/wave-planner.js";
import {
  KEY,
  builtCliEntry,
  driveWet,
  fakeProviderConfig,
  git,
  initRepo,
  mockSystemTools,
  readFakeState,
  removeDir,
  writeFakeState,
  writeGlobalConfig,
  type SystemTools,
  type WetSession
} from "./helpers.js";

const HOUR = 3600_000;

describe("what happens next", () => {
  const plan = (fields: Partial<WavePlan>): WavePlan => ({
    action: "WAIT_UNTIL_START",
    wavesNeeded: 4,
    remainingPct: 40,
    plannedStartAt: new Date("2026-12-12T03:39:00Z"),
    hardStopAt: new Date("2026-12-12T22:34:00Z"),
    nextWakeAt: new Date("2026-12-12T03:39:00Z"),
    waveIndex: 1,
    timeline: [],
    summary: "",
    ...fields
  });
  const describe_ = (fields: Partial<WavePlan>, watcherActive = true) =>
    describeNextSteps({ plan: plan(fields), watcherActive, intervalMinutes: 15 });

  it("says when the first wave is planned and that nothing else is needed", () => {
    const text = describe_({});
    expect(text).toContain("wet checks your quota every 15 minutes (that costs no tokens).");
    expect(text).toMatch(/First wave: .* \(4 waves planned before the reset\)\./);
    expect(text).toContain("Changes go to the branch ai-weekend-audit-<date>.");
    expect(text).toContain("Your checkout and your branches are never touched.");
    expect(describe_({ wavesNeeded: 1 })).toContain("(1 wave planned before the reset)");
    expect(describeNextSteps({ plan: plan({}), watcherActive: true, intervalMinutes: 5, branchPrefix: "nightly" })).toContain(
      "Changes go to the branch nightly-<date>."
    );
  });

  it("is honest about what stands in the way", () => {
    expect(describe_({}, false)).toContain("The background watcher is NOT installed: nothing starts by itself.");
    expect(describe_({ action: "FAIL_CLOSED_UNKNOWN_RESET" })).toContain("It does not know when your quota resets, so it will not start.");
    expect(describe_({ action: "START_WAVE_NOW" })).toContain("There is quota to use now: the first wave starts at the next check");
    const tonight = { waveIndex: 1, plannedStartAt: new Date("2026-12-09T22:00:00Z"), estimatedBurnPct: 10, description: "" };
    expect(describe_({ action: "START_WAVE_NOW", timeline: [tonight] })).toMatch(/There is quota to use: the first wave starts .+\./);
    expect(describe_({ action: "START_WAVE_NOW", timeline: [{ ...tonight, due: true }] })).toContain("starts at the next check");
    expect(describe_({ action: "WAIT_WINDOW_UNLOCK" })).toContain("The rolling window is used up: work starts when it resets");
    expect(describe_({ action: "QUOTA_ALREADY_BURNED" })).toContain("Nothing is left to use in this quota cycle");
    expect(describe_({ action: "START_WAVE_NOW", expectedUnusedPct: 35 })).toContain("about 35% will expire this time");
    expect(describe_({ expectedUnusedPct: 0.4 })).not.toContain("will expire");
  });

  it("fits an 80-column terminal", () => {
    for (const fields of [{}, { action: "FAIL_CLOSED_UNKNOWN_RESET" }, { action: "START_WAVE_NOW", expectedUnusedPct: 35.5 }, { action: "WAIT_WINDOW_UNLOCK" }] as Array<
      Partial<WavePlan>
    >) {
      for (const active of [true, false]) {
        for (const line of describe_(fields, active).split("\n")) expect(line.length, line).toBeLessThanOrEqual(74);
      }
    }
  });
});

/** `cd <repository> && wet`: the whole product for someone who never reads the manual. */
describe("typing wet in a repository", () => {
  let sandbox: string;
  let home: string;
  let wetHome: string;
  let stateFile: string;
  let tools: SystemTools;
  let entry: string;
  let repo: string;
  const extra: string[] = [];

  const session = (steps: Array<[string, string]>, cwd = repo): Promise<WetSession> =>
    driveWet({ cwd, wetHome, home, binDirs: [tools.binDir], env: { FAKE_PROVIDER_STATE: stateFile }, steps, entry, timeoutMs: 45_000 });
  const machineState = (): MachineState => MachineStateSchema.parse(JSON.parse(fs.readFileSync(path.join(wetHome, "state.json"), "utf-8")));
  const unitDir = () => path.join(home, ".config", "systemd", "user");
  const down = (times: number): string => KEY.down.repeat(times);
  /** A machine that is already set up: provider chosen, watcher running, quota far from its reset */
  const configured = (watcher = true) => {
    writeGlobalConfig(wetHome, fakeProviderConfig());
    writeFakeState(stateFile, { weeklyUsedPct: 39, weeklyResetAtMs: Date.now() + 100 * HOUR });
    if (watcher) fs.writeFileSync(path.join(tools.binDir, "timer.enabled"), "");
  };

  beforeEach(async () => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wet-menu-")));
    home = path.join(sandbox, "home");
    wetHome = path.join(sandbox, "wet-home");
    fs.mkdirSync(home, { recursive: true });
    stateFile = path.join(sandbox, "fake-provider.json");
    tools = mockSystemTools(sandbox, { hideProviders: true });
    entry = builtCliEntry(sandbox);
    repo = await initRepo("wet-menu-repo-");
  });

  afterEach(() => {
    removeDir(sandbox);
    removeDir(repo);
    for (const dir of extra.splice(0)) removeDir(dir);
  });

  it(
    "sets everything up the first time: provider, watcher, this repository, done",
    async () => {
      expect(fs.existsSync(path.join(wetHome, "config.yaml"))).toBe(false);

      const result = await session([
        // No agent CLI is installed here: the generic provider is the last of the list
        ["Choose the active AI subscription", down(4) + KEY.enter],
        // It cannot report its quota, so the reset schedule is confirmed by hand
        ["confirm a weekly reset schedule", KEY.enter],
        ["Choose weekly subscription reset day", KEY.enter],
        ["Enter weekly reset time", KEY.enter],
        // The hours left to the user: the suggested ones, after a look at the preview
        ["When may wet work?", KEY.enter],
        ["Close to the reset", KEY.enter],
        ["Use these hours?", KEY.enter],
        ["Step 4/4", KEY.enter],
        ["Work on this repository", KEY.enter]
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.screen).toContain("Welcome to WorthEveryToken (wet)");
      expect(result.screen).toContain("Custom provider needs its commands");
      expect(result.screen).toContain("Fallback Schedule Confirmed");
      expect(result.screen).toContain("Step 3/4 — When may wet work? The other hours stay free for you.");
      expect(result.screen).toContain("Your week");
      expect(result.screen).toContain(`Sat  ${"█".repeat(48)}`);
      expect(result.screen).toContain("What wet would do with the quota left now");
      expect(result.screen).toContain("systemd --user timer installed and enabled (runs every 15 minutes).");
      expect(result.screen).toContain(`"${path.basename(repo)}" is armed: the rest is automatic`);
      expect(result.screen).toContain("wet checks your quota every 15 minutes (that costs no tokens).");
      expect(result.screen).toContain("configured successfully!");
      // Set up and armed: no menu, no further question
      expect(result.screen).not.toContain("What would you like to do?");

      const config = yaml.parse(fs.readFileSync(path.join(wetHome, "config.yaml"), "utf-8"));
      expect(config).toMatchObject({
        provider: "custom",
        schedule: {
          fallback_schedule_confirmed: true,
          fallback_weekly_reset_day: "mon",
          fallback_weekly_reset_time: "08:00",
          work_hours: { weekdays: ["22:00-08:00"], weekend: ["00:00-24:00"], anytime_before_reset_hours: 6 }
        }
      });
      expect(machineState().activeProject).toMatchObject({ repoPath: repo, status: "armed" });
      // The watcher that makes the rest automatic is in place and runs this very program
      expect(fs.readFileSync(path.join(unitDir(), "wet-watch.service"), "utf-8")).toContain(`${entry} watch`);
      expect(fs.readFileSync(path.join(unitDir(), "wet-watch.timer"), "utf-8")).toContain("OnCalendar=*:0/15");
      expect(tools.systemctlCalls()).toContain("--user enable --now wet-watch.timer");
      // .wet/ is hidden and nothing in the repository was touched
      expect(await git(repo, "status", "--porcelain")).toBe("");
    },
    90_000
  );

  it(
    "lets the user pick the hours wet may work, with a preview, from Settings",
    async () => {
      configured();
      const erase = "\x7f".repeat(24);
      const result = await session([
        ["What would you like to do?", down(6) + KEY.enter],
        ["What would you like to configure?", down(3) + KEY.enter],
        // The machine allows any hour: the cursor starts there, one below are custom hours
        ["When may wet work?", KEY.down + KEY.enter],
        ["Monday to Friday", erase + "20:00-24:00, 0:00-7:00" + KEY.enter],
        ["Saturday and Sunday", erase + "none" + KEY.enter],
        ["Close to the reset", down(2) + KEY.enter],
        ["Use these hours?", KEY.enter]
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.screen).toContain("Your week");
      expect(result.screen).toContain(`Mon  ${"█".repeat(14)}${"·".repeat(26)}${"█".repeat(8)}`);
      expect(result.screen).toContain(`Sun  ${"·".repeat(48)}`);
      expect(result.screen).toContain("What wet would do with the quota left now");
      expect(result.screen).toContain("Working hours saved:");
      const config = yaml.parse(fs.readFileSync(path.join(wetHome, "config.yaml"), "utf-8"));
      expect(config.schedule.work_hours).toEqual({ weekdays: ["20:00-24:00", "00:00-07:00"], weekend: [], anytime_before_reset_hours: 0 });
    },
    90_000
  );

  it(
    "arms a repository with one keystroke on a machine that is already set up",
    async () => {
      configured();
      const result = await session([["What would you like to do?", KEY.enter]]);

      expect(result.exitCode).toBe(0);
      // The banner tells the state of the machine at a glance
      expect(result.screen).toContain("Provider:    custom");
      expect(result.screen).toContain("Watcher:     Active (systemd)");
      expect(result.screen).toContain("Project:     No armed project on this machine");
      expect(result.screen).toContain("Macro-cycle: 39%");
      expect(result.screen).toContain(`1. Arm this repository (${path.basename(repo)})`);
      expect(result.screen).toContain("• test: npm test");
      expect(result.screen).toContain(`"${path.basename(repo)}" is armed: the rest is automatic`);
      expect(result.screen).toMatch(/First wave: .+ \(6 waves planned before the reset\)\./);
      expect(result.screen).toContain(`Project ${path.basename(repo)} armed successfully!`);
      expect(machineState().activeProject).toMatchObject({ repoPath: repo, status: "armed" });
      // Reading the quota is free: the provider was never asked to work
      expect(readFakeState(stateFile).runs).toEqual([]);
      // The menu itself fits an 80-column terminal
      const menu = result.screen.slice(result.screen.indexOf("What would you like to do?"), result.screen.indexOf("Enter: confirm"));
      expect(menu.split("\n").length).toBeGreaterThanOrEqual(9);
      for (const line of menu.split("\n")) expect(line.length, line).toBeLessThanOrEqual(80);
    },
    60_000
  );

  it(
    "leaves an armed repository as it is when asked again",
    async () => {
      configured();
      await session([["What would you like to do?", KEY.enter]]);
      // The user paused it in the meantime, and a cycle is under way
      const state = machineState();
      const before = { ...state.activeProject!, status: "paused" as const, auditBranch: "ai-weekend-audit-20261207", auditPassCount: 2 };
      fs.writeFileSync(path.join(wetHome, "state.json"), JSON.stringify({ ...state, activeProject: before }));

      const again = await session([["What would you like to do?", KEY.enter]]);
      expect(again.exitCode).toBe(0);
      expect(again.screen).toContain("1. This repository is armed ✓ (show what happens next)");
      expect(again.screen).toContain(`"${path.basename(repo)}": paused (run 'wet resume' to continue)`);
      expect(again.screen).toContain("Nothing to do: wet is taking care of it.");
      expect(machineState().activeProject).toEqual(before);
    },
    90_000
  );

  it(
    "asks before replacing the repository that is armed",
    async () => {
      configured();
      const other = await initRepo("wet-menu-other-");
      extra.push(other);
      await session([["What would you like to do?", KEY.enter]], other);
      expect(machineState().activeProject?.repoPath).toBe(other);

      const kept = await session([
        ["What would you like to do?", KEY.enter],
        ["Do you want to disarm it and schedule this directory?", "n"]
      ]);
      expect(kept.screen).toContain(`The active project is currently "${path.basename(other)}"`);
      expect(kept.screen).toContain("Previous schedule preserved unchanged.");
      expect(machineState().activeProject?.repoPath).toBe(other);

      const replaced = await session([
        ["What would you like to do?", KEY.enter],
        ["Do you want to disarm it and schedule this directory?", "y"]
      ]);
      expect(replaced.screen).toContain(`"${path.basename(repo)}" is armed: the rest is automatic`);
      expect(machineState().activeProject?.repoPath).toBe(repo);
    },
    120_000
  );

  it(
    "offers to install the watcher when arming would otherwise do nothing",
    async () => {
      configured(false);
      const result = await session([
        ["What would you like to do?", KEY.enter],
        ["Install it?", KEY.enter]
      ]);
      expect(result.screen).toContain("Watcher:     Inactive");
      expect(result.screen).toContain("The background watcher is not installed: nothing would start by itself.");
      expect(result.screen).toContain("systemd --user timer installed and enabled");
      expect(result.screen).toContain("wet checks your quota every 15 minutes");
      expect(fs.existsSync(path.join(unitDir(), "wet-watch.timer"))).toBe(true);

      // Declined: the repository is armed all the same, and told plainly that nothing will start
      removeDir(unitDir());
      fs.rmSync(path.join(tools.binDir, "timer.enabled"), { force: true });
      const declined = await session([
        ["What would you like to do?", KEY.enter],
        ["Install it?", "n"]
      ]);
      expect(declined.screen).toContain("The background watcher is NOT installed: nothing starts by itself.");
      expect(declined.screen).toContain("Install it with 'wet service install'.");
      expect(fs.existsSync(path.join(unitDir(), "wet-watch.timer"))).toBe(false);
    },
    120_000
  );

  it(
    "explains a watcher that cannot be installed instead of crashing",
    async () => {
      tools = mockSystemTools(sandbox, { hideProviders: true, enableFails: true });
      configured(false);
      const result = await session([
        ["What would you like to do?", KEY.enter],
        ["Install it?", KEY.enter]
      ]);
      expect(result.exitCode).toBe(0);
      expect(result.screen).toContain("The background watcher could not be installed.");
      expect(result.screen).toContain("Watcher not installed");
      // The reason the system gave, and what to do about it
      expect(result.screen).toContain("Failed to enable unit: Access denied");
      expect(result.screen).toContain("Fix the problem, then run: wet service install");
      // No promise of automation that cannot be kept
      expect(result.screen).toContain(`"${path.basename(repo)}" is armed, but nothing will start yet`);
      expect(result.screen).not.toContain("the rest is automatic");
      expect(result.screen).toContain("The background watcher is NOT installed: nothing starts by itself.");
      expect(machineState().activeProject?.repoPath).toBe(repo);
    },
    60_000
  );

  it(
    "pauses, resumes and disarms from the menu",
    async () => {
      configured();
      await session([["What would you like to do?", KEY.enter]]);

      const paused = await session([["What would you like to do?", down(4) + KEY.enter]]);
      expect(paused.screen).toContain("5. Pause the armed project");
      expect(paused.screen).toContain(`Project ${path.basename(repo)} paused. No wave will start until you resume it.`);
      expect(machineState().activeProject?.status).toBe("paused");

      const resumed = await session([["What would you like to do?", down(4) + KEY.enter]]);
      expect(resumed.screen).toContain("5. Resume the paused project");
      expect(resumed.screen).toContain(`Project ${path.basename(repo)} resumed.`);
      expect(machineState().activeProject?.status).toBe("armed");

      const disarmed = await session([["What would you like to do?", down(5) + KEY.enter]]);
      expect(disarmed.screen).toContain(`Project ${path.basename(repo)} disarmed.`);
      expect(machineState().activeProject).toBeNull();
    },
    120_000
  );

  it(
    "shows the plan, and says so when there is no report or no repository",
    async () => {
      configured();
      const plan = await session([["What would you like to do?", down(2) + KEY.enter]]);
      expect(plan.screen).toContain("Provider Limits & Quota Probe:");
      expect(plan.screen).toContain("Adaptive Wave Plan:");
      expect(plan.screen.match(/Wave \d+:/g)!.length).toBeGreaterThanOrEqual(6);
      expect(plan.screen).toContain("Plan displayed.");

      const report = await session([["What would you like to do?", down(3) + KEY.enter]]);
      expect(report.screen).toContain("No generated report found in");

      const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wet-menu-plain-")));
      extra.push(outside);
      const notARepo = await session([["What would you like to do?", KEY.enter]], outside);
      expect(notARepo.screen).toContain("1. Arm this repository (not a Git repository: cd into one first)");
      expect(notARepo.screen).toContain("Navigate to a Git repo before arming.");
      expect(fs.existsSync(path.join(wetHome, "state.json")) ? machineState().activeProject : null).toBeNull();

      // Leaving is always possible
      const left = await session([["What would you like to do?", KEY.ctrlC]]);
      expect(left.exitCode).toBe(0);
      expect(left.screen).toContain("Goodbye!");
    },
    150_000
  );
});
