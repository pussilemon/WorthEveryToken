import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execa } from "execa";
import { GitManager } from "../src/git/git-manager.js";
import { logger } from "../src/utils/logger.js";
import type { Task } from "../src/config/schema.js";

describe("GitManager Integration", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-git-test-"));
    await execa("git", ["init", "-b", "main"], { cwd: tmpDir });
    await execa("git", ["config", "user.name", "Test User"], { cwd: tmpDir });
    await execa("git", ["config", "user.email", "test@example.com"], { cwd: tmpDir });

    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Initial", "utf-8");
    await execa("git", ["add", "README.md"], { cwd: tmpDir });
    await execa("git", ["commit", "-m", "Initial commit"], { cwd: tmpDir });
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  });

  it("should rollback completely on failed task without polluting main or audit branch", async () => {
    const gitManager = new GitManager({
      repoRoot: tmpDir,
      baseBranch: "main",
      worktreeDir: ".wet/worktrees"
    });

    await gitManager.checkPreflight();
    await gitManager.initAuditBranch();

    const { stdout: initialAuditSha } = await execa("git", ["rev-parse", "HEAD"], { cwd: tmpDir });

    const task: Task = {
      id: "T-001",
      title: "Broken task that will fail",
      category: "bug",
      severity: "high",
      assigned_agent: "claude",
      target_files: ["src/bad.ts"],
      depends_on: [],
      description: "This task will fail during test",
      acceptance_criteria: ["Do something"],
      estimated_complexity: "small",
      status: "pending",
      retries: 3,
      commit_sha: null,
      failure_reason: null,
      digest: null
    };

    // Create worktree for task
    const worktreePath = await gitManager.createWorktree(task.id);
    expect(fs.existsSync(worktreePath)).toBe(true);

    // Write file in worktree
    fs.mkdirSync(path.join(worktreePath, "src"), { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "src", "bad.ts"), "// buggy code", "utf-8");

    // Simulate task failure after 3 retries: remove and rollback worktree
    await gitManager.removeWorktree(task.id);

    // Verify worktree is removed
    expect(fs.existsSync(worktreePath)).toBe(false);

    // Verify temporary branch is removed
    const { stdout: branches } = await execa("git", ["branch", "--list", "wet-task-T-001"], { cwd: tmpDir });
    expect(branches.trim()).toBe("");

    // Verify audit branch HEAD is identical to initial HEAD (not polluted)
    const { stdout: currentAuditSha } = await execa("git", ["rev-parse", "HEAD"], { cwd: tmpDir });
    expect(currentAuditSha.trim()).toBe(initialAuditSha.trim());

    // Verify main branch HEAD is identical to initial commit
    await execa("git", ["checkout", "main"], { cwd: tmpDir });
    const { stdout: mainSha } = await execa("git", ["rev-parse", "HEAD"], { cwd: tmpDir });
    expect(mainSha.trim()).toBe(initialAuditSha.trim());
  });

  it("should successfully commit and integrate a passed task", async () => {
    const gitManager = new GitManager({
      repoRoot: tmpDir,
      baseBranch: "main"
    });

    await gitManager.initAuditBranch();
    const task: Task = {
      id: "T-002",
      title: "Good fix",
      category: "bug",
      severity: "medium",
      assigned_agent: "claude",
      target_files: ["src/good.ts"],
      depends_on: [],
      description: "Working fix",
      acceptance_criteria: ["Done"],
      estimated_complexity: "small",
      status: "pending",
      retries: 0,
      commit_sha: null,
      failure_reason: null,
      digest: null
    };

    const worktreePath = await gitManager.createWorktree(task.id);
    fs.mkdirSync(path.join(worktreePath, "src"), { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "src", "good.ts"), "export const ok = true;", "utf-8");

    const sha = await gitManager.commitTaskInWorktree(task.id, task, worktreePath);
    expect(sha).toBeDefined();

    const integrated = await gitManager.integrateTask(task.id, sha, worktreePath);
    expect(integrated).toBe(true);

    // Verify file exists on audit branch (.wet/audit-head) but NOT in repoRoot (Zero-Touch Git)
    expect(fs.existsSync(path.join(tmpDir, ".wet", "audit-head", "src", "good.ts"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "src", "good.ts"))).toBe(false);

    const { stdout: showContent } = await execa("git", ["show", `${gitManager.auditBranch}:src/good.ts`], { cwd: tmpDir });
    expect(showContent).toBe("export const ok = true;");

    await gitManager.removeWorktree(task.id);
    expect(fs.existsSync(worktreePath)).toBe(false);
  });

  it("should symlink dependency directory without deleting original on worktree removal", async () => {
    // Create an untracked node_modules in repoRoot
    const originalNodeModules = path.join(tmpDir, "node_modules");
    fs.mkdirSync(originalNodeModules, { recursive: true });
    fs.writeFileSync(path.join(originalNodeModules, "dummy.txt"), "package content", "utf-8");

    const gitManager = new GitManager({
      repoRoot: tmpDir,
      baseBranch: "main"
    });

    await gitManager.initAuditBranch();
    const worktreePath = await gitManager.createWorktree("T-003");

    const worktreeNodeModules = path.join(worktreePath, "node_modules");
    expect(fs.existsSync(worktreeNodeModules)).toBe(true);
    expect(fs.lstatSync(worktreeNodeModules).isSymbolicLink()).toBe(true);

    // Remove worktree
    await gitManager.removeWorktree("T-003");
    expect(fs.existsSync(worktreePath)).toBe(false);

    // Verify original node_modules is intact
    expect(fs.existsSync(originalNodeModules)).toBe(true);
    expect(fs.existsSync(path.join(originalNodeModules, "dummy.txt"))).toBe(true);
  });

  it("shares the dependencies of a subproject with the worktree and never commits the link", async () => {
    // A tracked subproject whose dependencies are installed in the checkout only (as with backend/node_modules)
    fs.mkdirSync(path.join(tmpDir, "backend", "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "backend", "package.json"), "{}\n");
    fs.writeFileSync(path.join(tmpDir, "backend", "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), "backend/node_modules/\n");
    await execa("git", ["add", ".gitignore", "backend/package.json"], { cwd: tmpDir });
    await execa("git", ["commit", "-m", "add backend"], { cwd: tmpDir });
    // Ignored trees that the worktree does not have are not searched
    fs.mkdirSync(path.join(tmpDir, "storage", "node_modules"), { recursive: true });

    const gitManager = new GitManager({ repoRoot: tmpDir, baseBranch: "main" });
    await gitManager.initAuditBranch();
    const worktreePath = await gitManager.createWorktree("T-010");

    const linked = path.join(worktreePath, "backend", "node_modules");
    expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(linked, "dep", "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(worktreePath, "storage"))).toBe(false);

    fs.appendFileSync(path.join(worktreePath, "backend", "package.json"), "\n");
    expect(await gitManager.listChangedFiles(worktreePath)).toEqual(["backend/package.json"]);
    const task = { id: "T-010", title: "Touch backend", category: "bug", severity: "low", description: "d" } as unknown as Task;
    const sha = await gitManager.commitTaskInWorktree("T-010", task, worktreePath);
    const { stdout: files } = await execa("git", ["show", "--name-only", "--format=", sha], { cwd: tmpDir });
    expect(files.trim()).toBe("backend/package.json");

    await gitManager.removeWorktree("T-010");
    expect(fs.existsSync(path.join(tmpDir, "backend", "node_modules", "dep", "index.js"))).toBe(true);
  });

  it("does not mistake its own dependency link for a change made by the audit agent", async () => {
    fs.mkdirSync(path.join(tmpDir, "backend", "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "backend", "package.json"), "{}\n");
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), "backend/node_modules/\n");
    await execa("git", ["add", ".gitignore", "backend/package.json"], { cwd: tmpDir });
    await execa("git", ["commit", "-m", "add backend"], { cwd: tmpDir });

    const warn = vi.spyOn(logger, "warn");
    try {
      const gitManager = new GitManager({ repoRoot: tmpDir, baseBranch: "main" });
      await gitManager.initAuditBranch();
      const auditPath = await gitManager.createAuditWorktree();
      expect(fs.lstatSync(path.join(auditPath, "backend", "node_modules")).isSymbolicLink()).toBe(true);
      await gitManager.removeAuditWorktree();
      expect(warn.mock.calls.some(([, msg]) => String(msg).includes("attempted modifications"))).toBe(false);

      // A real change is still reported
      const again = await gitManager.createAuditWorktree();
      fs.writeFileSync(path.join(again, "README.md"), "changed by the agent\n");
      await gitManager.removeAuditWorktree();
      const reported = warn.mock.calls.find(([, msg]) => String(msg).includes("attempted modifications"));
      expect(reported?.[0]).toEqual({ modifications: "M README.md" });
      expect(fs.existsSync(path.join(tmpDir, "backend", "node_modules", "dep"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("lists both paths of a renamed file as changed", async () => {
    const gitManager = new GitManager({ repoRoot: tmpDir, baseBranch: "main" });
    await gitManager.initAuditBranch();
    const worktreePath = await gitManager.createWorktree("T-011");
    await execa("git", ["mv", "README.md", "GUIDE.md"], { cwd: worktreePath });
    expect((await gitManager.listChangedFiles(worktreePath)).sort()).toEqual(["GUIDE.md", "README.md"]);
    await gitManager.removeWorktree("T-011");
  });

  it("should throw error when committing a task with no file changes produced", async () => {
    const gitManager = new GitManager({
      repoRoot: tmpDir,
      baseBranch: "main"
    });

    await gitManager.initAuditBranch();
    const task: Task = {
      id: "T-004",
      title: "No-op task",
      category: "bug",
      severity: "low",
      assigned_agent: "claude",
      target_files: ["src/good.ts"],
      depends_on: [],
      description: "No changes made",
      acceptance_criteria: ["Done"],
      estimated_complexity: "small",
      status: "pending",
      retries: 0,
      commit_sha: null,
      failure_reason: null,
      digest: null
    };

    const worktreePath = await gitManager.createWorktree(task.id);

    await expect(gitManager.commitTaskInWorktree(task.id, task, worktreePath)).rejects.toThrow(
      /No file changes produced by agent/
    );

    await gitManager.removeWorktree(task.id);
  });

  it("should handle cherry-pick conflict gracefully via rebase abort without corrupting audit-head", async () => {
    fs.writeFileSync(path.join(tmpDir, "shared.txt"), "line1\noriginal\n", "utf-8");
    await execa("git", ["add", "shared.txt"], { cwd: tmpDir });
    await execa("git", ["commit", "-m", "add shared.txt"], { cwd: tmpDir });

    const gitManager = new GitManager({ repoRoot: tmpDir, baseBranch: "main" });
    await gitManager.initAuditBranch();

    const makeTaskObj = (id: string): Task => ({
      id,
      title: `Task ${id}`,
      category: "bug",
      severity: "high",
      assigned_agent: "claude",
      target_files: ["shared.txt"],
      depends_on: [],
      description: "Conflicting task edit description here",
      acceptance_criteria: ["Done"],
      estimated_complexity: "small",
      status: "pending",
      retries: 0,
      commit_sha: null,
      failure_reason: null,
      digest: null
    });

    const wtA = await gitManager.createWorktree("T-010");
    const wtB = await gitManager.createWorktree("T-011");

    // Both tasks modify the exact same line differently
    fs.writeFileSync(path.join(wtA, "shared.txt"), "line1\nchange_from_A\n", "utf-8");
    const shaA = await gitManager.commitTaskInWorktree("T-010", makeTaskObj("T-010"), wtA);

    fs.writeFileSync(path.join(wtB, "shared.txt"), "line1\nchange_from_B\n", "utf-8");
    const shaB = await gitManager.commitTaskInWorktree("T-011", makeTaskObj("T-011"), wtB);

    expect(await gitManager.integrateTask("T-010", shaA, wtA)).toBe(true);
    // Conflicting B must return false and abort cleanly (no stuck rebase/cherry-pick)
    expect(await gitManager.integrateTask("T-011", shaB, wtB)).toBe(false);

    const { stdout: auditStatus } = await execa("git", ["status", "--porcelain"], {
      cwd: gitManager.auditHeadDir
    });
    expect(auditStatus.trim()).toBe("");
    const realHeadSha = await gitManager.getAuditHeadSha();
    expect(realHeadSha).toMatch(/^[a-f0-9]{40}$/);

    await gitManager.cleanupAll();
  });

  it("should switch .wet/audit-head to new auditBranch when initialized for a new branch name", async () => {
    const gmDay1 = new GitManager({ repoRoot: tmpDir, baseBranch: "main", auditBranchPrefix: "audit-day1" });
    await gmDay1.initAuditBranch();

    const gmDay2 = new GitManager({ repoRoot: tmpDir, baseBranch: "main", auditBranchPrefix: "audit-day2" });
    await gmDay2.initAuditBranch();

    const { stdout: activeBranchInHead } = await execa(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: gmDay2.auditHeadDir }
    );
    expect(activeBranchInHead.trim()).toBe(gmDay2.auditBranch);

    await gmDay2.cleanupAll();
  });
});
