import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import yaml from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GlobalConfigSchema, MachineStateSchema, type MachineState } from "../src/config/schema.js";
import { loadBacklog, saveBacklog } from "../src/config/loader.js";
import {
  fakeProviderConfig,
  git,
  initRepo,
  makeBacklog,
  makeTask,
  mockSystemTools,
  rawTask,
  readFakeState,
  removeDir,
  runWet,
  writeFakeState,
  writeGlobalConfig,
  type FakeProviderState,
  type SystemTools,
  type WetRunResult
} from "./helpers.js";

const HOUR = 3600_000;
const PACKAGE = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8")) as { version: string };

describe("wet command line", () => {
  let sandbox: string;
  let home: string;
  let wetHome: string;
  let stateFile: string;
  let tools: SystemTools;
  let repo: string;
  const extraDirs: string[] = [];

  /** Runs `wet` as the user of the sandbox, with the scripted provider and no access to real services */
  const wet = (args: string[], cwd = repo, env: Record<string, string> = {}): Promise<WetRunResult> =>
    runWet(args, { cwd, wetHome, home, binDirs: [tools.binDir], env: { FAKE_PROVIDER_STATE: stateFile, ...env } });
  const machineState = (): MachineState => MachineStateSchema.parse(JSON.parse(fs.readFileSync(path.join(wetHome, "state.json"), "utf-8")));
  const fake = (): FakeProviderState => readFakeState(stateFile);
  const configure = (overrides: Record<string, unknown> = {}) => writeGlobalConfig(wetHome, fakeProviderConfig(overrides));
  const tasks = (...items: Array<[string, string]>) => items.map(([title, file], i) => rawTask(title, [file], { id: `X-${i}` }));
  const tempDir = (prefix: string): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    extraDirs.push(dir);
    return dir;
  };

  beforeEach(async () => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wet-cli-")));
    home = path.join(sandbox, "home");
    wetHome = path.join(sandbox, "wet-home");
    fs.mkdirSync(home, { recursive: true });
    stateFile = path.join(sandbox, "fake-provider.json");
    tools = mockSystemTools(sandbox);
    configure();
    writeFakeState(stateFile);
    repo = await initRepo("wet-cli-repo-");
  });

  afterEach(() => {
    removeDir(sandbox);
    removeDir(repo);
    for (const dir of extraDirs.splice(0)) removeDir(dir);
  });

  it(
    "prints its version and help, and rejects what it does not know",
    async () => {
      const version = await wet(["--version"]);
      expect(version).toMatchObject({ exitCode: 0, stdout: PACKAGE.version, stderr: "" });

      const help = await wet(["--help"]);
      expect(help.exitCode).toBe(0);
      for (const command of ["watch", "arm", "disarm", "pause", "resume", "probe", "service", "init", "audit", "run", "status", "report", "cleanup", "doctor"]) {
        expect(help.stdout).toMatch(new RegExp(`^\\s+${command}\\b`, "m"));
      }
      expect(help.stdout).toContain(`v${PACKAGE.version}`);

      const unknown = await wet(["frobnicate"]);
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stderr).toContain("unknown command 'frobnicate'");

      const badOption = await wet(["run", "--no-such-flag"]);
      expect(badOption.exitCode).toBe(1);
      expect(badOption.stderr).toContain("unknown option");
    },
    60_000
  );

  it(
    "writes a project configuration with the detected checks, without touching tracked files",
    async () => {
      const outside = tempDir("wet-cli-plain-");
      const notARepo = await wet(["init"], outside);
      expect(notARepo.exitCode).toBe(1);
      expect(notARepo.stderr).toContain("not inside a Git repository");

      const init = await wet(["init"]);
      expect(init.exitCode).toBe(0);
      expect(init.stdout).toContain(`✓ Wrote ${path.join(repo, "wet.config.yaml")}`);
      expect(init.stdout).toContain("gate test: npm test");
      const written = yaml.parse(fs.readFileSync(path.join(repo, "wet.config.yaml"), "utf-8"));
      expect(written).toMatchObject({
        project: { base_branch: "auto", audit_branch_prefix: "ai-weekend-audit" },
        quality_gates: { auto_detect: false, commands: [{ name: "test", cmd: "npm test" }], gate_timeout_sec: 900 }
      });

      // .wet/ is hidden through the repository's private exclude file, not through .gitignore
      expect(fs.existsSync(path.join(repo, ".gitignore"))).toBe(false);
      expect(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf-8")).toMatch(/^\.wet\/$/m);
      expect(await git(repo, "status", "--porcelain")).toBe("?? wet.config.yaml");

      const again = await wet(["init"]);
      expect(again.exitCode).toBe(1);
      expect(again.stderr).toContain("already exists");
      expect((await wet(["init", "--force"])).exitCode).toBe(0);

      // The file it wrote is a valid configuration
      const dryRun = await wet(["run", "--dry-run"]);
      expect(dryRun.exitCode).toBe(0);
      expect(dryRun.stdout).toContain("Quality gates: npm test");

      const bare = await initRepo("wet-cli-nogate-", { gate: false });
      extraDirs.push(bare);
      const noGates = await wet(["init"], bare);
      expect(noGates.exitCode).toBe(0);
      expect(noGates.stdout).toContain("No toolchain detected");
      expect(yaml.parse(fs.readFileSync(path.join(bare, "wet.config.yaml"), "utf-8")).quality_gates).toMatchObject({ auto_detect: true, commands: [] });
    },
    90_000
  );

  it(
    "arms one repository per machine and releases it again",
    async () => {
      const other = await initRepo("wet-cli-other-");
      extraDirs.push(other);

      const notARepo = await wet(["arm"], tempDir("wet-cli-plain-"));
      expect(notARepo.exitCode).toBe(1);
      expect(notARepo.stderr).toContain("not inside a Git repository");
      expect(fs.existsSync(path.join(wetHome, "state.json"))).toBe(false);

      // From a subdirectory: the repository root is what gets armed
      const armed = await wet(["arm"], path.join(repo, "src"));
      expect(armed.exitCode).toBe(0);
      expect(armed.stdout).toContain(`✓ Successfully armed project: ${path.basename(repo)}`);
      expect(armed.stdout).toContain("Works on: Everything");
      expect(armed.stdout).toContain(`Path: ${repo}`);
      expect(armed.stdout).toContain("Quality gates: npm test");
      // Quick commands print their result and nothing else
      expect(armed.stderr).toBe("");
      expect(machineState().activeProject).toMatchObject({ repoPath: repo, status: "armed", auditBranch: null, breakerTrips: 0 });
      expect(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf-8")).toMatch(/^\.wet\/$/m);
      expect(await git(repo, "status", "--porcelain")).toBe("");

      // Arming it again changes nothing: a pause, for instance, is kept
      await wet(["pause"]);
      const armedAt = machineState().activeProject?.armedAt;
      const again = await wet(["arm"]);
      expect(again.exitCode).toBe(0);
      expect(again.stdout).toContain(`✓ Already armed: ${path.basename(repo)} — paused (run 'wet resume' to continue)`);
      expect(again.stdout).toContain("'wet arm --force' starts its cycle over");
      expect(machineState().activeProject).toMatchObject({ status: "paused", armedAt });
      const restarted = await wet(["arm", "--force"]);
      expect(restarted.stdout).toContain(`✓ Successfully armed project: ${path.basename(repo)}`);
      expect(machineState().activeProject?.status).toBe("armed");

      const conflict = await wet(["arm"], other);
      expect(conflict.exitCode).toBe(1);
      expect(conflict.stderr).toContain(`Conflict: Project "${path.basename(repo)}"`);
      expect(conflict.stderr).toContain("wet arm --force");
      expect(machineState().activeProject?.repoPath).toBe(repo);

      const forced = await wet(["arm", "--force"], other);
      expect(forced.exitCode).toBe(0);
      expect(machineState().activeProject?.repoPath).toBe(other);

      const disarmed = await wet(["disarm"], other);
      expect(disarmed.exitCode).toBe(0);
      expect(disarmed.stdout).toContain(`✓ Disarmed project: ${path.basename(other)}`);
      expect(machineState().activeProject).toBeNull();
      expect((await wet(["disarm"])).stdout).toContain("No project was currently armed.");

      // A repository without any automatic check can be armed, with a clear warning
      const bare = await initRepo("wet-cli-nogate-", { gate: false });
      extraDirs.push(bare);
      expect((await wet(["arm"], bare)).stdout).toContain("Quality gates: none detected");
    },
    120_000
  );

  it(
    "pauses and resumes the armed project",
    async () => {
      expect((await wet(["pause"])).stdout).toContain("No project is armed.");
      expect((await wet(["resume"])).stdout).toContain("No project is armed.");

      await wet(["arm"]);
      const notPaused = await wet(["resume"]);
      expect(notPaused.stdout).toContain("is not paused");

      const paused = await wet(["pause"]);
      expect(paused.exitCode).toBe(0);
      expect(paused.stdout).toContain(`✓ Paused: ${path.basename(repo)}`);
      expect(machineState().activeProject?.status).toBe("paused");
      expect((await wet(["status"])).stdout).toContain("paused (run 'wet resume' to continue)");

      // A paused project is left alone by the watcher
      const tick = await wet(["watch", "--ignore-activity"]);
      expect(tick).toMatchObject({ exitCode: 0, stdout: "PAUSED: Project paused" });
      expect(fake().runs).toEqual([]);

      const resumed = await wet(["resume"]);
      expect(resumed.stdout).toContain(`✓ Resumed: ${path.basename(repo)}`);
      expect(machineState().activeProject?.status).toBe("armed");
    },
    120_000
  );

  it(
    "shows the quota and the plan, for people and for scripts",
    async () => {
      writeFakeState(stateFile, { weeklyUsedPct: 39, weeklyResetAtMs: Date.now() + 100 * HOUR, subUsedPct: 12, subResetAtMs: Date.now() + 3 * HOUR });

      const probe = await wet(["probe"]);
      expect(probe.exitCode).toBe(0);
      expect(probe.stderr).toBe("");
      expect(probe.stdout).toContain("• Provider: custom");
      expect(probe.stdout).toMatch(/\[rolling_5h\] rolling 5h · account · used 12% · resets /);
      expect(probe.stdout).toMatch(/\[weekly_all\] cycle 7d · account · used 39% · resets /);
      expect(probe.stdout).toContain("• Detected topology: 2-Tier Window (Macro-Cap + Rolling Window)");
      expect(probe.stdout).toContain("One rolling window holds ~10% of the cycle (preset, will be measured)");
      expect(probe.stdout).toContain("Speed of the agent: not measured yet (assumed to fill each window)");
      // The hours wet may work, shown as a week (the test configuration allows any hour)
      expect(probe.stdout).toContain("Working hours (local time):");
      expect(probe.stdout).toContain(`Wed  ${"█".repeat(48)}`);
      expect(probe.stdout).toContain("Adaptive Wave Plan:");
      expect(probe.stdout.match(/Wave \d+:/g)).toHaveLength(6);
      expect(probe.stdout).toContain("Zero-Bleed Hard Stop:");
      // 60 points at 10 per window, started one window early in case of surprises
      expect(probe.stdout).toContain("(6 waves planned, 1 window of margin)");
      // The reading is kept for `wet status` and for the times the provider cannot be reached
      expect(machineState().lastKnownUsage).toMatchObject({ provider: "custom", weeklyUsedPct: 39, window5hUsedPct: 12 });

      const json = await wet(["probe", "--json"]);
      expect(json.exitCode).toBe(0);
      const parsed = JSON.parse(json.stdout);
      expect(parsed).toMatchObject({
        provider: "custom",
        quotaOrigin: "live",
        topology: "TWO_TIER_WINDOW",
        ratePerWindowPct: 10,
        rateSource: "preset",
        pctPerWorkHour: 2,
        workHours: { weekdays: ["00:00-24:00"], weekend: ["00:00-24:00"] },
        plan: { action: "WAIT_UNTIL_START", wavesNeeded: 6, remainingPct: 60, expectedUnusedPct: 0 }
      });
      expect(parsed.plan.waves).toHaveLength(6);
      expect(parsed.buckets.map((b: { id: string }) => b.id)).toEqual(["rolling_5h", "weekly_all"]);
      expect(Date.parse(parsed.plan.plannedStartAt)).toBeLessThan(Date.parse(parsed.plan.hardStopAt));

      // The provider stops answering: the last reading is still a sound basis
      writeFakeState(stateFile, { usageUnavailable: true });
      const stale = await wet(["probe"]);
      expect(stale.exitCode).toBe(0);
      expect(stale.stdout).toContain("The live probe failed: planning on the figures of the last successful probe.");
      expect(stale.stdout).toContain("Adaptive Wave Plan:");
      expect(JSON.parse((await wet(["probe", "--json"])).stdout)).toMatchObject({ quotaOrigin: "last_known", plan: { action: "WAIT_UNTIL_START" } });
    },
    120_000
  );

  it(
    "refuses to plan on a guess when the quota is unknown",
    async () => {
      writeFakeState(stateFile, { usageUnavailable: true });
      const probe = await wet(["probe"]);
      expect(probe.exitCode).toBe(0);
      expect(probe.stdout).toContain("FAIL-CLOSED ACTIVE");
      expect(probe.stdout).toContain("No tokens will be burned until the reset timestamp is authoritatively known.");
      expect(probe.stdout).not.toContain("Adaptive Wave Plan:");
      expect(JSON.parse((await wet(["probe", "--json"])).stdout)).toMatchObject({ quotaOrigin: "none", buckets: [], plan: { action: "FAIL_CLOSED_UNKNOWN_RESET" } });

      await wet(["arm"]);
      const tick = await wet(["watch", "--ignore-activity"]);
      expect(tick.exitCode).toBe(0);
      expect(tick.stdout).toMatch(/^FAIL_CLOSED_UNKNOWN_RESET: /);
      expect(fake().runs).toEqual([]);

      // With a reset schedule confirmed by the user there is something to plan on
      configure({ schedule: { fallback_schedule_confirmed: true, fallback_weekly_reset_day: "mon", fallback_weekly_reset_time: "08:00" } });
      const manual = await wet(["probe"]);
      expect(manual.stdout).toContain("The provider does not report its quota: planning on the reset schedule you confirmed.");
      expect(manual.stdout).not.toContain("FAIL-CLOSED ACTIVE");
      expect(JSON.parse((await wet(["probe", "--json"])).stdout)).toMatchObject({ quotaOrigin: "manual_schedule" });
    },
    120_000
  );

  it(
    "reports the state of the machine and of the backlog without calling the provider",
    async () => {
      const idle = await wet(["status"]);
      expect(idle.exitCode).toBe(0);
      expect(idle.stdout).toContain(`=== WorthEveryToken (wet) v${PACKAGE.version} Status ===`);
      expect(idle.stdout).toContain("Active Provider: custom (model: auto, effort: max)");
      expect(idle.stdout).toContain("Background Watcher: No background watcher installed");
      expect(idle.stdout).toContain("Scheduled Project: None (run 'wet arm' inside a repository)");
      expect(idle.stdout).toContain("Live quota: not reported by 'custom'");
      expect(idle.stdout).toContain("Unconfirmed (Fail-Closed active");
      expect(idle.stdout).toContain(`No backlog at ${path.join(repo, ".wet", "tasks.json")}`);

      const missing = await wet(["report"]);
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain(`No backlog and no report found in ${path.join(repo, ".wet")}`);

      await wet(["arm"]);
      await wet(["probe"]);
      saveBacklog(
        path.join(repo, ".wet", "tasks.json"),
        makeBacklog(
          [
            makeTask("T-001", ["src/math.js"], [], {
              title: "Guard add() against strings",
              status: "completed",
              commit_sha: "abc1234567890",
              digest: { files_changed: ["src/math.js"], summary: "Added a type check", tests_added: 1, risks: [] }
            }),
            makeTask("T-002", ["src/app.js"], [], { title: "Report the version", status: "failed", failure_reason: "Quality gate 'test' failed" }),
            makeTask("T-003", ["src/util.js"], [], { title: "Remove dead code" })
          ],
          {
            audit_branch: "ai-weekend-audit-20261207",
            audit_passes: 2,
            suggestions: [{ id: "S-001", title: "Split the app module", area: "architecture", impact: "high", effort: "large", files: [], rationale: "", proposal: "" }]
          }
        )
      );

      const status = await wet(["status"]);
      expect(status.stdout).toContain(`Scheduled Project: ${path.basename(repo)} — armed (waiting for the right moment)`);
      expect(status.stdout).toContain("  Works On: Everything · fixes what is surely right, suggests the rest");
      expect(status.stdout).toMatch(/Last read .* \(source: cli_probe\):/);
      expect(status.stdout).toMatch(/- \[weekly_all\] cycle 7d · account · used 40%/);
      expect(status.stdout).toContain("Burn rate: ~10% of the cycle per rolling window (preset)");
      expect(status.stdout).toContain("Tasks: 3 total · 1 completed · 1 pending · 1 failed · 0 skipped");
      expect(status.stdout).toContain("Suggestions for your review: 1");
      expect(status.stdout).toContain("Audit branch: ai-weekend-audit-20261207 · audit passes: 2");
      expect(status.stderr).toBe("");
      // No provider run, no usage probe
      expect(fake().runs).toEqual([]);

      const report = await wet(["report"]);
      expect(report.exitCode).toBe(0);
      const reportPath = path.join(repo, ".wet", "REPORT-ai-weekend-audit-20261207.md");
      expect(report.stdout).toContain(`✓ Report generated: ${reportPath}`);
      expect(report.stdout).toContain("| `abc1234` | `T-001` | bug (high) | Guard add() against strings | Added a type check | +1 |");
      expect(report.stdout).toContain("| `T-002` | **FAILED** | Report the version | Quality gate 'test' failed |");
      expect(report.stdout).toContain("### S-001 · Split the app module");
      expect(report.stdout).toContain("- `T-003` (high, bug) Remove dead code");
      expect(fs.readFileSync(reportPath, "utf-8")).toContain("**Provider:** custom");
      expect((await wet(["status"])).stdout).toContain(`Latest report: ${reportPath}`);

      // From anywhere else, the armed project is what status describes
      const elsewhere = await wet(["status"], tempDir("wet-cli-plain-"));
      expect(elsewhere.stdout).toContain(`=== Backlog (${repo}) ===`);
    },
    150_000
  );

  it(
    "lists the suggestions and records what the user decides",
    async () => {
      expect((await wet(["suggestions"])).stdout).toBe("No suggestions yet.");
      const tasksPath = path.join(repo, ".wet", "tasks.json");
      const idea = (id: string, title: string, impact: "high" | "low") => ({
        id,
        title,
        area: "ui_ux",
        impact,
        effort: "small" as const,
        files: ["src/app.js"],
        rationale: `Why ${id}`,
        proposal: `How ${id}`
      });
      saveBacklog(
        tasksPath,
        makeBacklog([], { suggestions: [idea("S-001", "Shorten the menu", "low"), idea("S-002", "Translate every message", "high"), idea("S-003", "Colour the output", "low")] })
      );

      const list = await wet(["suggestions"]);
      expect(list.stdout.indexOf("Translate every message")).toBeLessThan(list.stdout.indexOf("Shorten the menu"));
      const detail = await wet(["suggestions", "s-002"]);
      expect(detail.stdout).toContain("S-002 · Translate every message");
      expect(detail.stdout).toContain("Proposal: How S-002");

      const decided = await wet(["suggestions", "--reject", "S-001", "S-009", "--done", "S-002"]);
      expect(decided.exitCode).toBe(1);
      expect(decided.stdout).toBe("✓ rejected: S-001\n✓ done: S-002");
      expect(decided.stderr).toContain("Unknown suggestion: S-009");

      // The decision outlives the backlog it came from
      fs.renameSync(tasksPath, path.join(repo, ".wet", "tasks-completed-2026-12-01.json"));
      const left = await wet(["suggestions"]);
      expect(left.stdout).toContain("S-003");
      expect(left.stdout).not.toMatch(/Shorten|Translate/);
      expect((await wet(["suggestions", "--all"])).stdout).toMatch(/S-001\s+rejected/);
      expect((await wet(["status"])).stdout).toContain("Suggestions for your review: 1 ('wet suggestions')");

      expect((await wet(["suggestions", "--reopen", "S-001"])).stdout).toBe("✓ open: S-001");
      expect((await wet(["suggestions"])).stdout).toContain("Shorten the menu");
    },
    120_000
  );

  it(
    "quotes the burn rate of the plan the provider reported",
    async () => {
      // `wet status` never calls the provider, so a real provider name is safe here
      writeGlobalConfig(wetHome, GlobalConfigSchema.parse({ config_version: 3, provider: "claude" }));
      const stateWith = (plan: string | null) =>
        fs.writeFileSync(
          path.join(wetHome, "state.json"),
          JSON.stringify({ lastKnownUsage: { provider: "claude", probedAt: new Date().toISOString(), source: "cli_probe", buckets: [], plan } })
        );

      stateWith(null);
      expect((await wet(["status"])).stdout).toContain("Burn rate: ~12% of the cycle per rolling window (preset)");
      // The same figure `wet probe` and the scheduler use for that plan
      stateWith("claude_pro");
      expect((await wet(["status"])).stdout).toContain("Burn rate: ~13% of the cycle per rolling window (preset)");

      // A rate measured on this machine replaces every preset
      fs.writeFileSync(
        path.join(wetHome, "calibration.json"),
        JSON.stringify({ rates: { claude: { weeklyPctPer5hWave: 8.5, source: "observed", samples: 3, lastUpdatedAt: new Date().toISOString() } } })
      );
      expect((await wet(["status"])).stdout).toContain("Burn rate: ~8.5% of the cycle per rolling window (measured, 3 sample(s))");
    },
    60_000
  );

  it(
    "quotes one burn rate per model pool when every model group has a quota of its own",
    async () => {
      writeGlobalConfig(wetHome, GlobalConfigSchema.parse({ config_version: 3, provider: "agy" }));
      const reset = new Date(Date.now() + 24 * 3600_000).toISOString();
      const pool = (id: string, model: string, role: "primary" | "sub_window") => ({
        id,
        role,
        scope: "model",
        model,
        windowType: role === "primary" ? "fixed" : "rolling",
        durationHours: role === "primary" ? 168 : 5,
        usedPct: 10,
        resetAt: model === "gemini" ? reset : null,
        confidence: "high"
      });
      fs.writeFileSync(
        path.join(wetHome, "state.json"),
        JSON.stringify({
          lastKnownUsage: {
            provider: "agy",
            probedAt: new Date().toISOString(),
            source: "cli_probe",
            buckets: [
              pool("gemini-weekly", "gemini", "primary"),
              pool("gemini-5h", "gemini", "sub_window"),
              pool("3p-weekly", "claude", "primary"),
              pool("3p-5h", "claude", "sub_window")
            ]
          }
        })
      );
      // Measured for gemini only, as the planner stores it: the claude pool still runs on the preset
      fs.writeFileSync(
        path.join(wetHome, "calibration.json"),
        JSON.stringify({
          rates: { "agy/gemini": { weeklyPctPer5hWave: 25.09, source: "observed", samples: 2, lastUpdated: new Date().toISOString() } }
        })
      );
      const out = (await wet(["status"])).stdout;
      expect(out).toContain("  - gemini: ~25.09% of the cycle per rolling window (measured, 2 sample(s))");
      expect(out).toContain("  - claude: ~12% of the cycle per rolling window (preset)");
    },
    60_000
  );

  it(
    "checks a setup without spending tokens, and validates its arguments",
    async () => {
      const dryRun = await wet(["run", "--dry-run"]);
      expect(dryRun.exitCode).toBe(0);
      expect(dryRun.stdout).toContain("✓ Dry run: configuration and repository are ready.");
      expect(dryRun.stdout).toContain("Quality gates: npm test");
      expect(fake().runs).toEqual([]);
      expect(await git(repo, "branch", "--list", "ai-weekend-audit-*")).toBe("");
      expect(fs.existsSync(path.join(wetHome, "run.lock"))).toBe(false);

      for (const [args, message] of [
        [["run", "--workers", "0"], "Must be a positive integer"],
        [["run", "--workers", "abc"], "Must be a positive integer"],
        [["run", "--workers", "2.5"], "Must be a positive integer"],
        [["run", "--max-budget", "-5"], "Must be a non-negative number"],
        [["run", "--max-passes", "0"], "Must be a positive integer"],
        [["audit", "--max-tasks", "none"], "Must be a positive integer"]
      ] as Array<[string[], string]>) {
        const result = await wet(args);
        expect(result.exitCode, args.join(" ")).toBe(1);
        expect(result.stderr, args.join(" ")).toContain(message);
      }
      expect(fake().runs).toEqual([]);

      // A repository that cannot be worked on is refused before anything is spent
      const empty = tempDir("wet-cli-empty-");
      await git(empty, "init", "-q", "-b", "main");
      const noCommits = await wet(["run", "--dry-run"], empty);
      expect(noCommits.exitCode).toBe(1);
      expect(noCommits.stderr).toContain("no commits yet");
    },
    150_000
  );

  it(
    "never runs next to another wet process",
    async () => {
      const holder = execa("sleep", ["30"]);
      try {
        fs.mkdirSync(wetHome, { recursive: true });
        fs.writeFileSync(path.join(wetHome, "run.lock"), JSON.stringify({ pid: holder.pid, startedAt: new Date().toISOString() }));

        for (const args of [["run"], ["audit"]]) {
          const blocked = await wet(args);
          expect(blocked.exitCode).toBe(1);
          expect(blocked.stderr).toContain(`Another WorthEveryToken run is active (PID ${holder.pid})`);
        }
        await wet(["arm"]);
        const tick = await wet(["watch", "--ignore-activity"]);
        expect(tick).toMatchObject({ exitCode: 0, stdout: `RUNNING: PID ${holder.pid} holds run lock` });
        expect(fake().runs).toEqual([]);
        // The other process and its lock are left alone
        expect(JSON.parse(fs.readFileSync(path.join(wetHome, "run.lock"), "utf-8")).pid).toBe(holder.pid);
        expect(() => process.kill(holder.pid!, 0)).not.toThrow();
      } finally {
        holder.kill("SIGKILL");
        await holder.catch(() => {});
      }

      // Once that process is gone its lock is stale and work can start
      const dryRun = await wet(["run", "--max-passes", "1"]);
      expect(dryRun.exitCode).toBe(0);
      expect(fs.existsSync(path.join(wetHome, "run.lock"))).toBe(false);
    },
    120_000
  );

  it(
    "audits without changing code, then fixes, verifies and commits on its own branch",
    async () => {
      writeFakeState(stateFile, {
        audits: [
          { tasks: tasks(["Guard add() against strings", "src/math.js"], ["Report the version", "src/app.js"]), suggestions: [{ title: "Split the app module", area: "architecture", impact: "high" }] },
          { tasks: tasks(["Remove dead code", "src/util.js"]) }
        ]
      });
      const headBefore = await git(repo, "rev-parse", "HEAD");

      // --- wet audit: findings only
      const audit = await wet(["audit"]);
      expect(audit.exitCode).toBe(0);
      expect(audit.stdout).toContain("--- Backlog after audit pass 1 ---");
      expect(audit.stdout).toMatch(/^T-001\s+pending\s+high\s+bug\s+Guard add\(\) against strings$/m);
      expect(audit.stdout).toMatch(/^T-002\s+pending\s+high\s+bug\s+Report the version$/m);
      expect(audit.stdout).toContain("--- Suggestions (need your decision, never applied automatically) ---");
      expect(audit.stdout).toMatch(/^S-001\s+high\s+architecture\s+Split the app module$/m);
      // Long-running commands narrate on stderr, so stdout stays clean for the result
      expect(audit.stderr).toContain("Starting Phase 1 read-only audit pass");
      expect(audit.stdout).not.toContain("INFO");
      expect(loadBacklog(path.join(repo, ".wet", "tasks.json"))!.tasks.map((t) => t.status)).toEqual(["pending", "pending"]);
      expect(await git(repo, "status", "--porcelain")).toBe("");
      expect(await git(repo, "rev-parse", "HEAD")).toBe(headBefore);
      expect(await git(repo, "log", "--all", "--format=%s")).toBe("init");

      // --- wet run: executes the backlog and keeps auditing through the other lenses
      const run = await wet(["run"]);
      expect(run.exitCode).toBe(0);
      expect(run.stdout).toContain("=== Session finished: COMPLETED ===");
      expect(run.stdout).toMatch(/Tasks completed:\s+3 \(3 in this session\)/);
      expect(run.stdout).toMatch(/Tasks failed:\s+0/);
      expect(run.stdout).toMatch(/Suggestions:\s+1 \(for your review, not applied: 'wet suggestions'\)/);
      const branch = /Audit branch:\s+(\S+)/.exec(run.stdout)![1]!;
      expect(branch).toMatch(/^ai-weekend-audit-\d{8}$/);
      const reportPath = /Report:\s+(\S+)/.exec(run.stdout)![1]!;
      expect(reportPath).toBe(path.join(repo, ".wet", `REPORT-${branch}.md`));
      expect(run.stderr).toContain("Executing task in isolated worktree");
      expect(run.stderr).toContain("Running quality gate");

      // Three reviewed commits on the audit branch, nothing in the user's checkout
      expect((await git(repo, "log", "--format=%s", `main..${branch}`)).split("\n")).toEqual([
        "audit(bug): Remove dead code [T-003]",
        "audit(bug): Report the version [T-002]",
        "audit(bug): Guard add() against strings [T-001]"
      ]);
      expect(await git(repo, "show", `${branch}:src/math.js`)).toContain("// improved by T-001");
      expect(await git(repo, "rev-parse", "HEAD")).toBe(headBefore);
      expect(await git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
      expect(await git(repo, "status", "--porcelain")).toBe("");
      expect(fs.readFileSync(path.join(repo, "src", "math.js"), "utf-8")).not.toContain("improved by");
      expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);
      expect(await git(repo, "branch", "--list", "wet-task-*")).toBe("");
      expect(fs.existsSync(path.join(wetHome, "run.lock"))).toBe(false);

      const report = fs.readFileSync(reportPath, "utf-8");
      expect(report).toContain("**Completed Tasks:** 3 / 3");
      expect(report).toContain("### S-001 · Split the app module");
      expect(report).toContain("✅ **test** (`npm test`): enforced on every task");

      // Everything that happened is in the log file
      const log = fs.readFileSync(path.join(wetHome, "logs", "wet.log"), "utf-8");
      expect(log).toContain("Wave finished. Report generated.");
    },
    180_000
  );

  it(
    "runs a watcher tick and says what it decided",
    async () => {
      const idle = await wet(["watch"]);
      expect(idle).toMatchObject({ exitCode: 0, stdout: "NONE: No active project" });

      await wet(["arm"]);
      writeFakeState(stateFile, { weeklyUsedPct: 39, weeklyResetAtMs: Date.now() + 100 * HOUR });
      const waiting = await wet(["watch", "--ignore-activity"]);
      expect(waiting.exitCode).toBe(0);
      expect(waiting.stdout).toMatch(/^WAIT_UNTIL_START: Waiting for wave start at .* \(6 waves planned, 1 window of margin\)\.$/);
      expect(machineState().activeProject).toMatchObject({ status: "armed", cyclePeakUsedPct: 39 });
      expect(machineState().activeProject?.lastOutcome).toContain("WAIT_UNTIL_START");
      expect(machineState().activeRunPid).toBeNull();
      expect(fake().runs).toEqual([]);
      expect((await wet(["status"])).stdout).toMatch(/Last Check: .* → WAIT_UNTIL_START: Waiting for wave start/);

      // Without --ignore-activity a repository that was just committed to is left to its developer
      writeFakeState(stateFile, { weeklyUsedPct: 39, weeklyResetAtMs: Date.now() + 3 * HOUR });
      const yielded = await wet(["watch"]);
      expect(yielded.exitCode).toBe(0);
      expect(yielded.stdout).toBe("YIELDED_TO_USER: Active human edits in repository");
      expect(machineState().activeProject?.status).toBe("yielded_to_user");
      expect(fake().runs).toEqual([]);

      // A problem is reported through the exit code, so systemd and cron can see it
      fs.rmSync(repo, { recursive: true, force: true });
      const broken = await wet(["watch", "--ignore-activity"], sandbox);
      expect(broken.exitCode).toBe(1);
      expect(broken.stdout).toContain(`ERROR: Repository path does not exist: ${repo}`);
    },
    150_000
  );

  it(
    "shows the last report between two cycles, and leaves the worktrees of a running wave alone",
    async () => {
      const report = path.join(repo, ".wet", "REPORT-ai-weekend-audit-20261201.md");
      fs.mkdirSync(path.dirname(report), { recursive: true });
      fs.writeFileSync(report, "# The report of last week\n");
      const shown = await wet(["report"]);
      expect(shown.exitCode).toBe(0);
      expect(shown.stdout).toContain("# The report of last week");

      const worktree = path.join(repo, ".wet", "worktrees", "T-007");
      await git(repo, "worktree", "add", "-q", "-b", "wet-task-T-007", worktree);
      fs.writeFileSync(path.join(wetHome, "run.lock"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      const refused = await wet(["cleanup"]);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain(`Another WorthEveryToken run is active (PID ${process.pid})`);
      expect(fs.existsSync(worktree)).toBe(true);
    },
    60_000
  );

  it(
    "cleans up what an interrupted wave left behind",
    async () => {
      const worktree = path.join(repo, ".wet", "worktrees", "T-007");
      await git(repo, "worktree", "add", "-q", "-b", "wet-task-T-007", worktree);
      await git(repo, "branch", "ai-weekend-audit-20261201");
      expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(2);

      const cleanup = await wet(["cleanup"]);
      expect(cleanup.exitCode).toBe(0);
      expect(cleanup.stdout).toContain("✓ Successfully cleaned up worktrees and temporary branches.");
      expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);
      expect(fs.existsSync(worktree)).toBe(false);
      expect(await git(repo, "branch", "--list", "wet-task-*")).toBe("");
      // Finished audit branches are the user's to review: they stay
      expect(await git(repo, "branch", "--list", "ai-weekend-audit-*")).toContain("ai-weekend-audit-20261201");
      expect(await git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    },
    60_000
  );

  it(
    "diagnoses the setup",
    async () => {
      const healthy = await wet(["doctor"]);
      expect(healthy.exitCode).toBe(0);
      expect(healthy.stdout).toContain(`✓ Node.js ${process.versions.node}`);
      expect(healthy.stdout).toContain(`✓ Configuration ${path.join(wetHome, "config.yaml")} (provider: custom)`);
      expect(healthy.stdout).toContain("✓ Provider CLI 'custom' found");
      expect(healthy.stdout).toContain("✓ Quota probe works (2-Tier Window (Macro-Cap + Rolling Window))");
      expect(healthy.stdout).toMatch(/Plan: (START_WAVE_NOW|WAIT_UNTIL_START) — /);
      expect(healthy.stdout).toContain("! Background watcher is not installed");
      expect(healthy.stdout).toContain("! No project is armed");
      expect(healthy.stdout).toContain("All essential checks passed.");

      await wet(["arm"]);
      const armed = await wet(["doctor"]);
      expect(armed.stdout).toContain(`✓ Armed project: ${path.basename(repo)} — armed (waiting for the right moment)`);
      expect(armed.stdout).toContain("✓ Quality gates: npm test");

      // The quota cannot be read and no schedule was confirmed
      writeFakeState(stateFile, { usageUnavailable: true });
      // (a fresh machine: no earlier reading to fall back on)
      const state = machineState();
      fs.writeFileSync(path.join(wetHome, "state.json"), JSON.stringify({ ...state, lastKnownUsage: null }));
      const blind = await wet(["doctor"]);
      expect(blind.exitCode).toBe(1);
      expect(blind.stdout).toContain("✗ Quota cannot be read");
      expect(blind.stdout).toContain("wet stays fail-closed");
      expect(blind.stdout).toContain("1 problem(s) need attention.");

      // The armed repository was moved away
      writeFakeState(stateFile);
      fs.renameSync(repo, `${repo}-moved`);
      extraDirs.push(`${repo}-moved`);
      const moved = await wet(["doctor"], sandbox);
      expect(moved.exitCode).toBe(1);
      expect(moved.stdout).toContain(`✗ Armed project ${repo} is missing or not a Git repository`);

      // The provider CLI is not installed
      configure({ custom_provider: { binary: "definitely-not-installed-cli", audit_args: ["{{PROMPT}}"], exec_args: ["{{PROMPT}}"] } });
      const noCli = await wet(["doctor"], sandbox);
      expect(noCli.exitCode).toBe(1);
      expect(noCli.stdout).toContain("✗ Provider CLI 'custom' is not installed or not in PATH");

      // A configuration file that cannot be read is named, not silently replaced by defaults
      fs.writeFileSync(path.join(wetHome, "config.yaml"), "provider: [unclosed\n");
      const badConfig = await wet(["doctor"], sandbox);
      expect(badConfig.exitCode).toBe(1);
      expect(badConfig.stdout).toMatch(/✗ .*config\.yaml/);
    },
    180_000
  );

  it(
    "reports the background watcher through the service command",
    async () => {
      const status = await wet(["service", "status"]);
      expect(status).toMatchObject({ exitCode: 0, stdout: "Status: No background watcher installed (Installed: false, Active: false)" });
      // Only questions were asked of the (fake) service manager
      expect(tools.systemctlCalls()).toEqual(["--user is-active wet-watch.timer"]);
      expect(tools.crontab()).toBe("");

      const unknown = await wet(["service", "restart"]);
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stderr).toContain("Unknown service action: restart");
    },
    60_000
  );
});
