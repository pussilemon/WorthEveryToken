import { execa } from "execa";
import fs from "node:fs";
import {
  type AgentAdapter,
  type AgentExecutionOptions,
  type ExecutionResult,
  type UsageSnapshot,
  extractTextFromClaudeStream,
  resolveEffectiveTimeoutMs,
  buildDeadlineExpiredResult,
  finalizeAdapterExecution,
  writeTranscript,
  formatTimeLimit
} from "./agent-adapter.js";
import {
  buildSnapshot,
  parseClaudeUsageCache,
  parseClaudeUsageText,
  parseClaudeRateLimitEvents,
  withClaudeFallbackModel
} from "./usage-parsers.js";
import type { WetGlobalConfig } from "../config/schema.js";
import { getClaudeConfigFile } from "../utils/provider-home.js";
import { logger } from "../utils/logger.js";

export interface ClaudeAdapterConfig {
  binary?: string;
  defaultModel?: string;
  auditModel?: string;
  /** Override for tests: path of Claude Code's `.claude.json` */
  configFile?: string;
}

/** Read-only tool set for Phase 1: the audit can inspect but never modify the repository. */
export const CLAUDE_AUDIT_TOOLS = "Read,Glob,Grep,Bash(git log *),Bash(git show *),Bash(git diff *),Bash(ls *)";

/** Tools for Phase 2/3. The agent works inside a disposable worktree and never commits itself. */
export const CLAUDE_EXEC_TOOLS = [
  "Read", "Edit", "Write", "Glob", "Grep",
  "Bash(npm *)", "Bash(pnpm *)", "Bash(yarn *)", "Bash(npx *)", "Bash(node *)", "Bash(bun *)", "Bash(deno *)",
  "Bash(pytest *)", "Bash(python *)", "Bash(python3 *)", "Bash(ruff *)", "Bash(mypy *)", "Bash(uv *)",
  "Bash(cargo *)", "Bash(go *)", "Bash(make *)",
  "Bash(ls *)", "Bash(cat *)", "Bash(git status*)", "Bash(git diff*)", "Bash(git log*)"
].join(",");

export class ClaudeAdapter implements AgentAdapter {
  public readonly provider = "claude" as const;
  private readonly binary: string;
  private readonly defaultModel: string;
  private readonly auditModel: string;
  private readonly configFile?: string;

  constructor(config: ClaudeAdapterConfig = {}) {
    this.binary = config.binary ?? "claude";
    this.defaultModel = config.defaultModel ?? "opus";
    this.auditModel = config.auditModel ?? this.defaultModel;
    this.configFile = config.configFile;
  }

  public async checkInstalled(): Promise<{ available: boolean; version?: string; binaryPath?: string }> {
    try {
      const { stdout } = await execa(this.binary, ["--version"], { timeout: 15_000 });
      return { available: true, version: stdout.trim(), binaryPath: this.binary };
    } catch {
      return { available: false };
    }
  }

  public getTopModelProfile(config: WetGlobalConfig): { model: string; effort?: string; extraFlags: string[] } {
    const model = config.model_override && config.model_override !== "auto" ? config.model_override : this.defaultModel;
    const effort = config.reasoning_effort ?? "max";
    return { model, effort, extraFlags: ["--effort", effort] };
  }

  private readUsageCache(): { cache: unknown; plan: string | null } {
    try {
      const file = this.configFile ?? getClaudeConfigFile();
      const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
      const plan = typeof parsed?.oauthAccount?.organizationType === "string" ? parsed.oauthAccount.organizationType : null;
      return { cache: parsed?.cachedUsageUtilization ?? null, plan };
    } catch {
      return { cache: null, plan: null };
    }
  }

  /**
   * `/usage` is a local command in print mode: it costs no tokens, returns in a few seconds and
   * makes Claude Code refresh `cachedUsageUtilization` in its config file. The cache holds exact
   * percentages and ISO reset timestamps; the printed text is the fallback.
   */
  public async probeUsage(): Promise<UsageSnapshot> {
    const startedAt = Date.now();
    let text = "";
    let failure: string | undefined;

    try {
      const { stdout } = await execa(
        this.binary,
        ["-p", "/usage", "--output-format", "json", "--no-session-persistence"],
        { timeout: 45_000, stdin: "ignore", reject: false }
      );
      try {
        const parsed = JSON.parse(stdout.trim());
        text = typeof parsed?.result === "string" ? parsed.result : stdout;
        if (parsed?.is_error) failure = text.slice(0, 200);
      } catch {
        text = stdout;
      }
    } catch (err: any) {
      failure = err?.shortMessage ?? err?.message ?? String(err);
      logger.debug({ err }, "Claude /usage probe failed");
    }

    const { cache, plan } = this.readUsageCache();
    const cached = parseClaudeUsageCache(cache);
    const cacheFresh = cached.fetchedAtMs !== null && cached.fetchedAtMs >= startedAt - 10_000;

    if (cacheFresh && cached.buckets.length > 0) {
      return buildSnapshot("claude", "cli_probe", withClaudeFallbackModel(cached.buckets), {
        probedAt: new Date(startedAt),
        plan,
        rawSnippet: text.slice(0, 300)
      });
    }

    const fromText = parseClaudeUsageText(text, new Date(startedAt));
    if (fromText.length > 0) {
      return buildSnapshot("claude", "cli_probe", withClaudeFallbackModel(fromText), {
        probedAt: new Date(startedAt),
        plan,
        rawSnippet: text.slice(0, 300)
      });
    }

    // Last resort: a recent cache written by another Claude Code session on this machine
    if (cached.buckets.length > 0 && cached.fetchedAtMs !== null && startedAt - cached.fetchedAtMs < 30 * 60_000) {
      return buildSnapshot(
        "claude",
        "local_logs",
        withClaudeFallbackModel(cached.buckets).map((b) => ({ ...b, confidence: "medium" as const })),
        { probedAt: new Date(cached.fetchedAtMs), plan, note: "Using Claude Code's cached usage (live /usage probe failed)" }
      );
    }

    return buildSnapshot("claude", "fallback_manual", [], {
      probedAt: new Date(startedAt),
      plan,
      rawSnippet: text.slice(0, 300),
      note: failure ?? "Claude Code did not report usage (not logged in with a subscription?)"
    });
  }

  public async runAudit(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, {
      ...options,
      cwd: workdir,
      // A dedicated audit model, when configured, replaces the default model for Phase 1
      model: !options.model || options.model === this.defaultModel ? this.auditModel : options.model,
      allowedTools: CLAUDE_AUDIT_TOOLS,
      phase: "audit"
    });
  }

  public async runTask(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, {
      ...options,
      cwd: workdir,
      model: options.model ?? this.defaultModel,
      allowedTools: options.allowedTools ?? CLAUDE_EXEC_TOOLS,
      phase: "execute"
    });
  }

  public async runRepair(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, {
      ...options,
      cwd: workdir,
      model: options.model ?? this.defaultModel,
      allowedTools: options.allowedTools ?? CLAUDE_EXEC_TOOLS,
      phase: "repair"
    });
  }

  public buildArgs(options: AgentExecutionOptions): string[] {
    // The prompt is sent on stdin: no argv size limit and nothing sensitive in `ps` output
    const args: string[] = ["-p", "--model", options.model ?? this.defaultModel];
    args.push("--output-format", "stream-json", "--verbose", "--no-session-persistence");

    if (options.extraFlags && options.extraFlags.length > 0) {
      args.push(...options.extraFlags);
    }
    if (options.phase !== "audit") {
      args.push("--permission-mode", "acceptEdits");
    }
    if (options.maxTurns && options.maxTurns > 0) {
      args.push("--max-turns", String(options.maxTurns));
    }
    if (options.maxBudgetUsd && options.maxBudgetUsd > 0) {
      args.push("--max-budget-usd", String(options.maxBudgetUsd));
    }
    if (options.allowedTools) {
      args.push("--allowedTools", options.allowedTools);
    }
    return args;
  }

  public async execute(prompt: string, options: AgentExecutionOptions): Promise<ExecutionResult> {
    const startTime = Date.now();
    const args = this.buildArgs(options);

    const timeoutCheck = resolveEffectiveTimeoutMs(options.timeoutSec ?? 1800, options.deadlineAt);
    if (timeoutCheck.expired) {
      return buildDeadlineExpiredResult();
    }

    let fullOutput = "";
    let fullStderr = "";
    let exitCode: number | null | undefined;
    let errMessage: string | undefined;
    let timedOut = false;

    try {
      const subprocess = execa(this.binary, args, {
        cwd: options.cwd,
        timeout: timeoutCheck.timeoutMs,
        cleanup: true,
        input: prompt,
        env: { ...process.env, CI: "1" }
      });

      subprocess.stdout?.on("data", (chunk: Buffer) => {
        const str = chunk.toString();
        fullOutput += str;
        options.onChunk?.(str);
      });
      subprocess.stderr?.on("data", (chunk: Buffer) => {
        fullStderr += chunk.toString();
      });

      const result = await subprocess;
      exitCode = result.exitCode;
    } catch (err: any) {
      exitCode = err?.exitCode ?? 1;
      timedOut = Boolean(err?.timedOut);
      errMessage = timedOut
        ? `Claude Code exceeded the ${formatTimeLimit(timeoutCheck.timeoutMs)} time limit`
        : err?.shortMessage || err?.message || String(err);
    }

    writeTranscript(options.logFile, `${fullOutput}\n--- stderr ---\n${fullStderr}`);

    const durationMs = Date.now() - startTime;
    const extracted = extractTextFromClaudeStream(fullOutput);
    const rateSignal = parseClaudeRateLimitEvents(fullOutput);
    const resultError = extractClaudeResultError(fullOutput);

    return finalizeAdapterExecution({
      providerName: "Claude Code",
      exitCode,
      phase: options.phase,
      output: extracted.text,
      stderr: fullStderr,
      // The final `result` event explains a failure far better than "Command failed with exit code 1"
      errMessage: timedOut ? errMessage : (resultError ?? errMessage),
      durationMs,
      costUsd: extracted.costUsd,
      taskId: options.taskId,
      structuredRateLimit: rateSignal?.rejected
        ? { type: rateSignal.rejectedWindow === "primary" ? "weekly" : "5h", resetAt: rateSignal.resetAt }
        : null,
      providerReportedSuccess: errMessage === undefined && claudeResultSucceeded(fullOutput),
      observedBuckets: rateSignal?.buckets
    });
  }
}

/** True when the transcript ends with a `result` event that reports success. */
export function claudeResultSucceeded(streamOutput: string): boolean {
  for (const line of streamOutput.split("\n").reverse()) {
    if (!line.includes('"type":"result"')) continue;
    try {
      const entry = JSON.parse(line.trim());
      if (entry?.type === "result") return !entry.is_error && entry.subtype === "success";
    } catch {
      // Not the result line
    }
  }
  return false;
}

/** Explains a failed run from the final `result` event (max turns, budget, API error...). */
export function extractClaudeResultError(streamOutput: string): string | undefined {
  for (const line of streamOutput.split("\n").reverse()) {
    if (!line.includes('"type":"result"')) continue;
    try {
      const entry = JSON.parse(line.trim());
      if (entry?.type !== "result") continue;
      if (!entry.is_error && entry.subtype === "success") return undefined;
      const parts = [entry.subtype, entry.terminal_reason, entry.api_error_status ? `HTTP ${entry.api_error_status}` : null]
        .filter((p) => typeof p === "string" && p.length > 0);
      const detail = typeof entry.result === "string" ? entry.result.slice(0, 300) : "";
      return `Claude Code ended with ${parts.join(" / ") || "an error"}${detail ? `: ${detail}` : ""}`;
    } catch {
      // Not the result line
    }
  }
  return undefined;
}
