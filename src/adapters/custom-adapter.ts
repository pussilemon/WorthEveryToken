import { execa } from "execa";
import {
  type AgentAdapter,
  type AgentExecutionOptions,
  type ExecutionResult,
  type UsageSnapshot,
  parseUsageText,
  resolveEffectiveTimeoutMs,
  buildDeadlineExpiredResult,
  finalizeAdapterExecution,
  fitPromptToArgv,
  writeTranscript,
  formatTimeLimit
} from "./agent-adapter.js";
import type { CustomProviderConfig, WetGlobalConfig } from "../config/schema.js";

const PROMPT_PLACEHOLDER = "{{PROMPT}}";

/**
 * Drives any headless coding CLI described in `custom_provider`. The prompt replaces `{{PROMPT}}`
 * in the configured arguments; when no argument contains the placeholder it is written to the
 * tool's standard input instead (no argv size limit).
 */
export class CustomAdapter implements AgentAdapter {
  public readonly provider = "custom" as const;
  private readonly config: CustomProviderConfig;

  constructor(config?: CustomProviderConfig) {
    this.config = config ?? {
      binary: "custom-ai",
      audit_args: ["-p", PROMPT_PLACEHOLDER],
      exec_args: ["-p", PROMPT_PLACEHOLDER]
    };
  }

  public async checkInstalled(): Promise<{ available: boolean; version?: string; binaryPath?: string }> {
    try {
      const { stdout } = await execa(this.config.binary, ["--version"], { timeout: 15_000, stdin: "ignore" });
      return { available: true, version: stdout.trim(), binaryPath: this.config.binary };
    } catch {
      return { available: false };
    }
  }

  public getTopModelProfile(config: WetGlobalConfig): { model: string; effort?: string; extraFlags: string[] } {
    return {
      // The command line in `custom_provider` decides the model: wet only labels it
      model: config.model_override && config.model_override !== "auto" ? config.model_override : "auto",
      effort: config.reasoning_effort,
      extraFlags: []
    };
  }

  public async probeUsage(): Promise<UsageSnapshot> {
    const startTime = Date.now();
    let snippet = "";
    if (this.config.usage_cmd && this.config.usage_cmd.trim().length > 0) {
      try {
        const { stdout } = await execa(this.config.usage_cmd, { shell: true, timeout: 30_000, stdin: "ignore", reject: false });
        snippet = stdout;
      } catch {
        // The command could not be started: reported below as "no figures"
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
      rawSnippet: snippet.slice(0, 300),
      ...(parsed.buckets.length === 0
        ? {
            note: this.config.usage_cmd
              ? "custom_provider.usage_cmd printed no recognisable quota figures"
              : "No custom_provider.usage_cmd configured: confirm the reset schedule in Settings"
          }
        : {})
    };
  }

  /** Builds the command line and tells whether the prompt has to go through standard input. */
  private buildInvocation(template: string[] | undefined, prompt: string): { args: string[]; stdinPrompt: string | null } {
    if (!template || !Array.isArray(template)) {
      return { args: ["-p", fitPromptToArgv(prompt)], stdinPrompt: null };
    }
    if (!template.some((arg) => arg.includes(PROMPT_PLACEHOLDER))) {
      return { args: [...template], stdinPrompt: prompt };
    }
    const fitted = fitPromptToArgv(prompt);
    // A function replacement keeps "$&" and "$$" in the prompt literal
    return { args: template.map((arg) => arg.replaceAll(PROMPT_PLACEHOLDER, () => fitted)), stdinPrompt: null };
  }

  public async runAudit(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.executeArgs(this.buildInvocation(this.config.audit_args, prompt), { ...options, cwd: workdir, phase: "audit" });
  }

  public async runTask(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.executeArgs(this.buildInvocation(this.config.exec_args, prompt), { ...options, cwd: workdir, phase: "execute" });
  }

  public async runRepair(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.executeArgs(this.buildInvocation(this.config.exec_args, prompt), { ...options, cwd: workdir, phase: "repair" });
  }

  private async executeArgs(
    invocation: { args: string[]; stdinPrompt: string | null },
    options: AgentExecutionOptions
  ): Promise<ExecutionResult> {
    const startTime = Date.now();
    const finalArgs = [...invocation.args, ...(options.extraFlags ?? [])];
    let fullOutput = "";
    let fullStderr = "";

    const timeoutCheck = resolveEffectiveTimeoutMs(options.timeoutSec ?? 1800, options.deadlineAt);
    if (timeoutCheck.expired) {
      return buildDeadlineExpiredResult();
    }

    let exitCode: number | null | undefined;
    let errMessage: string | undefined;
    try {
      const subprocess = execa(this.config.binary, finalArgs, {
        cwd: options.cwd,
        timeout: timeoutCheck.timeoutMs,
        cleanup: true,
        ...(invocation.stdinPrompt === null ? { stdin: "ignore" as const } : { input: invocation.stdinPrompt }),
        env: { ...(process.env as Record<string, string>) }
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

      exitCode = (await subprocess).exitCode;
    } catch (err: any) {
      exitCode = err?.exitCode ?? 1;
      errMessage = err?.timedOut
        ? `Custom provider exceeded the ${formatTimeLimit(timeoutCheck.timeoutMs)} time limit`
        : err?.shortMessage || err?.message || String(err);
    }

    writeTranscript(options.logFile, `${fullOutput}\n--- stderr ---\n${fullStderr}`);

    return finalizeAdapterExecution({
      providerName: "Custom provider",
      exitCode,
      phase: options.phase,
      output: `${fullOutput}\n${fullStderr}`.trim(),
      stderr: fullStderr,
      errMessage,
      durationMs: Date.now() - startTime,
      taskId: options.taskId
    });
  }
}
