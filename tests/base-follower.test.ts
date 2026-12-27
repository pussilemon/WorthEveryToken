import fs from "node:fs";
import path from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Orchestrator } from "../src/core/orchestrator.js";
import { loadBacklog, loadConfig, saveBacklog } from "../src/config/loader.js";
import { GlobalConfigSchema, type Backlog, type WetConfig } from "../src/config/schema.js";
import type { ExecutionResult } from "../src/adapters/agent-adapter.js";
import { awayFrom } from "../src/core/work-scope.js";
import { GitManager } from "../src/git/git-manager.js";
import { formatBaseState } from "../src/ui/formatters.js";
import { DIGEST, DONE, auditResult, git, initRepo, makeAdapter, makeBacklog, makeTask, rawTask, removeDir } from "./helpers.js";

const BRANCH = "ai-weekend-audit-test";
const settled: ExecutionResult = { exitCode: 0, status: "DONE", digest: null, output: DONE };

const editTargets = async (prompt: string, workdir: string): Promise<ExecutionResult> => {
  const id = /\*\*ID:\*\*\s*(T-\d+)/.exec(prompt)![1]!;
  const files = /\*\*Target Files:\*\*\s*([^\n]+)/.exec(prompt)![1]!.split(", ");
  for (const file of files) fs.appendFileSync(path.join(workdir, file), `// improved by ${id}\n`);
  return { exitCode: 0, status: "DONE", digest: { files_changed: files, summary: id, tests_added: 0, risks: [] }, output: `${DIGEST(files, id)}\n${DONE}` };
};

describe("Following the base branch", () => {
  let repo: string;
  const tasksPath = () => path.join(repo, ".wet", "tasks.json");
  const backlogNow = (): Backlog => loadBacklog(tasksPath())!;
  const status = (): Record<string, string> => Object.fromEntries(backlogNow().tasks.map((t) => [t.id, t.status]));
  const show = (file: string, branch = BRANCH) => git(repo, "show", `${branch}:${file}`);
  const wave = (adapter: ReturnType<typeof makeAdapter>, change: (config: WetConfig) => void = () => {}, options = {}) => {
    const config = loadConfig(repo);
    change(config);
    return new Orchestrator(config, adapter, GlobalConfigSchema.parse({ provider: "custom" })).runWave({ maxAuditPasses: 1, ...options });
  };
  /** Somebody else commits to main */
  const commit = async (files: Record<string, string | null>, subject: string, dir = repo): Promise<string> => {
    for (const [file, content] of Object.entries(files)) {
      if (content === null) fs.rmSync(path.join(dir, file));
      else fs.writeFileSync(path.join(dir, file), content);
    }
    await git(dir, "add", "-A");
    await git(dir, "-c", "user.name=Pietro", "commit", "-qm", subject);
    return git(dir, "rev-parse", "HEAD");
  };
  /** One task done on src/util.js by an earlier wave, then `rest` still to do */
  const afterFirstWave = async (...rest: ReturnType<typeof makeTask>[]): Promise<void> => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"])]));
    await wave(makeAdapter({ runTask: editTargets }));
    const backlog = backlogNow();
    expect(backlog.tasks[0]!.status).toBe("completed");
    saveBacklog(tasksPath(), { ...backlog, tasks: [...backlog.tasks, ...rest] });
  };

  beforeEach(async () => {
    repo = await initRepo("wet-base-");
    fs.mkdirSync(path.join(repo, ".wet"), { recursive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    removeDir(repo);
  });

  it("merges what others committed between two waves and has the tasks on those files checked again", async () => {
    await afterFirstWave(makeTask("T-002", ["src/app.js"]), makeTask("T-003", ["src/math.js"]));
    const sha = await commit({ "src/app.js": "exports.version = 2;\n" }, "Bump the version");

    const adapter = makeAdapter({ runTask: editTargets });
    await wave(adapter);

    expect(await show("src/app.js")).toBe("exports.version = 2;\n// improved by T-002");
    expect(await show("src/util.js")).toContain("// improved by T-001");
    const [ours, theirs] = (await git(repo, "log", "--merges", "-1", "--format=%P", BRANCH)).split(" ");
    expect(theirs).toBe(sha);
    expect(await git(repo, "log", "-1", "--format=%s", ours!)).toContain("[T-001]");
    // Nothing to settle: no agent was needed, and main did not move
    expect(adapter.calls.repair).toHaveLength(0);
    expect(await git(repo, "rev-parse", "main")).toBe(sha);

    const prompt = (id: string) => adapter.calls.task.find((c) => c.prompt.includes(`**ID:** ${id}`))!.prompt;
    expect(prompt("T-002")).toContain("Pietro, on `main`: Bump the version. Files: src/app.js");
    expect(prompt("T-003")).not.toContain("Changed by other people");
    expect(backlogNow().base_syncs).toMatchObject([{ ref: "main", sha, commits: 1, authors: ["Pietro"], files: ["src/app.js"], resolved: [], tasks: ["T-002"] }]);
    expect(fs.readFileSync(path.join(repo, ".wet", `REPORT-${BRANCH}.md`), "utf-8")).toContain("- **Merged From `main`:** 1 commit(s) by Pietro");
  });

  it("notices a commit made while it works, finishes the running tasks and goes on from the new code", async () => {
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"]), makeTask("T-002", ["src/app.js"]), makeTask("T-003", ["src/app.js"])]));
    let started = 0;
    const seen: string[] = [];
    const adapter = makeAdapter({
      runTask: async (prompt, workdir) => {
        // Two tasks are running when it happens: neither is interrupted
        if (++started === 2) await commit({ "src/new.js": "exports.fresh = true;\n" }, "Add a module");
        while (started < 2) await new Promise((r) => setTimeout(r, 10));
        seen.push(`${/T-\d+/.exec(prompt)![0]}:${fs.existsSync(path.join(workdir, "src", "new.js"))}`);
        return editTargets(prompt, workdir);
      }
    });
    await wave(adapter, undefined, { workers: 2 });
    expect(seen.sort()).toEqual(["T-001:false", "T-002:false", "T-003:true"]);
    expect(Object.values(status())).toEqual(["completed", "completed", "completed"]);
    expect(await show("src/new.js")).toBe("exports.fresh = true;");
    expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);
  });

  it("fetches what was pushed to the remote, without moving the user's branch", async () => {
    const remote = `${repo}-remote`;
    const colleague = `${repo}-colleague`;
    try {
      await git(repo, "clone", "-q", "--bare", repo, remote);
      await git(repo, "remote", "add", "origin", remote);
      await git(repo, "push", "-qu", "origin", "main");
      await git(repo, "clone", "-q", remote, colleague);
      await git(colleague, "config", "user.email", "pietro@example.com");
      await afterFirstWave(makeTask("T-002", ["src/app.js"]));
      const before = await git(repo, "rev-parse", "main");
      const sha = await commit({ "src/math.js": "exports.add = (a, b) => b + a;\n" }, "Swap", colleague);
      await git(colleague, "push", "-q", "origin", "main");

      await wave(makeAdapter({ runTask: editTargets }));
      expect(await show("src/math.js")).toBe("exports.add = (a, b) => b + a;");
      expect(backlogNow().base_syncs).toMatchObject([{ ref: "origin/main", sha }]);
      expect(await git(repo, "rev-parse", "main")).toBe(before);
      expect(await git(repo, "status", "--porcelain")).toBe("");

      // Offline: it goes on from what it knows
      fs.renameSync(remote, `${remote}-gone`);
      saveBacklog(tasksPath(), { ...backlogNow(), tasks: [...backlogNow().tasks, makeTask("T-003", ["src/app.js"])] });
      expect(await wave(makeAdapter({ runTask: editTargets }))).toMatchObject({ outcome: "COMPLETED", tasksCompletedThisWave: 1 });
    } finally {
      for (const dir of [remote, `${remote}-gone`, colleague]) removeDir(dir);
    }
  });

  it("has an agent settle the conflicts, and shows where", async () => {
    await afterFirstWave(makeTask("T-002", ["src/app.js"]));
    const sha = await commit({ "src/util.js": "exports.noop = () => undefined;\n// by Pietro\n", "src/app.js": "exports.version = 3;\n" }, "Rewrite noop");
    const adapter = makeAdapter({
      runTask: editTargets,
      runRepair: async (_prompt, workdir) => {
        const file = path.join(workdir, "src", "util.js");
        expect(fs.readFileSync(file, "utf-8")).toMatch(/<{7}[\s\S]+\|{7}[\s\S]+={7}[\s\S]+>{7}/);
        fs.writeFileSync(file, "exports.noop = () => undefined;\n// by Pietro\n// improved by T-001\n");
        // Told not to, some agents commit anyway
        await git(workdir, "commit", "-qam", "agent: merged");
        return settled;
      }
    });
    await wave(adapter);

    expect(adapter.calls.repair).toHaveLength(1);
    const { prompt, options } = adapter.calls.repair[0]!;
    expect(prompt).toContain("- `src/util.js`");
    expect(prompt).not.toContain("- `src/app.js`");
    expect(prompt).toMatch(/- [0-9a-f]{7,} Pietro: Rewrite noop/);
    expect(prompt).toMatch(/- [0-9a-f]{7,} Test User: audit\(bug\): Task T-001/);
    expect(options).toMatchObject({ model: "test-top", timeoutSec: 1800 });

    expect(await show("src/util.js")).toBe("exports.noop = () => undefined;\n// by Pietro\n// improved by T-001");
    expect(await show("src/app.js")).toBe("exports.version = 3;\n// improved by T-002");
    const merge = await git(repo, "log", "--merges", "-1", "--format=%H", BRANCH);
    expect((await git(repo, "log", "-1", "--format=%P", merge)).split(" ")[1]).toBe(sha);
    expect(await git(repo, "log", "-1", "--format=%B", merge)).toContain("Conflicts settled in: src/util.js");
    // Its own commit left no trace
    expect(await git(repo, "log", "--format=%s", BRANCH)).not.toContain("agent: merged");
    const backlog = backlogNow();
    expect(backlog).toMatchObject({ base_conflict: null, base_syncs: [{ resolved: ["src/util.js"] }] });
    expect(formatBaseState(backlog)[0]).toMatch(/^Work of others: 1 commit\(s\) by Pietro merged from main .+ · conflicts settled in src\/util\.js$/);
  });

  it("refuses a merge that drops the work of others, stays away from those files and says so", async () => {
    await afterFirstWave(makeTask("T-002", ["src/util.js"]), makeTask("T-003", ["src/app.js"]), makeTask("T-004", ["src/math.js"], ["T-002"]));
    await commit({ "src/util.js": "exports.noop = () => undefined;\n" }, "Rewrite noop");
    const before = await git(repo, "rev-parse", BRANCH);
    let session = 0;
    const lazy = () =>
      makeAdapter({
        runTask: editTargets,
        runRepair: async (_prompt, workdir) => {
          // First leaves the markers, then keeps only the agent's side
          if (++session % 2 === 0) await git(workdir, "checkout", "--ours", "--", "src/util.js");
          return settled;
        }
      });
    const first = lazy();
    await wave(first);

    expect(first.calls.repair).toHaveLength(2);
    expect(first.calls.repair[0]!.prompt).not.toContain("Still wrong");
    expect(first.calls.repair[1]!.prompt).toContain("src/util.js still contains conflict markers");
    // T-004 builds on T-002: both wait, the rest goes on from where the branch was
    expect(status()).toEqual({ "T-001": "completed", "T-002": "pending", "T-003": "completed", "T-004": "pending" });
    expect(await git(repo, "rev-parse", `${BRANCH}~1`)).toBe(before);
    const { base_conflict: conflict } = backlogNow();
    expect(conflict).toMatchObject({ ref: "main", commits: 1, authors: ["Pietro"], files: ["src/util.js"], attempts: 1, reason: "src/util.js came out without the changes of the base branch" });
    expect(formatBaseState(backlogNow()).join("\n")).toContain("⚠ 1 new commit(s) by Pietro on main are not merged");
    expect(fs.readFileSync(path.join(repo, ".wet", `REPORT-${BRANCH}.md`), "utf-8")).toContain("⚠ Not Merged From `main`");
    expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);
    expect(await git(repo, "branch", "--list", "wet-task-*")).toBe("");

    // One more try in a later wave, then no more quota on the same commits
    await wave(lazy());
    expect(backlogNow().base_conflict!.attempts).toBe(2);
    const third = lazy();
    await wave(third);
    expect(third.calls.repair).toHaveLength(0);

    // Somebody commits again: worth trying
    await commit({ "src/new.js": "exports.x = 1;\n" }, "One more");
    const good = makeAdapter({
      runTask: editTargets,
      runRepair: async (_prompt, workdir) => {
        fs.writeFileSync(path.join(workdir, "src", "util.js"), "exports.noop = () => undefined;\n// improved by T-001\n");
        return settled;
      }
    });
    await wave(good);
    expect(backlogNow().base_conflict).toBeNull();
    expect(Object.values(status())).toEqual(["completed", "completed", "completed", "completed"]);
  });

  it("does not ask twice when the agent says a person has to decide", async () => {
    await afterFirstWave(makeTask("T-002", ["src/app.js"]));
    await commit({ "src/util.js": "exports.noop = null;\n" }, "Rewrite noop");
    const blocked = () => makeAdapter({ runTask: editTargets, runRepair: async () => ({ exitCode: 0, status: "BLOCKED", digest: null, output: "", blockedReason: "null or a function?" }) });
    const first = blocked();
    await wave(first);
    expect(first.calls.repair).toHaveLength(1);
    expect(backlogNow().base_conflict).toMatchObject({ reason: "null or a function?", files: ["src/util.js"], attempts: 2 });
    const second = blocked();
    await wave(second);
    expect(second.calls.repair).toHaveLength(0);
    expect(status()["T-002"]).toBe("completed");
  });

  it("lets a person win without an agent on protected, binary and deleted-by-hand files", async () => {
    fs.writeFileSync(path.join(repo, "logo.bin"), Buffer.from([0, 1, 2, 3]));
    await commit({ "legal.txt": "one\n", "legal-notes.txt": "one\n" }, "Texts");
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["legal.txt", "logo.bin"])]));
    await wave(
      makeAdapter({
        runTask: async (prompt, workdir) => {
          fs.writeFileSync(path.join(workdir, "logo.bin"), Buffer.from([0, 9, 9, 9]));
          fs.writeFileSync(path.join(workdir, "legal.txt"), "one, improved\n");
          fs.writeFileSync(path.join(workdir, "legal-notes.txt"), "one, improved\n");
          return { ...(await editTargets(prompt.replace(", logo.bin", ""), workdir)) };
        }
      })
    );
    expect(status()).toEqual({ "T-001": "completed" });
    fs.writeFileSync(path.join(repo, "logo.bin"), Buffer.from([0, 7, 7, 7]));
    await commit({ "legal.txt": "two\n", "legal-new.txt": "new\n" }, "New texts");

    // Protected only now: the version of the people is taken as it is
    const adapter = makeAdapter({ runTask: editTargets });
    await wave(adapter, (config) => config.project.protected_paths.push("legal.txt", "legal-notes.txt", "legal-new.txt"));
    expect(adapter.calls.repair).toHaveLength(0);
    expect(await show("legal.txt")).toBe("two");
    // Not in conflict, but it goes with the other one
    expect(await show("legal-notes.txt")).toBe("one");
    expect([...backlogNow().base_syncs.at(-1)!.resolved].sort()).toEqual(["legal-notes.txt", "legal.txt", "logo.bin"]);
    expect(await git(repo, "rev-parse", `${BRANCH}:logo.bin`)).toBe(await git(repo, "rev-parse", "main:logo.bin"));

    // Deleted by a person while wet had changed it
    await commit({ "legal.txt": null }, "Drop the texts");
    const other = makeAdapter({ runTask: editTargets });
    await wave(other, (config) => config.project.protected_paths.push("legal.txt"));
    await expect(show("legal.txt")).rejects.toThrow();
  });

  it("repairs two sides that only fail together, and rejects a repair that touches a protected path", async () => {
    // wet relies on add() being a function; Pietro turns the module into { math: { add } }
    const good = "const { add } = require('./math.js');\nexports.double = (n) => add(n, n);\n";
    fs.writeFileSync(path.join(repo, "test.js"), "const fs = require('fs');\nif (fs.existsSync('./src/double.js') && require('./src/double.js').double(2) !== 4) process.exit(1);\n");
    await commit({}, "A test that covers double()");
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/double.js"])]));
    await wave(
      makeAdapter({
        runTask: async (_prompt, workdir) => {
          fs.writeFileSync(path.join(workdir, "src", "double.js"), good);
          return { exitCode: 0, status: "DONE", digest: null, output: DONE };
        }
      })
    );
    await commit({ "src/math.js": "exports.math = { add: (a, b) => a + b };\n" }, "Group the functions");

    const cheating = makeAdapter({
      runRepair: async (_prompt, workdir) => {
        fs.writeFileSync(path.join(workdir, "test.js"), "");
        return settled;
      }
    });
    await wave(cheating, (config) => config.project.protected_paths.push("test.js"));
    expect(cheating.calls.repair[0]!.prompt).toContain("Adapt the agent's side to theirs");
    expect(backlogNow().base_conflict!.reason).toBe("Changed protected path(s), which only a human may edit: test.js");
    expect(await show("src/math.js")).toContain("exports.add");

    const honest = makeAdapter({
      runRepair: async (_prompt, workdir) => {
        fs.writeFileSync(path.join(workdir, "src", "double.js"), good.replace("{ add } = require('./math.js')", "{ add } = require('./math.js').math"));
        return settled;
      }
    });
    await wave(honest);
    expect(backlogNow().base_conflict).toBeNull();
    expect(await show("src/math.js")).toContain("exports.math");
    expect(await show("src/double.js")).toContain(".math;");
  });

  it("does not follow a base branch that is broken by itself, until it is fixed", async () => {
    await afterFirstWave(makeTask("T-002", ["src/app.js"]));
    await commit({ "src/math.js": "exports.add = () => 0;\n" }, "Oops");
    const adapter = makeAdapter({ runTask: editTargets });
    await wave(adapter);
    expect(adapter.calls.repair).toHaveLength(0);
    expect(backlogNow().base_conflict).toMatchObject({ files: [], reason: expect.stringMatching(/^main does not pass 'test' by itself: .*add is broken$/) });
    // It keeps working on the last good code
    expect(status()).toEqual({ "T-001": "completed", "T-002": "completed" });

    await commit({ "src/math.js": "exports.add = (a, b) => b + a;\n" }, "Fixed");
    await wave(makeAdapter());
    expect(backlogNow().base_conflict).toBeNull();
    expect(await show("src/math.js")).toBe("exports.add = (a, b) => b + a;");
  });

  it("does not count as a refusal that the quota ran out in the middle of a conflict", async () => {
    await afterFirstWave(makeTask("T-002", ["src/app.js"]));
    await commit({ "src/util.js": "exports.noop = null;\n" }, "Rewrite noop");
    const res = await wave(makeAdapter({ runRepair: async () => ({ exitCode: 1, status: "RATE_LIMITED", digest: null, output: "", rateLimitType: "5h", rateLimitReset: "soon" }) }));
    expect(res).toMatchObject({ outcome: "RATE_LIMITED_5H", rateLimitReset: "soon", tasksCompletedThisWave: 0 });
    expect(backlogNow().base_conflict).toBeNull();

    // The guards of the wave are asked before spending anything
    const adapter = makeAdapter();
    const stopped = await wave(adapter, undefined, { onBeforeTaskCheck: async () => ({ allowed: false, reason: "not now", outcome: "YIELDED_TO_USER" }) });
    expect(stopped.outcome).toBe("YIELDED_TO_USER");
    expect(adapter.calls.repair).toHaveLength(0);
    expect((await git(repo, "worktree", "list")).split("\n")).toHaveLength(1);
  });

  it("leaves the audit branch alone when it is told not to follow", async () => {
    await afterFirstWave(makeTask("T-002", ["src/app.js"]));
    await commit({ "src/new.js": "exports.x = 1;\n" }, "One more");
    await wave(makeAdapter({ runTask: editTargets }), (config) => (config.project.follow_base = false));
    await expect(show("src/new.js")).rejects.toThrow();
    expect(status()["T-002"]).toBe("completed");
  });

  it("leaves for last the tasks on files somebody has just worked on", async () => {
    // The project is old...
    await execa("git", ["commit", "-q", "--amend", "--no-edit", "--date=2026-01-01T00:00:00"], { cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: "2026-01-01T00:00:00" } });
    // ...but for one file
    await commit({ "src/util.js": "exports.noop = () => undefined;\n" }, "Still at it");
    saveBacklog(tasksPath(), makeBacklog([makeTask("T-001", ["src/util.js"]), makeTask("T-002", ["src/math.js"], ["T-001"]), makeTask("T-003", ["src/app.js"])]));
    const adapter = makeAdapter({ runTask: editTargets });
    await wave(adapter);
    expect(adapter.calls.task.map((c) => /T-\d+/.exec(c.prompt)![0])).toEqual(["T-003", "T-001", "T-002"]);
    const manager = new GitManager({ repoRoot: repo, baseBranch: "main" });
    expect(await manager.recentlyChangedFiles(3)).toEqual(["src/util.js"]);
  });

  it("starts a new cycle from earlier work that still merges with the base branch", async () => {
    await afterFirstWave();
    fs.rmSync(tasksPath());
    await git(repo, "branch", "-m", BRANCH, "ai-weekend-audit-20261101");
    await commit({ "src/new.js": "exports.x = 1;\n" }, "One more");
    const audit = () => makeAdapter({ runAudit: async () => auditResult({ tasks: [rawTask("Tidy app", ["src/app.js"])] }), runTask: editTargets });
    await wave(audit());
    const { base_branch, audit_branch } = backlogNow();
    expect(base_branch).toBe("ai-weekend-audit-20261101");
    expect(await show("src/util.js", audit_branch)).toContain("T-001");
    expect(await show("src/new.js", audit_branch)).toBe("exports.x = 1;");

    // Merges, but fails the tests: the check stays on, and the merge waits for an agent
    await git(repo, "branch", "-D", audit_branch);
    fs.rmSync(tasksPath());
    fs.writeFileSync(path.join(repo, "test.js"), `${fs.readFileSync(path.join(repo, "test.js"), "utf-8")}\nif (require("fs").readFileSync("src/util.js", "utf-8").includes("T-001")) throw new Error("no notes, please");\n`);
    await commit({}, "Forbid the notes");
    const fixer = makeAdapter({
      runAudit: async () => auditResult({ tasks: [] }),
      runRepair: async (_prompt, workdir) => {
        const file = path.join(workdir, "src", "util.js");
        fs.writeFileSync(file, fs.readFileSync(file, "utf-8").replace("improved by T-001", "improved"));
        return settled;
      }
    });
    await wave(fixer);
    expect(fixer.calls.repair).toHaveLength(1);
    expect(backlogNow()).toMatchObject({ base_branch: "ai-weekend-audit-20261101", base_conflict: null, gates_baseline: [{ passed: true }] });
    expect(await show("src/util.js", backlogNow().audit_branch)).toMatch(/\/\/ improved$/);

    // In conflict: that work is stale, the audit starts from main
    await git(repo, "branch", "-D", backlogNow().audit_branch);
    fs.rmSync(tasksPath());
    await commit({ "src/util.js": "exports.noop = null;\n" }, "Rewrite noop");
    await wave(audit());
    expect(backlogNow().base_branch).toBe("main");
    expect(await show("src/util.js", backlogNow().audit_branch)).toBe("exports.noop = null;");
  });

  it("keeps away from files, and from what builds on tasks that wait", () => {
    const tasks = [makeTask("T-001", ["./src/a.js"]), makeTask("T-002", ["src/b.js"], ["T-001"]), makeTask("T-003", ["src/c.js"], ["T-002"]), makeTask("T-004", ["src/d.js"])];
    expect(awayFrom(tasks, ["src/a.js"]).map((t) => t.id)).toEqual(["T-004"]);
    expect(awayFrom(tasks, [])).toHaveLength(4);
  });
});
