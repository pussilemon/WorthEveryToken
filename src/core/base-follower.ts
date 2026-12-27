import path from "node:path";
import type { AgentAdapter, AgentExecutionOptions } from "../adapters/agent-adapter.js";
import { compilePrompt } from "../config/loader.js";
import type { Backlog, QuotaBucket, Task, WetConfig } from "../config/schema.js";
import type { BaseMerge, BaseNews, GitManager } from "../git/git-manager.js";
import { logger } from "../utils/logger.js";
import { describeProtectedChange, describeProtectedPaths, touchedProtectedPaths } from "./protected-paths.js";
import { summarizeGateOutput, type QualityGatesRunner } from "./quality-gates.js";
import { describeWorkForChanges } from "./work-scope.js";

/** Waves in which the same commits are tried again before waiting for something to change. */
const MAX_ATTEMPTS = 2;
/** Agent sessions for one set of conflicts: the second one is told what was wrong with the first. */
const MAX_SESSIONS = 2;
const MAX_SYNCS_KEPT = 20;

export interface FollowOptions {
  /** Asked before spending quota on conflicts. Without it only what Git merges by itself is taken in */
  mayUseAgent?: () => Promise<boolean>;
  /** Off until the checks have been tried on the untouched code: one that fails may be the project's own fault */
  verify: boolean;
  run: Pick<AgentExecutionOptions, "model" | "extraFlags" | "deadlineAt" | "timeoutSec" | "maxTurns" | "maxBudgetUsd">;
  maxRepairs: number;
  onUsageObserved?: (buckets: QuotaBucket[]) => void;
  onCost: (usd: number) => void;
}

export interface FollowResult {
  rateLimited?: { type: "5h" | "weekly"; reset?: string };
}

/** The merge was not refused: there was no quota or no time for it now. */
class Postponed extends Error {
  constructor(public readonly result: FollowResult) {
    super("postponed");
  }
}

/** Why these commits cannot be taken in. `files`: where the two sides disagree. `final`: trying again would give the same answer. */
class Refused extends Error {
  constructor(
    reason: string,
    public readonly files: string[] = [],
    public readonly final = false
  ) {
    super(reason);
  }
}

/**
 * Keeps the audit branch up to date with the base branch while other people go on committing to it.
 *
 * What Git merges by itself costs nothing; conflicts are settled by an agent, with the rule that
 * people win. In both cases the merge happens in a worktree of its own and reaches the audit branch
 * only if it passes the project's checks; otherwise nothing moves, wet goes on without those commits
 * and says so. The base branch itself is never changed.
 */
export class BaseFollower {
  /** Commits already refused in this wave, whatever else the backlog says */
  private readonly refused = new Set<string>();

  constructor(
    private readonly config: WetConfig,
    private readonly git: GitManager,
    private readonly gates: QualityGatesRunner,
    private readonly adapter: AgentAdapter,
    private readonly logsDir: string
  ) {}

  /** Commits of the base branch to take in now. */
  public async news(backlog: Backlog): Promise<BaseNews[]> {
    if (!this.config.project.follow_base) return [];
    try {
      await this.git.fetchBase();
      const all = await this.git.baseNews();
      const known = backlog.base_conflict;
      // Merged by hand meanwhile, or gone from the base branch
      if (known && !all.some((n) => n.ref === known.ref)) backlog.base_conflict = null;
      return all.filter((n) => !this.refused.has(n.sha) && !(known && known.sha === n.sha && known.attempts >= MAX_ATTEMPTS));
    } catch (err) {
      logger.warn({ err }, "Could not compare the audit branch with the base branch");
      return [];
    }
  }

  /** Takes in all the news. To be called while no task is running. */
  public async follow(backlog: Backlog, options: FollowOptions): Promise<FollowResult> {
    // Merging one source can bring in the other one too: look again after each
    for (let news = await this.news(backlog); news.length > 0; news = await this.news(backlog)) {
      const next = news[0]!;
      try {
        await this.takeIn(next, backlog, options);
      } catch (err) {
        await this.git.dropBaseMerge();
        if (err instanceof Postponed) return err.result;
        this.refuse(next, backlog, err);
      }
    }
    return {};
  }

  private refuse(news: BaseNews, backlog: Backlog, err: unknown): void {
    this.refused.add(news.sha);
    const before = backlog.base_conflict;
    const reason = err instanceof Error ? err.message : String(err);
    backlog.base_conflict = {
      at: new Date().toISOString(),
      ref: news.ref,
      sha: news.sha,
      commits: news.commits,
      authors: news.authors,
      files: err instanceof Refused ? err.files : [],
      reason,
      attempts: err instanceof Refused && err.final ? MAX_ATTEMPTS : before?.sha === news.sha ? before.attempts + 1 : 1
    };
    logger.warn({ ref: news.ref, commits: news.commits, reason }, "New commits of the base branch were not merged: going on without them");
  }

  private accept(news: BaseNews, resolved: string[], backlog: Backlog): void {
    if (backlog.base_conflict?.ref === news.ref) backlog.base_conflict = null;
    const changed = new Set(news.files);
    const tasks = backlog.tasks.filter((t) => t.status === "pending" && t.target_files.some((f) => changed.has(f))).map((t) => t.id);
    logger.info(
      { ref: news.ref, commits: news.commits, authors: news.authors, resolved, tasksToRecheck: tasks },
      "Merged the new commits of the base branch into the audit branch"
    );
    // Only wet's own work coming back
    if (news.files.length === 0) return;
    backlog.base_syncs = [
      ...backlog.base_syncs,
      {
        at: new Date().toISOString(),
        ref: news.ref,
        sha: news.sha,
        commits: news.commits,
        authors: news.authors,
        subjects: news.subjects.slice(0, 20),
        files: news.files,
        resolved,
        tasks
      }
    ].slice(-MAX_SYNCS_KEPT);
  }

  private async takeIn(news: BaseNews, backlog: Backlog, options: FollowOptions): Promise<void> {
    logger.info({ ref: news.ref, commits: news.commits, authors: news.authors }, "The base branch has new commits");

    // Nothing of ours is missing there: no merge needed
    if (await this.git.isAuditBranchIn(news.sha)) {
      if (options.verify && news.files.length > 0) await this.checkBase(news);
      if (!(await this.git.fastForwardTo(news.sha))) throw new Refused("The audit branch could not be moved forward");
      return this.accept(news, [], backlog);
    }

    const merge = await this.git.startBaseMerge(news.sha);
    // Not for an agent: what only people may change, and what cannot be merged line by line
    const settled = [...new Set([...(await this.protectedFiles(news, merge)), ...this.git.binaryFiles(merge.worktree, merge.conflicts)])];
    await this.git.takeFromBase(merge.worktree, news.sha, settled);
    const conflicts = merge.conflicts.filter((file) => !settled.includes(file));

    if (conflicts.length > 0) await this.settleConflicts(news, merge.worktree, conflicts, options);
    let tree = await this.git.writeMergeTree(merge.worktree);
    if (options.verify) {
      if (await this.verify(news, merge.worktree, conflicts, options)) {
        // Repaired: the files are no longer those looked at above
        const problem = await this.git.unsettledConflict(merge.worktree, conflicts);
        if (problem) throw new Refused(problem, conflicts);
        tree = await this.git.writeMergeTree(merge.worktree);
      }
    } else if (!(await this.gates.runAllGates(merge.worktree)).passed && (await this.baseProblem(news)) === null) {
      // The merge itself breaks a check: taken in now, that check would look broken from the start and be switched off
      throw new Postponed({});
    }
    if (merge.automaticTree) {
      const byAgent = (await this.git.filesBetween(merge.automaticTree, tree)).filter((file) => !settled.includes(file));
      const forbidden = touchedProtectedPaths(byAgent, this.config.project.protected_paths);
      if (forbidden.length > 0) throw new Refused(describeProtectedChange(forbidden), conflicts);
    }

    const resolved = [...new Set([...merge.conflicts, ...settled])];
    await this.git.finishBaseMerge(tree, news.sha, this.message(news, resolved));
    this.accept(news, resolved, backlog);
  }

  /**
   * A protected file is in conflict only if wet changed it before it was protected. The others it changed
   * go back to the people's version too: they belong together, and half of them would not work.
   */
  private async protectedFiles(news: BaseNews, merge: BaseMerge): Promise<string[]> {
    const paths = this.config.project.protected_paths;
    if (touchedProtectedPaths(merge.conflicts, paths).length === 0) return [];
    return touchedProtectedPaths(await this.git.filesBetween(merge.automaticTree ?? this.git.auditBranch, news.sha), paths);
  }

  private message(news: BaseNews, conflicts: string[]): string {
    const title = `Merge ${news.ref} into ${this.git.auditBranch}`;
    const what = `${news.commits} commit(s) by ${news.authors.join(", ")}`;
    const list = news.subjects.slice(0, 10).map((s) => `- ${s}`);
    const settled = conflicts.length > 0 ? [`Conflicts settled in: ${conflicts.join(", ")}`] : [];
    return [title, [what, ...list].join("\n"), ...settled].join("\n\n");
  }

  private async settleConflicts(news: BaseNews, worktree: string, conflicts: string[], options: FollowOptions): Promise<void> {
    if (!options.mayUseAgent || !(await options.mayUseAgent())) throw new Postponed({});
    const sides = await this.git.describeSides(news.sha, conflicts);
    const list = (lines: string[]): string => lines.map((line) => `- ${line}`).join("\n") || "- (nothing recorded)";
    let problem: string | null = null;
    for (let session = 1; session <= MAX_SESSIONS; session++) {
      if (session > 1 && !(await options.mayUseAgent())) throw new Postponed({});
      logger.info({ ref: news.ref, conflicts, session, provider: this.adapter.provider }, "Settling the conflicts with the base branch");
      const prompt = compilePrompt("prompts/merge-base.md", {
        BASE_REF: news.ref,
        CONFLICTS: list(conflicts.map((file) => `\`${file}\``)),
        BASE_COMMITS: list(sides.base),
        AUDIT_COMMITS: list(sides.audit),
        FEEDBACK: problem ? `## Still wrong after the previous attempt\n${problem}\n` : "",
        PROTECTED_PATHS: describeProtectedPaths(this.config.project.protected_paths),
        WORK_SCOPE: describeWorkForChanges(this.config),
        QUALITY_GATES: this.gates.describeGates()
      });
      const result = await this.adapter.runRepair(prompt, worktree, {
        ...options.run,
        phase: "repair",
        taskId: `merge-${news.sha.slice(0, 7)}`,
        logFile: path.join(this.logsDir, `merge-${news.sha.slice(0, 7)}-${session}.log`)
      });
      if (result.observedBuckets) options.onUsageObserved?.(result.observedBuckets);
      options.onCost(result.metrics?.estimatedCostUsd ?? 0);
      if (result.status === "RATE_LIMITED") throw new Postponed({ rateLimited: { type: result.rateLimitType ?? "5h", reset: result.rateLimitReset } });
      if (result.status === "BLOCKED") throw new Refused(result.blockedReason ?? "The agent found no way to put the two sides together", conflicts, true);
      // The files, not what the agent says, tell whether it is done
      problem = await this.git.unsettledConflict(worktree, conflicts);
      if (!problem) return;
    }
    throw new Refused(problem!, conflicts);
  }

  /** The check the base branch fails on its own, or null. */
  private async baseProblem(news: BaseNews): Promise<string | null> {
    const result = await this.git.withCheckoutOf(news.sha, (worktree) => this.gates.runAllGates(worktree));
    return result.passed ? null : `${news.ref} does not pass '${result.failedGate?.name}' by itself: ${summarizeGateOutput(result.errorOutput ?? "")}`;
  }

  private async checkBase(news: BaseNews): Promise<void> {
    const problem = await this.baseProblem(news);
    if (problem) throw new Refused(problem);
  }

  /**
   * Runs the checks on the merge, and lets the agent repair it when both sides are fine on their own
   * but not together. Returns whether files were changed.
   */
  private async verify(news: BaseNews, worktree: string, conflicts: string[], options: FollowOptions): Promise<boolean> {
    const first = await this.gates.runAllGates(worktree);
    if (first.passed) return false;
    await this.checkBase(news);
    const failed = `The merge fails '${first.failedGate?.name}': ${summarizeGateOutput(first.errorOutput ?? "")}`;
    if (options.maxRepairs === 0) throw new Refused(failed, conflicts);
    if (!options.mayUseAgent || !(await options.mayUseAgent())) throw new Postponed({});

    const task: Task = {
      id: `merge-${news.sha.slice(0, 7)}`,
      title: `Merge ${news.ref} into the work done so far`,
      category: "tech_debt",
      severity: "high",
      target_files: news.files.slice(0, 12),
      depends_on: [],
      description: failed,
      acceptance_criteria: ["The checks pass"],
      estimated_complexity: "small",
      status: "in_progress",
      retries: 0,
      commit_sha: null,
      failure_reason: null,
      digest: null
    };
    const outcome = await this.gates.runAutoRepairLoopWithOutcome(
      task, worktree, this.adapter, this.git, options.maxRepairs, "prompts/phase3-repair.md",
      options.run.deadlineAt, options.run.model, options.run.extraFlags,
      {
        timeoutSec: options.run.timeoutSec,
        maxTurns: options.run.maxTurns,
        maxBudgetUsd: options.run.maxBudgetUsd,
        logDir: this.logsDir,
        limits:
          `The diff is the work of other people (${news.authors.join(", ")}) merged into the agent's branch: each side passed the check alone. ` +
          `Adapt the agent's side to theirs, never the opposite. Do not run Git commands that change its state.\n` +
          `Never modify the protected paths: ${describeProtectedPaths(this.config.project.protected_paths)}.\n${describeWorkForChanges(this.config)}`
      }
    );
    options.onCost(outcome.costUsd ?? 0);
    if (outcome.rateLimited) throw new Postponed({ rateLimited: { type: outcome.rateLimitType ?? "5h", reset: outcome.rateLimitReset } });
    if (!outcome.passed) throw new Refused(task.failure_reason ?? failed, conflicts.length > 0 ? conflicts : news.files);
    return true;
  }
}

/** For the prompt of a task: what others did to its files after the audit described them. Empty when nothing. */
export function describeChangesSince(task: Pick<Task, "id" | "target_files">, backlog: Pick<Backlog, "base_syncs">): string {
  const lines = backlog.base_syncs
    .filter((sync) => sync.tasks.includes(task.id))
    .map((sync) => `- ${sync.authors.join(", ")}, on \`${sync.ref}\`: ${sync.subjects.join("; ") || `${sync.commits} commit(s)`}. Files: ${sync.files.filter((f) => task.target_files.includes(f)).join(", ")}`);
  if (lines.length === 0) return "";
  return (
    `## Changed by other people after this task was written\n${lines.join("\n")}\n\n` +
    "The description may be out of date: read the current code first. If what it asks is already there, or no longer makes sense, " +
    "change nothing and report BLOCKED. Otherwise build on their work and follow the conventions they introduced.\n"
  );
}
