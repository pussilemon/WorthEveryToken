import { execa } from "execa";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AgentAdapter,
  type AgentExecutionOptions,
  type ExecutionResult,
  type UsageSnapshot,
  resolveEffectiveTimeoutMs,
  buildDeadlineExpiredResult,
  finalizeAdapterExecution,
  writeTranscript,
  formatTimeLimit
} from "./agent-adapter.js";
import { buildSnapshot, parseCodexRolloutRateLimits } from "./usage-parsers.js";
import type { WetGlobalConfig } from "../config/schema.js";
import { getProviderHome } from "../utils/provider-home.js";
import { logger } from "../utils/logger.js";

export interface CodexAdapterConfig {
  binary?: string;
  defaultModel?: string;
  /** Override for tests: directory holding Codex session rollouts */
  sessionsDir?: string;
}

/** Newest rollout files first: Codex stores the account rate limits inside each session log. */
export function findRecentCodexRollouts(sessionsDir: string, limit = 5): string[] {
  const found: Array<{ file: string; mtime: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 5) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          found.push({ file: full, mtime: fs.statSync(full).mtimeMs });
        } catch {
          // Removed meanwhile
        }
      }
    }
  };
  walk(sessionsDir, 0);
  return found.sort((a, b) => b.mtime - a.mtime).slice(0, limit).map((f) => f.file);
}

export function extractTextFromCodexStream(rawOutput: string): string {
  const lines = rawOutput.split(/\r?\n/);
  const textChunks: string[] = [];
  let parsedAnyJson = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      parsedAnyJson = true;

      if (typeof parsed === "object" && parsed !== null) {
        if (typeof parsed.content === "string") {
          textChunks.push(parsed.content);
        } else if (Array.isArray(parsed.content)) {
          for (const item of parsed.content) {
            if (typeof item === "string") textChunks.push(item);
            else if (item && typeof item.text === "string") textChunks.push(item.text);
            else if (item && typeof item.content === "string") textChunks.push(item.content);
          }
        }

        if (typeof parsed.text === "string") {
          textChunks.push(parsed.text);
        }

        if (parsed.item && typeof parsed.item === "object") {
          if (typeof parsed.item.content === "string") {
            textChunks.push(parsed.item.content);
          } else if (Array.isArray(parsed.item.content)) {
            for (const item of parsed.item.content) {
              if (typeof item === "string") textChunks.push(item);
              else if (item && typeof item.text === "string") textChunks.push(item.text);
            }
          } else if (typeof parsed.item.text === "string") {
            textChunks.push(parsed.item.text);
          }
        }

        if (parsed.delta && typeof parsed.delta === "object") {
          if (typeof parsed.delta.text === "string") textChunks.push(parsed.delta.text);
          else if (typeof parsed.delta.content === "string") textChunks.push(parsed.delta.content);
        }

        if (parsed.message && typeof parsed.message === "object") {
          if (typeof parsed.message.content === "string") textChunks.push(parsed.message.content);
        }
      }
    } catch {
      // Line is not valid JSON
    }
  }

  if (parsedAnyJson && textChunks.length > 0) {
    return textChunks.join("\n");
  }

  return rawOutput;
}

/**
 * `codex exec --json` reports failures (usage limit, auth, model errors) as `error` /
 * `turn.failed` events on stdout. Returns the last such message.
 */
export function extractCodexStreamError(rawOutput: string): string | undefined {
  let last: string | undefined;
  for (const line of rawOutput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !/"(?:error|turn\.failed|stream_error)"/.test(trimmed)) continue;
    try {
      const entry = JSON.parse(trimmed);
      if (entry?.type !== "error" && entry?.type !== "turn.failed" && entry?.type !== "stream_error") continue;
      const message =
        typeof entry.message === "string"
          ? entry.message
          : typeof entry.error === "string"
            ? entry.error
            : typeof entry.error?.message === "string"
              ? entry.error.message
              : undefined;
      if (message) last = message;
    } catch {
      // Not a JSON event
    }
  }
  return last;
}

export class CodexAdapter implements AgentAdapter {
  public readonly provider = "codex" as const;
  private readonly binary: string;
  private readonly defaultModel: string | null;
  private readonly sessionsDir?: string;

  constructor(config: CodexAdapterConfig = {}) {
    this.binary = config.binary ?? "codex";
    // No hardcoded model: without an override Codex uses the default of the signed-in plan
    this.defaultModel = config.defaultModel ?? null;
    this.sessionsDir = config.sessionsDir;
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
    const model =
      config.model_override && config.model_override !== "auto" ? config.model_override : (this.defaultModel ?? "auto");
    const effort = config.reasoning_effort ?? "max";
    // Codex has no "max" level: "xhigh" must be requested explicitly, "max" maps to the widely supported "high"
    const codexEffort = effort === "max" ? "high" : effort;
    return { model, effort, extraFlags: ["-c", `model_reasoning_effort="${codexEffort}"`] };
  }

  /**
   * Codex has no headless usage command. The account rate limits are recorded in every session
   * rollout, so the newest snapshot on disk is the best local source.
   */
  public async probeUsage(): Promise<UsageSnapshot> {
    const startedAt = new Date();
    const sessionsDir = this.sessionsDir ?? path.join(getProviderHome("codex"), "sessions");
    try {
      for (const file of findRecentCodexRollouts(sessionsDir)) {
        const stat = fs.statSync(file);
        const size = Math.min(stat.size, 2 * 1024 * 1024);
        const fd = fs.openSync(file, "r");
        const buffer = Buffer.alloc(size);
        fs.readSync(fd, buffer, 0, size, stat.size - size);
        fs.closeSync(fd);
        const buckets = parseCodexRolloutRateLimits(buffer.toString("utf-8"), startedAt);
        if (buckets.length > 0) {
          return buildSnapshot("codex", "local_logs", buckets, { probedAt: startedAt });
        }
      }
    } catch (err) {
      logger.debug({ err }, "Codex rollout scan failed");
    }
    return buildSnapshot("codex", "fallback_manual", [], {
      probedAt: startedAt,
      note: "No Codex rate-limit snapshot found in local sessions (run `codex login` and use Codex once, or confirm a manual reset schedule)"
    });
  }

  public async runAudit(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, { ...options, cwd: workdir, allowedTools: "read-only", phase: "audit" });
  }

  public async runTask(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, { ...options, cwd: workdir, allowedTools: "workspace-write", phase: "execute" });
  }

  public async runRepair(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, { ...options, cwd: workdir, allowedTools: "workspace-write", phase: "repair" });
  }

  public buildArgs(options: AgentExecutionOptions, lastMessageFile: string): string[] {
    const isReadOnly = options.allowedTools === "read-only";
    // `codex exec` never asks for approval: the sandbox policy alone bounds what the agent may do
    const args = ["exec", "--sandbox", isReadOnly ? "read-only" : "workspace-write", "--json", "--skip-git-repo-check"];
    args.push("--output-last-message", lastMessageFile);
    if (options.model && options.model !== "auto") {
      args.push("-m", options.model);
    }
    if (options.extraFlags && options.extraFlags.length > 0) {
      args.push(...options.extraFlags);
    }
    // "-" makes Codex read the instructions from stdin (no argv size limit)
    args.push("-");
    return args;
  }

  public async execute(prompt: string, options: AgentExecutionOptions): Promise<ExecutionResult> {
    const startTime = Date.now();
    const isReadOnly = options.allowedTools === "read-only";
    const phase = options.phase ?? (isReadOnly ? "audit" : "execute");

    const timeoutCheck = resolveEffectiveTimeoutMs(options.timeoutSec ?? 1800, options.deadlineAt);
    if (timeoutCheck.expired) {
      return buildDeadlineExpiredResult();
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-codex-"));
    const lastMessageFile = path.join(tmpDir, "last-message.txt");
    const args = this.buildArgs(options, lastMessageFile);

    let fullOutput = "";
    let fullStderr = "";
    let exitCode: number | null | undefined;
    let errMessage: string | undefined;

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
      exitCode = (await subprocess).exitCode;
    } catch (err: any) {
      exitCode = err?.exitCode ?? 1;
      errMessage = err?.timedOut
        ? `Codex exceeded the ${formatTimeLimit(timeoutCheck.timeoutMs)} time limit`
        : err?.shortMessage || err?.message || String(err);
    }

    let lastMessage = "";
    try {
      lastMessage = fs.readFileSync(lastMessageFile, "utf-8");
    } catch {
      // Codex did not reach a final message
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    writeTranscript(options.logFile, `${fullOutput}\n--- stderr ---\n${fullStderr}`);

    const streamText = extractTextFromCodexStream(fullOutput);
    const output = lastMessage && !streamText.includes(lastMessage.trim()) ? `${streamText}\n${lastMessage}` : streamText;
    // The event stream explains a failure far better than "Command failed with exit code 1"
    const streamError = extractCodexStreamError(fullOutput);
    const timedOut = errMessage?.startsWith("Codex exceeded") ?? false;

    return finalizeAdapterExecution({
      providerName: "Codex",
      exitCode,
      phase,
      output,
      stderr: fullStderr,
      errMessage: timedOut ? errMessage : (streamError ?? errMessage),
      durationMs: Date.now() - startTime,
      taskId: options.taskId
    });
  }
}
