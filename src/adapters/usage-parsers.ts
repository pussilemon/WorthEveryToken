import type { ProviderId, QuotaBucket } from "../config/schema.js";
import { getZonedDateParts, zonedWallTimeToUtc, isValidTimeZone } from "../utils/time.js";
import type { UsageSnapshot } from "./agent-adapter.js";

/**
 * Pure parsers for the usage/quota information each provider CLI really exposes.
 * Every parser is defensive: unknown shapes yield an empty bucket list, never an exception.
 */

const round2 = (n: number): number => Math.round(n * 100) / 100;
const clampPct = (n: number): number => Math.max(0, Math.min(100, round2(n)));

function toIso(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  let date: Date;
  if (typeof value === "number") {
    // Epoch seconds vs milliseconds
    date = new Date(value < 1e12 ? value * 1000 : value);
  } else if (typeof value === "string") {
    date = new Date(value);
  } else {
    return null;
  }
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Maps a provider window label ("5h", "weekly", "daily", "30d"...) to a duration in hours. */
export function windowLabelToHours(label: string | null | undefined): number | null {
  if (!label) return null;
  const l = label.trim().toLowerCase();
  if (l === "weekly" || l === "week" || l === "7d" || l === "seven_day") return 168;
  if (l === "daily" || l === "day" || l === "24h") return 24;
  if (l === "monthly" || l === "month" || l === "30d") return 720;
  if (l === "five_hour" || l === "session") return 5;
  const hours = l.match(/^(\d+(?:\.\d+)?)\s*h(?:ours?)?$/);
  if (hours?.[1]) return Number(hours[1]);
  const days = l.match(/^(\d+(?:\.\d+)?)\s*d(?:ays?)?$/);
  if (days?.[1]) return Number(days[1]) * 24;
  const minutes = l.match(/^(\d+(?:\.\d+)?)\s*m(?:in(?:utes?)?)?$/);
  if (minutes?.[1]) return Number(minutes[1]) / 60;
  return null;
}

function makeBucket(params: {
  id: string;
  durationHours: number;
  usedPct: number;
  resetAt: string | null;
  model?: string | null;
  group?: string | null;
  confidence?: "high" | "medium" | "low";
}): QuotaBucket {
  const isSub = params.durationHours < 24;
  return {
    id: params.id,
    role: isSub ? "sub_window" : "primary",
    scope: params.model ? "model" : "account",
    model: params.model ?? null,
    windowType: isSub ? "rolling" : "fixed",
    durationHours: params.durationHours,
    usedPct: clampPct(params.usedPct),
    resetAt: params.resetAt,
    confidence: params.confidence ?? "high",
    group: params.group ?? null
  };
}

/** Derives the flat legacy fields (weekly / 5h) of a snapshot from its buckets. */
export function buildSnapshot(
  provider: ProviderId,
  source: UsageSnapshot["source"],
  buckets: QuotaBucket[],
  extra: Partial<Pick<UsageSnapshot, "rawSnippet" | "detectedModel" | "plan" | "note" | "probedAt">> = {}
): UsageSnapshot {
  const primaries = buckets.filter((b) => b.role === "primary");
  const subs = buckets.filter((b) => b.role === "sub_window");
  // Prefer account-wide buckets; otherwise the most constrained one
  const pick = (list: QuotaBucket[]): QuotaBucket | null =>
    list.find((b) => b.scope === "account") ?? [...list].sort((a, b) => b.usedPct - a.usedPct)[0] ?? null;
  const primary = pick(primaries);
  const sub = pick(subs);
  return {
    provider,
    probedAt: extra.probedAt ?? new Date(),
    source,
    buckets,
    weeklyUsedPct: primary ? primary.usedPct : null,
    weeklyResetAt: primary?.resetAt ? new Date(primary.resetAt) : null,
    window5hUsedPct: sub ? sub.usedPct : null,
    window5hResetAt: sub?.resetAt ? new Date(sub.resetAt) : null,
    detectedModel: extra.detectedModel ?? null,
    rawSnippet: extra.rawSnippet,
    plan: extra.plan ?? null,
    note: extra.note
  };
}

// ---------------------------------------------------------------------------------------------
// Antigravity CLI: `agy usage --json`
// ---------------------------------------------------------------------------------------------

function modelFamilyOfGroup(groupName: string): string {
  const first = groupName.trim().toLowerCase().split(/\s+/)[0] ?? "";
  return first.replace(/[^a-z0-9.-]/g, "") || groupName.trim().toLowerCase();
}

export function parseAgyUsageJson(raw: string): QuotaBucket[] {
  let parsed: any;
  try {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start === -1 || end <= start) return parseAgyUsageText(raw);
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return parseAgyUsageText(raw);
  }

  const groups: any[] = Array.isArray(parsed?.command?.data?.groups) ? parsed.command.data.groups : [];
  if (groups.length === 0) {
    return typeof parsed?.response === "string" ? parseAgyUsageText(parsed.response) : [];
  }

  const multiGroup = groups.length > 1;
  const buckets: QuotaBucket[] = [];
  for (const group of groups) {
    const groupName = typeof group?.name === "string" ? group.name : "default";
    const family = modelFamilyOfGroup(groupName);
    for (const b of Array.isArray(group?.buckets) ? group.buckets : []) {
      const remaining = typeof b?.remaining_fraction === "number" ? b.remaining_fraction : null;
      const hours = windowLabelToHours(typeof b?.window === "string" ? b.window : null);
      if (remaining === null || hours === null) continue;
      buckets.push(
        makeBucket({
          id: typeof b.id === "string" ? b.id : `${family}-${b.window}`,
          durationHours: hours,
          usedPct: (1 - remaining) * 100,
          resetAt: toIso(b.reset_time),
          model: multiGroup ? family : null,
          group: groupName
        })
      );
    }
  }
  return buckets;
}

/** Fallback for the tab-separated text form: `Group\tWeekly Limit Remaining\t42%\t2026-12-12T22:54:45Z` */
export function parseAgyUsageText(text: string): QuotaBucket[] {
  const rows: Array<{ group: string; hours: number; remainingPct: number; resetAt: string | null }> = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length < 3) continue;
    const pct = cols.find((c) => /^\d+(?:\.\d+)?%$/.test(c));
    const name = (cols[1] ?? "").toLowerCase();
    if (!pct) continue;
    const hours = /week/.test(name)
      ? 168
      : /five hour|5[- ]?h/.test(name)
        ? 5
        : /daily|day/.test(name)
          ? 24
          : /month/.test(name)
            ? 720
            : null;
    if (hours === null) continue;
    const isoCol = cols.find((c) => /^\d{4}-\d{2}-\d{2}T/.test(c));
    rows.push({
      group: cols[0] || "default",
      hours,
      remainingPct: parseFloat(pct),
      resetAt: toIso(isoCol)
    });
  }
  const multiGroup = new Set(rows.map((r) => r.group)).size > 1;
  return rows.map((r) =>
    makeBucket({
      id: `${modelFamilyOfGroup(r.group)}-${r.hours}h`,
      durationHours: r.hours,
      usedPct: 100 - r.remainingPct,
      resetAt: r.resetAt,
      model: multiGroup ? modelFamilyOfGroup(r.group) : null,
      group: r.group
    })
  );
}

// ---------------------------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------------------------

const CLAUDE_WINDOW_KEYS: Array<{ key: string; id: string; hours: number; model: string | null }> = [
  { key: "five_hour", id: "session_5h", hours: 5, model: null },
  { key: "seven_day", id: "weekly_all", hours: 168, model: null },
  { key: "seven_day_opus", id: "weekly_opus", hours: 168, model: "opus" },
  { key: "seven_day_sonnet", id: "weekly_sonnet", hours: 168, model: "sonnet" }
];

/**
 * Plans with an Opus-only weekly limit let Sonnet draw on the "all models" limit. Expressing that
 * as a Sonnet bucket lets the planner fall back to Sonnet once Opus is spent.
 */
export function withClaudeFallbackModel(buckets: QuotaBucket[]): QuotaBucket[] {
  const all = buckets.find((b) => b.id === "weekly_all");
  const hasModelLimit = buckets.some((b) => b.scope === "model" && b.role === "primary");
  if (!all || !hasModelLimit || buckets.some((b) => b.model === "sonnet")) return buckets;
  return [...buckets, { ...all, id: "weekly_sonnet", scope: "model", model: "sonnet" }];
}

/**
 * Parses `cachedUsageUtilization` from Claude Code's own config file (`.claude.json`).
 * Claude Code refreshes that cache whenever `/usage` runs, so it is authoritative right after
 * a `claude -p "/usage"` probe.
 */
export function parseClaudeUsageCache(cache: unknown): { buckets: QuotaBucket[]; fetchedAtMs: number | null } {
  const c = cache as any;
  const util = c?.utilization;
  if (!util || typeof util !== "object") return { buckets: [], fetchedAtMs: null };

  const buckets: QuotaBucket[] = [];
  for (const def of CLAUDE_WINDOW_KEYS) {
    const w = util[def.key];
    if (!w || typeof w !== "object") continue;
    const used =
      typeof w.utilization_precise === "number"
        ? w.utilization_precise
        : typeof w.utilization === "number"
          ? w.utilization
          : null;
    if (used === null) continue;
    buckets.push(
      makeBucket({ id: def.id, durationHours: def.hours, usedPct: used, resetAt: toIso(w.resets_at), model: def.model })
    );
  }
  return { buckets, fetchedAtMs: typeof c.fetchedAtMs === "number" ? c.fetchedAtMs : null };
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

/** Parses reset stamps printed by `/usage`: "Dec 7, 5:50pm (Europe/Rome)", "6pm (Europe/Rome)", "Dec 13, 6pm". */
export function parseClaudeResetStamp(stamp: string, now: Date = new Date()): Date | null {
  const tzMatch = stamp.match(/\(([^)]+)\)/);
  const tz = tzMatch?.[1] && isValidTimeZone(tzMatch[1]) ? tzMatch[1] : "local";
  const body = stamp.replace(/\([^)]*\)/g, "").trim();

  const timeMatch = body.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*$/i);
  if (!timeMatch?.[1]) return null;
  let hour = parseInt(timeMatch[1], 10);
  const minute = timeMatch[2] ? parseInt(timeMatch[2], 10) : 0;
  const meridiem = timeMatch[3]?.toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;

  const nowParts = getZonedDateParts(now, tz);
  const dateMatch = body.match(/([A-Za-z]{3,})\.?\s+(\d{1,2})/);
  if (dateMatch?.[1] && dateMatch[2]) {
    const month = MONTHS[dateMatch[1].slice(0, 3).toLowerCase()];
    if (!month) return null;
    const day = parseInt(dateMatch[2], 10);
    let candidate = zonedWallTimeToUtc(nowParts.year, month, day, hour, minute, tz);
    // A reset is always in the future: a date that already passed belongs to next year
    if (candidate.getTime() < now.getTime() - 24 * 3600_000) {
      candidate = zonedWallTimeToUtc(nowParts.year + 1, month, day, hour, minute, tz);
    }
    return candidate;
  }

  let candidate = zonedWallTimeToUtc(nowParts.year, nowParts.month, nowParts.day, hour, minute, tz);
  if (candidate.getTime() <= now.getTime()) {
    candidate = zonedWallTimeToUtc(nowParts.year, nowParts.month, nowParts.day + 1, hour, minute, tz);
  }
  return candidate;
}

/**
 * Parses the human text printed by `claude -p "/usage"`:
 *   Current session: 13% used · resets Dec 7, 5:50pm (Europe/Rome)
 *   Current week (all models): 2% used · resets Dec 13, 6pm (Europe/Rome)
 *   Current week (Opus): 40% used · resets ...
 */
export function parseClaudeUsageText(text: string, now: Date = new Date()): QuotaBucket[] {
  const buckets: QuotaBucket[] = [];
  const lineRe = /Current\s+(session|week)(?:\s*\(([^)]*)\))?\s*:\s*(\d+(?:\.\d+)?)\s*%\s*used(?:[^\n]*?resets?\s+([^\n]+))?/gi;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(text)) !== null) {
    const kind = (m[1] ?? "").toLowerCase();
    const qualifier = (m[2] ?? "").toLowerCase();
    const used = parseFloat(m[3] ?? "0");
    const reset = m[4] ? parseClaudeResetStamp(m[4].trim(), now) : null;
    const resetAt = reset ? reset.toISOString() : null;
    if (kind === "session") {
      buckets.push(makeBucket({ id: "session_5h", durationHours: 5, usedPct: used, resetAt }));
    } else if (!qualifier || qualifier.includes("all")) {
      buckets.push(makeBucket({ id: "weekly_all", durationHours: 168, usedPct: used, resetAt }));
    } else {
      const model = qualifier.includes("opus") ? "opus" : qualifier.includes("sonnet") ? "sonnet" : qualifier.split(/\s+/)[0]!;
      buckets.push(makeBucket({ id: `weekly_${model}`, durationHours: 168, usedPct: used, resetAt, model }));
    }
  }
  return buckets;
}

export interface ClaudeRateLimitSignal {
  buckets: QuotaBucket[];
  rejected: boolean;
  rejectedWindow: "sub_window" | "primary" | null;
  resetAt: string | null;
}

/**
 * Extracts the last `rate_limit_event` of a `--output-format stream-json` transcript. Claude Code
 * emits one per request with the live utilization of every window, so each run doubles as a probe.
 */
export function parseClaudeRateLimitEvents(streamOutput: string): ClaudeRateLimitSignal | null {
  let last: any = null;
  for (const line of streamOutput.split("\n")) {
    if (!line.includes("rate_limit_event")) continue;
    try {
      const entry = JSON.parse(line.trim());
      if (entry?.type === "rate_limit_event" && entry.rate_limit_info) last = entry.rate_limit_info;
    } catch {
      // Partial line
    }
  }
  if (!last) return null;

  const buckets: QuotaBucket[] = [];
  const windows = last.unifiedWindows && typeof last.unifiedWindows === "object" ? last.unifiedWindows : {};
  for (const def of CLAUDE_WINDOW_KEYS) {
    const w = windows[def.key];
    if (!w || typeof w.utilization !== "number") continue;
    buckets.push(
      makeBucket({
        id: def.id,
        durationHours: def.hours,
        // utilization is a 0..1 fraction here
        usedPct: w.utilization <= 1.5 ? w.utilization * 100 : w.utilization,
        resetAt: toIso(w.resetsAt),
        model: def.model
      })
    );
  }

  const rejectedKey = Object.keys(windows).find((k) => windows[k]?.status === "rejected");
  const rejected = last.status === "rejected" || rejectedKey !== undefined;
  const typeKey = String(rejectedKey ?? last.rateLimitType ?? "");
  return {
    buckets,
    rejected,
    rejectedWindow: rejected ? (typeKey.includes("seven_day") || typeKey.includes("week") ? "primary" : "sub_window") : null,
    resetAt: toIso(rejectedKey ? windows[rejectedKey]?.resetsAt : last.resetsAt)
  };
}

// ---------------------------------------------------------------------------------------------
// Codex CLI: rate limit snapshots stored in session rollout files
// ---------------------------------------------------------------------------------------------

export function parseCodexRolloutRateLimits(jsonl: string, now: Date = new Date()): QuotaBucket[] {
  let latest: { limits: any; at: Date } | null = null;
  for (const line of jsonl.split("\n")) {
    if (!line.includes("rate_limits")) continue;
    try {
      const entry = JSON.parse(line.trim());
      const limits = entry?.payload?.rate_limits ?? entry?.rate_limits ?? entry?.payload?.info?.rate_limits;
      if (limits && typeof limits === "object") {
        const at = entry.timestamp ? new Date(entry.timestamp) : now;
        latest = { limits, at: Number.isNaN(at.getTime()) ? now : at };
      }
    } catch {
      // Partial line
    }
  }
  if (!latest) return [];

  const buckets: QuotaBucket[] = [];
  for (const key of ["primary", "secondary"]) {
    const w = latest.limits[key];
    if (!w || typeof w.used_percent !== "number") continue;
    const minutes = typeof w.window_minutes === "number" ? w.window_minutes : key === "primary" ? 300 : 10080;
    let resetAt: string | null = null;
    if (typeof w.resets_at === "number" || typeof w.resets_at === "string") {
      resetAt = toIso(w.resets_at);
    } else if (typeof w.resets_in_seconds === "number") {
      resetAt = new Date(latest.at.getTime() + w.resets_in_seconds * 1000).toISOString();
    }
    const expired = resetAt !== null && new Date(resetAt).getTime() <= now.getTime();
    buckets.push(
      makeBucket({
        id: minutes < 1440 ? `rolling_${Math.round(minutes / 60)}h` : minutes >= 43200 ? "monthly" : "weekly_all",
        durationHours: minutes / 60,
        // A window whose reset already passed has been refilled since the snapshot was taken
        usedPct: expired ? 0 : w.used_percent,
        resetAt: expired ? null : resetAt,
        confidence: now.getTime() - latest.at.getTime() > 6 * 3600_000 ? "medium" : "high"
      })
    );
  }
  return buckets;
}
