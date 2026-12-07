import {
  TaskDigestSchema,
  type TaskDigest,
  BacklogSchema,
  type Backlog,
  type ProviderId,
  type WetGlobalConfig,
  type QuotaBucket
} from "../config/schema.js";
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

export function parseExitSignal(output: string): { status: "DONE" | "BLOCKED" | null; reason?: string } {
  const doneMatch = output.match(/<WET_EXIT_SIGNAL\s+status=["']DONE["']\s*\/?>/i);
  if (doneMatch) {
    return { status: "DONE" };
  }

  const blockedMatch = output.match(/<WET_EXIT_SIGNAL\s+status=["']BLOCKED["'](?:\s+reason=["']([^"']*)["'])?\s*\/?>/i);
  if (blockedMatch) {
    return { status: "BLOCKED", reason: blockedMatch[1] ?? "Unspecified reason" };
  }

  return { status: null };
}

export function parseDigest(output: string): TaskDigest | null {
  const match = output.match(/<WET_DIGEST>([\s\S]*?)<\/WET_DIGEST>/i);
  if (!match || !match[1]) {
    return null;
  }

  try {
    const parsed = JSON.parse(match[1].trim());
    const valid = TaskDigestSchema.safeParse(parsed);
    if (valid.success) {
      return valid.data;
    }
  } catch {
    // JSON parse error
  }

  return null;
}

export function parseBacklogJson(output: string): Backlog | null {
  const match = output.match(/<WET_BACKLOG_JSON>([\s\S]*?)<\/WET_BACKLOG_JSON>/i);
  if (!match || !match[1]) {
    return null;
  }

  try {
    const parsed = JSON.parse(match[1].trim());
    const valid = BacklogSchema.safeParse(parsed);
    if (valid.success) {
      return valid.data;
    }
  } catch {
    // Ignore error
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
  /quota\s+exceeded/i,
  /RESOURCE_EXHAUSTED/,
  /overloaded_error/i,
  /too many requests/i,
  /\b(?:status|code|error|http)\s*[:=]?\s*429\b/i
];

export function isRateLimitText(text: string): boolean {
  if (!text) return false;
  return RATE_LIMIT_PATTERNS.some((p) => p.test(text));
}

export function extractRateLimitInfo(text: string): {
  rateLimitType: "5h" | "weekly";
  rateLimitReset?: string;
} {
  const rateLimitType: "5h" | "weekly" = /weekly/i.test(text) ? "weekly" : "5h";
  const parsed = parseUsageText(text);
  const resetMatch = text.match(/resets?\s+(?:at\s+|in\s+)?([^\n,.]+)/i);
  const rateLimitReset =
    parsed.window5hResetAt?.toISOString() ??
    parsed.weeklyResetAt?.toISOString() ??
    (resetMatch?.[1] ? resetMatch[1].trim() : undefined);
  return { rateLimitType, rateLimitReset };
}

export function shouldClassifyAsRateLimit(params: {
  exitCode: number | null | undefined;
  signalStatus: "DONE" | "BLOCKED" | null;
  output: string;
  stderr?: string;
  errMessage?: string;
}): boolean {
  if (params.exitCode === 429) {
    return true;
  }

  // Never falsely abort valid completed/blocked tasks because analyzed code mentions "429" or "quota"
  if (params.exitCode === 0 && (params.signalStatus === "DONE" || params.signalStatus === "BLOCKED")) {
    return false;
  }

  const stderrAndErr = `${params.stderr ?? ""}\n${params.errMessage ?? ""}`;
  if (isRateLimitText(stderrAndErr)) {
    return true;
  }

  if (params.exitCode !== 0 || params.signalStatus === null) {
    return isRateLimitText(params.output);
  }

  return false;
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
}): ExecutionResult {
  const signal = parseExitSignal(params.output);
  const digest = parseDigest(params.output);
  const metrics = {
    durationMs: params.durationMs,
    ...(params.costUsd !== undefined ? { estimatedCostUsd: params.costUsd } : {})
  };

  if (
    shouldClassifyAsRateLimit({
      exitCode: params.exitCode,
      signalStatus: signal.status,
      output: params.output,
      stderr: params.stderr,
      errMessage: params.errMessage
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
    error:
      params.errMessage ||
      (signal.status === null
        ? `${params.providerName} exited with code ${params.exitCode} without <WET_EXIT_SIGNAL status="DONE"/> marker`
        : params.stderr || `${params.providerName} exited with code ${params.exitCode}`),
    metrics
  };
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
