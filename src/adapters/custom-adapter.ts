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
import type { CustomProviderConfig, WetGlobalConfig } from "../config/schema.js";

export class CustomAdapter implements AgentAdapter {
  public readonly provider = "custom" as const;
  private readonly config: CustomProviderConfig;

  constructor(config?: CustomProviderConfig) {
    this.config = config ?? {
      binary: "custom-ai",
      audit_args: ["-p", "{{PROMPT}}"],
      exec_args: ["-p", "{{PROMPT}}"],
      use_pty: false
    };
  }

  public async checkInstalled(): Promise<{ available: boolean; version?: string; binaryPath?: string }> {
    try {
      const { stdout } = await execa(this.config.binary, ["--version"]);
      return { available: true, version: stdout.trim(), binaryPath: this.config.binary };
    } catch {
      return { available: false };
    }
  }

  public getTopModelProfile(config: WetGlobalConfig): { model: string; effort?: string; extraFlags: string[] } {
    return {
      model: config.model_override && config.model_override !== "auto" ? config.model_override : "custom-top",
      effort: config.reasoning_effort,
      extraFlags: []
    };
  }

  public async probeUsage(): Promise<UsageSnapshot> {
    const startTime = Date.now();
    let snippet = "";
    if (this.config.usage_cmd && this.config.usage_cmd.trim().length > 0) {
      try {
        const { stdout } = await execa(this.config.usage_cmd, { shell: true, timeout: 8000 });
        snippet = stdout;
      } catch {
        // Fallback
      }
    }
    const parsed = parseUsageText(snippet);
    return {
      provider: "custom",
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

  private replacePrompt(args: string[] | undefined, prompt: string): string[] {
    if (!args || !Array.isArray(args)) {
      return ["-p", prompt];
    }
    return args.map((arg) => (arg.includes("{{PROMPT}}") ? arg.replace("{{PROMPT}}", () => prompt) : arg));
  }

  public async runAudit(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    const args = this.replacePrompt(this.config.audit_args, prompt);
    return this.executeArgs(args, { ...options, cwd: workdir, phase: "audit" });
  }

  public async runTask(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    const args = this.replacePrompt(this.config.exec_args, prompt);
    return this.executeArgs(args, { ...options, cwd: workdir, phase: "execute" });
  }

  public async runRepair(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    const args = this.replacePrompt(this.config.exec_args, prompt);
    return this.executeArgs(args, { ...options, cwd: workdir, phase: "repair" });
  }

  private async executeArgs(args: string[], options: AgentExecutionOptions): Promise<ExecutionResult> {
    const startTime = Date.now();
    const finalArgs = [...args, ...(options.extraFlags ?? [])];
    let fullOutput = "";
    let fullStderr = "";

    const timeoutCheck = resolveEffectiveTimeoutMs(options.timeoutSec ?? 300, options.deadlineAt);
    if (timeoutCheck.expired) {
      return buildDeadlineExpiredResult();
    }

    try {
      const subprocess = execa(this.config.binary, finalArgs, {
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
      const combined = (fullOutput + "\n" + fullStderr).trim();

      return finalizeAdapterExecution({
        providerName: "Custom provider",
        exitCode,
        phase: options.phase,
        output: combined,
        stderr: fullStderr,
        durationMs,
        taskId: options.taskId
      });
    } catch (err: any) {
      const durationMs = Date.now() - startTime;
      const combined = (fullOutput + "\n" + fullStderr).trim();
      return finalizeAdapterExecution({
        providerName: "Custom provider",
        exitCode: err?.exitCode ?? 1,
        phase: options.phase,
        output: combined,
        stderr: fullStderr,
        errMessage: err?.message || String(err),
        durationMs,
        taskId: options.taskId
      });
    }
  }
}
