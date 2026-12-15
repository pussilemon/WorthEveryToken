import fs from "node:fs";
import path from "node:path";
import { getGlobalWetDir } from "../config/global-store.js";
import { writeFileAtomic } from "./fs.js";

/**
 * The agent sessions wet started itself. Some providers keep every conversation in one folder,
 * named by id, whoever started it: these ids tell wet's own work apart from the user's, so wet does
 * not step aside for itself after a wave.
 */
const KEEP_MS = 3 * 24 * 3600_000;

function ownSessionsFile(): string {
  return path.join(getGlobalWetDir(), "own-sessions.json");
}

function loadOwnSessions(): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(ownSessionsFile(), "utf-8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function recordOwnSessions(ids: Array<string | null | undefined>, now = Date.now()): void {
  const valid = ids.filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9-]{8,}$/.test(id));
  if (valid.length === 0) return;
  const all = loadOwnSessions();
  for (const [id, at] of Object.entries(all)) {
    if (!(now - Date.parse(at) < KEEP_MS)) delete all[id];
  }
  for (const id of valid) all[id] = new Date(now).toISOString();
  try {
    writeFileAtomic(ownSessionsFile(), JSON.stringify(all, null, 2));
  } catch {
    // Not worth failing a run for: at worst wet steps aside once for its own session
  }
}

export function ownSessionIds(): Set<string> {
  return new Set(Object.keys(loadOwnSessions()));
}

/** The id a session file is named after: "<id>.db", "<id>.db-wal"... */
export function sessionIdOfFile(file: string): string {
  return path.basename(file).split(".")[0] ?? "";
}

/** Session files in `dir` created at or after `sinceMs` (the sessions a run of wet just started). */
export function sessionsCreatedSince(dir: string, sinceMs: number): string[] {
  try {
    const ids = new Set<string>();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const stats = fs.statSync(path.join(dir, entry.name));
      const born = stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.ctimeMs;
      if (born >= sinceMs) ids.add(sessionIdOfFile(entry.name));
    }
    return [...ids].filter(Boolean);
  } catch {
    return [];
  }
}
