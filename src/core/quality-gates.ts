import { execa } from "execa";
import fs from "node:fs";
import path from "node:path";
import type { QualityGateCommand, Task } from "../config/schema.js";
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
}

const MAX_REPAIR_DIFF_CHARS = 24_000;

export class QualityGatesRunner {
  private readonly commands: QualityGateCommand[];
  private readonly timeoutSec: number;

  constructor(commands: QualityGateCommand[], timeoutSec = 120) {
    this.commands = commands;
    this.timeoutSec = timeoutSec;
  }

  public async runAllGates(worktreePath: string): Promise<QualityGateRunResult> {
    const startTime = Date.now();
    const extraBins: string[] = [];
    for (const venvDir of [".venv", "venv"]) {
      const binDir = path.join(worktreePath, venvDir, "bin");
      if (fs.existsSync(binDir)) {
        extraBins.push(binDir);
      }
    }
    const envPath =
      extraBins.length > 0
        ? `${extraBins.join(path.delimiter)}${path.delimiter}${process.env.PATH ?? ""}`
        : process.env.PATH;

    for (const gate of this.commands) {
      if (!gate.cmd.trim()) continue;
      logger.info({ gate: gate.name, cmd: gate.cmd }, "Running quality gate");
      try {
        await execa(gate.cmd, {
          cwd: worktreePath,
          timeout: this.timeoutSec * 1000,
          shell: true,
          env: {
            ...process.env,
            PATH: envPath
          }
        });
      } catch (err: any) {
        const rawOutput = (err?.stdout || "") + "\n" + (err?.stderr || "") + "\n" + (err?.message || "");
        const lines = rawOutput.split("\n");
        const truncatedOutput = lines.slice(-120).join("\n");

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
    extraFlags?: string[]
  ): Promise<AutoRepairOutcome> {
    let gateResult = await this.runAllGates(worktreePath);
    if (gateResult.passed) {
      return { passed: true };
    }

    let attempt = 0;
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
        GIT_DIFF: boundedDiff || "(no unstaged diff)"
      });

      const repairResult = await adapter.runRepair(repairPrompt, worktreePath, {
        allowedTools:
          "Read,Edit,Write,Glob,Grep,Bash(npm:*),Bash(pnpm:*),Bash(yarn:*),Bash(npx:*),Bash(pytest:*),Bash(ruff:*),Bash(mypy:*),Bash(uv:*),Bash(cargo:*),Bash(go test:*)",
        deadlineAt,
        model,
        extraFlags,
        phase: "repair",
        taskId: task.id
      });

      if (repairResult.status === "RATE_LIMITED") {
        logger.warn({ taskId: task.id }, "Repair session hit rate limit");
        return {
          passed: false,
          rateLimited: true,
          rateLimitType: repairResult.rateLimitType ?? "5h",
          rateLimitReset: repairResult.rateLimitReset
        };
      }

      if (repairResult.status === "BLOCKED") {
        logger.warn({ taskId: task.id, reason: repairResult.blockedReason }, "Repair session reported BLOCKED");
        task.failure_reason = `Blocked during repair: ${repairResult.blockedReason}`;
        return { passed: false };
      }

      // Re-run gates after repair attempt
      gateResult = await this.runAllGates(worktreePath);
      if (gateResult.passed) {
        logger.info({ taskId: task.id, attempt }, "Quality gates passed after repair!");
        return { passed: true };
      }
    }

    task.failure_reason = `Quality gate '${gateResult.failedGate?.name}' failed after ${maxRetries} repair attempts`;
    return { passed: false };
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
