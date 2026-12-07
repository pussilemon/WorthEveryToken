import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Reporter } from "../src/telemetry/reporter.js";
import { BurnProfiler } from "../src/telemetry/burn-profiler.js";
import type { Backlog, Task } from "../src/config/schema.js";

function makeTask(partial: Partial<Task> & { id: string }): Task {
  return {
    id: partial.id,
    title: partial.title ?? `Task ${partial.id}`,
    category: partial.category ?? "bug",
    severity: partial.severity ?? "high",
    assigned_agent: partial.assigned_agent ?? "agy",
    target_files: partial.target_files ?? ["src/app.ts"],
    depends_on: partial.depends_on ?? [],
    description: partial.description ?? "Sufficiently detailed task description here",
    acceptance_criteria: partial.acceptance_criteria ?? ["Clean pass"],
    estimated_complexity: partial.estimated_complexity ?? "small",
    status: partial.status ?? "pending",
    retries: partial.retries ?? 0,
    commit_sha: partial.commit_sha ?? null,
    failure_reason: partial.failure_reason ?? null,
    digest: partial.digest ?? null,
    metrics: partial.metrics
  };
}

describe("Reporter & BurnProfiler", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-report-test-"));
  });

  afterEach(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("generates accurate Markdown report with completed commits, failed tasks, and cost metrics", () => {
    const backlog: Backlog = {
      generated_at: new Date().toISOString(),
      base_branch: "main",
      audit_branch: "ai-weekend-audit-20261207",
      tasks: [
        makeTask({
          id: "T-001",
          status: "completed",
          commit_sha: "abc1234567890",
          digest: { files_changed: ["src/a.ts"], summary: "Fixed race condition", tests_added: 3, risks: [] },
          metrics: { agent_used: "agy", provider: "agy", fallback_triggered: false }
        }),
        makeTask({
          id: "T-002",
          status: "failed",
          failure_reason: "Lint failed",
          metrics: { agent_used: "agy", provider: "agy", fallback_triggered: true }
        }),
        makeTask({
          id: "T-003",
          status: "pending"
        })
      ]
    };

    const md = Reporter.generateMarkdown({
      auditBranch: backlog.audit_branch,
      durationMs: 120_000,
      stopReason: "Hard Stop Reached",
      backlog,
      totalCostUsd: 1.42
    });

    expect(md).toContain("ai-weekend-audit-20261207");
    expect(md).toContain("2.0 minutes");
    expect(md).toContain("**Completed Tasks:** 1 / 3");
    expect(md).toContain("**Failed Tasks:** 1");
    expect(md).toContain("**Estimated Cost:** $1.42 USD");
    expect(md).toContain("`abc1234`");
    expect(md).toContain("Fixed race condition");
    expect(md).toContain("+3");
    expect(md).toContain("Lint failed");
    expect(md).toContain("**Fallback Triggers:** 1");
    expect(md).toContain("**Pending Tasks Remaining in Backlog:** 1");
  });

  it("avoids overwriting an existing same-day report file", () => {
    const backlog: Backlog = {
      generated_at: new Date().toISOString(),
      base_branch: "main",
      audit_branch: "ai-weekend-audit-test",
      tasks: []
    };

    const first = Reporter.saveReport(
      { auditBranch: "b1", durationMs: 1000, stopReason: "First", backlog },
      tmpDir
    );
    const second = Reporter.saveReport(
      { auditBranch: "b2", durationMs: 2000, stopReason: "Second", backlog },
      tmpDir
    );

    expect(first).not.toBe(second);
    expect(fs.existsSync(first)).toBe(true);
    expect(fs.existsSync(second)).toBe(true);
    expect(fs.readFileSync(first, "utf-8")).toContain("First");
    expect(fs.readFileSync(second, "utf-8")).toContain("Second");
  });

  it("BurnProfiler detects repeated retry loops and multi-task churn on the same target file", async () => {
    const profiler = new BurnProfiler("/nonexistent/vendor/agentburn");

    const healthy = makeTask({ id: "T-001", status: "completed", retries: 0 });
    const resHealthy = await profiler.profileTask(healthy, [healthy]);
    expect(resHealthy.hasAnomaly).toBe(false);
    expect(resHealthy.loopDetected).toBe(false);

    const retryLoopTask = makeTask({ id: "T-002", status: "failed", retries: 3 });
    const resRetry = await profiler.profileTask(retryLoopTask, [retryLoopTask]);
    expect(resRetry.hasAnomaly).toBe(true);
    expect(resRetry.loopDetected).toBe(true);
    expect(resRetry.reason).toContain("3 retries");

    const f1 = makeTask({ id: "T-003", status: "failed", target_files: ["src/core.ts"] });
    const f2 = makeTask({ id: "T-004", status: "failed", target_files: ["src/core.ts"] });
    const f3 = makeTask({ id: "T-005", status: "failed", target_files: ["src/core.ts"] });
    const resChurn = await profiler.profileTask(f3, [f1, f2, f3]);
    expect(resChurn.hasAnomaly).toBe(true);
    expect(resChurn.loopDetected).toBe(true);
    expect(resChurn.reason).toContain("src/core.ts");
  });
});
