import { execa } from "execa";
import {
  type AgentAdapter,
  type AgentExecutionOptions,
  type ExecutionResult,
  type UsageSnapshot,
  parseUsageText,
  resolveEffectiveTimeoutMs,
  buildDeadlineExpiredResult,
  finalizeAdapterExecution
} from "./agent-adapter.js";
import type { WetGlobalConfig } from "../config/schema.js";

export interface GeminiAdapterConfig {
  binary?: string;
  defaultModel?: string;
  timeoutSec?: number;
}

export function unwrapGeminiOutput(rawStdout: string): string {
  try {
    const parsedJson = JSON.parse(rawStdout.trim());
    if (parsedJson && typeof parsedJson === "object") {
      const candidate =
        parsedJson.response ?? parsedJson.result ?? parsedJson.content ?? parsedJson.text;
      if (typeof candidate === "string") {
        return candidate;
      }
    }
  } catch {
    // Not wrapped JSON
  }
  return rawStdout;
}

export class GeminiAdapter implements AgentAdapter {
  public readonly provider = "gemini" as const;
  private readonly binary: string;
  private readonly defaultModel: string;
  private readonly timeoutSec: number;

  constructor(config: GeminiAdapterConfig = {}) {
    this.binary = config.binary ?? "gemini";
    this.defaultModel = config.defaultModel ?? "gemini-2.5-pro";
    this.timeoutSec = config.timeoutSec ?? 300;
  }

  public async checkInstalled(): Promise<{ available: boolean; version?: string; binaryPath?: string }> {
    try {
      const { stdout } = await execa(this.binary, ["--version"]);
      return { available: true, version: stdout.trim(), binaryPath: this.binary };
    } catch {
      return { available: false };
    }
  }

  public getTopModelProfile(config: WetGlobalConfig): { model: string; effort?: string; extraFlags: string[] } {
    const model = config.model_override && config.model_override !== "auto" ? config.model_override : this.defaultModel;
    const effort = config.reasoning_effort ?? "max";
    return { model, effort, extraFlags: [] };
  }

  public async probeUsage(): Promise<UsageSnapshot> {
    const startTime = Date.now();
    let snippet = "";
    try {
      const { stdout } = await execa(this.binary, ["status"], { timeout: 8000 });
      snippet = stdout;
    } catch {
      // Fallback
    }
    const parsed = parseUsageText(snippet);
    return {
      provider: "gemini",
      probedAt: new Date(startTime),
      source: parsed.weeklyUsedPct !== null ? "cli_probe" : "fallback_manual",
      buckets: parsed.buckets,
      weeklyUsedPct: parsed.weeklyUsedPct,
      weeklyResetAt: parsed.weeklyResetAt,
      window5hUsedPct: parsed.window5hUsedPct,
      window5hResetAt: parsed.window5hResetAt,
      rawSnippet: snippet.slice(0, 300)
    };
  }

  public async runAudit(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, {
      ...options,
      cwd: workdir,
      phase: "audit"
    });
  }

  public async runTask(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, {
      ...options,
      cwd: workdir,
      phase: "execute"
    });
  }

  public async runRepair(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, {
      ...options,
      cwd: workdir,
      phase: "repair"
    });
  }

  public async execute(prompt: string, options: AgentExecutionOptions): Promise<ExecutionResult> {
    const startTime = Date.now();
    const extraFlags = options.extraFlags ?? [];
    const args: string[] = ["-p", prompt];
    if (!extraFlags.includes("--output-format")) {
      args.push("--output-format", "json");
    }
    const phase = options.phase ?? "execute";
    if (
      (phase === "execute" || phase === "repair") &&
      !extraFlags.includes("-y") &&
      !extraFlags.includes("--yolo") &&
      !extraFlags.includes("--approval-mode")
    ) {
      args.push("-y");
    }
    args.push(...extraFlags);
    if (options.model) {
      args.push("-m", options.model);
    }

    let fullOutput = "";
    let fullStderr = "";

    const timeoutCheck = resolveEffectiveTimeoutMs(options.timeoutSec ?? this.timeoutSec, options.deadlineAt);
    if (timeoutCheck.expired) {
      return buildDeadlineExpiredResult();
    }

    try {
      const subprocess = execa(this.binary, args, {
        cwd: options.cwd,
        timeout: timeoutCheck.timeoutMs,
        cleanup: true,
        env: {
          ...(process.env as Record<string, string>)
        }
      });

      subprocess.stdout?.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        fullOutput += text;
        options.onChunk?.(text);
      });

      subprocess.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        fullStderr += text;
        options.onChunk?.(text);
      });

      const { exitCode } = await subprocess;
      const durationMs = Date.now() - startTime;
      const unwrapped = unwrapGeminiOutput(fullOutput);

      return finalizeAdapterExecution({
        providerName: "Gemini CLI",
        exitCode,
        phase,
        output: unwrapped,
        stderr: fullStderr,
        durationMs,
        taskId: options.taskId
      });
    } catch (err: any) {
      const durationMs = Date.now() - startTime;
      const unwrapped = unwrapGeminiOutput(fullOutput);
      return finalizeAdapterExecution({
        providerName: "Gemini CLI",
        exitCode: err?.exitCode ?? 1,
        phase,
        output: unwrapped,
        stderr: fullStderr,
        errMessage: err?.message || String(err),
        durationMs,
        taskId: options.taskId
      });
    }
  }
}
