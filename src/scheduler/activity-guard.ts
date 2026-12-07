import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execa } from "execa";
import type { ProviderId, WetGlobalConfig } from "../config/schema.js";
import { logger } from "../utils/logger.js";
import { getZonedDateParts } from "../utils/time.js";
import { getProviderHome } from "../utils/provider-home.js";

export interface ActivityCheckResult {
  active: boolean;
  reason?: string;
}

const EXCLUDED_WORKTREE_PATTERN =
  /\.wet|wet-worktrees|wet-audit-worktree|wet-audit-head|--wet-|-wet-worktrees-|-wet-audit-/;

const GENERIC_INTERPRETERS = new Set([
  "node", "nodejs", "bun", "deno", "npx", "pnpm", "npm", "yarn", "python", "python3", "uv", "uvx",
  "ruby", "perl", "php", "java", "bash", "sh", "zsh", "fish", "env", "docker", "podman"
]);

export interface ProviderProcess {
  pid: number;
  /** Controlling terminal as printed by ps (e.g. "pts/3"), or null when the process has none */
  tty: string | null;
  line: string;
}

/**
 * Finds processes of the provider CLI that were not started by wet itself.
 * Expects the output of `ps -eo pid,ppid,tty,comm,args`.
 */
export function findProviderProcesses(psOutput: string, targetToken: string, selfPid: number): ProviderProcess[] {
  const cliRegex = new RegExp(`(^|[\\s/])${targetToken}(\\s|$)`, "i");
  const rows: Array<{ pid: number; ppid: number; tty: string; comm: string; cmdArgs: string; line: string }> = [];

  for (const line of psOutput.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const pid = parseInt(parts[0] ?? "", 10);
    const ppid = parseInt(parts[1] ?? "", 10);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    rows.push({ pid, ppid, tty: parts[2] ?? "?", comm: parts[3] ?? "", cmdArgs: parts.slice(4).join(" "), line: trimmed });
  }

  // Everything below our own process is an agent we launched, never the user
  const parentOf = new Map(rows.map((r) => [r.pid, r.ppid]));
  const isOwnDescendant = (pid: number): boolean => {
    let current: number | undefined = pid;
    for (let depth = 0; depth < 64 && current !== undefined && current > 1; depth++) {
      if (current === selfPid) return true;
      current = parentOf.get(current);
    }
    return false;
  };

  const found: ProviderProcess[] = [];
  for (const row of rows) {
    if (isOwnDescendant(row.pid)) continue;

    // Exclude ONLY our own wet daemon/runner commands (not arbitrary repos containing "wet" in cwd)
    if (
      /\bwet\s+(?:watch|run|audit|probe|status|arm|disarm|doctor)\b/i.test(row.cmdArgs) ||
      /[\\/](?:dist|src)[\\/]cli\.(?:js|ts)\s+(?:watch|run|audit)\b/i.test(row.cmdArgs) ||
      row.cmdArgs.includes("--output-format stream-json") ||
      /\bvitest\b/i.test(row.cmdArgs)
    ) {
      continue;
    }

    if (cliRegex.test(row.comm) || cliRegex.test(row.cmdArgs)) {
      // Headless wet workers left behind by another wet process
      if (/\s(-p|--print)\s/.test(row.cmdArgs) && row.cmdArgs.includes("<WET_")) continue;
      found.push({ pid: row.pid, tty: row.tty === "?" || row.tty === "-" ? null : row.tty, line: row.line });
    }
  }
  return found;
}

/**
 * Milliseconds since the terminal last saw input or output, like the IDLE column of `w`.
 * Returns null when it cannot be measured.
 */
export function getTtyIdleMs(tty: string, nowMs = Date.now()): number | null {
  try {
    const stat = fs.statSync(path.join("/dev", tty));
    return Math.max(0, nowMs - Math.max(stat.atimeMs, stat.mtimeMs));
  } catch {
    return null;
  }
}

/**
 * True when the user is working in an interactive session of the provider CLI right now. A session
 * left open in a terminal that nobody touched for `idleMinutes` does not count: otherwise a
 * forgotten terminal would keep wet from ever running.
 */
export async function hasInteractiveCliProcess(
  provider: ProviderId,
  customBinary?: string,
  idleMinutes = 15
): Promise<boolean> {
  try {
    const customName = customBinary ? path.basename(customBinary) : null;
    // A custom provider started through a generic interpreter cannot be told apart from any
    // other program of the user: only a dedicated CLI name is a usable signal.
    const targetToken =
      provider === "custom"
        ? customName && !GENERIC_INTERPRETERS.has(customName.toLowerCase())
          ? customName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          : null
        : provider;
    if (!targetToken) return false;

    const { stdout } = await execa("ps", ["-eo", "pid,ppid,tty,comm,args"], { timeout: 3000 });
    for (const proc of findProviderProcesses(stdout, targetToken, process.pid)) {
      // No terminal: an IDE or app helper. Whether a human is behind it shows in the session logs.
      if (!proc.tty) continue;
      const idleMs = getTtyIdleMs(proc.tty);
      if (idleMs === null || idleMs < idleMinutes * 60_000) {
        logger.debug({ line: proc.line, idleMs }, "Detected active interactive AI process");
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
      if (findRecentFileInDir(path.join(getProviderHome("claude"), "projects"), thresholdMs, [".jsonl"])) {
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
      if (findRecentFileInDir(path.join(getProviderHome("codex"), "sessions"), thresholdMs, [".jsonl"])) {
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

/**
 * True when the developer worked in this checkout during the last `idleMinutes`: a file with
 * uncommitted changes was saved, or HEAD moved (commit, checkout, pull, rebase...).
 *
 * Only what Git considers part of the project counts. Build output, caches, logs and editor state
 * are usually git-ignored and keep changing while nobody is at the keyboard (a dev server, an IDE
 * left open): looking at them would keep wet from ever running.
 */
export async function hasRecentRepoEdits(repoPath: string, idleMinutes = 10): Promise<boolean> {
  try {
    const thresholdMs = Date.now() - idleMinutes * 60_000;

    // 1. Uncommitted changes (tracked and untracked, not ignored) saved recently.
    //    --no-optional-locks: a background check must never take the index lock from the user.
    const { stdout } = await execa("git", ["--no-optional-locks", "status", "--porcelain", "-uall", "-z"], {
      cwd: repoPath,
      timeout: 15_000
    });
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

      // If rename/copy, the next token in -z is the original path
      if ((status.includes("R") || status.includes("C")) && i + 1 < rawParts.length) {
        i++;
      }
    }

    for (const relPath of pathsToCheck) {
      try {
        const stats = fs.statSync(path.resolve(repoPath, relPath));
        if (stats.mtimeMs >= thresholdMs) {
          logger.debug({ relPath, mtimeMs: stats.mtimeMs, thresholdMs }, "Detected active recent repo edit");
          return true;
        }
      } catch {
        // Deleted files have no mtime: the HEAD log below covers what was done with them
      }
    }

    // 2. HEAD of this checkout moved recently. wet works in its own worktrees, which keep their
    //    own HEAD logs, so this file only changes when the developer does something.
    const { stdout: headLogPath } = await execa("git", ["rev-parse", "--git-path", "logs/HEAD"], {
      cwd: repoPath,
      timeout: 5000
    });
    try {
      const headLog = path.resolve(repoPath, headLogPath.trim());
      if (fs.statSync(headLog).mtimeMs >= thresholdMs) {
        logger.debug({ headLog }, "Detected recent Git activity in the user's checkout");
        return true;
      }
    } catch {
      // No reflog (disabled or brand-new repository)
    }
  } catch {
    // Not a Git repository or Git unavailable: nothing to go by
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
  const interactiveCli = await hasInteractiveCliProcess(
    provider,
    config.custom_provider?.binary,
    config.schedule.user_idle_minutes
  );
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
