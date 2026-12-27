import fs from "node:fs";
import path from "node:path";
import {
  TASK_CATEGORIES,
  type WetConfig,
  type Backlog,
  type Task,
  type WetGlobalConfig,
  type QuotaBucket
} from "../config/schema.js";
import { GitManager, AuditBranchBusyError } from "../git/git-manager.js";
import { DagScheduler, type TaskExecutionOutcome } from "./dag-scheduler.js";
import { type AgentAdapter, type ExecutionResult, parseFixPlanMd } from "../adapters/agent-adapter.js";
import { ClaudeAdapter } from "../adapters/claude-adapter.js";
import { QualityGatesRunner } from "./quality-gates.js";
import { CircuitBreaker } from "./circuit-breaker.js";
import { CycleGuard } from "../scheduler/cycle-guard.js";
import { classifyTopology, poolForModel } from "../scheduler/quota-topology.js";
import { Reporter } from "../telemetry/reporter.js";
import {
  compilePrompt,
  loadBacklog,
  saveBacklog,
  getWetDir,
  autoDetectQualityGates,
  quarantineBacklog
} from "../config/loader.js";
import {
  breakDependencyCycles,
  highestItemNumber,
  parseAuditOutput
} from "./audit.js";
import { BaseFollower, describeChangesSince } from "./base-follower.js";
import { auditsRanDry } from "./cycle.js";
import { KnownFindings, loadMemory, noteRepeated, setSuggestionStatus, tasksLeftBehind, updateMemory } from "./memory.js";
import { logger } from "../utils/logger.js";
import { loadGlobalConfig } from "../config/global-store.js";
import { ensureWetIgnored } from "../utils/git-root.js";
import { describeProtectedPaths } from "./protected-paths.js";
import {
  awayFrom,
  countPasses,
  depthNote,
  describeWorkForAudit,
  describeWorkForChanges,
  lensHistory,
  nextLens,
  refusedChange,
  runnableTasks,
  taskRulesTemplate
} from "./work-scope.js";

export type WaveOutcome =
  | "COMPLETED"
  | "RATE_LIMITED_5H"
  | "RATE_LIMITED_WEEKLY"
  | "TARGET_REACHED"
  | "BUDGET_REACHED"
  | "HARD_STOP_REACHED"
  | "CIRCUIT_BREAKER"
  | "STOPPED"
  | "EARLY_RESET_DETECTED"
  | "YIELDED_TO_USER";

export interface SafetyCheckResult {
  allowed: boolean;
  reason?: string;
  /** How the wave must end when the check refuses to continue */
  outcome?: WaveOutcome;
  /** When the limit that stopped the wave is lifted (ISO timestamp), if known */
  resetAt?: string;
}

export interface OrchestratorRunOptions {
  dryRun?: boolean;
  workers?: number;
  maxBudget?: number;
  resume?: boolean;
  hardStopAt?: Date;
  selectedModel?: string | null;
  /** Upper bound of audit passes for this run (defaults to execution.max_audit_passes_per_cycle) */
  maxAuditPasses?: number;
  /** Called before every audit pass and every task: quota, cycle and user-activity guards */
  onBeforeTaskCheck?: () => Promise<SafetyCheckResult>;
  /** Live quota state reported by the provider while it works */
  onUsageObserved?: (buckets: QuotaBucket[]) => void;
}

export interface WaveRunResult {
  outcome: WaveOutcome;
  stopReason: string;
  tasksCompleted: number;
  tasksFailed: number;
  /** Tasks finished during this wave only */
  tasksCompletedThisWave: number;
  auditPassesThisWave: number;
  reportPath?: string;
  rateLimitReset?: string;
}

type AuditPassResult =
  | { status: "ok"; newTasks: number; newSuggestions: number }
  | { status: "rate_limited"; type: "5h" | "weekly"; reset?: string }
  | { status: "failed"; error: string; lens: string };

/** A quota bucket is considered exhausted from this usage on (the provider refuses new work). */
const EXHAUSTED_PCT = 99.5;

/** A file somebody committed to in the last hours is probably still being worked on: its tasks come last. */
const RECENT_WORK_HOURS = 3;

export class Orchestrator {
  private readonly config: WetConfig;
  private readonly globalConfig: WetGlobalConfig;
  private readonly gitManager: GitManager;
  private readonly adapter: AgentAdapter;
  private readonly qualityGatesRunner: QualityGatesRunner;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly wetDir: string;
  private readonly tasksPath: string;
  private readonly logsDir: string;
  private stopRequested = false;
  private stopReason = "Backlog completed";
  private stopOutcome: WaveOutcome = "COMPLETED";
  private rateLimitReset?: string;
  private lastQuotaVerifyMs = 0;
  /** The model of the sessions being run: it tells which quota they draw from */
  private modelInUse: string | null = null;
  /** Notional cost of this wave so far: audits, tasks and repairs */
  private waveCostUsd = 0;

  constructor(config: WetConfig, adapter?: AgentAdapter, globalConfig?: WetGlobalConfig) {
    this.config = config;
    this.globalConfig = globalConfig ?? loadGlobalConfig();
    this.wetDir = getWetDir(config.project.root);
    this.tasksPath = path.join(this.wetDir, "tasks.json");
    this.logsDir = path.join(this.wetDir, "logs");

    if (config.quality_gates.auto_detect && config.quality_gates.commands.length === 0) {
      config.quality_gates.commands = autoDetectQualityGates(config.project.root);
    }

    this.gitManager = new GitManager({
      repoRoot: config.project.root,
      baseBranch: config.project.base_branch,
      auditBranchPrefix: config.project.audit_branch_prefix,
      worktreeDir: config.project.worktree_dir
    });

    this.adapter =
      adapter ??
      new ClaudeAdapter({
        binary: config.claude?.binary,
        defaultModel: config.claude?.model
      });

    this.qualityGatesRunner = new QualityGatesRunner(config.quality_gates.commands, config.quality_gates.gate_timeout_sec);

    this.circuitBreaker = new CircuitBreaker({
      maxConsecutiveFailures: config.limits.max_consecutive_failures ?? this.globalConfig.execution.max_consecutive_failures
    });
  }

  private get taskTimeoutSec(): number {
    return this.config.limits.task_timeout_sec ?? this.globalConfig.execution.task_timeout_sec;
  }

  private get auditTimeoutSec(): number {
    return this.config.limits.audit_timeout_sec ?? this.globalConfig.execution.audit_timeout_sec;
  }

  private requestStop(outcome: WaveOutcome, reason: string): void {
    if (!this.stopRequested) {
      this.stopRequested = true;
      this.stopOutcome = outcome;
      this.stopReason = reason;
    }
  }

  private requestRateLimitStop(type: "5h" | "weekly", reset?: string): void {
    this.rateLimitReset = reset;
    this.requestStop(
      type === "weekly" ? "RATE_LIMITED_WEEKLY" : "RATE_LIMITED_5H",
      `Rate limit encountered (${type}): ${reset ?? "wait for reset"}`
    );
  }

  /**
   * A failed run may simply mean the quota ran out. Error texts differ per provider and version,
   * the usage probe does not: ask it (at most once a minute) whether a bucket is exhausted.
   */
  private async verifyQuotaExhaustion(): Promise<{ type: "5h" | "weekly"; reset?: string } | null> {
    if (Date.now() - this.lastQuotaVerifyMs < 60_000) return null;
    this.lastQuotaVerifyMs = Date.now();
    try {
      const usage = await this.adapter.probeUsage();
      // With one quota per model group only the one in use matters: another being empty proves nothing
      const pool = poolForModel(classifyTopology(usage.buckets), this.modelInUse);
      const fullest = (role: QuotaBucket["role"]) => usage.buckets.filter((b) => b.role === role).sort((a, b) => b.usedPct - a.usedPct)[0];
      const primary = pool ? pool.primary : fullest("primary");
      const sub = pool ? pool.subWindow : fullest("sub_window");
      if (primary && primary.usedPct >= EXHAUSTED_PCT) return { type: "weekly", reset: primary.resetAt ?? undefined };
      if (sub && sub.usedPct >= EXHAUSTED_PCT) return { type: "5h", reset: sub.resetAt ?? undefined };
    } catch {
      // The probe is advisory
    }
    return null;
  }

  private async newBacklog(): Promise<Backlog> {
    const tasks = tasksLeftBehind(this.wetDir);
    if (tasks.length > 0) logger.info({ tasks: tasks.length }, "Starting from the tasks the last cycle had no quota left to run");
    return {
      generated_at: new Date().toISOString(),
      base_branch: await this.gitManager.resolveBaseRef(),
      audit_branch: await this.gitManager.useNewAuditBranch(),
      tasks,
      suggestions: [],
      audit_passes: 0,
      audit_lenses: [],
      empty_audit_streak: 0,
      gates_baseline: [],
      audit_cost_usd: 0,
      base_syncs: [],
      base_conflict: null,
      last_wave: null
    };
  }

  private loadExistingBacklog(): Backlog | null {
    if (!fs.existsSync(this.tasksPath)) return null;
    const backlog = loadBacklog(this.tasksPath);
    if (!backlog) {
      // Never overwrite a backlog that cannot be read: keep it aside for inspection
      const moved = quarantineBacklog(this.tasksPath);
      logger.warn({ moved }, "Existing tasks.json is not a valid backlog: set aside, starting a new one");
    }
    return backlog;
  }

  /** Saves what this cycle taught. The memory only avoids repetitions: failing to write it never stops the work. */
  private remember(change: Parameters<typeof updateMemory<void>>[1] = () => {}): void {
    try {
      updateMemory(this.wetDir, change);
    } catch (err) {
      logger.warn({ err }, "Could not save the memory of this repository");
    }
  }

  private countPass(backlog: Backlog, lens: string): void {
    backlog.audit_lenses = [...lensHistory(backlog), lens];
    backlog.audit_passes = backlog.audit_lenses.length;
  }

  /** wet's working directory inside the repository, kept out of `git status` from the first moment. */
  private prepareWetDir(): void {
    fs.mkdirSync(this.wetDir, { recursive: true });
    ensureWetIgnored(this.config.project.root);
  }

  private async runAuditPass(
    backlog: Backlog,
    options: { maxTasks?: number; selectedModel?: string | null; deadlineAt?: Date; onUsageObserved?: (b: QuotaBucket[]) => void }
  ): Promise<AuditPassResult> {
    const pass = backlog.audit_passes + 1;
    const { work } = this.config;
    const lens = nextLens(work, backlog);
    const max = options.maxTasks ?? this.config.limits.max_total_tasks ?? this.globalConfig.execution.max_tasks_per_audit;
    logger.info({ pass, lens: lens.id, maxTasks: max, provider: this.adapter.provider }, "Starting Phase 1 read-only audit pass");

    this.prepareWetDir();
    // What this and the earlier cycles found: told to the agent, then enforced on its answer
    const memory = loadMemory(this.wetDir);
    const known = new KnownFindings(memory, backlog);
    const auditWorktreePath = await this.gitManager.createAuditWorktree();
    let result: ExecutionResult;

    try {
      const auditPrompt = compilePrompt("prompts/phase1-audit.md", {
        REPO_PATH: path.resolve(auditWorktreePath),
        LENS_NAME: lens.name,
        LENS_FOCUS: lens.focus,
        PASS_NUMBER: String(pass),
        DEPTH_NOTE: depthNote(lens.round),
        WORK_SCOPE: describeWorkForAudit(work),
        KNOWN_ITEMS: known.describe(),
        TASK_RULES: compilePrompt(taskRulesTemplate(work.autonomy), {
          MAX_TASKS: String(max),
          QUALITY_GATES: this.qualityGatesRunner.getActiveGates().map((g) => g.name).join(", ") || "none (no automated checks)",
          PROTECTED_PATHS: describeProtectedPaths(this.config.project.protected_paths)
        }),
        CATEGORIES: TASK_CATEGORIES.join(" | ")
      });

      const modelProfile = this.adapter.getTopModelProfile(this.globalConfig);
      this.modelInUse = options.selectedModel ?? modelProfile.model;
      result = await this.adapter.runAudit(auditPrompt, auditWorktreePath, {
        model: this.modelInUse,
        extraFlags: modelProfile.extraFlags,
        timeoutSec: this.auditTimeoutSec,
        deadlineAt: options.deadlineAt,
        phase: "audit",
        logFile: path.join(this.logsDir, `audit-pass-${pass}.log`)
      });
    } finally {
      await this.gitManager.removeAuditWorktree();
    }

    if (result.observedBuckets) options.onUsageObserved?.(result.observedBuckets);
    const costUsd = result.metrics?.estimatedCostUsd ?? 0;
    this.waveCostUsd += costUsd;
    backlog.audit_cost_usd += costUsd;

    // An answer that contains a backlog is a finished audit, whatever the exit status says
    const parsed = parseAuditOutput(result.output, {
      lastTaskNumber: Math.max(memory.last_task_number, highestItemNumber(backlog.tasks.map((t) => t.id))),
      lastSuggestionNumber: Math.max(memory.last_suggestion_number, highestItemNumber(backlog.suggestions.map((s) => s.id))),
      maxTasks: max,
      pass,
      lens: lens.id,
      known,
      refuse: (files) => (work.autonomy === "report" ? "only a report was asked for" : refusedChange(files, this.config))
    });

    if (!parsed) {
      if (result.status === "RATE_LIMITED") {
        return { status: "rate_limited", type: result.rateLimitType ?? "5h", reset: result.rateLimitReset };
      }
      const exhausted = await this.verifyQuotaExhaustion();
      if (exhausted) return { status: "rate_limited", ...exhausted };
      const detail = result.error ?? "the answer did not contain a JSON backlog in <WET_BACKLOG_JSON> tags";
      return { status: "failed", lens: lens.id, error: `Audit pass ${pass} (${lens.name}) produced no usable backlog: ${detail}` };
    }

    for (const note of parsed.notes) logger.debug({ note }, "Audit normalization");

    backlog.tasks.push(...parsed.tasks);
    backlog.suggestions.push(...parsed.suggestions);
    this.countPass(backlog, lens.id);
    backlog.empty_audit_streak =
      parsed.tasks.length === 0 && parsed.suggestions.length === 0 ? backlog.empty_audit_streak + 1 : 0;
    saveBacklog(this.tasksPath, backlog);
    const openIds = new Set(memory.suggestions.filter((s) => s.status === "open").map((s) => s.id));
    const resolved = parsed.resolved.filter((id) => openIds.has(id));
    this.remember((m) => {
      for (const item of parsed.repeated) noteRepeated(m, item.id, item);
      setSuggestionStatus(m, resolved, "done");
    });

    const planSection =
      `## Audit pass ${pass}: ${lens.name}\n\n` +
      (parseFixPlanMd(result.output) ??
        (parsed.tasks.map((t) => `- **[${t.id}] ${t.title}** (${t.severity}, ${t.category})\n  ${t.description}`).join("\n") ||
          "_No executable task found in this pass._")) +
      "\n\n";
    const planPath = path.join(this.wetDir, "fix_plan.md");
    if (pass === 1 || !fs.existsSync(planPath)) {
      fs.writeFileSync(planPath, `# WorthEveryToken Fix Plan\n\nAudit branch: \`${backlog.audit_branch}\`\n\n${planSection}`, "utf-8");
    } else {
      fs.appendFileSync(planPath, planSection, "utf-8");
    }

    logger.info(
      {
        pass,
        lens: lens.id,
        tasks: parsed.tasks.length,
        suggestions: parsed.suggestions.length,
        repeated: parsed.repeated.length,
        resolved
      },
      "Audit pass merged into backlog"
    );
    return { status: "ok", newTasks: parsed.tasks.length, newSuggestions: parsed.suggestions.length };
  }

  /** Runs one audit pass (the first of a new cycle, or the next lens of the current one). */
  public async runAudit(maxTasks?: number, selectedModel?: string | null): Promise<Backlog> {
    await this.gitManager.checkPreflight();
    const backlog = this.loadExistingBacklog() ?? (await this.newBacklog());
    this.gitManager.useAuditBranch(backlog.audit_branch);
    this.qualityGatesRunner.applyBaseline(backlog.gates_baseline);

    const result = await this.runAuditPass(backlog, { maxTasks, selectedModel });
    if (result.status === "rate_limited") {
      throw new Error(`${this.adapter.provider} is rate limited: ${result.reset ?? "try again later"}`);
    }
    if (result.status === "failed") {
      throw new Error(result.error);
    }
    return backlog;
  }

  public async runWave(options: OrchestratorRunOptions = {}): Promise<WaveRunResult> {
    const startTime = Date.now();
    this.stopRequested = false;
    this.stopReason = "Backlog completed";
    this.stopOutcome = "COMPLETED";
    this.rateLimitReset = undefined;
    this.waveCostUsd = 0;

    await this.gitManager.checkPreflight();

    let backlog = this.loadExistingBacklog();

    if (options.dryRun) {
      logger.info(
        {
          existingTasks: backlog?.tasks.length ?? 0,
          auditBranch: backlog?.audit_branch ?? this.gitManager.auditBranch,
          qualityGates: this.config.quality_gates.commands.map((g) => g.cmd)
        },
        "Dry-run mode: verified configuration, git preflight, and quality gates without creating branches or burning tokens"
      );
      return {
        outcome: "COMPLETED",
        stopReason: "Dry-run verified",
        tasksCompleted: 0,
        tasksFailed: 0,
        tasksCompletedThisWave: 0,
        auditPassesThisWave: 0
      };
    }

    this.prepareWetDir();
    let stackOn: string | null = null;
    if (!backlog) {
      backlog = await this.newBacklog();
      // Earlier audit work that was never merged is built upon instead of being redone from scratch
      stackOn = await this.gitManager.findStackableAuditBranch();
      if (stackOn) {
        backlog.base_branch = stackOn;
        logger.info({ stackOn }, "Unmerged audit branch found: the new audit branch continues from it");
      }
    } else {
      logger.info({ tasks: backlog.tasks.length, auditBranch: backlog.audit_branch }, "Loaded existing backlog from tasks.json");
    }
    // One audit branch per cycle, however many days its waves span
    this.gitManager.useAuditBranch(backlog.audit_branch);
    let auditBranch: string;
    try {
      auditBranch = await this.gitManager.initAuditBranch(true, stackOn ?? undefined);
    } catch (err) {
      if (err instanceof AuditBranchBusyError) {
        // The user is reviewing the audit branch: come back later instead of moving it under them
        logger.warn({ branch: err.branch, worktree: err.worktree }, "Audit branch is checked out by the user: yielding");
        const completed = backlog.tasks.filter((t) => t.status === "completed").length;
        return {
          outcome: "YIELDED_TO_USER",
          stopReason: err.message,
          tasksCompleted: completed,
          tasksFailed: backlog.tasks.filter((t) => t.status === "failed").length,
          tasksCompletedThisWave: 0,
          auditPassesThisWave: 0
        };
      }
      throw err;
    }
    // The branch and the backlog that names it exist together, whatever happens from here on
    saveBacklog(this.tasksPath, backlog);

    // A previous wave that was killed leaves tasks marked in_progress: the run lock guarantees
    // nobody else is working on them, so they go back to the queue.
    for (const t of backlog.tasks) {
      if (t.status === "in_progress") {
        t.status = "pending";
        logger.info({ taskId: t.id }, "Reset interrupted task from in_progress to pending");
      }
    }

    const profile = this.adapter.getTopModelProfile(this.globalConfig);
    const follower = new BaseFollower(this.config, this.gitManager, this.qualityGatesRunner, this.adapter, this.logsDir);
    /** Takes in what other people committed to the base branch. Conflicts need an agent, hence the wave's guards. */
    const followBase = async (current: Backlog, how: { verify: boolean; mayUseAgent?: () => Promise<boolean> }): Promise<void> => {
      const model = options.selectedModel ?? profile.model;
      this.modelInUse = model;
      const { rateLimited } = await follower.follow(current, {
        ...how,
        run: {
          model,
          extraFlags: profile.extraFlags,
          deadlineAt: options.hardStopAt,
          timeoutSec: this.taskTimeoutSec,
          maxTurns: this.config.limits.claude_max_turns_per_task,
          maxBudgetUsd: this.config.limits.claude_max_budget_usd_per_task
        },
        maxRepairs: this.config.limits.max_retries_per_task ?? this.globalConfig.execution.max_retries_per_task,
        onUsageObserved: options.onUsageObserved,
        onCost: (usd) => {
          this.waveCostUsd += usd;
        }
      });
      if (rateLimited) this.requestRateLimitStop(rateLimited.type, rateLimited.reset);
      saveBacklog(this.tasksPath, current);
    };
    if (!this.config.project.follow_base || !(await this.gitManager.hasBaseBranch())) await this.gitManager.catchUpWithBase();
    // The checks are first tried on the newest code there is
    if (backlog.gates_baseline.length === 0) await followBase(backlog, { verify: false });

    // Baseline: learn which quality gates are meaningful on the untouched code (when any code will change)
    const changesCode = this.config.work.autonomy !== "report";
    if (changesCode && backlog.gates_baseline.length === 0 && this.qualityGatesRunner.getActiveGates().length > 0) {
      const baselineDir = await this.gitManager.createWorktree("baseline");
      try {
        backlog.gates_baseline = await this.qualityGatesRunner.establishBaseline(baselineDir);
      } finally {
        await this.gitManager.removeWorktree("baseline");
      }
    } else {
      this.qualityGatesRunner.applyBaseline(backlog.gates_baseline);
    }
    saveBacklog(this.tasksPath, backlog);

    const workers = options.workers ?? this.config.project.max_parallel_workers ?? this.globalConfig.execution.max_parallel_workers;
    const maxPasses = options.maxAuditPasses ?? this.globalConfig.execution.max_audit_passes_per_cycle;
    const sessionBudget = options.maxBudget ?? this.config.limits.max_session_budget_usd;
    const completedBefore = backlog.tasks.filter((t) => t.status === "completed").length;
    let auditPassesThisWave = 0;
    let consecutiveAuditFailures = 0;

    const activeBacklog = backlog;
    /** The report of the cycle so far, with how this wave ended (also kept for a later `wet report`) */
    const saveReport = (): string => {
      activeBacklog.last_wave = { duration_ms: Date.now() - startTime, stop_reason: this.stopReason };
      saveBacklog(this.tasksPath, activeBacklog);
      return Reporter.saveReport({ auditBranch, backlog: activeBacklog, provider: this.adapter.provider, config: this.config }, this.wetDir);
    };
    let handlingSignal = false;
    const handleSignal = async (sig: string) => {
      if (handlingSignal) return;
      handlingSignal = true;
      logger.warn({ signal: sig }, "Received shutdown signal. Gracefully stopping orchestrator...");
      this.requestStop("STOPPED", `Interrupted by ${sig}`);
      for (const t of activeBacklog.tasks) {
        if (t.status === "in_progress") t.status = "pending";
      }
      saveReport();
      await this.gitManager.cleanupAll();
      process.exit(0);
    };
    const sigintHandler = () => void handleSignal("SIGINT");
    const sigtermHandler = () => void handleSignal("SIGTERM");
    process.on("SIGINT", sigintHandler);
    process.on("SIGTERM", sigtermHandler);

    const computeAvgDurationMs = (): number | undefined => {
      const durations = activeBacklog.tasks
        .filter((t) => t.status === "completed" && typeof t.metrics?.duration_ms === "number" && t.metrics.duration_ms > 0)
        .map((t) => t.metrics!.duration_ms!);
      if (durations.length === 0) return undefined;
      return Math.round(durations.reduce((sum, d) => sum + d, 0) / durations.length);
    };

    /** Guards shared by audit passes and tasks. Returns false when the wave must end. */
    const safeToContinue = async (): Promise<boolean> => {
      if (this.stopRequested) return false;

      if (options.onBeforeTaskCheck) {
        const check = await options.onBeforeTaskCheck();
        if (!check.allowed) {
          if (check.resetAt) this.rateLimitReset = check.resetAt;
          this.requestStop(check.outcome ?? inferOutcome(check.reason), check.reason ?? "Safety check halted execution");
          logger.warn({ reason: this.stopReason }, "Halting wave before starting new work");
          return false;
        }
      }

      if (options.hardStopAt) {
        const fitCheck = CycleGuard.canStartNextTask({
          now: new Date(),
          hardStopAt: options.hardStopAt,
          avgTaskDurationMs: computeAvgDurationMs(),
          minTaskReserveMinutes: this.globalConfig.schedule.min_task_reserve_minutes ?? 6
        });
        if (!fitCheck.allowed) {
          this.requestStop("HARD_STOP_REACHED", fitCheck.reason ?? "HARD_STOP_PRE_RESET");
          logger.warn({ reason: this.stopReason }, "Halting wave before starting new work");
          return false;
        }
      }

      if (sessionBudget > 0 && this.waveCostUsd >= sessionBudget) {
        this.requestStop("BUDGET_REACHED", `Session budget reached ($${this.waveCostUsd.toFixed(2)} of $${sessionBudget.toFixed(2)})`);
        return false;
      }

      if (this.circuitBreaker.isOpen()) {
        this.requestStop("CIRCUIT_BREAKER", `Circuit Breaker OPEN: ${this.circuitBreaker.getTripReason()}`);
        return false;
      }
      return true;
    };

    const executeTask = async (task: Task): Promise<TaskExecutionOutcome> => {
      if (!(await safeToContinue())) {
        task.status = "pending";
        return "aborted";
      }

      // Somebody committed meanwhile: let the running tasks finish, merge, then go on from there
      if ((await follower.news(activeBacklog)).length > 0) return "deferred";

      const modelProfile = this.adapter.getTopModelProfile(this.globalConfig);
      const effectiveModel = options.selectedModel ?? modelProfile.model;
      this.modelInUse = effectiveModel;
      const save = () => saveBacklog(this.tasksPath, activeBacklog);

      logger.info({ taskId: task.id, provider: this.adapter.provider, model: effectiveModel }, "Executing task in isolated worktree");
      const taskStartMs = Date.now();

      const requeue = async (): Promise<TaskExecutionOutcome> => {
        task.status = "pending";
        task.failure_reason = null;
        await this.gitManager.removeWorktree(task.id);
        save();
        return "aborted";
      };

      const fail = async (reason: string): Promise<TaskExecutionOutcome> => {
        // Running out of time before the reset is not the task's fault either
        if (options.hardStopAt && Date.now() >= options.hardStopAt.getTime() - 5_000) {
          this.requestStop("HARD_STOP_REACHED", "The hard stop before the quota reset was reached while a task was running");
          return requeue();
        }
        // Quota exhaustion is not the task's fault: keep it queued for the next window
        const exhausted = await this.verifyQuotaExhaustion();
        if (exhausted) {
          this.requestRateLimitStop(exhausted.type, exhausted.reset);
          return requeue();
        }
        task.status = "failed";
        task.failure_reason = reason;
        this.circuitBreaker.recordFailure(task.id, reason);
        await this.gitManager.removeWorktree(task.id);
        save();
        return "failed";
      };

      try {
        // Inside the try: a disk that is full must open the circuit breaker, not fail the whole queue
        const worktreePath = await this.gitManager.createWorktree(task.id);
        const prompt = compilePrompt("prompts/phase2-execute.md", {
          TASK_ID: task.id,
          TASK_TITLE: task.title,
          TASK_CATEGORY: task.category,
          TASK_SEVERITY: task.severity,
          TARGET_FILES: task.target_files.join(", "),
          TASK_DESCRIPTION: task.description,
          ACCEPTANCE_CRITERIA: task.acceptance_criteria.map((c) => `- ${c}`).join("\n"),
          CHANGED_SINCE: describeChangesSince(task, activeBacklog),
          QUALITY_GATES: this.qualityGatesRunner.describeGates(),
          PROTECTED_PATHS: describeProtectedPaths(this.config.project.protected_paths),
          WORK_SCOPE: describeWorkForChanges(this.config)
        });

        const runLimits = {
          maxTurns: this.config.limits.claude_max_turns_per_task,
          maxBudgetUsd: this.config.limits.claude_max_budget_usd_per_task,
          timeoutSec: this.taskTimeoutSec
        };

        const result = await this.adapter.runTask(prompt, worktreePath, {
          ...runLimits,
          deadlineAt: options.hardStopAt,
          model: effectiveModel,
          extraFlags: modelProfile.extraFlags,
          taskId: task.id,
          phase: "execute",
          logFile: path.join(this.logsDir, `${task.id}-execute.log`)
        });

        if (result.observedBuckets) options.onUsageObserved?.(result.observedBuckets);
        this.waveCostUsd += result.metrics?.estimatedCostUsd ?? 0;

        task.metrics = {
          provider: this.adapter.provider,
          agent_used: this.adapter.provider,
          fallback_triggered: false,
          duration_ms: result.metrics?.durationMs ?? Date.now() - taskStartMs,
          ...(result.metrics?.estimatedCostUsd !== undefined ? { estimated_cost_usd: result.metrics.estimatedCostUsd } : {})
        };

        if (result.status === "RATE_LIMITED") {
          this.requestRateLimitStop(result.rateLimitType ?? "5h", result.rateLimitReset);
          return requeue();
        }

        if (result.status === "BLOCKED") {
          task.status = "skipped";
          task.failure_reason = result.blockedReason ?? "Marked BLOCKED by agent";
          await this.gitManager.removeWorktree(task.id);
          save();
          return "skipped";
        }

        await this.gitManager.foldAgentCommits(worktreePath);
        const changedByAgent = await this.gitManager.listChangedFiles(worktreePath);
        if (result.status !== "DONE") {
          // An agent that exited cleanly and left changes behind simply forgot the completion marker:
          // the quality gates, not the marker, decide whether the work is good.
          const finishedWithoutMarker = result.status === "FAILED" && result.exitCode === 0 && changedByAgent.length > 0;
          if (!finishedWithoutMarker) {
            return await fail(result.error ?? "Execution failed");
          }
          logger.warn({ taskId: task.id }, "Agent finished without the completion marker; verifying its changes with the quality gates");
        } else if (changedByAgent.length === 0) {
          // Nothing to verify or commit: the finding was already fixed or was a false positive.
          // That is the audit's mistake, not a malfunction, so it does not count as a failure.
          task.status = "skipped";
          task.failure_reason = "The agent reported the task as done without changing any file (already fixed or not a real problem)";
          await this.gitManager.removeWorktree(task.id);
          save();
          return "skipped";
        }

        const refused = refusedChange(changedByAgent, this.config);
        if (refused) return await fail(refused);

        task.digest = result.digest ?? {
          files_changed: [],
          summary: "Completed without structured digest",
          tests_added: 0,
          risks: []
        };

        const maxRetries = this.config.limits.max_retries_per_task ?? this.globalConfig.execution.max_retries_per_task;
        const repairOutcome = await this.qualityGatesRunner.runAutoRepairLoopWithOutcome(
          task,
          worktreePath,
          this.adapter,
          this.gitManager,
          maxRetries,
          "prompts/phase3-repair.md",
          options.hardStopAt,
          effectiveModel,
          modelProfile.extraFlags,
          {
            ...runLimits,
            logDir: this.logsDir,
            limits: `Never modify the protected paths: ${describeProtectedPaths(this.config.project.protected_paths)}.\n${describeWorkForChanges(this.config)}`
          }
        );

        if (repairOutcome.costUsd) {
          this.waveCostUsd += repairOutcome.costUsd;
          task.metrics.estimated_cost_usd = (task.metrics.estimated_cost_usd ?? 0) + repairOutcome.costUsd;
        }
        await this.gitManager.foldAgentCommits(worktreePath);

        if (repairOutcome.rateLimited) {
          this.requestRateLimitStop(repairOutcome.rateLimitType ?? "5h", repairOutcome.rateLimitReset);
          return requeue();
        }

        if (!repairOutcome.passed) {
          return await fail(task.failure_reason ?? "Quality gates failed");
        }

        // The digest is what the agent claims; the worktree is what it really did
        const changedFiles = await this.gitManager.listChangedFiles(worktreePath);
        // The repair sessions could have touched them too: checked again on what is about to be committed
        const refusedRepair = refusedChange(changedFiles, this.config);
        if (refusedRepair) return await fail(refusedRepair);
        if (task.digest) task.digest.files_changed = changedFiles;

        const sha = await this.gitManager.commitTaskInWorktree(task.id, task, worktreePath);
        const integrated = await this.gitManager.integrateTask(task.id, sha, worktreePath, async () => {
          const res = await this.qualityGatesRunner.runAllGates(worktreePath);
          return res.passed;
        });

        if (!integrated) {
          return await fail("Failed integration merge/cherry-pick onto audit branch");
        }

        task.commit_sha = (await this.gitManager.getAuditHeadSha()) ?? sha;
        task.failure_reason = null;
        task.metrics.duration_ms = Date.now() - taskStartMs;
        this.circuitBreaker.recordSuccess();
        await this.gitManager.removeWorktree(task.id);
        save();
        return "completed";
      } catch (err: any) {
        logger.error({ taskId: task.id, err }, "Unexpected error in task execution");
        return await fail(err?.message || String(err));
      }
    };

    try {
      // Alternate between executing the queue and auditing again through the next lens, until
      // the quota window, the clock, a guard or the lack of findings ends the wave.
      for (;;) {
        await followBase(backlog, { verify: changesCode, mayUseAgent: safeToContinue });
        if (this.stopRequested) break;

        // A hand-edited backlog may contain a dependency loop: never let it crash the wave
        for (const dropped of breakDependencyCycles(backlog.tasks)) {
          logger.warn({ dropped }, "Removed a circular dependency from the backlog");
        }
        // Tasks found before the developer chose something else stay in the queue
        const wanted = runnableTasks(backlog.tasks, this.config);
        // Where the work of others could not be merged, more changes would only add conflicts
        const mergeable = awayFrom(wanted, backlog.base_conflict?.files ?? []);
        const quiet = mergeable.length > 0 && this.config.project.follow_base ? awayFrom(mergeable, await this.gitManager.recentlyChangedFiles(RECENT_WORK_HOURS)) : [];
        const runnable = quiet.length > 0 ? quiet : mergeable;

        if (runnable.length > 0) {
          const scheduler = new DagScheduler({ maxParallelWorkers: workers });
          await scheduler.runScheduler(backlog.tasks, executeTask, new Set(runnable.map((t) => t.id)));
          saveBacklog(this.tasksPath, backlog);
          if (this.stopRequested) break;
          continue;
        }

        if (countPasses(this.config.work, backlog) >= maxPasses) {
          this.stopReason =
            maxPasses === 1 ? "The only audit pass of this cycle is done" : `All ${maxPasses} audit passes of this cycle are done`;
          break;
        }
        // Give up early only after every lens had its turn and two passes in a row came back empty
        if (auditsRanDry(backlog, this.config.work)) {
          this.stopReason = "The last two audit passes found nothing left to improve";
          break;
        }
        if (!(await safeToContinue())) break;

        const audit = await this.runAuditPass(backlog, {
          selectedModel: options.selectedModel,
          deadlineAt: options.hardStopAt,
          onUsageObserved: options.onUsageObserved
        });
        auditPassesThisWave++;

        if (audit.status === "rate_limited") {
          this.requestRateLimitStop(audit.type, audit.reset);
          break;
        }
        if (audit.status === "failed") {
          consecutiveAuditFailures++;
          logger.error({ error: audit.error }, "Audit pass failed");
          if (consecutiveAuditFailures >= 2) {
            this.requestStop("CIRCUIT_BREAKER", audit.error);
            break;
          }
          // Count the pass so a lens that cannot be answered does not block the others
          this.countPass(backlog, audit.lens);
          saveBacklog(this.tasksPath, backlog);
          continue;
        }
        consecutiveAuditFailures = 0;
      }
    } finally {
      process.off("SIGINT", sigintHandler);
      process.off("SIGTERM", sigtermHandler);
      saveBacklog(this.tasksPath, backlog);
      this.remember();
      // Between waves the audit branch belongs to the user (they may check it out to review it)
      await this.gitManager.releaseAuditHead().catch(() => {});
    }

    const reportPath = saveReport();
    logger.info({ reportPath, outcome: this.stopOutcome }, "Wave finished. Report generated.");

    const completedCount = backlog.tasks.filter((t) => t.status === "completed").length;
    return {
      outcome: this.stopOutcome,
      stopReason: this.stopReason,
      tasksCompleted: completedCount,
      tasksFailed: backlog.tasks.filter((t) => t.status === "failed").length,
      tasksCompletedThisWave: completedCount - completedBefore,
      auditPassesThisWave,
      reportPath,
      rateLimitReset: this.rateLimitReset
    };
  }

  public async run(options: OrchestratorRunOptions = {}): Promise<WaveRunResult> {
    return this.runWave(options);
  }
}

/** Maps a guard's textual reason to a wave outcome (for guards that do not set one explicitly). */
function inferOutcome(reason?: string): WaveOutcome {
  const r = reason ?? "";
  if (r.includes("YIELDED_TO_USER")) return "YIELDED_TO_USER";
  if (r.includes("EARLY_RESET_DETECTED")) return "EARLY_RESET_DETECTED";
  if (r.includes("HARD_STOP")) return "HARD_STOP_REACHED";
  return "STOPPED";
}
