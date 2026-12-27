import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Orchestrator } from "../src/core/orchestrator.js";
import { archiveBacklog, loadBacklog, loadConfig, saveBacklog } from "../src/config/loader.js";
import { loadMemory, setSuggestionStatus, updateMemory } from "../src/core/memory.js";
import { GlobalConfigSchema, type Backlog, type WetGlobalConfig } from "../src/config/schema.js";
import type { ExecutionResult } from "../src/adapters/agent-adapter.js";
import { GitManager } from "../src/git/git-manager.js";
import {
  DIGEST,
  DONE,
  agyBuckets,
  auditResult,
  bucket,
  git,
  initRepo,
  makeAdapter,
  makeBacklog,
  makeTask,
  rawTask,
  removeDir,
  usageOf
} from "./helpers.js";

const done = (files: string[], summary = "Applied"): ExecutionResult => ({
  exitCode: 0,
  status: "DONE",
  digest: { files_changed: files, summary, tests_added: 1, risks: [] },
  output: `${DIGEST(files, summary, 1)}\n${DONE}`,
  metrics: { durationMs: 25 }
});

/** An agent that appends a comment to every target file of the task it is given. */
const editTargets = async (prompt: string, workdir: string): Promise<ExecutionResult> => {
  const id = (prompt.match(/\*\*ID:\*\*\s*(T-\d+)/) ?? [])[1] ?? "T-000";
  const targets = ((prompt.match(/\*\*Target Files:\*\*\s*([^\n]+)/) ?? [])[1] ?? "").split(",").map((f) => f.trim()).filter(Boolean);
  for (const file of targets) {
    fs.mkdirSync(path.dirname(path.join(workdir, file)), { recursive: true });
    fs.appendFileSync(path.join(workdir, file), `// improved by ${id}\n`);
  }
  return done(targets, `Applied ${id}`);
};

const BROKEN_MATH = "exports.add = () => 0;\n";
const GOOD_MATH = "exports.add = (a, b) => a + b;\n// repaired\n";

describe("Orchestrator", () => {
  let repo: string;
  let globalConfig: WetGlobalConfig;
  const tasksPath = () => path.join(repo, ".wet", "tasks.json");
  const backlogNow = (): Backlog => loadBacklog(tasksPath())!;
  const orchestrator = (adapter: ReturnType<typeof makeAdapter>, cfg: WetGlobalConfig = globalConfig) =>
    new Orchestrator(loadConfig(repo), adapter, cfg);
  const auditCommits = async (branch: string) => (await git(repo, "log", "--format=%s", `main..${branch}`)).split("\n").filter(Boolean);

  beforeEach(async () => {
    repo = await initRepo("wet-orch-");
    globalConfig = GlobalConfigSchema.parse({ provider: "custom" });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    removeDir(repo);
  });

  it("verifies the setup in a dry run without creating anything or calling the provider", async () => {
    const adapter = makeAdapter();
    const res = await orchestrator(adapter).runWave({ dryRun: true });
    expect(res).toMatchObject({ outcome: "COMPLETED", stopReason: "Dry-run verified", auditPassesThisWave: 0 });
    expect(adapter.calls.audit).toHaveLength(0);
    expect(await git(repo, "branch", "--list", "ai-weekend-audit-*")).toBe("");
    expect(fs.existsSync(path.join(repo, ".wet"))).toBe(false);
  });

  it("audits through every lens, fixes what it finds and leaves the user's checkout alone", async () => {
    // The developer has unfinished work lying around
    fs.writeFileSync(path.join(repo, "src", "app.js"), "exports.version = 2; // work in progress\n");
    fs.writeFileSync(path.join(repo, "notes.txt"), "my notes\n");
    const headBefore = await git(repo, "rev-parse", "HEAD");

    const audits = [
      {
        tasks: [rawTask("Guard add() against non-numbers", ["src/math.js"]), rawTask("Document the noop helper", ["src/util.js"], { id: "T-002", category: "docs" })],
        suggestions: [{ title: "Rethink the public API", area: "ui_ux", impact: "high", rationale: "Confusing names", proposal: "Rename things" }]
      },
      { tasks: [rawTask("Add a test for add()", ["test.js"], { category: "test_coverage" })], suggestions: [] },
      { tasks: [], suggestions: [] },
      { tasks: [], suggestions: [] }
    ];
    const adapter = makeAdapter({
      runAudit: async () => auditResult(audits.shift() ?? { tasks: [], suggestions: [] }),
      runTask: editTargets
    });

    const res = await orchestrator(adapter).runWave({});

    expect(res.outcome).toBe("COMPLETED");
    expect(res.stopReason).toBe("The last two audit passes found nothing left to improve");
    expect(res).toMatchObject({ tasksCompleted: 3, tasksFailed: 0, tasksCompletedThisWave: 3, auditPassesThisWave: 4 });

    // One lens per pass, each told what the previous ones found
    const lensOf = (prompt: string) => (prompt.match(/## This pass: ([^\n(]+)/) ?? [])[1]?.trim();
    expect(adapter.calls.audit.map((c) => lensOf(c.prompt))).toEqual([
      "Correctness & Security",
      "Tests & Maintainability",
      "Product Logic, UX & Performance",
      "Correctness & Security"
    ]);
    expect(adapter.calls.audit[0]!.prompt).toContain("(none: this is the first audit of this project)");
    expect(adapter.calls.audit[1]!.prompt).toContain("Guard add() against non-numbers");
    expect(adapter.calls.audit[1]!.prompt).toContain("Rethink the public API");
    // Audits read a throwaway checkout, with their own time limit
    expect(adapter.calls.audit[0]!.workdir).toBe(path.join(repo, ".wet", "audit-worktree"));
    expect(adapter.calls.audit[0]!.options).toMatchObject({ timeoutSec: 2700, model: "test-top", phase: "audit" });
    expect(adapter.calls.task[0]!.options).toMatchObject({ timeoutSec: 1800, model: "test-top", taskId: "T-001" });
    // Later passes look at the improved code, not at the original
    expect(adapter.calls.task[0]!.workdir).toBe(path.join(repo, ".wet", "worktrees", "T-001"));

    const backlog = backlogNow();
    const branch = backlog.audit_branch;
    expect(branch).toMatch(/^ai-weekend-audit-\d{8}$/);
    expect(backlog.base_branch).toBe("main");
    expect(backlog.audit_passes).toBe(4);
    expect(backlog.tasks.map((t) => [t.id, t.status, t.pass, t.lens])).toEqual([
      ["T-001", "completed", 1, "correctness"],
      ["T-002", "completed", 1, "correctness"],
      ["T-003", "completed", 2, "reliability"]
    ]);
    expect(backlog.suggestions.map((s) => [s.id, s.title, s.impact])).toEqual([["S-001", "Rethink the public API", "high"]]);
    expect(backlog.gates_baseline).toMatchObject([{ name: "test", cmd: "npm test", passed: true }]);

    // One commit per task on the audit branch, in order
    expect(await auditCommits(branch)).toEqual([
      "audit(test_coverage): Add a test for add() [T-003]",
      "audit(docs): Document the noop helper [T-002]",
      "audit(bug): Guard add() against non-numbers [T-001]"
    ]);
    for (const task of backlog.tasks) {
      expect(task.commit_sha).toMatch(/^[0-9a-f]{40}$/);
      expect(await git(repo, "merge-base", "--is-ancestor", task.commit_sha!, branch).then(() => true)).toBe(true);
    }
    expect(await git(repo, "show", `${branch}:src/math.js`)).toContain("// improved by T-001");
    expect(backlog.tasks[0]!.digest).toMatchObject({ files_changed: ["src/math.js"], summary: "Applied T-001" });

    // The user's branch, commits and uncommitted work are exactly as they were
    expect(await git(repo, "rev-parse", "HEAD")).toBe(headBefore);
    expect(await git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(fs.readFileSync(path.join(repo, "src", "app.js"), "utf-8")).toBe("exports.version = 2; // work in progress\n");
    expect(fs.readFileSync(path.join(repo, "notes.txt"), "utf-8")).toBe("my notes\n");
    expect(fs.readFileSync(path.join(repo, "src", "math.js"), "utf-8")).toBe("exports.add = (a, b) => a + b;\n");

    // No leftovers: worktrees, helper branches, the hidden integration checkout
    expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);
    expect(await git(repo, "branch", "--list", "wet-task-*")).toBe("");
    expect(fs.existsSync(path.join(repo, ".wet", "audit-head"))).toBe(false);
    expect(fs.existsSync(path.join(repo, ".wet", "audit-worktree"))).toBe(false);

    // The report and the plan are there for Monday morning
    expect(res.reportPath).toBe(path.join(repo, ".wet", `REPORT-${branch}.md`));
    const report = fs.readFileSync(res.reportPath!, "utf-8");
    expect(report).toContain("Rethink the public API");
    expect(report).toContain("T-003");
    expect(fs.readFileSync(path.join(repo, ".wet", "fix_plan.md"), "utf-8")).toContain("## Audit pass 2: Tests & Maintainability");
    expect(fs.existsSync(path.join(repo, ".wet", "logs"))).toBe(false); // the stub adapter writes no transcripts
  });

  it("stops after the configured number of audit passes", async () => {
    const adapter = makeAdapter({
      runAudit: async (prompt) => auditResult({ tasks: [rawTask(`Improve ${prompt.length}`, ["src/util.js"])] }),
      runTask: editTargets
    });
    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 2 });
    expect(res).toMatchObject({ outcome: "COMPLETED", stopReason: "All 2 audit passes of this cycle are done", auditPassesThisWave: 2, tasksCompleted: 2 });

    // Nothing is left to do for this cycle: another wave neither audits nor works
    const again = await orchestrator(adapter).runWave({ maxAuditPasses: 2 });
    expect(again).toMatchObject({ outcome: "COMPLETED", auditPassesThisWave: 0, tasksCompletedThisWave: 0, tasksCompleted: 2 });
    expect(adapter.calls.audit).toHaveLength(2);
  });

  it("repairs a change that breaks a quality gate", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/math.js"])]));
    const adapter = makeAdapter({
      runTask: async (_p, workdir) => {
        fs.writeFileSync(path.join(workdir, "src", "math.js"), BROKEN_MATH);
        return done(["src/math.js"], "Changed add()");
      },
      runRepair: async (prompt, workdir) => {
        expect(prompt).toContain("add is broken");
        expect(prompt).toContain("exports.add = () => 0;");
        fs.writeFileSync(path.join(workdir, "src", "math.js"), GOOD_MATH);
        return { exitCode: 0, status: "DONE", digest: null, output: DONE, metrics: { durationMs: 5 } };
      }
    });

    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(res).toMatchObject({ outcome: "COMPLETED", tasksCompleted: 1, tasksFailed: 0 });
    expect(adapter.calls.repair).toHaveLength(1);
    const task = backlogNow().tasks[0]!;
    expect(task).toMatchObject({ status: "completed", retries: 1, failure_reason: null });
    expect(await git(repo, "show", "ai-weekend-audit-test:src/math.js")).toBe(GOOD_MATH.trim());
  });

  it("rejects a change to a protected path and tells the agents which paths they are", async () => {
    fs.writeFileSync(path.join(repo, "wet.config.yaml"), "project:\n  protected_paths: [src/math.js, docs/]\n");
    saveBacklog(
      tasksPath(),
      makeBacklog([makeTask("T-001", ["src/app.js"]), makeTask("T-002", ["src/util.js"]), makeTask("T-003", ["src/math.js"])])
    );
    const adapter = makeAdapter({
      runTask: async (prompt, workdir) => {
        if (prompt.includes("T-001")) fs.appendFileSync(path.join(workdir, "src", "math.js"), "// while I was there\n");
        return editTargets(prompt, workdir);
      }
    });

    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(res).toMatchObject({ tasksCompleted: 1, tasksFailed: 1 });
    expect(adapter.calls.task[0]!.prompt).toContain("`src/math.js`, `docs`");
    const [t1, t2, t3] = backlogNow().tasks;
    // A task that could only be rejected is not even started
    expect(t3!.status).toBe("pending");
    expect(adapter.calls.task).toHaveLength(2);
    expect(t1).toMatchObject({ status: "failed", commit_sha: null });
    expect(t1!.failure_reason).toBe("Changed protected path(s), which only a human may edit: src/math.js");
    expect(t2!.status).toBe("completed");
    expect(await auditCommits("ai-weekend-audit-test")).toEqual(["audit(bug): Task T-002 implementation [T-002]"]);
  });

  it("works only on what the developer chose, and says so to the agents", async () => {
    fs.writeFileSync(
      path.join(repo, "wet.config.yaml"),
      "work:\n  focus: [security]\n  paths: [src]\n  instructions: Keep every message in Italian\n"
    );
    // Found earlier, when everything was asked for
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/app.js"], [], { category: "docs", lens: "reliability" })], { audit_passes: 6 }));
    const audits = [
      { tasks: [rawTask("Escape the name", ["src/util.js"], { category: "security" }), rawTask("Pin the test runner", ["package.json"], { category: "security" })] },
      { tasks: [] },
      { tasks: [] }
    ];
    const adapter = makeAdapter({
      runAudit: async () => auditResult(audits.shift() ?? { tasks: [] }),
      runTask: async (prompt, workdir) => {
        fs.appendFileSync(path.join(workdir, "test.js"), "// a test elsewhere\n");
        return editTargets(prompt, workdir);
      }
    });
    const res = await orchestrator(adapter).runWave({});

    // The six passes of the earlier choice do not use up this one
    expect(res).toMatchObject({ outcome: "COMPLETED", stopReason: "The last two audit passes found nothing left to improve", auditPassesThisWave: 3 });
    const [first, second] = adapter.calls.audit.map((c) => c.prompt);
    expect(first).toContain("## This pass: Security (audit pass 7)");
    expect(first).toContain("Work only on: **Security**");
    expect(first).toContain("> Keep every message in Italian");
    expect(first).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(second).toContain("Start from the code that handles data from outside");
    expect(adapter.calls.task).toHaveLength(1);
    expect(adapter.calls.task[0]!.prompt).toContain("Change files only inside: `src`");
    expect(adapter.calls.task[0]!.prompt).toContain("> Keep every message in Italian");

    const backlog = backlogNow();
    expect(backlog.audit_lenses.slice(-3)).toEqual(["security", "security", "security"]);
    expect(backlog.tasks.map((t) => [t.title, t.status])).toEqual([
      ["Task T-001 implementation", "pending"],
      ["Escape the name", "failed"]
    ]);
    expect(backlog.tasks[1]!.failure_reason).toBe("Changed file(s) outside the folders wet may work in (src): test.js");
    expect(backlog.suggestions.map((s) => s.title)).toEqual(["Pin the test runner"]);
    const report = fs.readFileSync(res.reportPath!, "utf-8");
    expect(report).toContain("- **Asked To Work On:** Security · fixes what is surely right, suggests the rest · only in src · with your notes");
    expect(report).toContain("(waits: not part of what wet was asked to do)");
  });

  it("changes nothing when only a report was asked for", async () => {
    fs.writeFileSync(path.join(repo, "wet.config.yaml"), "work:\n  autonomy: report\n");
    const adapter = makeAdapter({
      runAudit: async (prompt) =>
        prompt.includes("audit pass 1)") ? auditResult({ tasks: [rawTask("Guard add()", ["src/math.js"], { severity: "critical" })] }) : auditResult({})
    });
    const res = await orchestrator(adapter).runWave({});
    expect(res).toMatchObject({ outcome: "COMPLETED", tasksCompleted: 0, tasksFailed: 0 });
    expect(adapter.calls.audit[0]!.prompt).toContain('Return `"tasks": []`');
    expect(adapter.calls.task).toHaveLength(0);
    expect(backlogNow().tasks).toEqual([]);
    expect(backlogNow().suggestions).toMatchObject([{ title: "Guard add()", impact: "high" }]);
    expect(await auditCommits(backlogNow().audit_branch)).toEqual([]);
    const report = fs.readFileSync(res.reportPath!, "utf-8");
    expect(report).toContain("wet was asked to report and to change nothing");
    expect(report).toContain("Nothing was changed, so there was nothing to verify.");
  });

  it("lets visible improvements become tasks only when asked to", async () => {
    const prompts: string[] = [];
    for (const autonomy of ["safe", "bold"]) {
      fs.writeFileSync(path.join(repo, "wet.config.yaml"), `work:\n  focus: design\n  autonomy: ${autonomy}\n`);
      const adapter = makeAdapter();
      await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
      prompts.push(adapter.calls.audit[0]!.prompt);
      archiveBacklog(repo);
    }
    expect(prompts[0]).toContain("It does not change public APIs, behaviour users rely on, visual design");
    expect(prompts[1]).toContain("improve what people see and how the product behaves");
    expect(prompts[1]).toContain("It adds no dependency");
    for (const prompt of prompts) expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  it("rejects a protected path touched by a repair session as well", async () => {
    fs.writeFileSync(path.join(repo, "wet.config.yaml"), "project:\n  protected_paths: [src/util.js]\n");
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/math.js"])]));
    const adapter = makeAdapter({
      runTask: async (_p, workdir) => {
        fs.writeFileSync(path.join(workdir, "src", "math.js"), BROKEN_MATH);
        return done(["src/math.js"]);
      },
      runRepair: async (_p, workdir) => {
        fs.writeFileSync(path.join(workdir, "src", "math.js"), GOOD_MATH);
        fs.appendFileSync(path.join(workdir, "src", "util.js"), "// tidied while repairing\n");
        return { exitCode: 0, status: "DONE", digest: null, output: DONE, metrics: { durationMs: 5 } };
      }
    });

    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(res).toMatchObject({ tasksCompleted: 0, tasksFailed: 1 });
    expect(backlogNow().tasks[0]).toMatchObject({ status: "failed", commit_sha: null });
    expect(backlogNow().tasks[0]!.failure_reason).toContain("src/util.js");
    expect(await auditCommits("ai-weekend-audit-test")).toEqual([]);
  });

  it("gives up on a change it cannot repair and keeps it off the audit branch", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/math.js"]), makeTask("T-002", ["src/util.js"], ["T-001"]), makeTask("T-003", ["src/app.js"])]));
    const adapter = makeAdapter({
      runTask: async (prompt, workdir) => {
        if (prompt.includes("**ID:** T-001")) {
          fs.writeFileSync(path.join(workdir, "src", "math.js"), BROKEN_MATH);
          return done(["src/math.js"]);
        }
        return editTargets(prompt, workdir);
      }
    });
    const cfg = GlobalConfigSchema.parse({ provider: "custom", execution: { max_retries_per_task: 2 } });

    const res = await orchestrator(adapter, cfg).runWave({ maxAuditPasses: 1 });
    expect(res).toMatchObject({ outcome: "COMPLETED", tasksCompleted: 1, tasksFailed: 1 });
    expect(adapter.calls.repair).toHaveLength(2);

    const [t1, t2, t3] = backlogNow().tasks;
    expect(t1).toMatchObject({ status: "failed", retries: 2, commit_sha: null });
    expect(t1!.failure_reason).toContain("Quality gate 'test' failed after 2 repair attempt(s)");
    expect(t1!.failure_reason).toContain("add is broken");
    // What depended on it is not attempted; unrelated work goes on
    expect(t2).toMatchObject({ status: "skipped", failure_reason: "Dependency T-001 failed" });
    expect(t3!.status).toBe("completed");
    expect(await auditCommits("ai-weekend-audit-test")).toEqual(["audit(bug): Task T-003 implementation [T-003]"]);
    expect(await git(repo, "show", "ai-weekend-audit-test:src/math.js")).toBe("exports.add = (a, b) => a + b;");
  });

  it("does not enforce a gate that already fails before any change, and says so in the report", async () => {
    fs.writeFileSync(path.join(repo, "test.js"), 'console.error("legacy failure"); process.exit(1);\n');
    await git(repo, "commit", "-am", "break the test suite");
    const adapter = makeAdapter({ runAudit: async () => auditResult({ tasks: [rawTask("Tidy util", ["src/util.js"])] }), runTask: editTargets });

    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(res).toMatchObject({ outcome: "COMPLETED", tasksCompleted: 1 });
    expect(adapter.calls.repair).toHaveLength(0);
    const baseline = backlogNow().gates_baseline;
    expect(baseline).toHaveLength(1);
    expect(baseline[0]).toMatchObject({ name: "test", passed: false });
    expect(baseline[0]!.note).toContain("already failing on the unmodified code");
    expect(adapter.calls.task[0]!.prompt).toContain("none configured");
    const report = fs.readFileSync(res.reportPath!, "utf-8");
    expect(report).toContain("NOT enforced");
    expect(report).toContain("legacy failure");
  });

  it("skips what the agent declares blocked or leaves untouched, without counting it as a malfunction", async () => {
    saveBacklog(
      tasksPath(),
      makeBacklog([
        makeTask("T-001", ["src/math.js"]),
        makeTask("T-002", ["src/util.js"], ["T-001"]),
        makeTask("T-003", ["src/app.js"]),
        makeTask("T-004", ["test.js"]),
        makeTask("T-005", ["src/app.js"])
      ])
    );
    const adapter = makeAdapter({
      runTask: async (prompt, workdir) => {
        if (prompt.includes("**ID:** T-001")) {
          return { exitCode: 0, status: "BLOCKED", digest: null, output: "", blockedReason: "False positive: add() is correct" };
        }
        if (prompt.includes("**ID:** T-003") || prompt.includes("**ID:** T-004")) return done([], "Nothing to change");
        return editTargets(prompt, workdir);
      }
    });

    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    // Three no-ops in a row would have tripped the circuit breaker if they counted as failures
    expect(res).toMatchObject({ outcome: "COMPLETED", tasksCompleted: 1, tasksFailed: 0 });
    const byId = Object.fromEntries(backlogNow().tasks.map((t) => [t.id, t]));
    expect(byId["T-001"]).toMatchObject({ status: "skipped", failure_reason: "False positive: add() is correct" });
    expect(byId["T-002"]).toMatchObject({ status: "skipped", failure_reason: "Dependency T-001 failed" });
    expect(byId["T-003"]!.status).toBe("skipped");
    expect(byId["T-003"]!.failure_reason).toContain("without changing any file");
    expect(byId["T-005"]!.status).toBe("completed");
    expect(adapter.calls.task.map((c) => c.options?.taskId)).toEqual(["T-001", "T-003", "T-004", "T-005"]);
  });

  it("accepts work from an agent that forgot the completion marker, and records what really changed", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"]), makeTask("T-002", ["src/app.js"])]));
    const adapter = makeAdapter({
      runTask: async (prompt, workdir) => {
        if (prompt.includes("**ID:** T-001")) {
          fs.appendFileSync(path.join(workdir, "src", "util.js"), "// changed\n");
          fs.writeFileSync(path.join(workdir, "src", "extra file.js"), "exports.x = 1;\n");
          return { exitCode: 0, status: "FAILED", digest: null, output: "All done!", error: "finished without marker" };
        }
        // Claims to be finished but did nothing and printed no marker
        return { exitCode: 0, status: "FAILED", digest: null, output: "I think it is fine.", error: "Tool finished without the marker" };
      }
    });

    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(res).toMatchObject({ tasksCompleted: 1, tasksFailed: 1 });
    const [t1, t2] = backlogNow().tasks;
    expect(t1!.status).toBe("completed");
    expect(t1!.digest?.files_changed.sort()).toEqual(["src/extra file.js", "src/util.js"]);
    expect(t2).toMatchObject({ status: "failed", failure_reason: "Tool finished without the marker" });
    expect(await git(repo, "show", "--stat", "--format=", "ai-weekend-audit-test")).toContain("src/extra file.js");
  });

  it("pauses on a rate limit, keeps the task queued and resumes in a later wave", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"]), makeTask("T-002", ["src/app.js"]), makeTask("T-003", ["src/math.js"])]));
    let limited = true;
    const adapter = makeAdapter({
      runTask: async (prompt, workdir) => {
        if (limited && prompt.includes("**ID:** T-002")) {
          return { exitCode: 429, status: "RATE_LIMITED", digest: null, output: "", rateLimitType: "5h", rateLimitReset: "2026-12-07T18:00:00.000Z" };
        }
        return editTargets(prompt, workdir);
      }
    });

    const first = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(first).toMatchObject({
      outcome: "RATE_LIMITED_5H",
      rateLimitReset: "2026-12-07T18:00:00.000Z",
      tasksCompleted: 1,
      tasksCompletedThisWave: 1,
      tasksFailed: 0
    });
    expect(first.stopReason).toContain("Rate limit encountered (5h)");
    expect(backlogNow().tasks.map((t) => t.status)).toEqual(["completed", "pending", "pending"]);
    expect(adapter.calls.task).toHaveLength(2);
    // The report exists after every wave, and says what is still queued
    expect(fs.readFileSync(first.reportPath!, "utf-8")).toContain("T-002");
    expect(fs.existsSync(path.join(repo, ".wet", "worktrees", "T-002"))).toBe(false);

    limited = false;
    const second = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(second).toMatchObject({ outcome: "COMPLETED", tasksCompleted: 3, tasksCompletedThisWave: 2, auditPassesThisWave: 0 });
    expect(second.reportPath).toBe(first.reportPath);
    expect(await auditCommits("ai-weekend-audit-test")).toHaveLength(3);
    expect(adapter.calls.audit).toHaveLength(0);
  });

  it("remembers across cycles what was suggested, decided and left to do", async () => {
    const idea = (title: string, files: string[], proposal = "") => ({ title, files, impact: "high", rationale: "Why it matters", proposal });
    const wetDir = path.join(repo, ".wet");
    const first = makeAdapter({
      runAudit: async () =>
        auditResult({
          tasks: [rawTask("Guard add() against strings", ["src/math.js"]), rawTask("Document the noop helper", ["src/util.js"])],
          suggestions: [
            idea("Rethink the names of the public API", ["src/app.js"]),
            idea("Replace the whole module system with ES modules", ["src/math.js"]),
            idea("Ask for confirmation before the version is printed", ["src/app.js"])
          ]
        }),
      // The quota ends before the second task
      runTask: async (prompt, workdir) =>
        prompt.includes("**ID:** T-002")
          ? { exitCode: 429, status: "RATE_LIMITED", digest: null, output: "", rateLimitType: "weekly" }
          : editTargets(prompt, workdir)
    });
    expect((await orchestrator(first).runWave({})).outcome).toBe("RATE_LIMITED_WEEKLY");
    archiveBacklog(repo);
    updateMemory(wetDir, (m) => setSuggestionStatus(m, ["S-002"], "rejected"));

    const second = makeAdapter({
      runAudit: async () =>
        auditResult({
          tasks: [rawTask("Replace the module system with ES modules", ["src/math.js"]), rawTask("Export the version as a string", ["src/app.js"])],
          suggestions: [
            idea("Rethink names of the public API functions", ["src/app.js"], "Start from add()"),
            idea("Show a usage example in the readme", ["README.md"])
          ],
          resolved: ["S-003", "S-777"]
        }),
      runTask: editTargets
    });
    const res = await orchestrator(second).runWave({ maxAuditPasses: 1 });
    // The task left behind runs first, without paying for another audit
    expect(second.calls.task.map((c) => c.options?.taskId)).toEqual(["T-002", "T-003"]);
    expect(res).toMatchObject({ outcome: "COMPLETED", tasksCompleted: 2 });
    const prompt = second.calls.audit[0]!.prompt;
    expect(prompt).toMatch(/Rejected by the developer[^\n]*\n- S-002 Replace the whole module system/);
    expect(prompt).toContain("- S-001 Rethink the names of the public API (src/app.js)");

    // Nothing is asked twice: neither the rejected idea as a task nor the open one in other words
    expect(backlogNow().tasks.map((t) => [t.id, t.title])).toEqual([
      ["T-002", "Document the noop helper"],
      ["T-003", "Export the version as a string"]
    ]);
    expect(backlogNow().suggestions.map((s) => [s.id, s.title])).toEqual([["S-004", "Show a usage example in the readme"]]);
    const memory = loadMemory(wetDir);
    expect(memory.suggestions.map((s) => `${s.id} ${s.status}`)).toEqual(["S-001 open", "S-002 rejected", "S-003 done", "S-004 open"]);
    expect(memory.suggestions[0]!.also_reported).toEqual([{ title: "Rethink names of the public API functions", proposal: "Start from add()" }]);

    const report = fs.readFileSync(res.reportPath!, "utf-8");
    expect(report).toContain("**Suggestions For Your Review:** 1 (plus 1 still open from earlier cycles)");
    expect(report).toContain("| `S-001` | high | other | Rethink the names of the public API |");
    expect(report).not.toContain("ES modules");
  });

  it("goes on when the memory cannot be written", async () => {
    fs.mkdirSync(path.join(repo, ".wet", "memory.json"), { recursive: true });
    const adapter = makeAdapter({
      runAudit: async () => auditResult({ tasks: [rawTask("Tidy util", ["src/util.js"])] }),
      runTask: editTargets
    });
    const realRename = fs.renameSync.bind(fs);
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to).includes("memory")) throw new Error("read-only");
      realRename(from, to);
    });
    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    rename.mockRestore();
    expect(res).toMatchObject({ outcome: "COMPLETED", tasksCompleted: 1 });
  });

  it("ends the cycle on a weekly limit, during an audit as well", async () => {
    const adapter = makeAdapter({
      runAudit: async () => ({ exitCode: 429, status: "RATE_LIMITED", digest: null, output: "", rateLimitType: "weekly", rateLimitReset: "2026-12-13T17:00:00.000Z" })
    });
    const res = await orchestrator(adapter).runWave({});
    expect(res).toMatchObject({ outcome: "RATE_LIMITED_WEEKLY", rateLimitReset: "2026-12-13T17:00:00.000Z", auditPassesThisWave: 1, tasksCompleted: 0 });
    // The failed pass is not counted: the same lens is used again next time
    expect(backlogNow().audit_passes).toBe(0);
  });

  it("asks the quota probe when a run fails for no stated reason", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"]), makeTask("T-002", ["src/app.js"])]));
    const adapter = makeAdapter({
      runTask: async () => ({ exitCode: 1, status: "FAILED", digest: null, output: "", error: "Unexpected server response" }),
      probeUsage: async () =>
        usageOf([
          bucket({ id: "rolling_5h", role: "sub_window", usedPct: 100, resetAt: "2026-12-07T18:00:00.000Z" }),
          bucket({ id: "weekly_all", usedPct: 60, resetAt: "2026-12-13T17:00:00.000Z" })
        ])
    });
    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(res).toMatchObject({ outcome: "RATE_LIMITED_5H", rateLimitReset: "2026-12-07T18:00:00.000Z", tasksFailed: 0 });
    expect(backlogNow().tasks.map((t) => [t.status, t.failure_reason])).toEqual([
      ["pending", null],
      ["pending", null]
    ]);
    expect(adapter.calls.task).toHaveLength(1);
  });

  it("does not end the cycle because a quota it is not using is spent", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"])]));
    const adapter = makeAdapter({
      runTask: async () => ({ exitCode: 1, status: "FAILED", digest: null, output: "", error: "agent crashed" }),
      probeUsage: async () => usageOf(agyBuckets({ gemini: 40, claude: 100 }))
    });
    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1, selectedModel: "gemini" });
    expect(res).toMatchObject({ outcome: "COMPLETED", tasksFailed: 1 });
    expect(backlogNow().tasks[0]).toMatchObject({ status: "failed", failure_reason: "agent crashed" });
  });

  it("opens the circuit breaker when the worktrees cannot be created", async () => {
    saveBacklog(tasksPath(), makeBacklog(["T-001", "T-002", "T-003", "T-004", "T-005"].map((id) => makeTask(id, [`src/${id}.js`])), { audit_passes: 9 }));
    const real = GitManager.prototype.createWorktree;
    vi.spyOn(GitManager.prototype, "createWorktree").mockImplementation(function (this: GitManager, id: string) {
      return id.startsWith("T-") ? Promise.reject(new Error("No space left on device")) : real.call(this, id);
    });
    const res = await orchestrator(makeAdapter()).runWave({});
    expect(res).toMatchObject({ outcome: "CIRCUIT_BREAKER", tasksFailed: 3 });
    expect(backlogNow().tasks.map((t) => t.status)).toEqual(["failed", "failed", "failed", "pending", "pending"]);
    expect(backlogNow().tasks[0]!.failure_reason).toContain("No space left on device");
  });

  it("verifies and commits the work of an agent that committed by itself", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"])], { audit_passes: 9 }));
    const adapter = makeAdapter({
      runTask: async (prompt, workdir) => {
        const result = await editTargets(prompt, workdir);
        await git(workdir, "commit", "-qam", "agent: my own commit");
        fs.appendFileSync(path.join(workdir, "src", "util.js"), "// and a later change\n");
        return result;
      }
    });
    const res = await orchestrator(adapter).runWave({});
    expect(res).toMatchObject({ tasksCompleted: 1, tasksFailed: 0 });
    expect(await auditCommits("ai-weekend-audit-test")).toEqual(["audit(bug): Task T-001 implementation [T-001]"]);
    const file = await git(repo, "show", "ai-weekend-audit-test:src/util.js");
    expect(file).toContain("// improved by T-001");
    expect(file).toContain("// and a later change");
  });

  it("goes on from the user's code, whether or not the audit branch was merged", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"]), makeTask("T-002", ["src/app.js"])], { audit_passes: 9 }));
    const adapter = makeAdapter({ runTask: editTargets });
    let runs = 0;
    const once = async () => (runs++ === 0 ? { allowed: true } : { allowed: false, reason: "enough", outcome: "STOPPED" as const });
    await orchestrator(adapter).runWave({ onBeforeTaskCheck: once });
    expect(await auditCommits("ai-weekend-audit-test")).toHaveLength(1);

    // The user merges what is there and goes on working
    await git(repo, "merge", "-q", "--no-edit", "ai-weekend-audit-test");
    fs.writeFileSync(path.join(repo, "src", "new.js"), "exports.fresh = true;\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "my new module");
    await orchestrator(adapter).runWave({});
    expect(await git(repo, "show", "ai-weekend-audit-test:src/new.js")).toBe("exports.fresh = true;");
    expect(await auditCommits("ai-weekend-audit-test")).toEqual(["audit(bug): Task T-002 implementation [T-002]"]);

    // Not merged this time: the branch keeps its own commits next to theirs
    fs.writeFileSync(path.join(repo, "src", "other.js"), "exports.other = true;\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "another module");
    await orchestrator(adapter).runWave({});
    expect(await auditCommits("ai-weekend-audit-test")).toEqual(["Merge main into ai-weekend-audit-test", "audit(bug): Task T-002 implementation [T-002]"]);
    expect(await git(repo, "show", "ai-weekend-audit-test:src/other.js")).toBe("exports.other = true;");
  });

  it("gives a second cycle of the same day its own branch and report", async () => {
    const adapter = () => makeAdapter({ runAudit: async () => auditResult({ tasks: [rawTask("Tidy util", ["src/util.js"])] }), runTask: editTargets });
    const first = await orchestrator(adapter()).runWave({ maxAuditPasses: 1 });
    const branch = backlogNow().audit_branch;
    archiveBacklog(repo);
    const second = await orchestrator(adapter()).runWave({ maxAuditPasses: 1 });
    expect(backlogNow().audit_branch).toBe(`${branch}-2`);
    expect(second.reportPath).not.toBe(first.reportPath);
    expect(fs.existsSync(first.reportPath!)).toBe(true);
  });

  it("counts audits and repairs in the cost and in the budget", async () => {
    const cost = (usd: number) => ({ metrics: { durationMs: 10, estimatedCostUsd: usd } });
    const adapter = makeAdapter({
      runAudit: async () => ({ ...auditResult({ tasks: [rawTask("Rework add()", ["src/math.js"])] }), ...cost(1) }),
      runTask: async (_prompt, workdir) => {
        fs.writeFileSync(path.join(workdir, "src", "math.js"), BROKEN_MATH);
        return { ...done(["src/math.js"]), ...cost(0.5) };
      },
      runRepair: async (_prompt, workdir) => {
        fs.writeFileSync(path.join(workdir, "src", "math.js"), GOOD_MATH);
        return { ...done(["src/math.js"]), ...cost(0.25) };
      }
    });
    const res = await orchestrator(adapter).runWave({ maxBudget: 1.7 });
    expect(backlogNow()).toMatchObject({ audit_cost_usd: 1, last_wave: { stop_reason: "Session budget reached ($1.75 of $1.70)" } });
    expect(backlogNow().tasks[0]!.metrics!.estimated_cost_usd).toBe(0.75);
    expect(res.outcome).toBe("BUDGET_REACHED");
    expect(fs.readFileSync(res.reportPath!, "utf-8")).toContain("$1.75 USD");
  });

  it("stops after repeated failures instead of burning quota on a broken setup", async () => {
    saveBacklog(tasksPath(), makeBacklog(["T-001", "T-002", "T-003", "T-004", "T-005"].map((id) => makeTask(id, [`src/${id}.js`]))));
    const adapter = makeAdapter({
      runTask: async () => ({ exitCode: 1, status: "FAILED", digest: null, output: "", error: "agent crashed" })
    });
    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(res.outcome).toBe("CIRCUIT_BREAKER");
    expect(res.stopReason).toContain("Circuit Breaker OPEN");
    expect(res).toMatchObject({ tasksFailed: 3, tasksCompleted: 0 });
    expect(backlogNow().tasks.map((t) => t.status)).toEqual(["failed", "failed", "failed", "pending", "pending"]);
    expect(adapter.calls.task).toHaveLength(3);
  });

  it("survives one unusable audit answer but stops after two in a row", async () => {
    const garbage: ExecutionResult = { exitCode: 0, status: "DONE", digest: null, output: "Looks fine to me." };
    const answers: ExecutionResult[] = [garbage, auditResult({ tasks: [rawTask("Tidy util", ["src/util.js"])] }), garbage, garbage];
    const adapter = makeAdapter({ runAudit: async () => answers.shift()!, runTask: editTargets });

    const res = await orchestrator(adapter).runWave({});
    expect(res.outcome).toBe("CIRCUIT_BREAKER");
    expect(res.stopReason).toContain("produced no usable backlog");
    expect(res.stopReason).toContain("did not contain a JSON backlog");
    expect(res).toMatchObject({ tasksCompleted: 1, auditPassesThisWave: 4 });
    // The lens of the failed first pass was skipped, not retried forever
    expect(backlogNow().tasks[0]).toMatchObject({ pass: 2, lens: "reliability", status: "completed" });
  });

  it("obeys the wave guards before every audit and every task", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"]), makeTask("T-002", ["src/app.js"]), makeTask("T-003", ["src/math.js"])]));
    const adapter = makeAdapter({ runTask: editTargets });
    let checks = 0;
    const res = await orchestrator(adapter).runWave({
      maxAuditPasses: 1,
      onBeforeTaskCheck: async () => {
        checks++;
        return checks <= 2 ? { allowed: true } : { allowed: false, outcome: "TARGET_REACHED", reason: "Weekly target of 99% reached", resetAt: "2026-12-13T17:00:00.000Z" };
      }
    });
    expect(res).toMatchObject({ outcome: "TARGET_REACHED", stopReason: "Weekly target of 99% reached", tasksCompleted: 2, rateLimitReset: "2026-12-13T17:00:00.000Z" });
    expect(backlogNow().tasks.map((t) => t.status)).toEqual(["completed", "completed", "pending"]);

    // A guard that refuses from the start: not a single provider call
    const idle = makeAdapter();
    fs.rmSync(tasksPath());
    const refused = await orchestrator(idle).runWave({ onBeforeTaskCheck: async () => ({ allowed: false, reason: "YIELDED_TO_USER: the user is typing" }) });
    expect(refused.outcome).toBe("YIELDED_TO_USER");
    expect(idle.calls.audit).toHaveLength(0);
    // Reasons without an explicit outcome are mapped by their text
    for (const [reason, outcome] of [
      ["EARLY_RESET_DETECTED_ABORT (Sudden quota drop detected)", "EARLY_RESET_DETECTED"],
      ["HARD_STOP_PRE_RESET", "HARD_STOP_REACHED"],
      ["anything else", "STOPPED"]
    ] as const) {
      expect((await orchestrator(idle).runWave({ onBeforeTaskCheck: async () => ({ allowed: false, reason }) })).outcome).toBe(outcome);
    }
  });

  it("starts nothing that cannot finish before the hard stop, and requeues a task the hard stop cut short", async () => {
    const adapter = makeAdapter();
    const tooLate = await orchestrator(adapter).runWave({ hardStopAt: new Date(Date.now() + 60_000) });
    expect(tooLate.outcome).toBe("HARD_STOP_REACHED");
    expect(tooLate.stopReason).toContain("HARD_STOP_PRE_RESET");
    expect(adapter.calls.audit).toHaveLength(0);

    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"]), makeTask("T-002", ["src/app.js"])]));
    const hardStopAt = new Date(Date.now() + 30 * 60_000);
    const cut = makeAdapter({
      runTask: async (_p, _w, options) => {
        expect(options?.deadlineAt).toEqual(hardStopAt);
        // The provider was killed at the deadline
        vi.spyOn(Date, "now").mockReturnValue(hardStopAt.getTime());
        return { exitCode: 1, status: "FAILED", digest: null, output: "", error: "exceeded the time limit" };
      }
    });
    const res = await orchestrator(cut).runWave({ hardStopAt, maxAuditPasses: 1 });
    vi.restoreAllMocks();
    expect(res.outcome).toBe("HARD_STOP_REACHED");
    expect(res.tasksFailed).toBe(0);
    expect(backlogNow().tasks.map((t) => [t.status, t.failure_reason])).toEqual([
      ["pending", null],
      ["pending", null]
    ]);
    expect(cut.calls.task).toHaveLength(1);
  });

  it("stops when the session budget is spent", async () => {
    saveBacklog(tasksPath(), makeBacklog(["T-001", "T-002", "T-003"].map((id) => makeTask(id, [`src/${id}.js`]))));
    const adapter = makeAdapter({
      runTask: async (prompt, workdir) => ({ ...(await editTargets(prompt, workdir)), metrics: { durationMs: 10, estimatedCostUsd: 0.4 } })
    });
    const res = await orchestrator(adapter).runWave({ maxBudget: 0.7, maxAuditPasses: 1 });
    expect(res.outcome).toBe("BUDGET_REACHED");
    expect(res.stopReason).toContain("$0.80 of $0.70");
    expect(res.tasksCompleted).toBe(2);
    expect(backlogNow().tasks[0]!.metrics).toMatchObject({ provider: "custom", estimated_cost_usd: 0.4 });
    expect(fs.readFileSync(res.reportPath!, "utf-8")).toContain("$0.80");
  });

  it("runs independent tasks in parallel and never two tasks on the same file at once", async () => {
    saveBacklog(
      tasksPath(),
      makeBacklog([makeTask("T-001", ["src/util.js"]), makeTask("T-002", ["src/app.js"]), makeTask("T-003", ["src/util.js"]), makeTask("T-004", ["src/math.js"])])
    );
    const active = new Set<string>();
    let maxActive = 0;
    const overlaps: string[] = [];
    const adapter = makeAdapter({
      runTask: async (prompt, workdir, options) => {
        const id = options!.taskId!;
        const file = (prompt.match(/\*\*Target Files:\*\*\s*([^\n]+)/) ?? [])[1]!.trim();
        if (active.has(file)) overlaps.push(`${id}:${file}`);
        active.add(file);
        maxActive = Math.max(maxActive, active.size);
        await new Promise((resolve) => setTimeout(resolve, 150));
        const result = await editTargets(prompt, workdir);
        active.delete(file);
        return result;
      }
    });

    const res = await orchestrator(adapter).runWave({ workers: 3, maxAuditPasses: 1 });
    expect(res).toMatchObject({ outcome: "COMPLETED", tasksCompleted: 4, tasksFailed: 0 });
    expect(maxActive).toBeGreaterThan(1);
    expect(overlaps).toEqual([]);
    expect(await auditCommits("ai-weekend-audit-test")).toHaveLength(4);
    const util = await git(repo, "show", "ai-weekend-audit-test:src/util.js");
    expect(util).toContain("// improved by T-001");
    expect(util).toContain("// improved by T-003");
  });

  it("rejects a parallel change that conflicts with one already integrated", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"]), makeTask("T-002", ["src/app.js"])]));
    let started = 0;
    let releaseBoth: () => void = () => {};
    const bothStarted = new Promise<void>((resolve) => (releaseBoth = resolve));
    const adapter = makeAdapter({
      runTask: async (prompt, workdir, options) => {
        if (++started === 2) releaseBoth();
        await bothStarted;
        // Both agents also rewrite the same undeclared file, differently
        fs.writeFileSync(path.join(workdir, "src", "math.js"), `exports.add = (a, b) => a + b; // by ${options!.taskId}\n`);
        return editTargets(prompt, workdir);
      }
    });
    const res = await orchestrator(adapter).runWave({ workers: 2, maxAuditPasses: 1 });
    expect(res).toMatchObject({ tasksCompleted: 1, tasksFailed: 1 });
    const failed = backlogNow().tasks.find((t) => t.status === "failed")!;
    expect(failed.failure_reason).toBe("Failed integration merge/cherry-pick onto audit branch");
    expect(await auditCommits("ai-weekend-audit-test")).toHaveLength(1);
    expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);
  });

  it("passes the model chosen for this wave to every provider call", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/math.js"])], { audit_passes: 0 }));
    const adapter = makeAdapter({
      runTask: async (_p, workdir) => {
        fs.writeFileSync(path.join(workdir, "src", "math.js"), BROKEN_MATH);
        return done(["src/math.js"]);
      },
      runRepair: async (_p, workdir) => {
        fs.writeFileSync(path.join(workdir, "src", "math.js"), GOOD_MATH);
        return { exitCode: 0, status: "DONE", digest: null, output: DONE };
      }
    });
    await orchestrator(adapter).runWave({ selectedModel: "sonnet", maxAuditPasses: 1 });
    expect(adapter.calls.task[0]!.options?.model).toBe("sonnet");
    expect(adapter.calls.repair[0]!.options?.model).toBe("sonnet");
    expect(adapter.calls.audit[0]!.options?.model).toBe("sonnet");
  });

  it("continues from an earlier audit branch that was never merged", async () => {
    await git(repo, "branch", "ai-weekend-audit-20261101", "main");
    await git(repo, "worktree", "add", path.join(repo, ".tmp-old"), "ai-weekend-audit-20261101");
    fs.writeFileSync(path.join(repo, ".tmp-old", "src", "util.js"), "exports.noop = () => {};\n// fixed last cycle\n");
    await git(path.join(repo, ".tmp-old"), "commit", "-am", "audit(bug): earlier fix [T-001]");
    await git(repo, "worktree", "remove", "--force", path.join(repo, ".tmp-old"));
    // A branch that fell behind main is stale and must not be used
    await git(repo, "branch", "ai-weekend-audit-20261001", "main");

    const adapter = makeAdapter({
      runAudit: async (_p, workdir) => {
        // The audit reads the code as improved by the earlier cycle
        expect(fs.readFileSync(path.join(workdir, "src", "util.js"), "utf-8")).toContain("fixed last cycle");
        return auditResult({ tasks: [rawTask("Tidy app", ["src/app.js"])] });
      },
      runTask: editTargets
    });
    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(res.tasksCompleted).toBe(1);

    const backlog = backlogNow();
    expect(backlog.base_branch).toBe("ai-weekend-audit-20261101");
    expect(await auditCommits(backlog.audit_branch)).toEqual(["audit(bug): Tidy app [T-001]", "audit(bug): earlier fix [T-001]"]);
    expect(fs.readFileSync(res.reportPath!, "utf-8")).toContain("ai-weekend-audit-20261101");
  });

  it("waits while the user has the audit branch checked out", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"])]));
    await git(repo, "branch", "ai-weekend-audit-test", "main");
    await git(repo, "checkout", "-q", "ai-weekend-audit-test");
    const adapter = makeAdapter({ runTask: editTargets });

    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(res.outcome).toBe("YIELDED_TO_USER");
    expect(res.stopReason).toContain("ai-weekend-audit-test");
    expect(adapter.calls.task).toHaveLength(0);
    expect(backlogNow().tasks[0]!.status).toBe("pending");

    await git(repo, "checkout", "-q", "main");
    expect((await orchestrator(adapter).runWave({ maxAuditPasses: 1 })).tasksCompleted).toBe(1);
  });

  it("recovers from an interrupted wave, a damaged backlog and a dependency loop", async () => {
    const interrupted = makeBacklog([
      makeTask("T-001", ["src/util.js"], ["T-002"], { status: "in_progress" }),
      makeTask("T-002", ["src/app.js"], ["T-001"]),
      makeTask("T-003", ["src/math.js"], ["T-404"])
    ]);
    saveBacklog(tasksPath(), interrupted);
    const adapter = makeAdapter({ runTask: editTargets });
    const res = await orchestrator(adapter).runWave({ maxAuditPasses: 1 });
    expect(res).toMatchObject({ outcome: "COMPLETED", tasksCompleted: 2 });
    const tasks = backlogNow().tasks;
    expect(tasks.map((t) => t.status)).toEqual(["completed", "completed", "skipped"]);
    expect(tasks[2]!.failure_reason).toBe("Missing dependency T-404");

    fs.writeFileSync(tasksPath(), "{ truncated");
    const fresh = makeAdapter({ runAudit: async () => auditResult({ tasks: [] }) });
    const again = await orchestrator(fresh).runWave({ maxAuditPasses: 1 });
    expect(again.outcome).toBe("COMPLETED");
    expect(fresh.calls.audit).toHaveLength(1);
    expect(fs.readdirSync(path.join(repo, ".wet")).some((f) => /^tasks-invalid-.*\.json$/.test(f))).toBe(true);
    expect(backlogNow().audit_passes).toBe(1);
  });

  it("refuses to work on a repository without commits", async () => {
    const empty = fs.mkdtempSync(path.join(path.dirname(repo), "wet-empty-"));
    try {
      await git(empty, "init", "-q", "-b", "main");
      const adapter = makeAdapter();
      await expect(new Orchestrator(loadConfig(empty), adapter, globalConfig).runWave({})).rejects.toThrow("no commits yet");
    } finally {
      removeDir(empty);
    }
  });

  it("runs a single audit pass on request", async () => {
    const adapter = makeAdapter({
      runAudit: async () => auditResult({ tasks: [rawTask("Tidy util", ["src/util.js"]), rawTask("Huge refactor", [], { id: "T-002" })] })
    });
    const backlog = await orchestrator(adapter).runAudit(5);
    expect(backlog.tasks.map((t) => t.title)).toEqual(["Tidy util"]);
    expect(backlog.suggestions.map((s) => s.title)).toEqual(["Huge refactor"]);
    expect(adapter.calls.audit[0]!.prompt).toContain("5");
    // An audit alone creates no branch and changes nothing
    expect(await git(repo, "branch", "--list", "ai-weekend-audit-*")).toBe("");

    const failing = makeAdapter({ runAudit: async () => ({ exitCode: 1, status: "FAILED", digest: null, output: "", error: "boom" }) });
    await expect(orchestrator(failing).runAudit()).rejects.toThrow(/produced no usable backlog: boom/);
    const limited = makeAdapter({ runAudit: async () => ({ exitCode: 429, status: "RATE_LIMITED", digest: null, output: "", rateLimitReset: "soon" }) });
    await expect(orchestrator(limited).runAudit()).rejects.toThrow(/rate limited: soon/);
  });
});
