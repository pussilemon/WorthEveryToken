import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execa } from "execa";
import { QualityGatesRunner, summarizeGateOutput } from "../src/core/quality-gates.js";
import { GitManager } from "../src/git/git-manager.js";
import type { AgentAdapter } from "../src/adapters/agent-adapter.js";
import type { Task } from "../src/config/schema.js";

function makeTask(): Task {
  return {
    id: "T-001",
    title: "Fix gate test",
    category: "bug",
    severity: "high",
    assigned_agent: "custom",
    target_files: ["src/val.txt"],
    depends_on: [],
    description: "Fix quality gate test description long enough",
    acceptance_criteria: ["Pass gate"],
    estimated_complexity: "small",
    status: "pending",
    retries: 0,
    commit_sha: null,
    failure_reason: null,
    digest: null
  };
}

describe("QualityGatesRunner & Auto-Repair Loop", () => {
  let tmpRepo: string;

  beforeEach(async () => {
    tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "wet-qgates-test-"));
    await execa("git", ["init", "-b", "main"], { cwd: tmpRepo });
    await execa("git", ["config", "user.name", "Test User"], { cwd: tmpRepo });
    await execa("git", ["config", "user.email", "test@user.com"], { cwd: tmpRepo });
    fs.writeFileSync(path.join(tmpRepo, "val.txt"), "bad\n", "utf-8");
    await execa("git", ["add", "."], { cwd: tmpRepo });
    await execa("git", ["commit", "-m", "init"], { cwd: tmpRepo });
  });

  afterEach(() => {
    if (fs.existsSync(tmpRepo)) {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("handles quoted arguments and stops on first failing gate truncating to last 120 lines", async () => {
    const runner = new QualityGatesRunner([
      { name: "quoted", cmd: 'node -e "console.log(\'hello quoted world\')"' },
      { name: "noisy-fail", cmd: 'node -e "for(let i=1;i<=200;i++) console.log(\'LINE_\'+i); process.exitCode=1"' },
      { name: "skipped-after", cmd: 'node -e "process.exit(0)"' }
    ]);

    const res = await runner.runAllGates(tmpRepo);
    expect(res.passed).toBe(false);
    expect(res.failedGate?.name).toBe("noisy-fail");
    expect(res.errorOutput).toContain("LINE_200");
    expect(res.errorOutput).not.toContain("LINE_10\n");
  });

  it("prepends worktree .venv/bin to PATH cleanly", async () => {
    const binDir = path.join(tmpRepo, ".venv", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const fakeTool = path.join(binDir, "custom-venv-checker");
    fs.writeFileSync(fakeTool, "#!/bin/bash\nexit 0\n", { mode: 0o755 });

    const runner = new QualityGatesRunner([{ name: "venv-check", cmd: "custom-venv-checker" }]);
    const res = await runner.runAllGates(tmpRepo);
    expect(res.passed).toBe(true);
  });

  it("enforces gate timeout on hanging command", async () => {
    const runner = new QualityGatesRunner([{ name: "hang", cmd: "sleep 10" }], 1);
    const res = await runner.runAllGates(tmpRepo);
    expect(res.passed).toBe(false);
    expect(res.failedGate?.name).toBe("hang");
    expect(res.errorOutput).toContain("did not finish within 1s");
  });

  it("reports the real error of a failing gate, not the script banner or colour codes", async () => {
    const script =
      "console.log('> app@1.0.0 test'); console.log('> node test.js'); console.log('');" +
      "console.log('running 3 tests'); console.error('\\u001b[31mAssertionError: add is broken\\u001b[0m'); console.log(''); process.exit(3)";
    const runner = new QualityGatesRunner([{ name: "test", cmd: `node -e "${script}"` }]);
    const res = await runner.runAllGates(tmpRepo);
    expect(res.passed).toBe(false);
    expect(res.errorOutput).toContain("The command exited with code 3.");
    expect(res.errorOutput).toContain("AssertionError: add is broken");
    expect(res.errorOutput).not.toContain("\u001b[");
    expect(summarizeGateOutput(res.errorOutput!)).toBe("The command exited with code 3. | running 3 tests | AssertionError: add is broken");
    expect(summarizeGateOutput("a\n\n> banner\nb\nc\nd", 2)).toBe("c | d");
    expect(summarizeGateOutput("x".repeat(500)).length).toBe(300);
    expect(summarizeGateOutput("")).toBe("");

    // A command that does not exist is a failure with a readable reason
    const missing = await new QualityGatesRunner([{ name: "lint", cmd: "definitely-not-a-real-tool --check" }]).runAllGates(tmpRepo);
    expect(missing.passed).toBe(false);
    expect(missing.errorOutput).toContain("exited with code 127");
    expect(missing.errorOutput).toContain("definitely-not-a-real-tool");
  });

  it("measures every gate on the untouched code and switches off the ones that already fail", async () => {
    const runner = new QualityGatesRunner([
      { name: "ok", cmd: 'node -e "process.exit(0)"' },
      { name: "broken", cmd: "node -e \"console.error('legacy failure'); process.exit(1)\"" },
      { name: "empty", cmd: "   " }
    ]);
    expect(runner.getActiveGates().map((g) => g.name)).toEqual(["ok", "broken"]);
    expect(runner.describeGates()).toContain("- ok: `node -e");

    const baseline = await runner.establishBaseline(tmpRepo);
    expect(baseline.map((b) => [b.name, b.passed])).toEqual([
      ["ok", true],
      ["broken", false]
    ]);
    expect(baseline[1]!.note).toBe("already failing on the unmodified code: legacy failure");
    expect(baseline[0]!.duration_ms).toBeGreaterThanOrEqual(0);
    expect(runner.getActiveGates().map((g) => g.name)).toEqual(["ok"]);
    expect((await runner.runAllGates(tmpRepo)).passed).toBe(true);

    // A later wave of the same cycle re-applies the recorded baseline without running anything
    const later = new QualityGatesRunner([
      { name: "ok", cmd: 'node -e "process.exit(0)"' },
      { name: "broken", cmd: "node -e \"console.error('legacy failure'); process.exit(1)\"" }
    ]);
    later.applyBaseline(baseline);
    expect(later.getActiveGates().map((g) => g.name)).toEqual(["ok"]);

    const none = new QualityGatesRunner([]);
    expect(none.describeGates()).toContain("none configured");
    expect((await none.runAllGates(tmpRepo)).passed).toBe(true);
    expect(await none.establishBaseline(tmpRepo)).toEqual([]);

    const slow = new QualityGatesRunner([{ name: "hang", cmd: "sleep 10" }], 1);
    expect((await slow.establishBaseline(tmpRepo))[0]).toMatchObject({ passed: false, note: "timed out after 1s on the unmodified code" });
  });

  it("runs auto-repair loop until gates pass and bounds oversized git diffs", async () => {
    const runner = new QualityGatesRunner([
      {
        name: "check-val",
        cmd: "node -e \"const fs=require('fs'); process.exit(fs.readFileSync('val.txt','utf8').trim()==='good'?0:1)\""
      }
    ]);
    const gitManager = new GitManager({ repoRoot: tmpRepo });
    const task = makeTask();

    // Write huge (> 30KB) unstaged file to test diff truncation
    fs.writeFileSync(path.join(tmpRepo, "val.txt"), "bad\n" + "X".repeat(32_000), "utf-8");

    let repairPromptSeen = "";
    const adapter: AgentAdapter = {
      provider: "custom",
      checkInstalled: async () => ({ available: true }),
      getTopModelProfile: () => ({ model: "top", extraFlags: [] }),
      probeUsage: async () => ({
        provider: "custom",
        probedAt: new Date(),
        source: "fallback_manual",
        buckets: [],
        weeklyUsedPct: null,
        weeklyResetAt: null,
        window5hUsedPct: null,
        window5hResetAt: null
      }),
      runAudit: async () => ({ exitCode: 0, status: "DONE", digest: null, output: "" }),
      runTask: async () => ({ exitCode: 0, status: "DONE", digest: null, output: "" }),
      runRepair: async (prompt, workdir) => {
        repairPromptSeen = prompt;
        fs.writeFileSync(path.join(workdir, "val.txt"), "good\n", "utf-8");
        return { exitCode: 0, status: "DONE", digest: null, output: "<WET_EXIT_SIGNAL status=\"DONE\"/>" };
      }
    };

    const outcome = await runner.runAutoRepairLoopWithOutcome(task, tmpRepo, adapter, gitManager, 3);
    expect(outcome.passed).toBe(true);
    expect(task.retries).toBe(1);
    expect(repairPromptSeen).toContain("[diff truncated at 24000 chars]");
  });

  it("stops auto-repair immediately on BLOCKED or RATE_LIMITED", async () => {
    const runner = new QualityGatesRunner([{ name: "fail", cmd: 'node -e "process.exit(1)"' }]);
    const gitManager = new GitManager({ repoRoot: tmpRepo });

    const blockedAdapter: AgentAdapter = {
      provider: "custom",
      checkInstalled: async () => ({ available: true }),
      getTopModelProfile: () => ({ model: "top", extraFlags: [] }),
      probeUsage: async () => ({
        provider: "custom",
        probedAt: new Date(),
        source: "fallback_manual",
        buckets: [],
        weeklyUsedPct: null,
        weeklyResetAt: null,
        window5hUsedPct: null,
        window5hResetAt: null
      }),
      runAudit: async () => ({ exitCode: 0, status: "DONE", digest: null, output: "" }),
      runTask: async () => ({ exitCode: 0, status: "DONE", digest: null, output: "" }),
      runRepair: async () => ({
        exitCode: 0,
        status: "BLOCKED",
        blockedReason: "Missing API key",
        digest: null,
        output: ""
      })
    };

    const task1 = makeTask();
    const resBlocked = await runner.runAutoRepairLoopWithOutcome(task1, tmpRepo, blockedAdapter, gitManager, 3);
    expect(resBlocked.passed).toBe(false);
    expect(resBlocked.rateLimited).toBeUndefined();
    expect(task1.retries).toBe(1);
    expect(task1.failure_reason).toContain("Blocked during repair");

    const rateAdapter: AgentAdapter = {
      ...blockedAdapter,
      runRepair: async () => ({
        exitCode: 429,
        status: "RATE_LIMITED",
        rateLimitType: "5h",
        digest: null,
        output: ""
      })
    };

    const task2 = makeTask();
    const resRate = await runner.runAutoRepairLoopWithOutcome(task2, tmpRepo, rateAdapter, gitManager, 3);
    expect(resRate.passed).toBe(false);
    expect(resRate.rateLimited).toBe(true);
    expect(resRate.rateLimitType).toBe("5h");
  });
});
