import type { IPty } from "node-pty";
import { execa, execaSync } from "execa";
import {
  type AgentAdapter,
  type AgentExecutionOptions,
  type ExecutionResult,
  type UsageSnapshot,
  extractTextFromClaudeStream,
  resolveEffectiveTimeoutMs,
  buildDeadlineExpiredResult,
  finalizeAdapterExecution,
  fitPromptToArgv,
  writeTranscript
} from "./agent-adapter.js";
import { buildSnapshot, parseAgyUsageJson } from "./usage-parsers.js";
import type { WetGlobalConfig } from "../config/schema.js";
import { logger } from "../utils/logger.js";
import { loadNodePty } from "../utils/pty.js";
import { recordOwnSessions, sessionsCreatedSince } from "../utils/own-sessions.js";
import { getAgyHome } from "../utils/provider-home.js";
import path from "node:path";

export interface AgyAdapterConfig {
  binary?: string;
  usePty?: boolean;
  extraArgs?: string[];
  wallClockTimeoutSec?: number;
}

const AGY_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];

/** "gemini-4-neon-xhigh" → { base: "gemini-4-neon", effort: "xhigh" }; effort is null for ids without one. */
export function splitAgyModelId(id: string): { base: string; effort: string | null } {
  const match = id.match(/^(.+)-(none|low|medium|high|xhigh|max)$/i);
  return match ? { base: match[1]!, effort: match[2]!.toLowerCase() } : { base: id, effort: null };
}

/**
 * agy names a model together with its reasoning effort ("gemini-4-neon-xhigh") and rejects an
 * `--effort` that differs from it, or that the model does not have ("max" for Gemini). So the
 * effort asked for picks the variant of the model: the same one when it exists, otherwise the
 * strongest one below it, otherwise the weakest one above it.
 */
export function applyAgyEffort(models: string[], id: string, effort: string | null | undefined): string {
  const wanted = effort ? AGY_EFFORTS.indexOf(effort.toLowerCase()) : -1;
  const { base, effort: own } = splitAgyModelId(id);
  if (wanted < 0 || own === null) return id;
  const variants = models
    .map(splitAgyModelId)
    .filter((v): v is { base: string; effort: string } => v.base === base && v.effort !== null)
    .sort((a, b) => AGY_EFFORTS.indexOf(a.effort) - AGY_EFFORTS.indexOf(b.effort));
  if (variants.length === 0) return id;
  const atOrBelow = variants.filter((v) => AGY_EFFORTS.indexOf(v.effort) <= wanted);
  const pick = atOrBelow[atOrBelow.length - 1] ?? variants[0]!;
  return `${base}-${pick.effort}`;
}

/**
 * Turns the model asked for into one the CLI knows. Quota groups are named after a model family
 * ("gemini", "claude"): a family, or "auto", is resolved to its best listed model in the variant
 * of the effort asked for. A model named exactly is used as it is. Returns null when the CLI should
 * use its own default (no list of models to choose from).
 */
export function resolveAgyModel(models: string[], requested?: string | null, effort?: string | null): string | null {
  if (!requested || requested === "auto") {
    const top = selectTopAgyModel(models);
    return top && effort ? applyAgyEffort(models, top, effort) : null;
  }
  if (models.length === 0 || models.includes(requested)) return requested;
  const family = models.filter((m) => m.toLowerCase().includes(requested.toLowerCase()));
  if (family.length === 0) return requested;
  return applyAgyEffort(models, selectTopAgyModel(family)!, effort);
}

/** Reads the `status` / error fields of the JSON envelope printed by `agy -p --output-format json`. */
export function parseAgyEnvelope(rawOutput: string): { status: string | null; error: string | null; conversationId?: string | null } {
  const clean = rawOutput.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").trim();
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start === -1 || end <= start) return { status: null, error: null };
  for (const candidate of [clean.slice(start, end + 1), clean.slice(start, end + 1).replace(/\n/g, "")]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") {
        const status = typeof parsed.status === "string" ? parsed.status : null;
        const rawError = parsed.error ?? parsed.error_message ?? parsed.message;
        const error =
          typeof rawError === "string" ? rawError : rawError && typeof rawError.message === "string" ? rawError.message : null;
        const conversationId = typeof parsed.conversation_id === "string" && parsed.conversation_id ? parsed.conversation_id : null;
        return conversationId ? { status, error, conversationId } : { status, error };
      }
    } catch {
      // Try next candidate
    }
  }
  return { status: null, error: null };
}

export function parseAgyModelsOutput(rawOutput: string): string[] {
  const ansiRegex = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
  const clean = rawOutput
    .replace(ansiRegex, "")
    .replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g, "")
    .replace(/Fetching available models\.\.\./g, "");
  const lines = clean.split("\n");
  const models: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-zA-Z0-9][a-zA-Z0-9_.-]+)\s+/);
    if (match && match[1]) {
      models.push(match[1]);
    }
  }
  return models;
}

export function selectTopAgyModel(models: string[], override?: string): string | null {
  if (override && override !== "auto") {
    return override;
  }
  if (!models || models.length === 0) {
    return null;
  }

  const scoreModel = (name: string): number => {
    const lower = name.toLowerCase();
    // 1. Top reasoning (xhigh / thinking / opus)
    if (lower.includes("xhigh")) return 100;
    if (lower.includes("thinking") && lower.includes("opus")) return 95;
    if (lower.includes("opus")) return 90;
    if (lower.includes("thinking")) return 88;

    // 2. Flagship high (high / sonnet)
    if (lower.includes("hydrogen-high")) return 80;
    if (lower.includes("sonnet")) return 78;
    if (lower.includes("high")) return 75;

    // 3. Other medium / flash / low
    if (lower.includes("medium")) return 50;
    if (lower.includes("flash")) return 40;
    if (lower.includes("low")) return 20;

    return 10;
  };

  let bestModel: string | null = null;
  let bestScore = -1;

  for (const model of models) {
    const score = scoreModel(model);
    if (score > bestScore) {
      bestScore = score;
      bestModel = model;
    }
  }

  return bestModel;
}

let cachedModels: string[] | null = null;
let cachedModelsExpiresAt = 0;

export function clearAgyModelsCache(): void {
  cachedModels = null;
  cachedModelsExpiresAt = 0;
}

export async function discoverAgyModels(binary = "agy"): Promise<string[]> {
  const now = Date.now();
  if (cachedModels && now < cachedModelsExpiresAt) {
    return cachedModels;
  }
  try {
    const { stdout } = await execa(binary, ["models"], { timeout: 10000 });
    const models = parseAgyModelsOutput(stdout);
    if (models.length > 0) {
      cachedModels = models;
      cachedModelsExpiresAt = now + 60 * 60 * 1000;
      return models;
    }
  } catch (err) {
    logger.debug({ err }, "Failed to discover models via agy models");
  }
  return cachedModels ?? [];
}

export function normalizeAgyOutput(rawOutput: string): string {
  // Strip ANSI/CSI and OSC escape sequences
  const ansiRegex = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
  const oscRegex = /\u001b\][^\u0007]*\u0007/g;
  let clean = rawOutput.replace(ansiRegex, "").replace(oscRegex, "");

  // Normalize line endings
  clean = clean.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();

  // Check if there is an outer JSON wrapper (also recovers from PTY 120-column wraps)
  const tryUnwrapJson = (str: string): string | null => {
    const parseCandidate = (raw: string): string | null => {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          if (typeof parsed.response === "string") return parsed.response;
          if (typeof parsed.result === "string") return parsed.result;
          if (typeof parsed.text === "string") return parsed.text;
          if (typeof parsed.content === "string") return parsed.content;
          if (typeof parsed.output === "string") return parsed.output;
          if (parsed.message && typeof parsed.message.content === "string") return parsed.message.content;
        }
      } catch {
        // Not valid JSON as-is
      }
      return null;
    };

    return parseCandidate(str) ?? parseCandidate(str.replace(/\n/g, ""));
  };

  const directUnwrap = tryUnwrapJson(clean);
  if (directUnwrap) {
    return directUnwrap;
  }

  // Look for JSON object in last line or block
  const lines = clean.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const candidate = lines.slice(i).join("\n").trim();
    if (candidate.startsWith("{") && candidate.endsWith("}")) {
      const unwrapped = tryUnwrapJson(candidate);
      if (unwrapped) {
        return unwrapped;
      }
    }
  }

  // Support stream-json NDJSON output if enabled
  const streamExtracted = extractTextFromClaudeStream(clean);
  if (streamExtracted.text !== clean && streamExtracted.text.trim().length > 0) {
    return streamExtracted.text;
  }

  return clean;
}

export class AgyAdapter implements AgentAdapter {
  public readonly provider = "agy" as const;
  private readonly binary: string;
  private readonly usePty: boolean;
  private readonly extraArgs: string[];
  private readonly wallClockTimeoutSec: number;

  constructor(config: AgyAdapterConfig = {}) {
    this.binary = config.binary ?? "agy";
    this.usePty = config.usePty ?? false;
    // The JSON envelope is how wet reads the final answer, so the output format is not negotiable
    this.extraArgs = (config.extraArgs ?? []).filter(
      (arg, i, all) => arg !== "--output-format" && all[i - 1] !== "--output-format"
    );
    // `--output-format json` prints nothing until the turn ends, so the only meaningful watchdog
    // is the wall clock.
    this.wallClockTimeoutSec = config.wallClockTimeoutSec ?? 1800;
  }

  public async checkInstalled(): Promise<{ available: boolean; version?: string; binaryPath?: string }> {
    try {
      const { stdout } = await execa(this.binary, ["--version"], { timeout: 15_000 });
      return { available: true, version: stdout.trim(), binaryPath: this.binary };
    } catch {
      return { available: false };
    }
  }

  public async discoverTopModel(override?: string): Promise<string | null> {
    const models = await discoverAgyModels(this.binary);
    return selectTopAgyModel(models, override);
  }

  public getTopModelProfile(config: WetGlobalConfig): { model: string; effort?: string; extraFlags: string[] } {
    const override = config.model_override;
    let resolvedModel: string | null = null;

    if (override && override !== "auto") {
      resolvedModel = override;
    } else if (cachedModels && cachedModels.length > 0) {
      resolvedModel = selectTopAgyModel(cachedModels, override);
    } else {
      try {
        const { stdout } = execaSync(this.binary, ["models"], { timeout: 15_000 });
        const models = parseAgyModelsOutput(stdout);
        if (models.length > 0) {
          cachedModels = models;
          cachedModelsExpiresAt = Date.now() + 60 * 60 * 1000;
          resolvedModel = selectTopAgyModel(models, override);
        }
      } catch {
        // Fall back to the CLI's own default model
      }
    }

    const effort = config.reasoning_effort ?? "max";
    // The best model in the variant of the effort asked for (agy names them together)
    const model = resolvedModel && (!override || override === "auto") ? applyAgyEffort(cachedModels ?? [], resolvedModel, effort) : (resolvedModel ?? "auto");
    return { model, effort, extraFlags: ["--effort", effort] };
  }

  /** `agy usage --json` reports every quota group with its weekly and 5-hour buckets (no tokens used). */
  public async probeUsage(): Promise<UsageSnapshot> {
    const startedAt = new Date();
    try {
      const { stdout, stderr, exitCode } = await execa(this.binary, ["usage", "--json"], {
        timeout: 45_000,
        stdin: "ignore",
        reject: false
      });
      const buckets = parseAgyUsageJson(stdout);
      if (buckets.length > 0) {
        return buildSnapshot("agy", "cli_probe", buckets, { probedAt: startedAt, rawSnippet: stdout.slice(0, 300) });
      }
      return buildSnapshot("agy", "fallback_manual", [], {
        probedAt: startedAt,
        rawSnippet: stdout.slice(0, 300),
        note:
          exitCode === 0
            ? "agy usage returned no quota buckets"
            : `agy usage failed (exit ${exitCode}): ${(stderr || stdout).slice(0, 200)}. Requires agy >= 1.5.25 and a signed-in account.`
      });
    } catch (err: any) {
      logger.debug({ err }, "agy usage probe failed");
      return buildSnapshot("agy", "fallback_manual", [], {
        probedAt: startedAt,
        note: err?.shortMessage ?? err?.message ?? String(err)
      });
    }
  }

  private withMode(flags: string[] | undefined, mode: "plan" | "accept-edits", skipPermissions: boolean): string[] {
    const out: string[] = [];
    const input = flags ?? [];
    for (let i = 0; i < input.length; i++) {
      const f = input[i]!;
      if (f === "--dangerously-skip-permissions") continue;
      if (f === "--mode") {
        i++;
        continue;
      }
      out.push(f);
    }
    out.push("--mode", mode);
    if (skipPermissions) out.push("--dangerously-skip-permissions");
    return out;
  }

  public async runAudit(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    // Plan mode is agy's read-only mode: the audit must never be able to write
    return this.execute(prompt, {
      ...options,
      extraFlags: this.withMode(options.extraFlags, "plan", false),
      cwd: workdir,
      phase: "audit"
    });
  }

  public async runTask(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, {
      ...options,
      extraFlags: this.withMode(options.extraFlags, "accept-edits", true),
      cwd: workdir,
      phase: "execute"
    });
  }

  public async runRepair(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, {
      ...options,
      extraFlags: this.withMode(options.extraFlags, "accept-edits", true),
      cwd: workdir,
      phase: "repair"
    });
  }

  public buildArgs(prompt: string, options: AgentExecutionOptions, wallClockSec: number): string[] {
    // The effort is part of agy's model names: it chooses the model variant and is never passed as
    // --effort, which agy rejects unless it matches the model exactly
    const flags = [...this.extraArgs, ...(options.extraFlags ?? [])];
    let effort: string | null = null;
    const rest: string[] = [];
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === "--effort") {
        effort = flags[i + 1] ?? null;
        i++;
        continue;
      }
      rest.push(flags[i]!);
    }
    const args = ["-p", fitPromptToArgv(prompt), "--output-format", "json", ...rest];
    if (!rest.includes("--model")) {
      const model = resolveAgyModel(cachedModels ?? [], options.model, effort);
      if (model) args.push("--model", model);
    }
    if (!args.includes("--print-timeout")) {
      args.push("--print-timeout", `${wallClockSec}s`);
    }
    return args;
  }

  public async execute(prompt: string, options: AgentExecutionOptions): Promise<ExecutionResult> {
    const startTime = Date.now();
    const timeoutCheck = resolveEffectiveTimeoutMs(options.timeoutSec ?? this.wallClockTimeoutSec, options.deadlineAt);
    if (timeoutCheck.expired) {
      return buildDeadlineExpiredResult();
    }
    const wallClockSec = Math.max(1, Math.floor(timeoutCheck.timeoutMs / 1000));
    const wantsEffort = [...this.extraArgs, ...(options.extraFlags ?? [])].includes("--effort");
    if (!cachedModels && ((options.model && options.model !== "auto") || wantsEffort)) {
      // Needed to tell a model id from a model family, and to pick the variant of the effort
      await discoverAgyModels(this.binary);
    }
    const args = this.buildArgs(prompt, options, wallClockSec);
    const env: Record<string, string> = { ...(process.env as Record<string, string>), TERM: "xterm-256color" };

    const finish = (rawOutput: string, stderr: string, exitCode: number | null | undefined, errMessage?: string) => {
      writeTranscript(options.logFile, `${rawOutput}\n--- stderr ---\n${stderr}`);
      const envelope = parseAgyEnvelope(rawOutput);
      // agy keeps every conversation in one folder, the user's and wet's alike: remember which are wet's
      recordOwnSessions([envelope.conversationId, ...sessionsCreatedSince(path.join(getAgyHome(), "conversations"), startTime - 1000)]);
      const envelopeFailed = envelope.status !== null && envelope.status.toUpperCase() !== "SUCCESS";
      const envelopeError = envelopeFailed
        ? `agy reported status ${envelope.status}${envelope.error ? `: ${envelope.error}` : ""}`
        : undefined;
      return finalizeAdapterExecution({
        providerName: "Agy",
        exitCode: envelopeFailed && (exitCode ?? 0) === 0 ? 1 : exitCode,
        phase: options.phase,
        output: normalizeAgyOutput(rawOutput),
        stderr,
        errMessage: errMessage ?? envelopeError,
        durationMs: Date.now() - startTime,
        taskId: options.taskId,
        providerReportedSuccess: errMessage === undefined && envelope.status?.toUpperCase() === "SUCCESS"
      });
    };

    if (this.usePty) {
      return this.executeWithPty(args, env, options, wallClockSec, finish);
    }

    let stdout = "";
    let stderr = "";
    try {
      const subprocess = execa(this.binary, args, {
        cwd: options.cwd,
        env,
        stdin: "ignore",
        cleanup: true,
        // Give agy's own --print-timeout a chance to end the turn cleanly first
        timeout: timeoutCheck.timeoutMs + Math.min(15_000, Math.round(timeoutCheck.timeoutMs * 0.1))
      });
      subprocess.stdout?.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        stdout += text;
        options.onChunk?.(text);
      });
      subprocess.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const { exitCode } = await subprocess;
      return finish(stdout, stderr, exitCode);
    } catch (err: any) {
      const message = err?.timedOut
        ? `Agy process exceeded wall-clock timeout of ${wallClockSec}s`
        : err?.shortMessage || err?.message || String(err);
      return finish(stdout, stderr, err?.exitCode ?? 1, message);
    }
  }

  private async executeWithPty(
    args: string[],
    env: Record<string, string>,
    options: AgentExecutionOptions,
    wallClockSec: number,
    finish: (raw: string, stderr: string, exitCode: number | null | undefined, errMessage?: string) => ExecutionResult
  ): Promise<ExecutionResult> {
    const pty = await loadNodePty().catch((err: Error) => err);
    if (pty instanceof Error) return finish("", "", 1, pty.message);

    return new Promise<ExecutionResult>((resolve) => {
      let raw = "";
      let timedOut = false;
      let ptyProcess: IPty | null = null;

      const wallClockTimer = setTimeout(() => {
        timedOut = true;
        logger.warn({ wallClockSec }, "Terminating agy process: wall-clock timeout");
        try {
          ptyProcess?.kill("SIGKILL");
        } catch {
          // Already gone
        }
      }, wallClockSec * 1000);

      try {
        ptyProcess = pty.spawn(this.binary, args, { name: "xterm-color", cols: 200, rows: 50, cwd: options.cwd, env });
        ptyProcess.onData((data: string) => {
          raw += data;
          options.onChunk?.(data);
        });
        ptyProcess.onExit(({ exitCode }) => {
          clearTimeout(wallClockTimer);
          const message = timedOut ? `Agy process exceeded wall-clock timeout of ${wallClockSec}s` : undefined;
          const result = finish(raw, "", timedOut ? 124 : exitCode, message);
          // A killed process never completed its turn, whatever partial text it printed
          resolve(timedOut ? { ...result, exitCode: 124, status: "FAILED", digest: null, error: message } : result);
        });
      } catch (err: any) {
        clearTimeout(wallClockTimer);
        resolve(finish(raw, "", 1, err?.message || String(err)));
      }
    });
  }
}
