import path from "node:path";
import type { Backlog, WetConfig, WorkConfig } from "../config/schema.js";
import { archiveBacklog, getWetDir, loadBacklog } from "../config/loader.js";
import { logger } from "../utils/logger.js";
import { countPasses, lensHistory, lensesFor, runnableTasks } from "./work-scope.js";

/** Two audit passes in a row without a finding, once every lens had its turn: there is nothing left to look for. */
export function auditsRanDry(backlog: Backlog, work: WorkConfig): boolean {
  const used = lensHistory(backlog);
  return backlog.empty_audit_streak >= 2 && lensesFor(work.focus).every((lens) => used.includes(lens.id));
}

/** Some quotas start counting at their first use, a little after the backlog of that wave was created. */
const CYCLE_START_SLACK_MS = 6 * 3600_000;

/**
 * Why the backlog on disk cannot be carried on, or null when it can. Only the watcher sees a quota
 * cycle end, and only for the armed repository: one armed again after weeks, or worked on by hand,
 * may still hold a finished backlog, and a wave that loads it would end at once with nothing done.
 */
export function finishedBacklogReason(
  backlog: Backlog,
  config: Pick<WetConfig, "work" | "project">,
  options: { maxAuditPasses: number; cycleStart?: Date | null }
): string | null {
  if (options.cycleStart && Date.parse(backlog.generated_at) < options.cycleStart.getTime() - CYCLE_START_SLACK_MS) {
    return "it belongs to an earlier quota cycle";
  }
  if (runnableTasks(backlog.tasks, config).length > 0) return null;
  if (countPasses(config.work, backlog) >= options.maxAuditPasses) return "all its audit passes are done";
  if (auditsRanDry(backlog, config.work)) return "its last audits found nothing left to improve";
  return null;
}

/** Sets a finished backlog aside, so that the next wave starts from a fresh audit. The caller holds the run lock. */
export function retireFinishedBacklog(config: WetConfig, options: { maxAuditPasses: number; cycleStart?: Date | null }): boolean {
  const backlog = loadBacklog(path.join(getWetDir(config.project.root), "tasks.json"));
  const reason = backlog && finishedBacklogReason(backlog, config, options);
  if (!reason) return false;
  const archived = archiveBacklog(config.project.root);
  logger.info({ archived, reason }, "The backlog on disk is finished: set aside, starting a new one");
  return archived !== null;
}
