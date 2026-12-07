import { execa } from "execa";
import {
  type AgentAdapter,
  type AgentExecutionOptions,
  type ExecutionResult,
  type UsageSnapshot,
  resolveEffectiveTimeoutMs,
  buildDeadlineExpiredResult,
  finalizeAdapterExecution,
  fitPromptToArgv,
  writeTranscript,
  formatTimeLimit
} from "./agent-adapter.js";
import { buildSnapshot } from "./usage-parsers.js";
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
  private readonly defaultModel: string | null;
  private readonly timeoutSec: number;

  constructor(config: GeminiAdapterConfig = {}) {
    this.binary = config.binary ?? "gemini";
    // No hardcoded model: without an override the CLI picks its current default
    this.defaultModel = config.defaultModel ?? null;
    this.timeoutSec = config.timeoutSec ?? 1800;
  }

  public async checkInstalled(): Promise<{ available: boolean; version?: string; binaryPath?: string }> {
    try {
      const { stdout } = await execa(this.binary, ["--version"], { timeout: 20_000, stdin: "ignore" });
      return { available: true, version: stdout.trim(), binaryPath: this.binary };
    } catch {
      return { available: false };
    }
  }

  public getTopModelProfile(config: WetGlobalConfig): { model: string; effort?: string; extraFlags: string[] } {
    const model =
      config.model_override && config.model_override !== "auto" ? config.model_override : (this.defaultModel ?? "auto");
    const effort = config.reasoning_effort ?? "max";
    return { model, effort, extraFlags: [] };
  }

  /**
   * Gemini CLI exposes its quota only inside the interactive `/stats` screen. Anything typed after
   * `gemini` in headless mode is sent to the model as a prompt, so there is nothing safe to run here:
   * wet relies on the reset schedule confirmed by the user and on rate limits observed while working.
   */
  public async probeUsage(): Promise<UsageSnapshot> {
    return buildSnapshot("gemini", "fallback_manual", [], {
      note: "Gemini CLI has no headless usage command: confirm the reset schedule in Settings"
    });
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
    const args: string[] = ["-p", fitPromptToArgv(prompt), "--skip-trust"];
    if (!extraFlags.includes("--output-format") && !extraFlags.includes("-o")) {
      args.push("--output-format", "json");
    }
    const phase = options.phase ?? "execute";
    if (!extraFlags.includes("-y") && !extraFlags.includes("--yolo") && !extraFlags.includes("--approval-mode")) {
      // "plan" is Gemini's read-only mode (Phase 1); "yolo" auto-approves edits inside the worktree
      args.push("--approval-mode", phase === "audit" ? "plan" : "yolo");
    }
    args.push(...extraFlags);
    if (options.model && options.model !== "auto") {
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
        stdin: "ignore",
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
      writeTranscript(options.logFile, `${fullOutput}\n--- stderr ---\n${fullStderr}`);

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
      writeTranscript(options.logFile, `${fullOutput}\n--- stderr ---\n${fullStderr}`);
      return finalizeAdapterExecution({
        providerName: "Gemini CLI",
        exitCode: err?.exitCode ?? 1,
        phase,
        output: unwrapped,
        stderr: fullStderr,
        errMessage: err?.timedOut
          ? `Gemini CLI exceeded the ${formatTimeLimit(timeoutCheck.timeoutMs)} time limit`
          : err?.shortMessage || err?.message || String(err),
        durationMs,
        taskId: options.taskId
      });
    }
  }
}
