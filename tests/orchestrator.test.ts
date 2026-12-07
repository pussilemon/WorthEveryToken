import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execa } from "execa";
import { Orchestrator } from "../src/core/orchestrator.js";
import { loadConfig, saveBacklog, loadBacklog } from "../src/config/loader.js";
import { GlobalConfigSchema, type Backlog, type Task } from "../src/config/schema.js";
import type { AgentAdapter, AgentExecutionOptions, ExecutionResult } from "../src/adapters/agent-adapter.js";

function makeTask(id: string, targetFiles: string[], dependsOn: string[] = []): Task {
  return {
    id,
    title: `Task ${id} implementation`,
    category: "bug",
    severity: "high",
    assigned_agent: "custom",
    target_files: targetFiles,
    depends_on: dependsOn,
    description: `Detailed description for executing task ${id} cleanly`,
    acceptance_criteria: ["Passes all quality checks"],
    estimated_complexity: "small",
    status: "pending",
    retries: 0,
    commit_sha: null,
    failure_reason: null,
    digest: null
  };
}

function makeAdapter(handlers: {
  runAudit?: (prompt: string, workdir: string, options?: AgentExecutionOptions) => Promise<ExecutionResult>;
  runTask?: (prompt: string, workdir: string, options?: AgentExecutionOptions) => Promise<ExecutionResult>;
  runRepair?: (prompt: string, workdir: string, options?: AgentExecutionOptions) => Promise<ExecutionResult>;
}): AgentAdapter {
  return {
    provider: "custom",
    checkInstalled: async () => ({ available: true, version: "1.0.0" }),
    getTopModelProfile: () => ({ model: "test-top", extraFlags: [] }),
    probeUsage: async () => ({
      provider: "custom",
      probedAt: new Date(),
      source: "cli_probe",
      buckets: [],
      weeklyUsedPct: 10,
      weeklyResetAt: new Date(Date.now() + 86400_000),
      window5hUsedPct: 5,
      window5hResetAt: new Date(Date.now() + 3600_000)
    }),
    runAudit:
      handlers.runAudit ??
      (async () => ({ exitCode: 0, status: "DONE", digest: null, output: "", metrics: { durationMs: 10 } })),
    runTask:
      handlers.runTask ??
      (async () => ({ exitCode: 0, status: "DONE", digest: null, output: "", metrics: { durationMs: 10 } })),
    runRepair:
      handlers.runRepair ??
      (async () => ({ exitCode: 0, status: "DONE", digest: null, output: "", metrics: { durationMs: 10 } }))
  };
}

describe("Orchestrator Full Wave & Phase Lifecycle", () => {
  let tmpRepo: string;

  beforeEach(async () => {
    tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "wet-orch-test-"));
    await execa("git", ["init", "-b", "main"], { cwd: tmpRepo });
    await execa("git", ["config", "user.name", "Test User"], { cwd: tmpRepo });
    await execa("git", ["config", "user.email", "test@user.com"], { cwd: tmpRepo });

    fs.mkdirSync(path.join(tmpRepo, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, "src", "app.ts"), "export const v = 1;\n", "utf-8");
    fs.writeFileSync(
      path.join(tmpRepo, "package.json"),
      JSON.stringify({ name: "tmp-app", scripts: { test: "node -e \"process.exit(0)\"" } }),
      "utf-8"
    );
    await execa("git", ["add", "."], { cwd: tmpRepo });
    await execa("git", ["commit", "-m", "init"], { cwd: tmpRepo });
  });

  afterEach(async () => {
    await execa("git", ["worktree", "prune"], { cwd: tmpRepo }).catch(() => {});
    if (fs.existsSync(tmpRepo)) {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("dryRun should verify plan WITHOUT creating branches/worktrees or calling runAudit", async () => {
    let auditCalled = false;
    const adapter = makeAdapter({
      runAudit: async () => {
        auditCalled = true;
        return { exitCode: 0, status: "DONE", digest: null, output: "" };
      }
    });

    const config = loadConfig(tmpRepo);
    const globalCfg = GlobalConfigSchema.parse({});
    const orch = new Orchestrator(config, adapter, globalCfg);

    const res = await orch.runWave({ dryRun: true });
    expect(res.outcome).toBe("COMPLETED");
    expect(res.stopReason).toBe("Dry-run verified");
    expect(auditCalled).toBe(false);

    const { stdout: branches } = await execa("git", ["branch", "--list", "ai-weekend-audit-*"], { cwd: tmpRepo });
    expect(branches.trim()).toBe("");
    expect(fs.existsSync(path.join(tmpRepo, ".wet", "audit-head"))).toBe(false);
  });

  it("runs complete wave: executes task, integrates commit with real SHA, tracks metrics, saves report", async () => {
    const backlog: Backlog = {
      generated_at: new Date().toISOString(),
      base_branch: "main",
      audit_branch: "ai-weekend-audit-test",
      tasks: [makeTask("T-001", ["src/app.ts"])]
    };
    saveBacklog(path.join(tmpRepo, ".wet", "tasks.json"), backlog);

    let repairCalled = false;
    const adapter = makeAdapter({
      runTask: async (_prompt, workdir) => {
        fs.writeFileSync(path.join(workdir, "src", "app.ts"), "export const v = 2;\n", "utf-8");
        return {
          exitCode: 0,
          status: "DONE",
          digest: {
            files_changed: ["src/app.ts"],
            summary: "Updated constant v to 2",
            tests_added: 1,
            risks: []
          },
          output: "<WET_EXIT_SIGNAL status=\"DONE\"/>",
          metrics: { durationMs: 250, estimatedCostUsd: 0.15 }
        };
      },
      runRepair: async () => {
        repairCalled = true;
        return { exitCode: 0, status: "DONE", digest: null, output: "" };
      }
    });

    const config = loadConfig(tmpRepo);
    const orch = new Orchestrator(config, adapter, GlobalConfigSchema.parse({}));
    const res = await orch.runWave({ resume: true });

    expect(repairCalled).toBe(false);
    expect(res.outcome).toBe("COMPLETED");
    expect(res.tasksCompleted).toBe(1);
    expect(res.tasksFailed).toBe(0);
    expect(res.reportPath).toBeDefined();
    expect(fs.existsSync(res.reportPath!)).toBe(true);

    const reportText = fs.readFileSync(res.reportPath!, "utf-8");
    expect(reportText).toContain("$0.15 USD");
    expect(reportText).toContain("T-001");

    const updated = loadBacklog(path.join(tmpRepo, ".wet", "tasks.json"));
    const task = updated?.tasks[0];
    expect(task?.status).toBe("completed");
    expect(task?.metrics?.duration_ms).toBeGreaterThanOrEqual(0);
    expect(task?.metrics?.estimated_cost_usd).toBe(0.15);
    expect(task?.commit_sha).toMatch(/^[a-f0-9]{40}$/);

    // Verify commit_sha actually exists on the audit branch
    const { stdout: verifiedType } = await execa("git", ["cat-file", "-t", task!.commit_sha!], { cwd: tmpRepo });
    expect(verifiedType.trim()).toBe("commit");
  });

  it("handles BLOCKED tasks and cascades skips to dependents", async () => {
    const backlog: Backlog = {
      generated_at: new Date().toISOString(),
      base_branch: "main",
      audit_branch: "ai-weekend-audit-test",
      tasks: [
        makeTask("T-001", ["src/a.ts"]),
        makeTask("T-002", ["src/b.ts"], ["T-001"])
      ]
    };
    saveBacklog(path.join(tmpRepo, ".wet", "tasks.json"), backlog);

    const adapter = makeAdapter({
      runTask: async () => ({
        exitCode: 0,
        status: "BLOCKED",
        blockedReason: "False positive in audit",
        digest: null,
        output: ""
      })
    });

    const config = loadConfig(tmpRepo);
    const orch = new Orchestrator(config, adapter, GlobalConfigSchema.parse({}));
    const res = await orch.runWave();

    expect(res.outcome).toBe("COMPLETED");
    const saved = loadBacklog(path.join(tmpRepo, ".wet", "tasks.json"))!;
    expect(saved.tasks[0]?.status).toBe("skipped");
    expect(saved.tasks[1]?.status).toBe("skipped");
    expect(saved.tasks[1]?.failure_reason).toContain("Dependency T-001 failed");
  });

  it("handles RATE_LIMITED in Phase 2 preserving task pending for resume", async () => {
    const backlog: Backlog = {
      generated_at: new Date().toISOString(),
      base_branch: "main",
      audit_branch: "ai-weekend-audit-test",
      tasks: [makeTask("T-001", ["src/app.ts"])]
    };
    saveBacklog(path.join(tmpRepo, ".wet", "tasks.json"), backlog);

    const adapterRatePhase2 = makeAdapter({
      runTask: async () => ({
        exitCode: 429,
        status: "RATE_LIMITED",
        rateLimitType: "5h",
        rateLimitReset: "14:00",
        digest: null,
        output: ""
      })
    });

    const config = loadConfig(tmpRepo);
    const orch1 = new Orchestrator(config, adapterRatePhase2, GlobalConfigSchema.parse({}));
    const res1 = await orch1.runWave();
    expect(res1.outcome).toBe("RATE_LIMITED_5H");

    const saved1 = loadBacklog(path.join(tmpRepo, ".wet", "tasks.json"))!;
    expect(saved1.tasks[0]?.status).toBe("pending");
  });

  it("handles RATE_LIMITED in Phase 3 auto-repair preserving task pending for resume", async () => {
    fs.writeFileSync(
      path.join(tmpRepo, "package.json"),
      JSON.stringify({ name: "tmp-app", scripts: { test: "node -e \"process.exit(1)\"" } }),
      "utf-8"
    );
    await execa("git", ["commit", "-am", "failing gate"], { cwd: tmpRepo });

    const backlog: Backlog = {
      generated_at: new Date().toISOString(),
      base_branch: "main",
      audit_branch: "ai-weekend-audit-test",
      tasks: [makeTask("T-001", ["src/app.ts"])]
    };
    saveBacklog(path.join(tmpRepo, ".wet", "tasks.json"), backlog);

    const adapterRatePhase3 = makeAdapter({
      runTask: async (_p, workdir) => {
        fs.writeFileSync(path.join(workdir, "src", "app.ts"), "export const v = 3;\n", "utf-8");
        return {
          exitCode: 0,
          status: "DONE",
          digest: { files_changed: ["src/app.ts"], summary: "Change v", tests_added: 0, risks: [] },
          output: ""
        };
      },
      runRepair: async () => ({
        exitCode: 429,
        status: "RATE_LIMITED",
        rateLimitType: "weekly",
        digest: null,
        output: ""
      })
    });

    const orch2 = new Orchestrator(loadConfig(tmpRepo), adapterRatePhase3, GlobalConfigSchema.parse({}));
    const res2 = await orch2.runWave({ resume: true });
    expect(res2.outcome).toBe("RATE_LIMITED_WEEKLY");

    const saved2 = loadBacklog(path.join(tmpRepo, ".wet", "tasks.json"))!;
    expect(saved2.tasks[0]?.status).toBe("pending");
  });

  it("resets interrupted in_progress tasks to pending on resume and trips CircuitBreaker on consecutive failures", async () => {
    const backlog: Backlog = {
      generated_at: new Date().toISOString(),
      base_branch: "main",
      audit_branch: "ai-weekend-audit-test",
      tasks: [
        { ...makeTask("T-001", ["src/a.ts"]), status: "in_progress" },
        makeTask("T-002", ["src/b.ts"]),
        makeTask("T-003", ["src/c.ts"])
      ]
    };
    saveBacklog(path.join(tmpRepo, ".wet", "tasks.json"), backlog);

    const executedIds: string[] = [];
    const adapterFail = makeAdapter({
      runTask: async (prompt) => {
        const m = prompt.match(/T-\d{3}/);
        if (m) executedIds.push(m[0]);
        return {
          exitCode: 1,
          status: "FAILED",
          digest: null,
          output: "",
          error: "Simulated failure"
        };
      }
    });

    const config = loadConfig(tmpRepo);
    config.limits.max_consecutive_failures = 2;
    const orch = new Orchestrator(config, adapterFail, GlobalConfigSchema.parse({}));
    const res = await orch.runWave({ resume: true, workers: 1 });

    expect(res.outcome).toBe("CIRCUIT_BREAKER");
    expect(executedIds).toEqual(["T-001", "T-002"]); // T-003 stopped by CircuitBreaker!
    const saved = loadBacklog(path.join(tmpRepo, ".wet", "tasks.json"))!;
    expect(saved.tasks[0]?.status).toBe("failed");
    expect(saved.tasks[1]?.status).toBe("failed");
    expect(saved.tasks[2]?.status).toBe("pending");
  });

  it("removes SIGINT/SIGTERM listeners after runWave completes (no listener leaks)", async () => {
    const beforeSigint = process.listenerCount("SIGINT");
    const beforeSigterm = process.listenerCount("SIGTERM");

    const backlog: Backlog = {
      generated_at: new Date().toISOString(),
      base_branch: "main",
      audit_branch: "ai-weekend-audit-test",
      tasks: []
    };
    saveBacklog(path.join(tmpRepo, ".wet", "tasks.json"), backlog);

    const config = loadConfig(tmpRepo);
    const orch = new Orchestrator(config, makeAdapter({}), GlobalConfigSchema.parse({}));
    await orch.runWave();
    await orch.runWave();

    expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
  });
});
