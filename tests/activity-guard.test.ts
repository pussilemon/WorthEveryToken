import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execa } from "execa";
import {
  isInsideQuietHours,
  hasRecentRepoEdits,
  hasRecentAiLogWrites,
  checkUserActivity
} from "../src/scheduler/activity-guard.js";
import { GlobalConfigSchema, type WetGlobalConfig } from "../src/config/schema.js";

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

  describe("isInsideQuietHours", () => {
    it("should return true when quiet hours are disabled", () => {
      const now = new Date("2026-11-25T14:00:00Z"); // Wednesday 14:00
      const quiet = {
        enabled: false,
        start: "22:00",
        end: "08:00",
        allow_daytime_if_expiring_within_hours: 6
      };
      expect(isInsideQuietHours(now, quiet)).toBe(true);
    });

    it("should return true on weekends regardless of hour", () => {
      // 2026-11-28 is Saturday
      const saturdayNoon = new Date("2026-11-28T12:00:00Z");
      const quiet = {
        enabled: true,
        start: "22:00",
        end: "08:00",
        allow_daytime_if_expiring_within_hours: 6
      };
      expect(isInsideQuietHours(saturdayNoon, quiet)).toBe(true);

      // 2026-11-29 is Sunday
      const sundayNoon = new Date("2026-11-29T15:00:00Z");
      expect(isInsideQuietHours(sundayNoon, quiet)).toBe(true);
    });

    it("should return true during nighttime window across midnight", () => {
      // Wednesday at 23:30 (local time)
      const lateNight = new Date(2026, 10, 25, 23, 30, 0); // Month is 0-indexed: 10 = Nov
      const quiet = {
        enabled: true,
        start: "22:00",
        end: "08:00",
        allow_daytime_if_expiring_within_hours: 6
      };
      expect(isInsideQuietHours(lateNight, quiet)).toBe(true);

      // Early morning at 05:00
      const earlyMorning = new Date(2026, 10, 25, 5, 0, 0);
      expect(isInsideQuietHours(earlyMorning, quiet)).toBe(true);
    });

    it("should return false during daytime on a weekday", () => {
      // Wednesday at 14:00 (local time)
      const daytime = new Date(2026, 10, 25, 14, 0, 0);
      const quiet = {
        enabled: true,
        start: "22:00",
        end: "08:00",
        allow_daytime_if_expiring_within_hours: 6
      };
      expect(isInsideQuietHours(daytime, quiet)).toBe(false);
    });

    it("should return true during daytime if expiring within allow_daytime_if_expiring_within_hours", () => {
      const daytime = new Date(2026, 10, 25, 14, 0, 0);
      const quiet = {
        enabled: true,
        start: "22:00",
        end: "08:00",
        allow_daytime_if_expiring_within_hours: 6
      };
      // Quota expires in 4 hours (< 6h limit)
      expect(isInsideQuietHours(daytime, quiet, 4)).toBe(true);
      // Quota expires in 12 hours (> 6h limit)
      expect(isInsideQuietHours(daytime, quiet, 12)).toBe(false);
    });
  });

  describe("hasRecentRepoEdits", () => {
    it("should return false when repo is clean and idle", async () => {
      // Fake old mtime
      const oldTime = new Date(Date.now() - 3600_000); // 1 hour ago
      fs.utimesSync(path.join(tmpRepo, "README.md"), oldTime, oldTime);

      const hasEdits = await hasRecentRepoEdits(tmpRepo, 10);
      expect(hasEdits).toBe(false);
    });

    it("should return false when dirty uncommitted files are older than recentEditMinutes", async () => {
      const dirtyFilePath = path.join(tmpRepo, "old_wip.ts");
      fs.writeFileSync(dirtyFilePath, "const old = true;", "utf-8");

      // Backdate mtime by 2 hours (120 minutes > 10 minute threshold)
      const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
      fs.utimesSync(dirtyFilePath, twoHoursAgo, twoHoursAgo);

      // Backdate committed files too
      fs.utimesSync(path.join(tmpRepo, "README.md"), twoHoursAgo, twoHoursAgo);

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
      const oldTime = new Date(Date.now() - 3600_000);
      fs.utimesSync(path.join(tmpRepo, "README.md"), oldTime, oldTime);

      const nestedDir = path.join(tmpRepo, "src", "nested");
      fs.mkdirSync(nestedDir, { recursive: true });
      const deepFile = path.join(nestedDir, "deep.ts");
      fs.writeFileSync(deepFile, "export const v = 1;\n", "utf-8");
      await execa("git", ["add", "."], { cwd: tmpRepo });
      await execa("git", ["commit", "-m", "add nested file"], { cwd: tmpRepo });
      // Explicitly backdate directory mtime (simulating editing an already-committed nested file)
      fs.utimesSync(path.join(tmpRepo, "src"), oldTime, oldTime);
      fs.utimesSync(nestedDir, oldTime, oldTime);

      expect(await hasRecentRepoEdits(tmpRepo, 10)).toBe(true);

      // Once deepFile itself is old too, repo is idle
      fs.utimesSync(deepFile, oldTime, oldTime);
      expect(await hasRecentRepoEdits(tmpRepo, 10)).toBe(false);
    });
  });

  describe("multi-provider AI log detection & timezone quiet hours", () => {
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

    it("should evaluate isInsideQuietHours honoring explicit IANA timezone (e.g. UTC)", () => {
      // 2026-11-25T23:30:00Z is Wednesday 23:30 UTC (inside 22:00-08:00 UTC) and Wednesday 18:30 EST (outside)
      const instant = new Date("2026-11-25T23:30:00Z");
      expect(
        isInsideQuietHours(instant, { enabled: true, start: "22:00", end: "08:00", timezone: "UTC" })
      ).toBe(true);
      expect(
        isInsideQuietHours(instant, {
          enabled: true,
          start: "22:00",
          end: "08:00",
          timezone: "America/New_York"
        })
      ).toBe(false);
    });
  });

  describe("checkUserActivity", () => {
    const createTestConfig = (): WetGlobalConfig =>
      GlobalConfigSchema.parse({
        provider: "custom",
        schedule: {
          quiet_hours: {
            enabled: false,
            start: "22:00",
            end: "08:00",
            allow_daytime_if_expiring_within_hours: 6
          }
        }
      });

    it("should yield when active repo edits are detected", async () => {
      fs.writeFileSync(path.join(tmpRepo, "draft.txt"), "Human is typing here...", "utf-8");
      const config = createTestConfig();

      const result = await checkUserActivity(tmpRepo, "custom", config);
      expect(result.active).toBe(true);
      expect(result.reason).toBe("Active human edits in repository");
    });

    it("should return active: false when system is idle and quiet hours satisfied", async () => {
      const oldTime = new Date(Date.now() - 3600_000);
      fs.utimesSync(path.join(tmpRepo, "README.md"), oldTime, oldTime);

      const config = createTestConfig();

      const result = await checkUserActivity(tmpRepo, "custom", config);
      expect(result.active).toBe(false);
    });
  });
});
