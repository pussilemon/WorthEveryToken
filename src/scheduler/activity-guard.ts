import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execa } from "execa";
import type { ProviderId, WetGlobalConfig } from "../config/schema.js";
import { logger } from "../utils/logger.js";
import { isWorkTime } from "./work-hours.js";
import { getAgyHome, getProviderHome } from "../utils/provider-home.js";
import { ownSessionIds, sessionIdOfFile } from "../utils/own-sessions.js";

export interface ActivityCheckResult {
  active: boolean;
  reason?: string;
  /** What exactly was found (which process, which file), so a forgotten session can be tracked down */
  detail?: string;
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
 * Milliseconds since a program last read keyboard input from the terminal, or null when it cannot
 * be measured. Only input counts (the access time of the device, like the IDLE column of `w`):
 * output says nothing about a person, and an agent's interface left open keeps redrawing its
 * screen for days after anyone last typed in it.
 */
export function getTtyIdleMs(tty: string, nowMs = Date.now(), devDir = "/dev"): number | null {
  try {
    const stat = fs.statSync(path.join(devDir, tty));
    return Math.max(0, nowMs - stat.atimeMs);
  } catch {
    return null;
  }
}

export interface InteractiveSession {
  pid: number;
  tty: string;
  /** Since the last keyboard input, or null when the terminal cannot be read */
  idleMs: number | null;
  line: string;
}

/**
 * The first session of the provider CLI that someone typed in during the last `idleMinutes` (or
 * whose terminal cannot be read: then it is assumed to be in use). A session left open in a
 * terminal nobody types in does not count, otherwise a forgotten terminal would keep wet from ever
 * running. Processes without a terminal (IDE or app helpers) are left to the session logs.
 */
export function pickActiveSession(
  processes: ProviderProcess[],
  idleMinutes: number,
  idleOf: (tty: string) => number | null = (tty) => getTtyIdleMs(tty)
): InteractiveSession | null {
  for (const proc of processes) {
    if (!proc.tty) continue;
    const idleMs = idleOf(proc.tty);
    if (idleMs === null || idleMs < idleMinutes * 60_000) return { pid: proc.pid, tty: proc.tty, idleMs, line: proc.line };
  }
  return null;
}

/** The session of the provider CLI the user is working in right now, if any (see pickActiveSession). */
export async function findInteractiveCliSession(
  provider: ProviderId,
  customBinary?: string,
  idleMinutes = 15
): Promise<InteractiveSession | null> {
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
    if (!targetToken) return null;

    const { stdout } = await execa("ps", ["-eo", "pid,ppid,tty,comm,args"], { timeout: 3000 });
    const session = pickActiveSession(findProviderProcesses(stdout, targetToken, process.pid), idleMinutes);
    if (session) logger.debug({ line: session.line, idleMs: session.idleMs }, "Detected active interactive AI process");
    return session;
  } catch {
    // If ps fails, ignore
    return null;
  }
}

export async function hasInteractiveCliProcess(provider: ProviderId, customBinary?: string, idleMinutes = 15): Promise<boolean> {
  return (await findInteractiveCliSession(provider, customBinary, idleMinutes)) !== null;
}

/** "4 min ago", "3h ago", "2 days ago": how long since something happened. */
function ago(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 90) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** The first file with one of `extensions` under `dir` changed after `thresholdMs`, or null. */
function findRecentFileInDir(
  dir: string,
  thresholdMs: number,
  extensions: string[],
  excludeWet = true,
  skip?: (file: string) => boolean
): string | null {
  if (!fs.existsSync(dir)) return null;
  if (excludeWet && EXCLUDED_WORKTREE_PATTERN.test(dir)) return null;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (excludeWet && (EXCLUDED_WORKTREE_PATTERN.test(entry.name) || EXCLUDED_WORKTREE_PATTERN.test(fullPath))) {
      continue;
    }

    if (entry.isDirectory()) {
      const found = findRecentFileInDir(fullPath, thresholdMs, extensions, excludeWet, skip);
      if (found) return found;
    } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext)) && !skip?.(fullPath)) {
      const stats = fs.statSync(fullPath);
      if (stats.mtimeMs > thresholdMs) {
        return fullPath;
      }
    }
  }
  return null;
}

/** A session log of the provider written in the last `userIdleMinutes`, or null. */
export function findRecentAiLog(userIdleMinutes = 15, provider?: ProviderId): string | null {
  try {
    const thresholdMs = Date.now() - userIdleMinutes * 60_000;
    const home = os.homedir();

    // 1. Claude projects JSONL logs (default if provider omitted for backward compatibility)
    if (!provider || provider === "claude") {
      const found = findRecentFileInDir(path.join(getProviderHome("claude"), "projects"), thresholdMs, [".jsonl"]);
      if (found) return found;
    }

    // 2. Agy CLI logs & conversations (SQLite files since agy 1.5.30; the ones wet started are not the user's)
    if (provider === "agy") {
      const agyDir = getAgyHome();
      const historyFile = path.join(agyDir, "history.jsonl");
      if (fs.existsSync(historyFile) && fs.statSync(historyFile).mtimeMs > thresholdMs) {
        return historyFile;
      }
      const own = ownSessionIds();
      const found = findRecentFileInDir(
        path.join(agyDir, "conversations"),
        thresholdMs,
        [".db", ".db-wal", ".pb", ".json", ".jsonl"],
        true,
        (file) => own.has(sessionIdOfFile(file))
      );
      if (found) return found;
    }

    // 3. Codex CLI session logs
    if (provider === "codex") {
      const found = findRecentFileInDir(path.join(getProviderHome("codex"), "sessions"), thresholdMs, [".jsonl"]);
      if (found) return found;
    }

    // 4. Gemini CLI temporary session logs
    if (provider === "gemini") {
      const found = findRecentFileInDir(path.join(home, ".gemini", "tmp"), thresholdMs, [".json", ".jsonl"]);
      if (found) return found;
    }

    return null;
  } catch {
    return null;
  }
}

export function hasRecentAiLogWrites(userIdleMinutes = 15, provider?: ProviderId): boolean {
  return findRecentAiLog(userIdleMinutes, provider) !== null;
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
  const session = await findInteractiveCliSession(provider, config.custom_provider?.binary, config.schedule.user_idle_minutes);
  if (session) {
    const typed = session.idleMs === null ? "terminal activity unknown" : `last keyboard input ${ago(session.idleMs)}`;
    return {
      active: true,
      reason: "Interactive AI CLI session detected",
      detail: `pid ${session.pid} on ${session.tty} (${typed}): ${session.line.split(/\s+/).slice(4).join(" ").slice(0, 120)}`
    };
  }

  // 2. Recent AI log writes (skip if ignoreAiLogs is true)
  if (!options?.ignoreAiLogs) {
    const recentLog = findRecentAiLog(config.schedule.user_idle_minutes, provider);
    if (recentLog) {
      let changed = "";
      try {
        changed = ` (changed ${ago(Date.now() - fs.statSync(recentLog).mtimeMs)})`;
      } catch {
        // Gone in the meantime
      }
      return { active: true, reason: "Recent human AI usage detected", detail: `${recentLog}${changed}` };
    }
  }

  // 3. Active editing on repository
  const recentRepoEdits = await hasRecentRepoEdits(repoPath, 10);
  if (recentRepoEdits) {
    return { active: true, reason: "Active human edits in repository" };
  }

  // 4. The hours left to the user (honoring the configured timezone)
  if (!isWorkTime(new Date(), config.schedule.work_hours, config.schedule.timezone, hoursUntilExpiry)) {
    return { active: true, reason: "Outside the working hours (left to you)" };
  }

  return { active: false };
}
