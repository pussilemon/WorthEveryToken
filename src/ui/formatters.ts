import pc from "picocolors";
import type { WavePlan } from "../scheduler/wave-planner.js";
import type { UsageSnapshot } from "../adapters/agent-adapter.js";
import type { ActiveProject, Backlog, QuotaBucket, QuotaTopologyType, WorkHours } from "../config/schema.js";
import { describeWorkHours, renderWorkWeek } from "../scheduler/work-hours.js";
import type { WatcherServiceStatus } from "../scheduler/service-installer.js";
import { getVersion } from "../utils/version.js";
import { formatWhen } from "../utils/time.js";

export { formatWhen };

export function formatTopologyLabel(type?: QuotaTopologyType | null): string {
  switch (type) {
    case "TWO_TIER_WINDOW":
      return "2-Tier Window (Macro-Cap + Rolling Window)";
    case "SINGLE_CYCLE_CAP":
      return "Single-Cycle Cap (Continuous Session)";
    case "ROLLING_ONLY":
      return "Rolling-Only (working hours)";
    case "MULTI_BUCKET_CASCADE":
      return "Multi-Model Cascade (best model first)";
    default:
      return "Unknown (quota not detected)";
  }
}

const STATUS_LABELS: Record<ActiveProject["status"], string> = {
  armed: "armed (waiting for the right moment)",
  running_wave: "running a wave",
  waiting_window_reset: "waiting for the rolling window to reset",
  completed_cycle: "done for this cycle",
  paused: "paused (run 'wet resume' to continue)",
  yielded_to_user: "yielded (you are active)",
  cooling_down: "cooling down after a failed wave"
};

export function formatStatusLabel(status: ActiveProject["status"]): string {
  return STATUS_LABELS[status] ?? status;
}

export function formatPct(value: number | null | undefined): string {
  return value === null || value === undefined ? "n/a" : `${Number(value.toFixed(1))}%`;
}


export function formatBucketLine(bucket: QuotaBucket): string {
  const scope = bucket.model ? `model ${bucket.model}` : (bucket.group ?? "account");
  const window = bucket.durationHours >= 24 ? `${Math.round(bucket.durationHours / 24)}d` : `${bucket.durationHours}h`;
  const reset = bucket.resetAt ? formatWhen(new Date(bucket.resetAt)) : "unknown";
  return `[${bucket.id}] ${bucket.role === "primary" ? "cycle" : "rolling"} ${window} · ${scope} · used ${formatPct(bucket.usedPct)} · resets ${reset}`;
}

/**
 * A warning when every check has stepped aside for the user for an hour or more: a session of the
 * agent left open by mistake keeps wet from working, and that must not go unnoticed for days.
 */
export function formatYieldWarning(project: Pick<ActiveProject, "yieldingSince" | "lastOutcome">, now = new Date()): string | null {
  if (!project.yieldingSince) return null;
  const hours = (now.getTime() - Date.parse(project.yieldingSince)) / 3600_000;
  if (!(hours >= 1)) return null;
  const why = project.lastOutcome?.replace(/^YIELDED_TO_USER:\s*/, "") ?? "you seem to be active";
  return [
    `wet has stepped aside since ${formatWhen(new Date(project.yieldingSince))} (${Math.round(hours)}h): ${why}`,
    "If that session or terminal was left open by mistake, close it: until then wet does not work."
  ].join("\n");
}

/** How the audit branch stands with what other people commit to the base branch. */
export function formatBaseState(backlog: Pick<Backlog, "base_syncs" | "base_conflict">): string[] {
  const lines: string[] = [];
  const last = backlog.base_syncs.at(-1);
  if (last) {
    const settled = last.resolved.length > 0 ? ` · conflicts settled in ${last.resolved.join(", ")}` : "";
    lines.push(`Work of others: ${last.commits} commit(s) by ${last.authors.join(", ")} merged from ${last.ref} ${formatWhen(new Date(last.at))}${settled}`);
  }
  if (backlog.base_conflict) {
    const { ref, commits, authors, reason, files } = backlog.base_conflict;
    lines.push(`⚠ ${commits} new commit(s) by ${authors.join(", ")} on ${ref} are not merged: ${reason}`);
    lines.push(`  wet goes on without them${files.length > 0 ? `, away from ${files.join(", ")}` : ""}. Merge the two branches yourself, or commit again to ${ref} to let it retry.`);
  }
  return lines;
}

export function formatHeaderBanner(options: {
  provider: string;
  model: string;
  usage?: UsageSnapshot | null;
  activeProject?: ActiveProject | null;
  /** What wet was asked to work on in that project (describeWork) */
  work?: string | null;
  watcher?: WatcherServiceStatus | null;
  plan?: WavePlan | null;
  topologyType?: QuotaTopologyType | null;
  /** Where the quota figures come from when they are not a live reading */
  quotaNote?: string | null;
}): string {
  const line = pc.cyan("─".repeat(64));
  const lines: string[] = [
    line,
    pc.bold(pc.cyan(`  WorthEveryToken (wet) v${getVersion()} — Zero-Bleed Autonomous Token Burner`)),
    line
  ];

  // Provider line
  lines.push(`  ${pc.bold("Provider:")}    ${pc.green(options.provider)} (${options.model})`);

  // Topology line
  const topologyStr = formatTopologyLabel(options.topologyType);
  lines.push(`  ${pc.bold("Topology:")}    ${pc.magenta(topologyStr)}`);

  // Watcher status line
  const watcherStr = options.watcher?.active
    ? pc.green(`Active (${options.watcher.method}) ✓`)
    : pc.yellow("Inactive: nothing runs in the background (Settings → install watcher)");
  lines.push(`  ${pc.bold("Watcher:")}     ${watcherStr}`);

  // Active project line
  if (options.activeProject) {
    const status = options.activeProject.status;
    const label = formatStatusLabel(status);
    const statusColor =
      status === "running_wave"
        ? pc.green(label)
        : status === "armed" || status === "completed_cycle"
          ? pc.cyan(label)
          : pc.yellow(label);
    lines.push(`  ${pc.bold("Project:")}     ${pc.bold(options.activeProject.repoName)} [${statusColor}]`);
    lines.push(`              ${pc.dim(options.activeProject.repoPath)}`);
    if (options.work) lines.push(`  ${pc.bold("Works on:")}    ${options.work}`);
    if (options.activeProject.lastRunError) {
      lines.push(`              ${pc.red(`Last error: ${options.activeProject.lastRunError.slice(0, 160)}`)}`);
    }
    const yieldWarning = formatYieldWarning(options.activeProject);
    if (yieldWarning) {
      for (const text of yieldWarning.split("\n")) lines.push(`              ${pc.yellow(text.slice(0, 200))}`);
    }
  } else {
    lines.push(`  ${pc.bold("Project:")}     ${pc.dim("No armed project on this machine")}`);
  }

  // Quota & Wave plan summary
  if (options.usage && (options.usage.weeklyUsedPct !== null || options.usage.window5hUsedPct !== null)) {
    const weeklyUsed = formatPct(options.usage.weeklyUsedPct);
    const window5h = formatPct(options.usage.window5hUsedPct);
    lines.push(`  ${pc.bold("Quota:")}       Macro-cycle: ${pc.yellow(weeklyUsed)} | Rolling window: ${pc.yellow(window5h)}`);
    if (options.usage.weeklyResetAt) {
      lines.push(`              ${pc.dim(`Cycle resets ${formatWhen(options.usage.weeklyResetAt)}`)}`);
    }
  } else {
    lines.push(`  ${pc.bold("Quota:")}       ${pc.yellow("not reported by the provider CLI")}`);
  }
  if (options.quotaNote) {
    lines.push(`              ${pc.dim(options.quotaNote)}`);
  }

  if (options.plan) {
    if (options.plan.action === "FAIL_CLOSED_UNKNOWN_RESET" && options.plan.untouched) {
      lines.push(`  ${pc.bold("Schedule:")}    ${pc.cyan("Not used since its reset: the clock starts at the first use")}`);
      lines.push(`              ${pc.dim("Nothing expires until then; wet plans as soon as you use it")}`);
    } else if (options.plan.action === "FAIL_CLOSED_UNKNOWN_RESET") {
      lines.push(
        `  ${pc.bold("Schedule:")}    ${pc.red("Fail-closed: the reset time is unknown, no tokens will be burned")}`
      );
      lines.push(`              ${pc.dim("Settings → Configure manual weekly reset fallback")}`);
    } else {
      const remStr = `${options.plan.remainingPct.toFixed(1)}%`;
      const wavesStr = options.plan.wavesNeeded > 0 ? `${options.plan.wavesNeeded} waves planned` : "No waves";
      lines.push(`  ${pc.bold("Schedule:")}    Target remaining: ${pc.cyan(remStr)} | ${pc.bold(wavesStr)}`);
      const unused = options.plan.expectedUnusedPct ?? 0;
      if (unused >= 1) {
        lines.push(`              ${pc.yellow(`About ${formatPct(unused)} will probably expire unused: too little time before the reset`)}`);
      }

      // Zero-Bleed status
      lines.push(
        `  ${pc.bold("Zero-Bleed:")}  ${pc.red(`Hard Stop at ${formatWhen(options.plan.hardStopAt)} (Zero-Bleed pre-reset safeguard) ✓`)}`
      );

      if (options.plan.action === "WAIT_UNTIL_START") {
        lines.push(`              ${pc.magenta(`Scheduled start: ${formatWhen(options.plan.plannedStartAt)}`)}`);
      } else if (options.plan.action === "START_WAVE_NOW") {
        const feasible = options.plan.timeline.length;
        lines.push(
          `              ${pc.green(feasible > 1 ? `Due now: the first of ${feasible} waves that fit before the reset` : "Due now: a wave can start")}`
        );
      } else if (options.plan.action === "WAIT_WINDOW_UNLOCK" && options.plan.nextWakeAt) {
        lines.push(`              ${pc.yellow(`Waiting for rolling window unlock: ${formatWhen(options.plan.nextWakeAt)}`)}`);
      } else if (options.plan.action === "STOP_BEFORE_RESET") {
        lines.push(`              ${pc.red(`Pre-reset Hard Stop active: no tokens from new cycle will be used`)}`);
      } else if (options.plan.action === "QUOTA_ALREADY_BURNED") {
        lines.push(`              ${pc.green("Quota already used up for this cycle: nothing left to burn")}`);
      }
    }
  }

  lines.push(line);
  return lines.join("\n");
}

export function formatWaveTimelineTable(plan: WavePlan): string {
  if (plan.timeline.length === 0) {
    return pc.dim(`No waves scheduled in current window. ${plan.summary}`);
  }

  const lines: string[] = [
    pc.bold("Adaptive Wave Plan:"),
    pc.dim("─".repeat(60))
  ];

  for (const entry of plan.timeline) {
    const prefix = entry.due ? pc.green(" ▶ ") : "   ";
    const timeStr = entry.due ? "now" : formatWhen(entry.plannedStartAt);
    const endStr = entry.endAt ? ` → ${formatWhen(entry.endAt)}` : "";
    const workStr = entry.workHours !== undefined ? ` · ${entry.workHours}h of work` : "";
    const burnStr = `~${formatPct(entry.estimatedBurnPct)} of the cycle quota`;
    const modelTag = entry.model ? ` [${entry.model}]` : "";
    lines.push(
      `${prefix}${pc.bold(`Wave ${entry.waveIndex}`)}: ${pc.cyan(`${timeStr}${endStr}`)}${workStr} (${pc.yellow(burnStr)})${modelTag}`
    );
  }

  lines.push(pc.dim("─".repeat(60)));
  lines.push(`Zero-Bleed Hard Stop: ${pc.red(formatWhen(plan.hardStopAt))} (pre-reset safeguard)`);
  if ((plan.expectedUnusedPct ?? 0) >= 1) {
    lines.push(
      pc.yellow(`About ${formatPct(plan.expectedUnusedPct)} of the cycle quota will probably expire unused: too little time is left before the reset.`)
    );
  }
  lines.push(pc.dim(plan.summary));

  return lines.join("\n");
}

export function formatUsageReport(usage: UsageSnapshot, buckets: QuotaBucket[] = usage.buckets): string {
  const lines: string[] = [
    pc.bold("Provider Limits & Quota Probe:"),
    `• Provider: ${pc.green(usage.provider)}${usage.plan ? ` (${usage.plan})` : ""}`,
    `• Data source: ${pc.cyan(usage.source)}`,
    `• Quota consumed: ${usage.weeklyUsedPct !== null ? pc.yellow(formatPct(usage.weeklyUsedPct)) : "unknown"}`,
    `• Primary cycle reset: ${usage.weeklyResetAt ? pc.magenta(formatWhen(usage.weeklyResetAt)) : "not detected"}`,
    `• Rolling window: ${usage.window5hUsedPct !== null ? pc.yellow(formatPct(usage.window5hUsedPct)) : "unknown"}`,
    `• Rolling reset: ${usage.window5hResetAt ? pc.magenta(formatWhen(usage.window5hResetAt)) : "not detected"}`
  ];

  if (buckets && buckets.length > 0) {
    lines.push(`• Detected buckets (${buckets.length}):`);
    for (const b of buckets) {
      lines.push(`  - ${formatBucketLine(b)}`);
    }
  }
  if (usage.note) {
    lines.push(`• Note: ${pc.yellow(usage.note)}`);
  }

  return lines.join("\n");
}

/** A plain aligned table: header, rule and one line per row (no index column, unlike console.table). */
export function formatTable(rows: Array<Record<string, string | number>>, maxCellWidth = 72): string {
  const first = rows[0];
  if (!first) return "";
  const columns = Object.keys(first);
  const clip = (value: string | number | undefined): string => {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    return text.length > maxCellWidth ? `${text.slice(0, maxCellWidth - 1)}…` : text;
  };
  const cells = rows.map((row) => columns.map((column) => clip(row[column])));
  const widths = columns.map((column, i) => Math.max(column.length, ...cells.map((row) => row[i]!.length)));
  const line = (values: string[]): string => values.map((value, i) => value.padEnd(widths[i]!)).join("  ").trimEnd();
  return [pc.bold(line(columns)), pc.dim(widths.map((w) => "─".repeat(w)).join("  ")), ...cells.map(line)].join("\n");
}

/** The week at a glance: when wet may work (█), the hours it shares (▒) and the time left to the user (·). */
export function formatWorkHoursPreview(hours: WorkHours): string {
  const [axis, ...days] = renderWorkWeek(hours);
  return [
    pc.dim(axis!),
    ...days.map((line) => line.slice(0, 5) + line.slice(5).replace(/█+/g, (m) => pc.green(m)).replace(/▒+/g, (m) => pc.yellow(m)).replace(/·+/g, (m) => pc.dim(m))),
    `${pc.green("█")} wet may work   ${days.some((line) => line.includes("▒")) ? `${pc.yellow("▒")} shared with you   ` : ""}${pc.dim("·")} left to you`,
    pc.dim(describeWorkHours(hours))
  ].join("\n");
}

/** What wet would do with the quota left, in a few short lines (the preview of the setup). */
export function formatPlanPreview(plan: WavePlan): string {
  if (plan.untouched) return "This quota has not been used since its reset: its clock starts at the\nfirst use, and wet plans from there. Nothing expires until then.";
  if (plan.action === "FAIL_CLOSED_UNKNOWN_RESET") return "The reset time is unknown: nothing would run until it is known.";
  if (plan.action === "QUOTA_ALREADY_BURNED" || plan.action === "STOP_BEFORE_RESET") {
    return "Nothing is left to use in this cycle: these hours apply from the next one.";
  }

  const first = plan.timeline[0];
  const last = plan.timeline[plan.timeline.length - 1];
  const lines: string[] = [];
  if (plan.action === "WAIT_UNTIL_START") lines.push(`Until ${formatWhen(plan.plannedStartAt)} the quota is all yours.`);
  else if (first?.due) lines.push("There is quota to use: the work would start now.");
  else if (first) lines.push(`The work would start ${formatWhen(first.plannedStartAt)}.`);
  else lines.push(plan.summary);

  for (const wave of plan.timeline) {
    const end = wave.endAt ? ` → ${formatWhen(wave.endAt)}` : "";
    const work = wave.workHours !== undefined ? `  ${wave.workHours}h` : "";
    lines.push(`${String(wave.waveIndex).padStart(2)}. ${formatWhen(wave.plannedStartAt)}${end}${work}  ~${formatPct(wave.estimatedBurnPct)}`);
  }
  if (last?.endAt) {
    const spareHours = (plan.hardStopAt.getTime() - last.endAt.getTime()) / 3600_000;
    lines.push(`Done by ${formatWhen(last.endAt)}${spareHours >= 0.5 ? `, ${Math.round(spareHours)}h before the stop` : ""}.`);
  }
  if ((plan.expectedUnusedPct ?? 0) >= 1) {
    lines.push(pc.yellow(`About ${formatPct(plan.expectedUnusedPct)} would expire unused: too few working hours left.`));
  }
  return lines.join("\n");
}
