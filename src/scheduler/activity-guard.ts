import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execa } from "execa";
import type { ProviderId, WetGlobalConfig } from "../config/schema.js";
import { logger } from "../utils/logger.js";
import { getZonedDateParts } from "../utils/time.js";

export interface ActivityCheckResult {
  active: boolean;
  reason?: string;
}

const EXCLUDED_WORKTREE_PATTERN =
  /\.wet|wet-worktrees|wet-audit-worktree|wet-audit-head|--wet-|-wet-worktrees-|-wet-audit-/;

export async function hasInteractiveCliProcess(
  provider: ProviderId,
  customBinary?: string
): Promise<boolean> {
  try {
    const { stdout } = await execa("ps", ["-eo", "pid,ppid,comm,args"], { timeout: 3000 });
    const currentPid = process.pid;
    const lines = stdout.split("\n");

    const targetToken =
      provider === "custom"
        ? customBinary
          ? path.basename(customBinary).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          : null
        : provider;

    if (!targetToken) {
      return false;
    }

    const cliRegex = new RegExp(`(^|[\\s/])${targetToken}(\\s|$)`, "i");

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      const pid = parseInt(parts[0] ?? "0", 10);
      const ppid = parseInt(parts[1] ?? "0", 10);
      const comm = parts[2] ?? "";
      const cmdArgs = parts.slice(3).join(" ");

      // Exclude self and child process spawned directly by current PID
      if (pid === currentPid || ppid === currentPid) continue;

      // Exclude ONLY our own wet daemon/runner commands (not arbitrary repos containing "wet" in cwd)
      if (
        /\bwet\s+(?:watch|run|audit|probe|status|arm|disarm)\b/i.test(cmdArgs) ||
        /[\\/](?:dist|src)[\\/]cli\.(?:js|ts)\s+(?:watch|run|audit)\b/i.test(cmdArgs) ||
        cmdArgs.includes("--output-format stream-json") ||
        /\bvitest\b/i.test(cmdArgs)
      ) {
        continue;
      }

      if (cliRegex.test(comm) || cliRegex.test(cmdArgs)) {
        // Do not confuse non-interactive wet worker invocations (containing AGY_HEADLESS / -p / --print)
        if (/\s(-p|--print)\s/.test(cmdArgs) && cmdArgs.includes("<WET_")) {
          continue;
        }
        logger.debug({ line: trimmed }, "Detected active interactive AI process");
        return true;
      }
    }
  } catch {
    // If ps fails, ignore
  }
  return false;
}

function findRecentFileInDir(dir: string, thresholdMs: number, extensions: string[], excludeWet = true): boolean {
  if (!fs.existsSync(dir)) return false;
  if (excludeWet && EXCLUDED_WORKTREE_PATTERN.test(dir)) return false;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (excludeWet && (EXCLUDED_WORKTREE_PATTERN.test(entry.name) || EXCLUDED_WORKTREE_PATTERN.test(fullPath))) {
      continue;
    }

    if (entry.isDirectory()) {
      if (findRecentFileInDir(fullPath, thresholdMs, extensions, excludeWet)) {
        return true;
      }
    } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) {
      const stats = fs.statSync(fullPath);
      if (stats.mtimeMs > thresholdMs) {
        return true;
      }
    }
  }
  return false;
}

export function hasRecentAiLogWrites(userIdleMinutes = 15, provider?: ProviderId): boolean {
  try {
    const thresholdMs = Date.now() - userIdleMinutes * 60_000;
    const home = os.homedir();

    // 1. Claude projects JSONL logs (default if provider omitted for backward compatibility)
    if (!provider || provider === "claude") {
      if (findRecentFileInDir(path.join(home, ".claude", "projects"), thresholdMs, [".jsonl"])) {
        return true;
      }
    }

    // 2. Agy CLI logs & conversations
    if (provider === "agy") {
      const agyDir = path.join(home, ".gemini", "antigravity-cli");
      const historyFile = path.join(agyDir, "history.jsonl");
      if (fs.existsSync(historyFile) && fs.statSync(historyFile).mtimeMs > thresholdMs) {
        return true;
      }
      if (findRecentFileInDir(path.join(agyDir, "conversations"), thresholdMs, [".pb", ".json", ".jsonl"])) {
        return true;
      }
    }

    // 3. Codex CLI session logs
    if (provider === "codex") {
      if (findRecentFileInDir(path.join(home, ".codex", "sessions"), thresholdMs, [".jsonl"])) {
        return true;
      }
    }

    // 4. Gemini CLI temporary session logs
    if (provider === "gemini") {
      if (findRecentFileInDir(path.join(home, ".gemini", "tmp"), thresholdMs, [".json", ".jsonl"])) {
        return true;
      }
    }

    return false;
  } catch {
    return false;
  }
}

export async function hasRecentRepoEdits(repoPath: string, idleMinutes = 10): Promise<boolean> {
  try {
    const thresholdMs = Date.now() - idleMinutes * 60_000;

    // 1. Check uncommitted changes with null-delimiter (-z) and all untracked files (-uall)
    const { stdout } = await execa(
      "git",
      ["status", "--porcelain", "-uall", "-z"],
      { cwd: repoPath, timeout: 5000 }
    );
    const rawParts = stdout.split("\0");
    const pathsToCheck: string[] = [];

    for (let i = 0; i < rawParts.length; i++) {
      const entry = rawParts[i];
      if (!entry || entry.trim().length === 0) continue;

      const status = entry.slice(0, 2);
      const filePath = entry.slice(3);

      if (filePath && !filePath.startsWith(".wet")) {
        pathsToCheck.push(filePath);
      }

      // If rename/copy, the next token in -z is the target path
      if ((status.includes("R") || status.includes("C")) && i + 1 < rawParts.length) {
        i++;
        const nextPath = rawParts[i];
        if (nextPath && !nextPath.startsWith(".wet")) {
          pathsToCheck.push(nextPath);
        }
      }
    }

    for (const relPath of pathsToCheck) {
      const fullPath = path.resolve(repoPath, relPath);
      try {
        if (fs.existsSync(fullPath)) {
          const stats = fs.statSync(fullPath);
          if (stats.mtimeMs >= thresholdMs) {
            logger.debug({ relPath, mtimeMs: stats.mtimeMs, thresholdMs }, "Detected active recent repo edit");
            return true;
          }
        }
      } catch {
        // Ignore file access errors
      }
    }

    // 2. Recursively check recent mtime on committed working-tree files (excluding .git, .wet, node_modules, dist)
    const ignoredDirs = new Set([".git", ".wet", "node_modules", ".venv", "venv", "dist"]);
    const hasRecentFileInTree = (dir: string, depth: number): boolean => {
      if (depth > 8) return false;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        if (ignoredDirs.has(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        try {
          if (entry.isDirectory()) {
            if (hasRecentFileInTree(fullPath, depth + 1)) return true;
          } else if (entry.isFile()) {
            const stats = fs.statSync(fullPath);
            if (stats.mtimeMs >= thresholdMs) {
              return true;
            }
          }
        } catch {
          // Ignore access errors
        }
      }
      return false;
    };

    if (hasRecentFileInTree(repoPath, 0)) {
      return true;
    }
  } catch {
    // Ignore git errors
  }
  return false;
}

export interface QuietHoursOptions {
  enabled: boolean;
  start: string;
  end: string;
  allowDaytimeIfExpiringWithinHours?: number;
  allow_daytime_if_expiring_within_hours?: number;
  timezone?: string;
}

export function isInsideQuietHours(
  now: Date,
  quietHours: QuietHoursOptions,
  hoursUntilExpiry?: number | null
): boolean {
  if (!quietHours.enabled) {
    return true;
  }

  const parts = getZonedDateParts(now, quietHours.timezone ?? "local");

  // Weekends are always quiet hours
  if (parts.dayOfWeek === 0 || parts.dayOfWeek === 6) {
    return true;
  }

  const allowExpiringHours =
    quietHours.allowDaytimeIfExpiringWithinHours ??
    quietHours.allow_daytime_if_expiring_within_hours ??
    6;

  // If expiring very soon (e.g. <= 6h), daytime work is permitted
  if (
    hoursUntilExpiry !== null &&
    hoursUntilExpiry !== undefined &&
    hoursUntilExpiry <= allowExpiringHours
  ) {
    return true;
  }

  const currentMinutes = parts.hour * 60 + parts.minute;

  const [startHStr, startMStr] = quietHours.start.split(":");
  const startMinutes = parseInt(startHStr ?? "22", 10) * 60 + parseInt(startMStr ?? "0", 10);

  const [endHStr, endMStr] = quietHours.end.split(":");
  const endMinutes = parseInt(endHStr ?? "8", 10) * 60 + parseInt(endMStr ?? "0", 10);

  // If spans across midnight (e.g. 22:00 -> 08:00)
  if (startMinutes > endMinutes) {
    return currentMinutes >= startMinutes || currentMinutes < endMinutes;
  }

  return currentMinutes >= startMinutes && currentMinutes < endMinutes;
}

export interface CheckUserActivityOptions {
  ignoreAiLogs?: boolean;
}

export async function checkUserActivity(
  repoPath: string,
  provider: ProviderId,
  config: WetGlobalConfig,
  hoursUntilExpiry?: number | null,
  options?: CheckUserActivityOptions
): Promise<ActivityCheckResult> {
  // 1. Interactive CLI process check
  const interactiveCli = await hasInteractiveCliProcess(provider, config.custom_provider?.binary);
  if (interactiveCli) {
    return { active: true, reason: "Interactive AI CLI session detected" };
  }

  // 2. Recent AI log writes (skip if ignoreAiLogs is true)
  if (!options?.ignoreAiLogs) {
    const recentAiLogs = hasRecentAiLogWrites(config.schedule.user_idle_minutes, provider);
    if (recentAiLogs) {
      return { active: true, reason: "Recent human AI usage detected" };
    }
  }

  // 3. Active editing on repository
  const recentRepoEdits = await hasRecentRepoEdits(repoPath, 10);
  if (recentRepoEdits) {
    return { active: true, reason: "Active human edits in repository" };
  }

  // 4. Quiet hours check (honoring configured timezone)
  const quietHoursConfig: QuietHoursOptions = {
    ...config.schedule.quiet_hours,
    timezone: config.schedule.timezone
  };
  const inQuietHours = isInsideQuietHours(new Date(), quietHoursConfig, hoursUntilExpiry);
  if (!inQuietHours) {
    return { active: true, reason: "Outside quiet hours window" };
  }

  return { active: false };
}
