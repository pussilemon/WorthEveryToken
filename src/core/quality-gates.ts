import { execa } from "execa";
import fs from "node:fs";
import path from "node:path";
import type { GateBaseline, QualityGateCommand, Task } from "../config/schema.js";
import { logger } from "../utils/logger.js";
import { compilePrompt } from "../config/loader.js";
import type { AgentAdapter } from "../adapters/agent-adapter.js";
import type { GitManager } from "../git/git-manager.js";

export interface QualityGateRunResult {
  passed: boolean;
  failedGate?: QualityGateCommand;
  errorOutput?: string;
  durationMs: number;
}

export interface AutoRepairOutcome {
  passed: boolean;
  rateLimited?: boolean;
  rateLimitType?: "5h" | "weekly";
  rateLimitReset?: string;
  /** Notional cost of the repair sessions, when the provider reports it */
  costUsd?: number;
}

const MAX_REPAIR_DIFF_CHARS = 24_000;
const MAX_GATE_OUTPUT_CHARS = 16_000;

/** What the command printed, stdout and stderr in the order a terminal would show them. */
function capturedOutput(err: any): string {
  const combined =
    typeof err?.all === "string" && err.all.length > 0 ? err.all : `${err?.stdout ?? ""}\n${err?.stderr ?? ""}`;
  // Colour codes and cursor movements are noise for a model and for a report
  return combined.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
}

/** The last meaningful lines of a gate's output on one line (blank lines and script banners removed). */
export function summarizeGateOutput(output: string, maxLines = 3, maxChars = 300): string {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("> "))
    .slice(-maxLines)
    .join(" | ")
    .slice(-maxChars);
}

export class QualityGatesRunner {
  private commands: QualityGateCommand[];
  private readonly timeoutSec: number;
  private readonly gateTimeoutMs = new Map<string, number>();

  constructor(commands: QualityGateCommand[], timeoutSec = 900) {
    this.commands = commands.filter((g) => g.cmd.trim().length > 0);
    this.timeoutSec = timeoutSec;
  }

  public getActiveGates(): QualityGateCommand[] {
    return [...this.commands];
  }

  /** One line per enforced gate, for prompts and reports. */
  public describeGates(): string {
    if (this.commands.length === 0) {
      return "(none configured: your change is not verified automatically, so be extra careful)";
    }
    return this.commands.map((g) => `- ${g.name}: \`${g.cmd}\``).join("\n");
  }

  private buildEnv(worktreePath: string): NodeJS.ProcessEnv {
    const extraBins: string[] = [];
    for (const venvDir of [".venv", "venv"]) {
      const binDir = path.join(worktreePath, venvDir, "bin");
      if (fs.existsSync(binDir)) extraBins.push(binDir);
    }
    const nodeBin = path.join(worktreePath, "node_modules", ".bin");
    if (fs.existsSync(nodeBin)) extraBins.push(nodeBin);
    const envPath =
      extraBins.length > 0 ? `${extraBins.join(path.delimiter)}${path.delimiter}${process.env.PATH ?? ""}` : process.env.PATH;
    return { ...process.env, PATH: envPath, CI: "1" };
  }

  /**
   * Runs every gate once on the untouched code. A gate that already fails there cannot tell a
   * good change from a bad one (and would send the agent chasing someone else's failure), so it is
   * switched off for this cycle and reported. Slow gates get a timeout proportional to their run time.
   */
  public async establishBaseline(worktreePath: string): Promise<GateBaseline[]> {
    const baseline: GateBaseline[] = [];
    const env = this.buildEnv(worktreePath);
    for (const gate of this.commands) {
      const started = Date.now();
      try {
        await execa(gate.cmd, { cwd: worktreePath, timeout: this.timeoutSec * 1000, shell: true, env, all: true, stdin: "ignore" });
        baseline.push({ name: gate.name, cmd: gate.cmd, passed: true, duration_ms: Date.now() - started });
      } catch (err: any) {
        const note = err?.timedOut
          ? `timed out after ${this.timeoutSec}s on the unmodified code`
          : `already failing on the unmodified code: ${summarizeGateOutput(capturedOutput(err), 6) || err?.shortMessage || "unknown error"}`;
        logger.warn({ gate: gate.name, note }, "Quality gate fails at baseline: disabled for this cycle");
        baseline.push({ name: gate.name, cmd: gate.cmd, passed: false, duration_ms: Date.now() - started, note });
      }
    }
    this.applyBaseline(baseline);
    return baseline;
  }

  /** Re-applies a baseline recorded by an earlier wave of the same cycle. */
  public applyBaseline(baseline: GateBaseline[]): void {
    const byCmd = new Map(baseline.map((b) => [b.cmd, b]));
    this.commands = this.commands.filter((g) => byCmd.get(g.cmd)?.passed !== false);
    for (const b of baseline) {
      if (b.passed) {
        this.gateTimeoutMs.set(b.cmd, Math.max(this.timeoutSec * 1000, b.duration_ms * 3 + 30_000));
      }
    }
  }

  public async runAllGates(worktreePath: string): Promise<QualityGateRunResult> {
    const startTime = Date.now();
    const env = this.buildEnv(worktreePath);

    for (const gate of this.commands) {
      logger.info({ gate: gate.name, cmd: gate.cmd }, "Running quality gate");
      const timeoutMs = this.gateTimeoutMs.get(gate.cmd) ?? this.timeoutSec * 1000;
      try {
        await execa(gate.cmd, { cwd: worktreePath, timeout: timeoutMs, shell: true, env, all: true, stdin: "ignore" });
      } catch (err: any) {
        const lines = capturedOutput(err).split("\n");
        const verdict = err?.timedOut
          ? `The command did not finish within ${Math.round(timeoutMs / 1000)}s and was stopped.`
          : `The command exited with code ${err?.exitCode ?? "unknown"}.`;
        // The end of the output is where the failure is; cap the size too (minified lines)
        const truncatedOutput = `${verdict}\n${lines.slice(-120).join("\n").slice(-MAX_GATE_OUTPUT_CHARS)}`.trim();

        logger.warn({ gate: gate.name, lines: lines.length }, "Quality gate failed");
        return {
          passed: false,
          failedGate: gate,
          errorOutput: truncatedOutput,
          durationMs: Date.now() - startTime
        };
      }
    }

    return {
      passed: true,
      durationMs: Date.now() - startTime
    };
  }

  public async runAutoRepairLoopWithOutcome(
    task: Task,
    worktreePath: string,
    adapter: AgentAdapter,
    gitManager: GitManager,
    maxRetries = 3,
    promptTemplatePath = "prompts/phase3-repair.md",
    deadlineAt?: Date,
    model?: string,
    extraFlags?: string[],
    runOptions: { timeoutSec?: number; logDir?: string; maxTurns?: number; maxBudgetUsd?: number; limits?: string } = {}
  ): Promise<AutoRepairOutcome> {
    let gateResult = await this.runAllGates(worktreePath);
    if (gateResult.passed) {
      return { passed: true };
    }

    let attempt = 0;
    let costUsd = 0;
    while (!gateResult.passed && attempt < maxRetries) {
      attempt++;
      task.retries = attempt;
      logger.info(
        { taskId: task.id, attempt, maxRetries, failedGate: gateResult.failedGate?.name, provider: adapter.provider },
        "Initiating auto-repair session with provider"
      );

      const rawDiff = await gitManager.getDiff(worktreePath);
      const boundedDiff =
        rawDiff.length > MAX_REPAIR_DIFF_CHARS
          ? `${rawDiff.slice(0, MAX_REPAIR_DIFF_CHARS)}\n... [diff truncated at ${MAX_REPAIR_DIFF_CHARS} chars]`
          : rawDiff;

      const repairPrompt = compilePrompt(promptTemplatePath, {
        TASK_ID: task.id,
        TASK_TITLE: task.title,
        GATE_NAME: gateResult.failedGate?.name ?? "unknown",
        GATE_CMD: gateResult.failedGate?.cmd ?? "unknown",
        ERROR_OUTPUT: gateResult.errorOutput ?? "Unknown error",
        GIT_DIFF: boundedDiff || "(no unstaged diff)",
        LIMITS: runOptions.limits ?? ""
      });

      if (deadlineAt && deadlineAt.getTime() - Date.now() < 60_000) {
        task.failure_reason = `Quality gate '${gateResult.failedGate?.name}' failed and no time is left before the hard stop to repair it`;
        return { passed: false, costUsd };
      }

      const repairResult = await adapter.runRepair(repairPrompt, worktreePath, {
        deadlineAt,
        model,
        extraFlags,
        timeoutSec: runOptions.timeoutSec,
        maxTurns: runOptions.maxTurns,
        maxBudgetUsd: runOptions.maxBudgetUsd,
        phase: "repair",
        taskId: task.id,
        logFile: runOptions.logDir ? path.join(runOptions.logDir, `${task.id}-repair-${attempt}.log`) : undefined
      });

      costUsd += repairResult.metrics?.estimatedCostUsd ?? 0;

      if (repairResult.status === "RATE_LIMITED") {
        logger.warn({ taskId: task.id }, "Repair session hit rate limit");
        return {
          passed: false,
          rateLimited: true,
          rateLimitType: repairResult.rateLimitType ?? "5h",
          rateLimitReset: repairResult.rateLimitReset,
          costUsd
        };
      }

      if (repairResult.status === "BLOCKED") {
        logger.warn({ taskId: task.id, reason: repairResult.blockedReason }, "Repair session reported BLOCKED");
        task.failure_reason = `Blocked during repair: ${repairResult.blockedReason}`;
        return { passed: false, costUsd };
      }

      // Re-run gates after repair attempt
      gateResult = await this.runAllGates(worktreePath);
      if (gateResult.passed) {
        logger.info({ taskId: task.id, attempt }, "Quality gates passed after repair!");
        return { passed: true, costUsd };
      }
    }

    task.failure_reason = `Quality gate '${gateResult.failedGate?.name}' failed after ${attempt} repair attempt(s): ${summarizeGateOutput(gateResult.errorOutput ?? "")}`;
    return { passed: false, costUsd };
  }

  public async runAutoRepairLoop(
    task: Task,
    worktreePath: string,
    adapter: AgentAdapter,
    gitManager: GitManager,
    maxRetries = 3,
    promptTemplatePath = "prompts/phase3-repair.md",
    deadlineAt?: Date,
    model?: string,
    extraFlags?: string[]
  ): Promise<boolean> {
    const outcome = await this.runAutoRepairLoopWithOutcome(
      task,
      worktreePath,
      adapter,
      gitManager,
      maxRetries,
      promptTemplatePath,
      deadlineAt,
      model,
      extraFlags
    );
    return outcome.passed;
  }
}
