import { parseLenientJson } from "../utils/lenient-json.js";
import {
  TaskDigestSchema,
  type TaskDigest,
  type ProviderId,
  type WetGlobalConfig,
  type QuotaBucket
} from "../config/schema.js";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getZonedDateParts, zonedWallTimeToUtc } from "../utils/time.js";
import { logger } from "../utils/logger.js";

export interface AgentExecutionOptions {
  cwd?: string;
  timeoutSec?: number;
  deadlineAt?: Date;
  maxTurns?: number;
  maxBudgetUsd?: number;
  model?: string;
  extraFlags?: string[];
  allowedTools?: string;
  phase?: "audit" | "execute" | "repair";
  taskId?: string;
  onChunk?: (chunk: string) => void;
  /** Raw transcript of the provider run is written here (for post-mortem debugging) */
  logFile?: string;
}

export interface ExecutionResult {
  exitCode: number;
  status: "DONE" | "BLOCKED" | "FAILED" | "RATE_LIMITED";
  digest: TaskDigest | null;
  output: string;
  error?: string;
  blockedReason?: string;
  rateLimitReset?: string;
  rateLimitType?: "5h" | "weekly";
  metrics?: {
    durationMs: number;
    estimatedCostUsd?: number;
  };
  /** Live quota state observed while the provider ran (when the CLI reports it) */
  observedBuckets?: QuotaBucket[];
}

export interface UsageSnapshot {
  provider: ProviderId;
  probedAt: Date;
  source: "cli_probe" | "rate_limit_learned" | "rate_limit_header" | "local_logs" | "benchmark_preset" | "fallback_manual";
  buckets: QuotaBucket[];
  weeklyUsedPct: number | null;
  weeklyResetAt: Date | null;
  window5hUsedPct: number | null;
  window5hResetAt: Date | null;
  detectedModel?: string | null;
  rawSnippet?: string;
  /** Subscription plan reported by the provider, when known (e.g. "claude_pro") */
  plan?: string | null;
  /** Human readable explanation when the probe could not read the quota */
  note?: string;
}

export interface AgentAdapter {
  readonly provider: ProviderId;
  checkInstalled(): Promise<{ available: boolean; version?: string; binaryPath?: string }>;
  getTopModelProfile(config: WetGlobalConfig): { model: string; effort?: string; extraFlags: string[] };
  probeUsage(): Promise<UsageSnapshot>;
  runAudit(prompt: string, workdir: string, options?: AgentExecutionOptions): Promise<ExecutionResult>;
  runTask(prompt: string, workdir: string, options?: AgentExecutionOptions): Promise<ExecutionResult>;
  runRepair(prompt: string, workdir: string, options?: AgentExecutionOptions): Promise<ExecutionResult>;
}

export function extractTextFromClaudeStream(rawOutput: string): { text: string; costUsd?: number } {
  const lines = rawOutput.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  let parsedJsonLinesCount = 0;
  let resultText = "";
  let assistantText = "";
  let costUsd: number | undefined;

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      parsedJsonLinesCount++;

      if (entry.type === "result") {
        if (typeof entry.result === "string" && entry.result.trim().length > 0) {
          resultText = entry.result;
        }
        if (typeof entry.total_cost_usd === "number") {
          costUsd = entry.total_cost_usd;
        }
      } else if (entry.type === "assistant" && Array.isArray(entry.message?.content)) {
        for (const block of entry.message.content) {
          if (block.type === "text" && typeof block.text === "string") {
            assistantText += block.text + "\n";
          }
        }
      }
    } catch {
      // Not a JSON line, continue
    }
  }

  if (parsedJsonLinesCount === 0) {
    return { text: rawOutput };
  }

  let finalText = "";
  const trimmedAssistant = assistantText.trim();
  const trimmedResult = resultText.trim();

  if (trimmedAssistant && trimmedResult) {
    if (trimmedAssistant.includes(trimmedResult)) {
      finalText = trimmedAssistant;
    } else {
      finalText = trimmedAssistant + "\n" + trimmedResult;
    }
  } else if (trimmedAssistant) {
    finalText = trimmedAssistant;
  } else if (trimmedResult) {
    finalText = trimmedResult;
  } else {
    finalText = rawOutput;
  }

  return { text: finalText, costUsd };
}

/** The reasons shown as examples in the prompts: a CLI that echoes its prompt has not said them itself. */
const EXAMPLE_REASONS = new Set(["concise explanation", "..."]);

/**
 * The verdict of an agent's answer. An answer ends with its verdict: when the marker appears more
 * than once (quoted while reasoning, for instance) the last one counts. The reason is free text and
 * may contain quotes and apostrophes ("the file doesn't exist"): it ends where the tag ends.
 */
export function parseExitSignal(output: string): { status: "DONE" | "BLOCKED" | null; reason?: string } {
  const markers = [...output.matchAll(/<WET_EXIT_SIGNAL\s+status=["'](DONE|BLOCKED)["']/gi)];
  for (const marker of markers.reverse()) {
    if (marker[1]!.toUpperCase() === "DONE") return { status: "DONE" };
    const rest = output.slice(marker.index + marker[0].length, marker.index + marker[0].length + 4000);
    const reason = rest.match(/^\s*reason=(["'])([\s\S]*?)\1\s*\/?>/i)?.[2]?.trim();
    if (reason !== undefined && EXAMPLE_REASONS.has(reason)) continue;
    return { status: "BLOCKED", reason: reason || "Unspecified reason" };
  }
  return { status: null };
}

/**
 * Collects the output of a process as text. A character of several bytes ("è", an emoji) may be split
 * between two chunks: decoding each chunk on its own would break it.
 */
export class TextCollector {
  public text = "";
  private readonly decoder = new StringDecoder("utf8");

  constructor(private readonly onText?: (text: string) => void) {}

  public readonly add = (chunk: Buffer): void => {
    const text = this.decoder.write(chunk);
    if (text.length === 0) return;
    this.text += text;
    this.onText?.(text);
  };
}

/**
 * The first complete JSON object in `text` at or after `from`, or null. Braces inside strings do
 * not count, so the object ends where it really ends whatever follows it.
 */
export function extractBalancedJson(text: string, from = 0): string | null {
  const start = text.indexOf("{", from);
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** A digest needs a summary; the other fields are filled in when a model leaves them out or mistypes them. */
function normalizeDigest(raw: unknown): TaskDigest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const summary = typeof record.summary === "string" ? record.summary.trim() : "";
  if (!summary) return null;
  const strings = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : typeof value === "string" && value.trim().length > 0
        ? [value]
        : [];
  const tests = Number(record.tests_added);
  const valid = TaskDigestSchema.safeParse({
    files_changed: strings(record.files_changed),
    summary,
    tests_added: Number.isFinite(tests) && tests > 0 ? Math.floor(tests) : 0,
    risks: strings(record.risks)
  });
  return valid.success ? valid.data : null;
}

/**
 * Reads the `<WET_DIGEST>` block of an agent's answer. Models get the wrapping wrong now and then
 * (a code fence around the JSON, the wrong closing tag, no closing tag at all): what counts is the
 * first complete JSON object after the opening tag.
 */
export function parseDigest(output: string): TaskDigest | null {
  const openings = [...output.matchAll(/<WET_DIGEST>/gi)];
  // The answer ends with the digest: when the tag appears more than once the last one wins
  for (const opening of openings.reverse()) {
    const json = extractBalancedJson(output, opening.index + opening[0].length);
    if (!json) continue;
    try {
      const digest = normalizeDigest(parseLenientJson(json));
      if (digest) return digest;
    } catch {
      // Not JSON: try an earlier block
    }
  }
  return null;
}

export function parseFixPlanMd(output: string): string | null {
  const match = output.match(/<WET_FIX_PLAN_MD>([\s\S]*?)<\/WET_FIX_PLAN_MD>/i);
  if (!match || !match[1]) {
    return null;
  }
  return match[1].trim();
}

const RATE_LIMIT_PATTERNS: RegExp[] = [
  /rate[_\s-]*limit/i,
  /\b5-hour limit\b/i,
  /\bweekly(?:\s+usage)?\s+limit\b/i,
  /\busage limit(?:\s+reached|\s+exceeded)?\b/i,
  /\b(?:hit|reached|exceeded)\s+your\s+(?:\w+\s+){0,2}limit\b/i,
  /quota\s+exceeded/i,
  /RESOURCE_EXHAUSTED/,
  /overloaded_error/i,
  /too many requests/i,
  /\b(?:status|code|error|http)["']?\s*[:=]?\s*["']?429\b/i
];

export function isRateLimitText(text: string): boolean {
  if (!text) return false;
  return RATE_LIMIT_PATTERNS.some((p) => p.test(text));
}

/**
 * Reads how long the provider asks to wait: "try again in 3 days 4 hours 5 minutes",
 * "retry after 45s", "available again in 2h 10m". Returns milliseconds, or null.
 */
export function parseRetryDelayMs(text: string): number | null {
  const match = text.match(
    /(?:try\s+again|retry|available(?:\s+again)?|come\s+back)\s+(?:in|after)\s+((?:(?:about|approximately|~)\s*)?(?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i
  );
  if (!match?.[1]) return null;
  let totalMs = 0;
  const partRegex = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;
  let part: RegExpExecArray | null;
  while ((part = partRegex.exec(match[1])) !== null) {
    const value = parseFloat(part[1]!);
    const unit = part[2]!.toLowerCase();
    if (unit.startsWith("d")) totalMs += value * 86_400_000;
    else if (unit.startsWith("h")) totalMs += value * 3_600_000;
    else if (unit.startsWith("m")) totalMs += value * 60_000;
    else totalMs += value * 1000;
  }
  return totalMs > 0 ? Math.round(totalMs) : null;
}

export function extractRateLimitInfo(text: string, now: Date = new Date()): {
  rateLimitType: "5h" | "weekly";
  rateLimitReset?: string;
} {
  let rateLimitType: "5h" | "weekly" = /weekly|\bweek\b|7[-\s]?day/i.test(text) ? "weekly" : "5h";
  const parsed = parseUsageText(text, { now });
  const retryMs = parseRetryDelayMs(text);
  const resetMatch = text.match(/resets?\s+(?:at\s+|in\s+)?([^\n,.]+)/i);
  const rateLimitReset =
    parsed.window5hResetAt?.toISOString() ??
    parsed.weeklyResetAt?.toISOString() ??
    (retryMs !== null ? new Date(now.getTime() + retryMs).toISOString() : undefined) ??
    (resetMatch?.[1] ? resetMatch[1].trim() : undefined);
  // A rolling window never asks to wait longer than its own length: a longer wait is the cycle cap
  if (rateLimitType === "5h" && retryMs !== null && retryMs > 6 * 3_600_000) {
    rateLimitType = "weekly";
  }
  return { rateLimitType, rateLimitReset };
}

export function shouldClassifyAsRateLimit(params: {
  exitCode: number | null | undefined;
  signalStatus: "DONE" | "BLOCKED" | null;
  output: string;
  stderr?: string;
  errMessage?: string;
  providerReportedSuccess?: boolean;
}): boolean {
  if (params.exitCode === 429) {
    return true;
  }

  // The provider itself says the turn ended normally: whatever the answer talks about, it is not
  // a quota error (a missing completion marker is handled as an ordinary failure).
  if (params.providerReportedSuccess && params.exitCode === 0) {
    return false;
  }

  // Never falsely abort valid completed/blocked tasks because analyzed code mentions "429" or "quota"
  if (params.exitCode === 0 && (params.signalStatus === "DONE" || params.signalStatus === "BLOCKED")) {
    return false;
  }

  const stderrAndErr = `${params.stderr ?? ""}\n${params.errMessage ?? ""}`;
  if (isRateLimitText(stderrAndErr)) {
    return true;
  }

  // A long answer that merely talks about rate limits (an audit of code that handles them, for
  // instance) is not a provider error: only short outputs can be the error message itself.
  if ((params.exitCode !== 0 || params.signalStatus === null) && params.output.length <= 4000) {
    return isRateLimitText(params.output);
  }

  return false;
}

/** A time limit in the unit a person would use: "400ms", "45s", "30m". */
export function formatTimeLimit(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = Math.round(ms / 1000);
  return seconds >= 600 && seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
}

export function resolveEffectiveTimeoutMs(
  standardTimeoutSec: number,
  deadlineAt?: Date,
  nowMs = Date.now()
): { timeoutMs: number; expired: boolean } {
  const taskTimeoutMs = standardTimeoutSec * 1000;
  if (!deadlineAt) {
    return { timeoutMs: taskTimeoutMs, expired: false };
  }
  const remaining = deadlineAt.getTime() - nowMs;
  if (remaining <= 0) {
    return { timeoutMs: 0, expired: true };
  }
  return { timeoutMs: Math.min(taskTimeoutMs, remaining), expired: false };
}

export function buildDeadlineExpiredResult(): ExecutionResult {
  return {
    exitCode: 124,
    status: "FAILED",
    digest: null,
    output: "",
    error: "Process not started: hard deadline already expired",
    metrics: { durationMs: 0 }
  };
}

export function finalizeAdapterExecution(params: {
  providerName: string;
  exitCode: number | null | undefined;
  phase?: "audit" | "execute" | "repair";
  output: string;
  stderr?: string;
  errMessage?: string;
  durationMs: number;
  costUsd?: number;
  taskId?: string;
  /** Rate limit reported by the provider through a structured channel (authoritative) */
  structuredRateLimit?: { type: "5h" | "weekly"; resetAt?: string | null } | null;
  /** The provider's own structured status says the turn completed without an error */
  providerReportedSuccess?: boolean;
  observedBuckets?: QuotaBucket[];
}): ExecutionResult {
  const result = finalizeAdapterExecutionInner(params);
  if (params.observedBuckets && params.observedBuckets.length > 0) {
    result.observedBuckets = params.observedBuckets;
  }
  return result;
}

function finalizeAdapterExecutionInner(params: {
  providerName: string;
  exitCode: number | null | undefined;
  phase?: "audit" | "execute" | "repair";
  output: string;
  stderr?: string;
  errMessage?: string;
  durationMs: number;
  costUsd?: number;
  taskId?: string;
  structuredRateLimit?: { type: "5h" | "weekly"; resetAt?: string | null } | null;
  providerReportedSuccess?: boolean;
}): ExecutionResult {
  const signal = parseExitSignal(params.output);
  const digest = parseDigest(params.output);
  const metrics = {
    durationMs: params.durationMs,
    ...(params.costUsd !== undefined ? { estimatedCostUsd: params.costUsd } : {})
  };

  if (params.structuredRateLimit) {
    logger.warn(
      { provider: params.providerName, ...params.structuredRateLimit },
      `${params.providerName} reported a quota limit`
    );
    return {
      exitCode: 429,
      status: "RATE_LIMITED",
      digest: null,
      output: params.output,
      error: params.stderr || params.errMessage || `Rate limit reached in ${params.providerName}`,
      rateLimitReset: params.structuredRateLimit.resetAt ?? undefined,
      rateLimitType: params.structuredRateLimit.type,
      metrics
    };
  }

  if (
    shouldClassifyAsRateLimit({
      exitCode: params.exitCode,
      signalStatus: signal.status,
      output: params.output,
      stderr: params.stderr,
      errMessage: params.errMessage,
      providerReportedSuccess: params.providerReportedSuccess
    })
  ) {
    const info = extractRateLimitInfo(`${params.stderr ?? ""}\n${params.output}\n${params.errMessage ?? ""}`);
    logger.warn(
      { provider: params.providerName, rateLimitReset: info.rateLimitReset, rateLimitType: info.rateLimitType },
      `${params.providerName} hit rate limit`
    );
    return {
      exitCode: 429,
      status: "RATE_LIMITED",
      digest: null,
      output: params.output,
      error: params.stderr || params.errMessage || `Rate limit reached in ${params.providerName}`,
      rateLimitReset: info.rateLimitReset,
      rateLimitType: info.rateLimitType,
      metrics
    };
  }

  if (signal.status === "BLOCKED") {
    return {
      exitCode: 0,
      status: "BLOCKED",
      digest,
      output: params.output,
      blockedReason: signal.reason,
      metrics
    };
  }

  if (params.exitCode === 0 && signal.status === "DONE") {
    const phase = params.phase ?? "execute";
    if (phase === "audit" || phase === "repair" || digest !== null) {
      return {
        exitCode: 0,
        status: "DONE",
        digest,
        output: params.output,
        metrics
      };
    }

    logger.warn(
      { taskId: params.taskId, provider: params.providerName },
      `${params.providerName} finished with status=DONE but missing <WET_DIGEST>. Generating synthetic fallback digest.`
    );
    return {
      exitCode: 0,
      status: "DONE",
      digest: {
        files_changed: [],
        summary: "Completed without structured digest",
        tests_added: 0,
        risks: []
      },
      output: params.output,
      metrics
    };
  }

  return {
    exitCode: params.exitCode ?? 1,
    status: "FAILED",
    digest,
    output: params.output,
    error: params.errMessage || describeFailure(params.providerName, params.exitCode, params.stderr),
    metrics
  };
}

/** Why a run that reported neither completion nor a quota problem counts as failed. */
function describeFailure(providerName: string, exitCode: number | null | undefined, stderr?: string): string {
  if (exitCode === 0) {
    return `${providerName} finished without the <WET_EXIT_SIGNAL status="DONE"/> marker`;
  }
  const tail = (stderr ?? "")
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-3)
    .join(" | ")
    .slice(-400);
  return `${providerName} exited with code ${exitCode ?? "unknown"}${tail ? `: ${tail}` : ""}`;
}

function parsePercentageValue(pctStr: string, trailingContext?: string): number {
  const val = Math.max(0, Math.min(100, parseFloat(pctStr)));
  if (trailingContext && /\b(remaining|left|available)\b/i.test(trailingContext)) {
    return Math.max(0, Math.min(100, Number((100 - val).toFixed(2))));
  }
  return val;
}

export interface ParseUsageOptions {
  timeZone?: string;
  now?: Date;
}

export function parseUsageText(text: string, options: ParseUsageOptions = {}): {
  weeklyUsedPct: number | null;
  weeklyResetAt: Date | null;
  window5hUsedPct: number | null;
  window5hResetAt: Date | null;
  buckets: QuotaBucket[];
} {
  const timeZone = options.timeZone ?? "local";
  const now = options.now ?? new Date();

  let weeklyUsedPct: number | null = null;
  let weeklyResetAt: Date | null = null;
  let dailyResetAt: Date | null = null;
  let window5hUsedPct: number | null = null;
  let window5hResetAt: Date | null = null;
  const buckets: QuotaBucket[] = [];

  // Percentage patterns: supports "used" and "remaining/left"
  const weeklyPctMatch = text.match(
    /weekly(?:[^\n%]*?[:\s])?(?:[\r\n\s]*(?:usage[:\s]+)?)(\d+(?:\.\d+)?)\s*%([^\n\r]*)/i
  );
  if (weeklyPctMatch?.[1]) {
    weeklyUsedPct = parsePercentageValue(weeklyPctMatch[1], weeklyPctMatch[2]);
  }

  // Daily pattern: e.g. "Daily limit: 60% used" or "40% remaining"
  const dailyPctMatch = text.match(
    /(?:daily|24-hour|24h)(?:[^\n%]*?[:\s])?(?:[\r\n\s]*(?:usage[:\s]+)?)(\d+(?:\.\d+)?)\s*%([^\n\r]*)/i
  );
  let dailyUsedPct: number | null = null;
  if (dailyPctMatch?.[1]) {
    dailyUsedPct = parsePercentageValue(dailyPctMatch[1], dailyPctMatch[2]);
  }

  // Rolling window: e.g. "5-hour limit: 45%", "5-hour Window:\n  Usage: 42%", "3h limit: 20%"
  let windowHours = 5;
  const customWindowMatch = text.match(
    /(\d+)(?:-hour|h)(?:[^\n%]*?[:\s])?(?:[\r\n\s]*(?:usage[:\s]+)?)(\d+(?:\.\d+)?)\s*%([^\n\r]*)/i
  );
  if (customWindowMatch?.[1] && customWindowMatch[2]) {
    const hoursParsed = parseInt(customWindowMatch[1], 10);
    if (hoursParsed > 0 && hoursParsed < 24) {
      windowHours = hoursParsed;
      window5hUsedPct = parsePercentageValue(customWindowMatch[2], customWindowMatch[3]);
    }
  }

  if (window5hUsedPct === null) {
    const sessionPctMatch = text.match(
      /(?:5-hour|5h|session)(?:[^\n%]*?[:\s])?(?:[\r\n\s]*(?:usage[:\s]+)?)(\d+(?:\.\d+)?)\s*%([^\n\r]*)/i
    );
    if (sessionPctMatch?.[1]) {
      window5hUsedPct = parsePercentageValue(sessionPctMatch[1], sessionPctMatch[2]);
    }
  }

  // Relative resets: e.g. "Resets in 3d 2h", "Resets in 2h 15m", "resets in 45m", "Resets in 2 hours"
  const relRegex =
    /resets?\s+in\s+(?:(\d+)\s*d(?:ays?)?)?(?:\s*(\d+)\s*h(?:ours?)?)?(?:\s*(\d+)\s*m(?:in(?:utes?)?)?)?/gi;
  let relDaysMatch: RegExpExecArray | null;
  while ((relDaysMatch = relRegex.exec(text)) !== null) {
    const days = parseInt(relDaysMatch[1] ?? "0", 10);
    const hours = parseInt(relDaysMatch[2] ?? "0", 10);
    const mins = parseInt(relDaysMatch[3] ?? "0", 10);
    if (days > 0 || hours > 0 || mins > 0) {
      const ms = ((days * 24 + hours) * 60 + mins) * 60 * 1000;
      const target = new Date(now.getTime() + ms);
      const lineStart = text.lastIndexOf("\n", relDaysMatch.index) + 1;
      const prefix = text.slice(lineStart, relDaysMatch.index).toLowerCase();
      if (prefix.includes("weekly")) {
        weeklyResetAt = target;
      } else if (prefix.includes("daily") || prefix.includes("24-hour") || prefix.includes("24h")) {
        dailyResetAt = target;
      } else if (
        prefix.includes("5-hour") ||
        prefix.includes("5h") ||
        prefix.includes("session") ||
        /\b\d+(?:-hour|h)\b/.test(prefix)
      ) {
        window5hResetAt = target;
      } else if (days > 0 || hours >= 24) {
        weeklyResetAt = target;
      } else {
        window5hResetAt = target;
      }
    }
  }

  // Month-day resets: e.g. "Resets Nov 30, 8:00 AM" or "Resets Dec 2 at 14:00"
  const monthMap: Record<string, number> = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
  };
  const monthDayMatch = text.match(
    /resets?\s+(?:on\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:[,\s]+(?:at\s+)?(\d{1,2}):(\d{2})(?:\s*(am|pm))?)?/i
  );
  if (monthDayMatch?.[1] && monthDayMatch[2]) {
    const month = monthMap[monthDayMatch[1].slice(0, 3).toLowerCase()] ?? 1;
    const day = parseInt(monthDayMatch[2], 10);
    let hour = monthDayMatch[3] ? parseInt(monthDayMatch[3], 10) : 8;
    const min = monthDayMatch[4] ? parseInt(monthDayMatch[4], 10) : 0;
    const meridiem = monthDayMatch[5]?.toLowerCase();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;

    const nowParts = getZonedDateParts(now, timeZone);
    let year = nowParts.year;
    let candidate = zonedWallTimeToUtc(year, month, day, hour, min, timeZone);
    if (candidate.getTime() <= now.getTime()) {
      year += 1;
      candidate = zonedWallTimeToUtc(year, month, day, hour, min, timeZone);
    }
    weeklyResetAt = candidate;
  }

  // Day reset patterns: e.g. "Resets Mon 8:00 AM" or "Resets Monday 08:00" or "Resets next Monday at 08:00"
  const dayResetMatch = text.match(
    /resets?\s+(?:next\s+|on\s+)?(mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)(?:\s+(?:at\s+)?(\d{1,2}):(\d{2})(?:\s*(am|pm))?)?/i
  );
  if (dayResetMatch?.[1]) {
    const dayStr = dayResetMatch[1].slice(0, 3).toLowerCase();
    let hour = dayResetMatch[2] ? parseInt(dayResetMatch[2], 10) : 8;
    const min = dayResetMatch[3] ? parseInt(dayResetMatch[3], 10) : 0;
    const meridiem = dayResetMatch[4]?.toLowerCase();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;

    const daysMap: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
    const targetDay = daysMap[dayStr] ?? 1;

    const nowParts = getZonedDateParts(now, timeZone);
    let daysToAdd = (targetDay - nowParts.dayOfWeek + 7) % 7;
    let candidate = zonedWallTimeToUtc(nowParts.year, nowParts.month, nowParts.day + daysToAdd, hour, min, timeZone);
    if (daysToAdd === 0 && candidate.getTime() <= now.getTime()) {
      daysToAdd = 7;
      candidate = zonedWallTimeToUtc(nowParts.year, nowParts.month, nowParts.day + daysToAdd, hour, min, timeZone);
    }
    weeklyResetAt = candidate;
  }

  // Simple time-only reset: "Resets at 18:30" (when neither relative nor day reset matched)
  if (!window5hResetAt && !weeklyResetAt && !dailyResetAt) {
    const timeOnlyMatch = text.match(/resets?\s+(?:at\s+)?(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i);
    if (timeOnlyMatch?.[1] && timeOnlyMatch[2]) {
      let hour = parseInt(timeOnlyMatch[1], 10);
      const min = parseInt(timeOnlyMatch[2], 10);
      const meridiem = timeOnlyMatch[3]?.toLowerCase();
      if (meridiem === "pm" && hour < 12) hour += 12;
      if (meridiem === "am" && hour === 12) hour = 0;

      const nowParts = getZonedDateParts(now, timeZone);
      let candidate = zonedWallTimeToUtc(nowParts.year, nowParts.month, nowParts.day, hour, min, timeZone);
      if (candidate.getTime() <= now.getTime()) {
        candidate = zonedWallTimeToUtc(nowParts.year, nowParts.month, nowParts.day + 1, hour, min, timeZone);
      }
      window5hResetAt = candidate;
    }
  }

  // Check model-specific bucket patterns (supports legacy and 2026 model identifiers)
  const modelRegex =
    /(?:^|[\s•*-])((?:claude-(?:opus|sonnet|haiku)(?:-[\w.]+)*|gemini-[\d.]+(?:-[\w.]+)*|gpt-[\w.-]+|codex(?:-[\w.]+)*|o3-mini|o3|o1|opus|sonnet|haiku))(?:\s+limit)?\s*[:]\s*(\d+(?:\.\d+)?)\s*%([^\n\r]*)/gim;
  let modelMatch: RegExpExecArray | null;
  while ((modelMatch = modelRegex.exec(text)) !== null) {
    const mName = modelMatch[1]?.toLowerCase();
    if (mName && modelMatch[2]) {
      const mPct = parsePercentageValue(modelMatch[2], modelMatch[3]);
      buckets.push({
        id: `model_${mName}`,
        role: "primary",
        scope: "model",
        model: mName,
        windowType: "fixed",
        durationHours: 168,
        usedPct: mPct,
        resetAt: weeklyResetAt ? weeklyResetAt.toISOString() : null,
        confidence: "high"
      });
    }
  }

  // Fallback for "Opus limit 40%" without colon
  if (!buckets.some((b) => b.scope === "model")) {
    const colonlessModelRegex =
      /(opus|sonnet|haiku|o3-mini|o3|o1|gpt-4o|gemini-2\.5-pro|gemini-2\.5-flash)\s+limit\s+(\d+(?:\.\d+)?)\s*%([^\n\r]*)/gi;
    let m: RegExpExecArray | null;
    while ((m = colonlessModelRegex.exec(text)) !== null) {
      const mName = m[1]?.toLowerCase();
      if (mName && m[2]) {
        const mPct = parsePercentageValue(m[2], m[3]);
        buckets.push({
          id: `model_${mName}`,
          role: "primary",
          scope: "model",
          model: mName,
          windowType: "fixed",
          durationHours: 168,
          usedPct: mPct,
          resetAt: weeklyResetAt ? weeklyResetAt.toISOString() : null,
          confidence: "high"
        });
      }
    }
  }

  // Populate sub_window bucket if found
  if (window5hUsedPct !== null) {
    buckets.push({
      id: `rolling_${windowHours}h`,
      role: "sub_window",
      scope: "account",
      model: null,
      windowType: "rolling",
      durationHours: windowHours,
      usedPct: window5hUsedPct,
      resetAt: window5hResetAt ? window5hResetAt.toISOString() : null,
      confidence: "high"
    });
  }

  // Populate primary weekly bucket if found
  if (weeklyUsedPct !== null) {
    buckets.push({
      id: "weekly_all",
      role: "primary",
      scope: "account",
      model: null,
      windowType: "fixed",
      durationHours: 168,
      usedPct: weeklyUsedPct,
      resetAt: weeklyResetAt ? weeklyResetAt.toISOString() : null,
      confidence: "high"
    });
  } else if (dailyUsedPct !== null) {
    const effectiveDailyReset = dailyResetAt ?? weeklyResetAt ?? window5hResetAt;
    buckets.push({
      id: "daily_24h",
      role: "primary",
      scope: "account",
      model: null,
      windowType: "fixed",
      durationHours: 24,
      usedPct: dailyUsedPct,
      resetAt: effectiveDailyReset ? effectiveDailyReset.toISOString() : null,
      confidence: "high"
    });
  }

  return { weeklyUsedPct, weeklyResetAt, window5hUsedPct, window5hResetAt, buckets };
}

/** Longest prompt that is safe to pass as a single command-line argument (Linux allows 128 KiB). */
export const MAX_ARGV_PROMPT_BYTES = 100_000;

/**
 * CLIs that only take the prompt as an argument cannot receive more than the OS allows for one
 * argument. Over-long prompts keep their head and tail (instructions and output protocol) and
 * lose the middle (bulky diffs or logs).
 */
export function fitPromptToArgv(prompt: string, maxBytes = MAX_ARGV_PROMPT_BYTES): string {
  if (Buffer.byteLength(prompt, "utf-8") <= maxBytes) return prompt;
  const marker = "\n\n[... content trimmed by wet to fit the command line ...]\n\n";
  let keep = Math.floor((maxBytes - Buffer.byteLength(marker)) / 2);
  for (;;) {
    const candidate = prompt.slice(0, keep) + marker + prompt.slice(prompt.length - keep);
    if (Buffer.byteLength(candidate, "utf-8") <= maxBytes || keep < 64) return candidate;
    keep = Math.floor(keep * 0.9);
  }
}

/** Best-effort persistence of a raw provider transcript for debugging; never throws. */
export function writeTranscript(logFile: string | undefined, content: string): void {
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, content, "utf-8");
  } catch {
    // Diagnostics only
  }
}
