import { execa } from "execa";
import pty from "node-pty";
import path from "node:path";
import {
  type AgentAdapter,
  type AgentExecutionOptions,
  type ExecutionResult,
  type UsageSnapshot,
  extractTextFromClaudeStream,
  parseUsageText,
  resolveEffectiveTimeoutMs,
  buildDeadlineExpiredResult,
  finalizeAdapterExecution
} from "./agent-adapter.js";
import type { WetGlobalConfig } from "../config/schema.js";
import { getGlobalWetDir } from "../config/global-store.js";
import { logger } from "../utils/logger.js";
import { QuotaGuard } from "../telemetry/quota-guard.js";

export interface ClaudeAdapterConfig {
  binary?: string;
  defaultModel?: string;
  auditModel?: string;
}

export class ClaudeAdapter implements AgentAdapter {
  public readonly provider = "claude" as const;
  private readonly binary: string;
  private readonly defaultModel: string;
  private readonly auditModel: string;

  constructor(config: ClaudeAdapterConfig = {}) {
    this.binary = config.binary ?? "claude";
    this.defaultModel = config.defaultModel ?? "sonnet";
    this.auditModel = config.auditModel ?? "opus";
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
    if (config.model_override && config.model_override !== "auto") {
      return { model: config.model_override, extraFlags: [] };
    }
    return { model: "opus", extraFlags: [] };
  }

  public async probeUsage(): Promise<UsageSnapshot> {
    const startTime = Date.now();
    let ptyOutput = "";

    try {
      // 1. Live PTY probe via /usage
      ptyOutput = await new Promise<string>((resolve) => {
        let full = "";
        let proc: pty.IPty | null = null;
        let settleTimer: NodeJS.Timeout | null = null;

        const cleanupAndResolve = () => {
          if (settleTimer) {
            clearTimeout(settleTimer);
            settleTimer = null;
          }
          clearTimeout(globalTimer);
          try {
            proc?.write("/exit\r");
            setTimeout(() => {
              try {
                proc?.kill("SIGKILL");
              } catch {
                // Ignore
              }
            }, 300);
          } catch {
            // Ignore
          }
          resolve(full);
        };

        const globalTimer = setTimeout(() => {
          try {
            proc?.kill("SIGKILL");
          } catch {
            // Ignore
          }
          resolve(full);
        }, 15000);

        try {
          proc = pty.spawn(this.binary, [], {
            name: "xterm-color",
            cols: 120,
            rows: 40,
            env: { ...(process.env as Record<string, string>), TERM: "xterm-256color" }
          });

          proc.onData((data: string) => {
            full += data;
            // Settle debounce: when relevant usage box output appears, wait 1200ms after last chunk
            if (
              full.includes("5-hour") ||
              full.includes("Weekly") ||
              full.includes("Resets") ||
              full.includes("%")
            ) {
              if (settleTimer) clearTimeout(settleTimer);
              settleTimer = setTimeout(cleanupAndResolve, 1200);
            }
          });

          // Wait a tick then send /usage
          setTimeout(() => {
            try {
              proc?.write("/usage\r");
            } catch {
              // Ignore
            }
          }, 1500);

          proc.onExit(() => {
            if (settleTimer) clearTimeout(settleTimer);
            clearTimeout(globalTimer);
            resolve(full);
          });
        } catch {
          if (settleTimer) clearTimeout(settleTimer);
          clearTimeout(globalTimer);
          resolve(full);
        }
      });
    } catch (err) {
      logger.debug({ err }, "Claude PTY usage probe encountered error");
    }

    const parsed = parseUsageText(ptyOutput);
    if (parsed.weeklyUsedPct !== null || parsed.weeklyResetAt !== null || parsed.window5hUsedPct !== null) {
      return {
        provider: "claude",
        probedAt: new Date(startTime),
        source: "cli_probe",
        buckets: parsed.buckets,
        weeklyUsedPct: parsed.weeklyUsedPct,
        weeklyResetAt: parsed.weeklyResetAt,
        window5hUsedPct: parsed.window5hUsedPct,
        window5hResetAt: parsed.window5hResetAt,
        rawSnippet: ptyOutput.slice(0, 300)
      };
    }

    // 2. Fallback to QuotaGuard scan in global ~/.wet dir (never pollute CWD)
    try {
      const qg = new QuotaGuard(
        {
          claudeMaxSessionBudgetUsd: 25,
          stopAtFiveHourQuotaPct: 90,
          stopAtWeeklyQuotaPct: 95
        },
        path.join(getGlobalWetDir(), "quota-state.json")
      );
      const usage = qg.scanLogs();
      const estimated5hCapUsd = 20.0;
      const window5hPct = Math.min(100, Math.round((usage.cost5hUsd / estimated5hCapUsd) * 100));

      return {
        provider: "claude",
        probedAt: new Date(startTime),
        source: "local_logs",
        buckets: [
          {
            id: "rolling_5h",
            role: "sub_window",
            scope: "account",
            model: null,
            windowType: "rolling",
            durationHours: 5,
            usedPct: window5hPct,
            resetAt: null,
            confidence: "medium"
          }
        ],
        weeklyUsedPct: null,
        weeklyResetAt: null,
        window5hUsedPct: window5hPct,
        window5hResetAt: null
      };
    } catch {
      // 3. Clean fallback
      return {
        provider: "claude",
        probedAt: new Date(startTime),
        source: "fallback_manual",
        buckets: [],
        weeklyUsedPct: null,
        weeklyResetAt: null,
        window5hUsedPct: null,
        window5hResetAt: null
      };
    }
  }

  public async runAudit(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, {
      ...options,
      cwd: workdir,
      model: options.model ?? this.auditModel,
      allowedTools: "Read,Glob,Grep",
      phase: "audit"
    });
  }

  public async runTask(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, {
      ...options,
      cwd: workdir,
      model: options.model ?? this.defaultModel,
      allowedTools:
        options.allowedTools ??
        "Read,Edit,Write,Glob,Grep,Bash(npm:*),Bash(pnpm:*),Bash(yarn:*),Bash(npx:*),Bash(pytest:*),Bash(ruff:*),Bash(mypy:*),Bash(uv:*),Bash(cargo:*),Bash(go test:*),Bash(go vet:*)",
      phase: "execute"
    });
  }

  public async runRepair(prompt: string, workdir: string, options: AgentExecutionOptions = {}): Promise<ExecutionResult> {
    return this.execute(prompt, {
      ...options,
      cwd: workdir,
      model: options.model ?? this.defaultModel,
      allowedTools:
        options.allowedTools ??
        "Read,Edit,Write,Glob,Grep,Bash(npm:*),Bash(pnpm:*),Bash(yarn:*),Bash(npx:*),Bash(pytest:*),Bash(ruff:*),Bash(mypy:*),Bash(uv:*),Bash(cargo:*),Bash(go test:*),Bash(go vet:*)",
      phase: "repair"
    });
  }

  public async execute(prompt: string, options: AgentExecutionOptions): Promise<ExecutionResult> {
    const startTime = Date.now();
    const args: string[] = ["-p", prompt];

    const model = options.model ?? this.defaultModel;
    args.push("--model", model);
    args.push("--output-format", "stream-json");
    args.push("--verbose");

    if (options.extraFlags && options.extraFlags.length > 0) {
      args.push(...options.extraFlags);
    }

    if (options.maxTurns) {
      args.push("--max-turns", String(options.maxTurns));
    }
    if (options.maxBudgetUsd) {
      args.push("--max-budget-usd", String(options.maxBudgetUsd));
    }
    if (options.allowedTools) {
      args.push("--allowedTools", options.allowedTools);
    }

    let fullOutput = "";
    let fullStderr = "";

    const timeoutCheck = resolveEffectiveTimeoutMs(options.timeoutSec ?? 300, options.deadlineAt);
    if (timeoutCheck.expired) {
      return buildDeadlineExpiredResult();
    }

    try {
      const subprocess = execa(this.binary, args, {
        cwd: options.cwd,
        timeout: timeoutCheck.timeoutMs,
        cleanup: true,
        env: {
          ...process.env,
          CI: "1"
        }
      });

      subprocess.stdout?.on("data", (chunk: Buffer) => {
        const str = chunk.toString();
        fullOutput += str;
        options.onChunk?.(str);
      });

      subprocess.stderr?.on("data", (chunk: Buffer) => {
        const str = chunk.toString();
        fullStderr += str;
      });

      const result = await subprocess;
      const durationMs = Date.now() - startTime;
      const extracted = extractTextFromClaudeStream(fullOutput);

      return finalizeAdapterExecution({
        providerName: "Claude Code",
        exitCode: result.exitCode,
        phase: options.phase,
        output: extracted.text,
        stderr: fullStderr,
        durationMs,
        costUsd: extracted.costUsd,
        taskId: options.taskId
      });
    } catch (err: any) {
      const durationMs = Date.now() - startTime;
      const extracted = extractTextFromClaudeStream(fullOutput);

      return finalizeAdapterExecution({
        providerName: "Claude Code",
        exitCode: err?.exitCode ?? 1,
        phase: options.phase,
        output: extracted.text,
        stderr: fullStderr,
        errMessage: err?.message || String(err),
        durationMs,
        costUsd: extracted.costUsd,
        taskId: options.taskId
      });
    }
  }
}
