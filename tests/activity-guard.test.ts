import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execa } from "execa";
import {
  hasRecentRepoEdits,
  hasRecentAiLogWrites,
  findRecentAiLog,
  hasInteractiveCliProcess,
  findProviderProcesses,
  getTtyIdleMs,
  pickActiveSession,
  checkUserActivity
} from "../src/scheduler/activity-guard.js";
import { GlobalConfigSchema, type WetGlobalConfig } from "../src/config/schema.js";
import { ownSessionIds, recordOwnSessions, sessionIdOfFile } from "../src/utils/own-sessions.js";

describe("UserActivityGuard (Invisible Mode & Auto-Yield)", () => {
  let tmpRepo: string;

  beforeEach(async () => {
    tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "wet-activity-guard-"));
    await execa("git", ["init"], { cwd: tmpRepo });
    await execa("git", ["config", "user.name", "Test User"], { cwd: tmpRepo });
    await execa("git", ["config", "user.email", "test@user.com"], { cwd: tmpRepo });

    // Initial commit
    fs.writeFileSync(path.join(tmpRepo, "README.md"), "# Test Repo\n", "utf-8");
    await execa("git", ["add", "."], { cwd: tmpRepo });
    await execa("git", ["commit", "-m", "initial commit"], { cwd: tmpRepo });
  });

  afterEach(() => {
    if (fs.existsSync(tmpRepo)) {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  describe("hasRecentAiLogWrites", () => {
    it("should ignore recent .jsonl log writes in encoded wet worktree folders", () => {
      const mockHome = fs.mkdtempSync(path.join(os.tmpdir(), "wet-mock-home-"));
      const projectsDir = path.join(mockHome, ".claude", "projects");
      const wetWorktreeDir = path.join(projectsDir, "myrepo--wet-worktrees-T-001");
      fs.mkdirSync(wetWorktreeDir, { recursive: true });

      const logFile = path.join(wetWorktreeDir, "session.jsonl");
      fs.writeFileSync(logFile, '{"type":"assistant_message"}\n', "utf-8");
      // Modified 1 second ago
      const oneSecAgo = new Date(Date.now() - 1000);
      fs.utimesSync(logFile, oneSecAgo, oneSecAgo);

      const spy = vi.spyOn(os, "homedir").mockReturnValue(mockHome);
      try {
        const result = hasRecentAiLogWrites(15);
        expect(result).toBe(false);
      } finally {
        spy.mockRestore();
        fs.rmSync(mockHome, { recursive: true, force: true });
      }
    });

    it("should detect recent .jsonl log writes in regular human project folders", () => {
      const mockHome = fs.mkdtempSync(path.join(os.tmpdir(), "wet-mock-home-"));
      const projectsDir = path.join(mockHome, ".claude", "projects");
      const regularDir = path.join(projectsDir, "my-normal-project");
      fs.mkdirSync(regularDir, { recursive: true });

      const logFile = path.join(regularDir, "session.jsonl");
      fs.writeFileSync(logFile, '{"type":"user_message"}\n', "utf-8");
      // Modified 10 seconds ago
      const tenSecAgo = new Date(Date.now() - 10000);
      fs.utimesSync(logFile, tenSecAgo, tenSecAgo);

      const spy = vi.spyOn(os, "homedir").mockReturnValue(mockHome);
      try {
        const result = hasRecentAiLogWrites(15);
        expect(result).toBe(true);
      } finally {
        spy.mockRestore();
        fs.rmSync(mockHome, { recursive: true, force: true });
      }
    });
  });

  describe("hasRecentRepoEdits", () => {
    /** Makes the last commit/checkout of the test repository look `ms` old. */
    const ageGitActivity = (ms = 3600_000) => {
      const old = new Date(Date.now() - ms);
      fs.utimesSync(path.join(tmpRepo, ".git", "logs", "HEAD"), old, old);
    };

    it("should return false when repo is clean and idle", async () => {
      ageGitActivity();
      const hasEdits = await hasRecentRepoEdits(tmpRepo, 10);
      expect(hasEdits).toBe(false);
    });

    it("ignores files that Git ignores, however often they change", async () => {
      fs.writeFileSync(path.join(tmpRepo, ".gitignore"), ".next/\n*.log\nnode_modules/\n", "utf-8");
      await execa("git", ["add", ".gitignore"], { cwd: tmpRepo });
      await execa("git", ["commit", "-m", "ignore build output"], { cwd: tmpRepo });
      ageGitActivity();

      // A dev server and an IDE left running overnight
      fs.mkdirSync(path.join(tmpRepo, ".next", "cache"), { recursive: true });
      fs.writeFileSync(path.join(tmpRepo, ".next", "cache", "chunk.js"), "x", "utf-8");
      fs.writeFileSync(path.join(tmpRepo, "server.log"), "GET / 200\n", "utf-8");
      fs.mkdirSync(path.join(tmpRepo, "node_modules", ".cache"), { recursive: true });
      fs.writeFileSync(path.join(tmpRepo, "node_modules", ".cache", "state.json"), "{}", "utf-8");
      expect(await hasRecentRepoEdits(tmpRepo, 10)).toBe(false);

      // wet's own work area never counts either
      fs.mkdirSync(path.join(tmpRepo, ".wet", "worktrees", "T-001"), { recursive: true });
      fs.writeFileSync(path.join(tmpRepo, ".wet", "tasks.json"), "{}", "utf-8");
      expect(await hasRecentRepoEdits(tmpRepo, 10)).toBe(false);

      // A real source file being written does
      fs.writeFileSync(path.join(tmpRepo, "new-feature.ts"), "export {};\n", "utf-8");
      expect(await hasRecentRepoEdits(tmpRepo, 10)).toBe(true);
    });

    it("notices a checkout or a pull even when no file is left modified", async () => {
      ageGitActivity();
      expect(await hasRecentRepoEdits(tmpRepo, 10)).toBe(false);
      await execa("git", ["checkout", "-q", "-b", "feature"], { cwd: tmpRepo });
      expect(await hasRecentRepoEdits(tmpRepo, 10)).toBe(true);
    });

    it("is not triggered by wet's own worktrees and commits", async () => {
      ageGitActivity();
      const worktree = path.join(tmpRepo, ".wet", "worktrees", "T-001");
      await execa("git", ["worktree", "add", "-q", "-b", "wet-task-T-001", worktree], { cwd: tmpRepo });
      fs.writeFileSync(path.join(worktree, "README.md"), "# changed by the agent\n", "utf-8");
      await execa("git", ["commit", "-qam", "audit(bug): fix"], { cwd: worktree });
      await execa("git", ["branch", "ai-weekend-audit-20261207", "wet-task-T-001"], { cwd: tmpRepo });
      expect(await hasRecentRepoEdits(tmpRepo, 10)).toBe(false);
      expect(await hasRecentRepoEdits(path.join(os.tmpdir(), "definitely-not-a-repo-xyz"), 10)).toBe(false);
    });

    it("should return false when dirty uncommitted files are older than recentEditMinutes", async () => {
      const dirtyFilePath = path.join(tmpRepo, "old_wip.ts");
      fs.writeFileSync(dirtyFilePath, "const old = true;", "utf-8");

      // Backdate mtime by 2 hours (120 minutes > 10 minute threshold)
      const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
      fs.utimesSync(dirtyFilePath, twoHoursAgo, twoHoursAgo);

      ageGitActivity();

      const hasEdits = await hasRecentRepoEdits(tmpRepo, 10);
      expect(hasEdits).toBe(false);
    });

    it("should return true when a dirty uncommitted file was touched recently (30 seconds ago)", async () => {
      const dirtyFilePath = path.join(tmpRepo, "recent_wip.ts");
      fs.writeFileSync(dirtyFilePath, "const active = true;", "utf-8");

      // Mtime is 30 seconds ago (< 10 minutes)
      const thirtySecAgo = new Date(Date.now() - 30_000);
      fs.utimesSync(dirtyFilePath, thirtySecAgo, thirtySecAgo);

      const hasEdits = await hasRecentRepoEdits(tmpRepo, 10);
      expect(hasEdits).toBe(true);
    });

    it("should return true when committed files were touched recently", async () => {
      // Modify file and commit it, but mtime is now
      fs.writeFileSync(path.join(tmpRepo, "README.md"), "# Updated Recently\n", "utf-8");
      await execa("git", ["commit", "-am", "user commit"], { cwd: tmpRepo });

      const hasEdits = await hasRecentRepoEdits(tmpRepo, 10);
      expect(hasEdits).toBe(true);
    });

    it("should detect recent edits inside nested subdirectories (src/nested/deep.ts)", async () => {
      const nestedDir = path.join(tmpRepo, "src", "nested");
      fs.mkdirSync(nestedDir, { recursive: true });
      const deepFile = path.join(nestedDir, "deep.ts");
      fs.writeFileSync(deepFile, "export const v = 1;\n", "utf-8");
      await execa("git", ["add", "."], { cwd: tmpRepo });
      await execa("git", ["commit", "-m", "add nested file"], { cwd: tmpRepo });
      ageGitActivity();
      expect(await hasRecentRepoEdits(tmpRepo, 10)).toBe(false);

      // Editing the committed file again
      fs.writeFileSync(deepFile, "export const v = 2;\n", "utf-8");
      expect(await hasRecentRepoEdits(tmpRepo, 10)).toBe(true);

      // ...which stops counting once the edit is old
      const oldTime = new Date(Date.now() - 3600_000);
      fs.utimesSync(deepFile, oldTime, oldTime);
      expect(await hasRecentRepoEdits(tmpRepo, 10)).toBe(false);
    });
  });

  describe("multi-provider AI log detection", () => {
    it("should detect recent AI activity for agy, codex, and gemini logs", () => {
      const mockHome = fs.mkdtempSync(path.join(os.tmpdir(), "wet-ai-logs-home-"));
      const spy = vi.spyOn(os, "homedir").mockReturnValue(mockHome);
      try {
        // Agy history.jsonl
        const agyDir = path.join(mockHome, ".gemini", "antigravity-cli");
        fs.mkdirSync(agyDir, { recursive: true });
        fs.writeFileSync(path.join(agyDir, "history.jsonl"), '{"display":"hi"}\n', "utf-8");
        expect(hasRecentAiLogWrites(15, "agy")).toBe(true);
        expect(hasRecentAiLogWrites(15, "codex")).toBe(false);

        // Codex session log
        const codexDir = path.join(mockHome, ".codex", "sessions", "2026");
        fs.mkdirSync(codexDir, { recursive: true });
        fs.writeFileSync(path.join(codexDir, "rollout.jsonl"), "{}\n", "utf-8");
        expect(hasRecentAiLogWrites(15, "codex")).toBe(true);

        // Gemini tmp log
        const geminiDir = path.join(mockHome, ".gemini", "tmp", "hash");
        fs.mkdirSync(geminiDir, { recursive: true });
        fs.writeFileSync(path.join(geminiDir, "logs.json"), "[]", "utf-8");
        expect(hasRecentAiLogWrites(15, "gemini")).toBe(true);
      } finally {
        spy.mockRestore();
        fs.rmSync(mockHome, { recursive: true, force: true });
      }
    });
  });

  describe("agy conversations", () => {
    it("are the user's activity, unless wet started them itself", () => {
      const mockHome = fs.mkdtempSync(path.join(os.tmpdir(), "wet-agy-home-"));
      const spy = vi.spyOn(os, "homedir").mockReturnValue(mockHome);
      try {
        const conversations = path.join(mockHome, ".gemini", "antigravity-cli", "conversations");
        fs.mkdirSync(conversations, { recursive: true });
        // agy 1.5.30 keeps each conversation in a SQLite file named by its id
        const old = path.join(conversations, "0907686d-8a7f-4161-b068-0e2ef8645eba.db");
        fs.writeFileSync(old, "");
        fs.utimesSync(old, new Date(Date.now() - 3 * 24 * 3600_000), new Date(Date.now() - 3 * 24 * 3600_000));
        expect(hasRecentAiLogWrites(15, "agy")).toBe(false);

        const wets = "a2009627-f6e0-49c7-bdaa-8ed7d42e0f08";
        fs.writeFileSync(path.join(conversations, `${wets}.db`), "");
        fs.writeFileSync(path.join(conversations, `${wets}.db-wal`), "");
        expect(findRecentAiLog(15, "agy")).toContain(wets);
        // A session of wet's own wave: not a reason to step aside
        recordOwnSessions([wets]);
        expect(ownSessionIds().has(wets)).toBe(true);
        expect(hasRecentAiLogWrites(15, "agy")).toBe(false);

        // The user talks to agy from the phone (no terminal): their conversation changes
        fs.writeFileSync(path.join(conversations, "c87b2f92-1679-4d2d-8446-ae20246fdc3c.db-wal"), "");
        expect(findRecentAiLog(15, "agy")).toContain("c87b2f92");
        expect(sessionIdOfFile("/x/c87b2f92-1679-4d2d-8446-ae20246fdc3c.db-wal")).toBe("c87b2f92-1679-4d2d-8446-ae20246fdc3c");
      } finally {
        spy.mockRestore();
        fs.rmSync(mockHome, { recursive: true, force: true });
      }
    });

    it("forgets the sessions of wet after a few days", () => {
      const now = Date.now();
      recordOwnSessions(["11111111-aaaa"], now - 4 * 24 * 3600_000);
      recordOwnSessions(["22222222-bbbb", null, "../bad"], now);
      const ids = ownSessionIds();
      expect(ids.has("22222222-bbbb")).toBe(true);
      expect(ids.has("11111111-aaaa")).toBe(false);
      expect(ids.has("../bad")).toBe(false);
    });
  });

  describe("checkUserActivity", () => {
    const createTestConfig = (): WetGlobalConfig =>
      GlobalConfigSchema.parse({
        provider: "custom",
        schedule: {
          work_hours: { weekdays: ["00:00-24:00"], weekend: ["00:00-24:00"] }
        }
      });

    it("should yield when active repo edits are detected", async () => {
      fs.writeFileSync(path.join(tmpRepo, "draft.txt"), "Human is typing here...", "utf-8");
      const config = createTestConfig();

      const result = await checkUserActivity(tmpRepo, "custom", config);
      expect(result.active).toBe(true);
      expect(result.reason).toBe("Active human edits in repository");
    });

    it("should return active: false when system is idle inside the working hours", async () => {
      const oldTime = new Date(Date.now() - 3600_000);
      fs.utimesSync(path.join(tmpRepo, ".git", "logs", "HEAD"), oldTime, oldTime);

      const config = createTestConfig();

      const result = await checkUserActivity(tmpRepo, "custom", config);
      expect(result.active).toBe(false);
    });

    it("keeps out of the way during working hours unless the quota is about to expire", async () => {
      const oldTime = new Date(Date.now() - 3600_000);
      fs.utimesSync(path.join(tmpRepo, ".git", "logs", "HEAD"), oldTime, oldTime);
      // Working hours that never include the present moment
      const hour = new Date().getHours();
      const start = `${String((hour + 2) % 24).padStart(2, "0")}:00`;
      const end = `${String((hour + 3) % 24).padStart(2, "0")}:00`;
      const config = GlobalConfigSchema.parse({
        provider: "custom",
        schedule: { work_hours: { weekdays: [`${start}-${end}`], weekend: [`${start}-${end}`], anytime_before_reset_hours: 6 } }
      });

      const far = await checkUserActivity(tmpRepo, "custom", config, 48);
      expect(far.active).toBe(true);
      expect(far.reason).toBe("Outside the working hours (left to you)");
      // Six hours or less before the reset the quota would be lost: work anyway
      expect((await checkUserActivity(tmpRepo, "custom", config, 3)).active).toBe(false);
    });

    it("does not take a custom provider run through a generic interpreter for the user's own session", async () => {
      const oldTime = new Date(Date.now() - 3600_000);
      fs.utimesSync(path.join(tmpRepo, ".git", "logs", "HEAD"), oldTime, oldTime);
      // This very test runs inside `node`, attached to a terminal or not
      for (const binary of [process.execPath, "/usr/bin/python3", "bash"]) {
        expect(await hasInteractiveCliProcess("custom", binary, 15)).toBe(false);
      }
      expect(await hasInteractiveCliProcess("custom", undefined, 15)).toBe(false);
    });
  });

  describe("provider process detection", () => {
    const ps = [
      "    PID    PPID TT       COMMAND         COMMAND",
      "    100       1 ?        systemd         /usr/lib/systemd/systemd --user",
      "    200     100 pts/1    claude          claude",
      "    210     100 pts/2    node            node /usr/bin/claude --resume",
      "    220     100 ?        claude          /opt/claude/claude --ide-helper",
      "    300     100 pts/3    node            node /repo/dist/cli.js watch",
      "    310     300 pts/3    claude          claude -p --model opus --output-format stream-json --verbose",
      "    320     100 ?        claude          claude -p --output-format stream-json --verbose",
      "    400     100 pts/4    vim             vim claude-notes.md",
      "    500     100 pts/5    agy             agy",
      "    600     100 pts/6    node            node /x/vitest run claude"
    ].join("\n");

    it("finds the user's own sessions of the provider CLI and nothing wet started", () => {
      const found = findProviderProcesses(ps, "claude", 300);
      expect(found.map((p) => [p.pid, p.tty])).toEqual([
        [200, "pts/1"],
        [210, "pts/2"],
        [220, null]
      ]);
      expect(findProviderProcesses(ps, "agy", 1).map((p) => p.pid)).toEqual([500]);
      expect(findProviderProcesses(ps, "codex", 1)).toEqual([]);
      expect(findProviderProcesses("", "claude", 1)).toEqual([]);
      // Our own children are never the user, whatever they are called
      expect(findProviderProcesses(ps, "claude", 100)).toEqual([]);
    });

    it("measures how long a terminal has been idle", () => {
      expect(getTtyIdleMs("definitely/not/a/tty")).toBeNull();
      const idle = getTtyIdleMs("null");
      expect(idle === null || idle >= 0).toBe(true);
    });

    it("counts only keyboard input: an agent's screen that keeps redrawing is not a person", () => {
      // A session opened days ago and left in a tmux window: nobody typed since, the screen keeps changing
      const dev = fs.mkdtempSync(path.join(os.tmpdir(), "wet-dev-"));
      try {
        fs.mkdirSync(path.join(dev, "pts"));
        const tty = path.join(dev, "pts", "7");
        fs.writeFileSync(tty, "");
        const now = Date.now();
        fs.utimesSync(tty, new Date(now - 4 * 24 * 3600_000), new Date(now - 5_000));
        expect(getTtyIdleMs("pts/7", now, dev)).toBeGreaterThan(4 * 24 * 3600_000 - 2_000);
        // Someone types: the terminal is read from
        fs.utimesSync(tty, new Date(now - 60_000), new Date(now - 5_000));
        expect(getTtyIdleMs("pts/7", now, dev)).toBeLessThan(62_000);
      } finally {
        fs.rmSync(dev, { recursive: true, force: true });
      }
    });

    it("picks the session someone is typing in and ignores forgotten ones", () => {
      const procs = [
        { pid: 10, tty: null, line: "10 1 ? agy agy --daemon" },
        { pid: 20, tty: "pts/7", line: "20 1 pts/7 agy agy --conversation 84dbc716" },
        { pid: 30, tty: "pts/2", line: "30 1 pts/2 agy agy" }
      ];
      const idle: Record<string, number | null> = { "pts/7": 4 * 24 * 3600_000, "pts/2": 2 * 60_000 };
      expect(pickActiveSession(procs, 15, (tty) => idle[tty] ?? null)).toMatchObject({ pid: 30, tty: "pts/2", idleMs: 120_000 });
      // Only the forgotten one is left: nothing in the way
      expect(pickActiveSession(procs.slice(0, 2), 15, (tty) => idle[tty] ?? null)).toBeNull();
      // A terminal that cannot be read is assumed to be in use
      expect(pickActiveSession(procs.slice(1, 2), 15, () => null)).toMatchObject({ pid: 20, idleMs: null });
    });
  });
});
