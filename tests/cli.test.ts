import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execa } from "execa";
import yaml from "yaml";
import { saveBacklog } from "../src/config/loader.js";

const REPO_ROOT = process.cwd();
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli.ts");
const TSX_LOADER = import.meta.resolve("tsx");

async function runCli(args: string[], cwd: string, homeDir: string) {
  return execa(process.execPath, ["--import", TSX_LOADER, CLI_ENTRY, ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: homeDir,
      NODE_ENV: "test",
      VITEST: "true"
    },
    reject: false,
    timeout: 15000
  });
}

describe("CLI Integration (src/cli.ts black-box)", () => {
  let tmpHome: string;
  let tmpRepoA: string;
  let tmpRepoB: string;

  beforeEach(async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "wet-cli-home-"));
    tmpRepoA = path.join(tmpHome, "repo-a");
    tmpRepoB = path.join(tmpHome, "repo-b");

    for (const r of [tmpRepoA, tmpRepoB]) {
      fs.mkdirSync(r, { recursive: true });
      await execa("git", ["init", "-b", "main"], { cwd: r });
      await execa("git", ["config", "user.name", "Test User"], { cwd: r });
      await execa("git", ["config", "user.email", "test@user.com"], { cwd: r });
      fs.writeFileSync(path.join(r, "README.md"), "# Test\n", "utf-8");
      await execa("git", ["add", "."], { cwd: r });
      await execa("git", ["commit", "-m", "init"], { cwd: r });
    }
  });

  afterEach(() => {
    if (fs.existsSync(tmpHome)) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("outputs version 2.3.0 and handles init + gitignore", async () => {
    const ver = await runCli(["--version"], tmpRepoA, tmpHome);
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout.trim()).toBe("2.3.0");

    const initRes = await runCli(["init"], tmpRepoA, tmpHome);
    expect(initRes.exitCode).toBe(0);
    expect(fs.existsSync(path.join(tmpRepoA, "wet.config.yaml"))).toBe(true);
    expect(fs.readFileSync(path.join(tmpRepoA, ".gitignore"), "utf-8")).toContain(".wet/");
  }, 30000);

  it("handles arm, arm conflict, arm --force, and disarm", async () => {
    const nonGit = path.join(tmpHome, "plain-dir");
    fs.mkdirSync(nonGit, { recursive: true });
    const errRes = await runCli(["arm"], nonGit, tmpHome);
    expect(errRes.exitCode).toBe(1);
    expect(errRes.stderr).toContain("not a Git repository");

    const armA = await runCli(["arm"], tmpRepoA, tmpHome);
    expect(armA.exitCode).toBe(0);
    expect(armA.stdout).toContain("repo-a");

    const conflictB = await runCli(["arm"], tmpRepoB, tmpHome);
    expect(conflictB.exitCode).toBe(1);
    expect(conflictB.stderr).toContain("Conflict");

    const forceB = await runCli(["arm", "--force"], tmpRepoB, tmpHome);
    expect(forceB.exitCode).toBe(0);
    expect(forceB.stdout).toContain("repo-b");

    const disarmRes = await runCli(["disarm"], tmpRepoB, tmpHome);
    expect(disarmRes.exitCode).toBe(0);
    expect(disarmRes.stdout).toContain("Disarmed project: repo-b");
  }, 30000);

  it("runs probe, status, report, run --dry-run, watch, and cleanup end-to-end", async () => {
    fs.mkdirSync(path.join(tmpHome, ".wet"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, ".wet", "config.yaml"),
      yaml.stringify({
        provider: "custom",
        custom_provider: {
          binary: "echo",
          audit_args: ["audit"],
          exec_args: ["exec"],
          usage_cmd: 'printf "5-hour limit: 20%% used\\nWeekly limit: 40%% used · Resets Mon 08:00"',
          use_pty: false
        },
        schedule: {
          auto_detect_reset: false,
          fallback_schedule_confirmed: true
        }
      }),
      "utf-8"
    );

    const probeRes = await runCli(["probe"], tmpRepoA, tmpHome);
    expect(probeRes.exitCode).toBe(0);
    expect(probeRes.stdout).toContain("TWO_TIER_WINDOW");
    expect(probeRes.stdout).toContain("Adaptive Wave Plan");

    const dryRes = await runCli(["run", "--dry-run"], tmpRepoA, tmpHome);
    expect(dryRes.exitCode).toBe(0);

    saveBacklog(path.join(tmpRepoA, ".wet", "tasks.json"), {
      generated_at: new Date().toISOString(),
      base_branch: "main",
      audit_branch: "ai-weekend-audit-test",
      tasks: [
        {
          id: "T-001",
          title: "Sample test task",
          category: "bug",
          severity: "low",
          assigned_agent: "custom",
          target_files: ["README.md"],
          depends_on: [],
          description: "Detailed task description for status & report CLI test",
          acceptance_criteria: ["Done"],
          estimated_complexity: "small",
          status: "completed",
          retries: 0,
          commit_sha: "abc1234567",
          failure_reason: null,
          digest: { files_changed: ["README.md"], summary: "Updated readme", tests_added: 0, risks: [] }
        }
      ]
    });

    const statusRes = await runCli(["status"], tmpRepoA, tmpHome);
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain("Active Provider: custom");
    expect(statusRes.stdout).not.toContain("Claude Code JSONL Telemetry");

    const reportRes = await runCli(["report"], tmpRepoA, tmpHome);
    expect(reportRes.exitCode).toBe(0);
    expect(reportRes.stdout).toContain("Updated readme");

    const watchRes = await runCli(["watch"], tmpRepoA, tmpHome);
    expect(watchRes.exitCode).toBe(0);

    const cleanupRes = await runCli(["cleanup"], tmpRepoA, tmpHome);
    expect(cleanupRes.exitCode).toBe(0);
  }, 30000);

  it("validates CLI arguments, missing report backlog, and run lock contention", async () => {
    const helpRes = await runCli(["--help"], tmpRepoA, tmpHome);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("watch");
    expect(helpRes.stdout).toContain("arm");

    const badWorkers = await runCli(["run", "--workers", "0"], tmpRepoA, tmpHome);
    expect(badWorkers.exitCode).toBe(1);
    expect(badWorkers.stderr).toContain("positive integer");

    const badAlphaWorkers = await runCli(["run", "--workers", "abc"], tmpRepoA, tmpHome);
    expect(badAlphaWorkers.exitCode).toBe(1);

    const badBudget = await runCli(["run", "--max-budget", "-5"], tmpRepoA, tmpHome);
    expect(badBudget.exitCode).toBe(1);

    const missingReport = await runCli(["report"], tmpRepoA, tmpHome);
    expect(missingReport.exitCode).toBe(1);
    expect(missingReport.stderr).toContain("No backlog found");

    // Configure safe custom mock provider so wet run never calls a real host AI CLI
    fs.mkdirSync(path.join(tmpHome, ".wet"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, ".wet", "config.yaml"),
      yaml.stringify({
        provider: "custom",
        custom_provider: {
          binary: "true",
          audit_args: [],
          exec_args: [],
          use_pty: false
        }
      }),
      "utf-8"
    );

    // Simulate active background run lock using a live child process and valid JSON lock format
    const sleeper = execa(process.execPath, ["-e", "setTimeout(() => {}, 10000)"]);
    try {
      fs.writeFileSync(
        path.join(tmpHome, ".wet", "run.lock"),
        JSON.stringify({ pid: sleeper.pid, startedAt: new Date().toISOString() }),
        "utf-8"
      );

      const blockedRun = await runCli(["run"], tmpRepoA, tmpHome);
      expect(blockedRun.exitCode).toBe(1);
      expect(blockedRun.stderr).toContain("Another WorthEveryToken run is active");
    } finally {
      sleeper.kill("SIGKILL");
      await sleeper.catch(() => {});
    }
  }, 30000);
});
