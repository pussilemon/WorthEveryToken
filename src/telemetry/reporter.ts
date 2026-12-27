import fs from "node:fs";
import path from "node:path";
import type { Backlog, Memory, RememberedSuggestion, Suggestion, WetConfig } from "../config/schema.js";
import { loadMemory } from "../core/memory.js";
import { describeWork, lensHistory, lensName, runnableTasks } from "../core/work-scope.js";
import { writeFileAtomic } from "../utils/fs.js";

export interface ReportData {
  auditBranch: string;
  /** `last_wave` tells how the last wave ended */
  backlog: Backlog;
  provider?: string;
  /** What wet was asked to work on */
  config?: Pick<WetConfig, "work" | "project">;
  /** What is remembered of this and earlier cycles (saveReport reads it from the output directory) */
  memory?: Memory;
}

/** Text that is safe inside a Markdown table cell. */
function cell(text: string | null | undefined): string {
  return String(text ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

const IMPACT_ORDER: Record<Suggestion["impact"], number> = { high: 0, medium: 1, low: 2 };

export class Reporter {
  public static generateMarkdown(data: ReportData): string {
    const { auditBranch, backlog, provider, config } = data;
    const work = config?.work;
    const totalCostUsd = backlog.tasks.reduce((sum, t) => sum + (t.metrics?.estimated_cost_usd ?? 0), backlog.audit_cost_usd ?? 0);

    const completed = backlog.tasks.filter((t) => t.status === "completed");
    const failed = backlog.tasks.filter((t) => t.status === "failed");
    const skipped = backlog.tasks.filter((t) => t.status === "skipped");
    const pending = backlog.tasks.filter((t) => t.status === "pending" || t.status === "in_progress");
    const byImpact = (a: Suggestion, b: Suggestion): number => IMPACT_ORDER[a.impact] - IMPACT_ORDER[b.impact];
    // With a memory: no repetitions, nothing already decided, and what earlier cycles left open
    const remembered = data.memory?.suggestions;
    const thisCycle = remembered?.filter((s) => s.cycle === backlog.generated_at);
    const suggestions: Array<Suggestion & Partial<RememberedSuggestion>> = [
      ...(thisCycle?.filter((s) => s.status === "open") ?? backlog.suggestions ?? [])
    ].sort(byImpact);
    const stillOpen = (remembered ?? []).filter((s) => s.status === "open" && s.cycle !== backlog.generated_at).sort(byImpact);
    const solved = (thisCycle ?? []).filter((s) => s.status === "done");
    const lensNames = lensHistory(backlog).map(lensName);

    let md = `# WorthEveryToken (wet) Autonomous Audit Execution Report\n\n`;
    md += `## 1. Executive Summary\n\n`;
    md += `- **Audit Branch:** \`${auditBranch}\` (started from \`${backlog.base_branch}\`)\n`;
    if (provider) md += `- **Provider:** ${provider}\n`;
    for (const sync of backlog.base_syncs) {
      md += `- **Merged From \`${sync.ref}\`:** ${sync.commits} commit(s) by ${cell(sync.authors.join(", "))} (${sync.at.slice(0, 16).replace("T", " ")} UTC)`;
      md += sync.resolved.length > 0 ? `; **conflicts settled in ${sync.resolved.map((f) => `\`${f}\``).join(", ")}: worth a look**\n` : "\n";
    }
    if (backlog.base_conflict) {
      const { ref, commits, authors, files, reason } = backlog.base_conflict;
      md += `- **⚠ Not Merged From \`${ref}\`:** ${commits} new commit(s) by ${cell(authors.join(", "))}: ${cell(reason)}.`;
      md += files.length > 0 ? ` Tasks on these files wait: ${files.map((f) => `\`${f}\``).join(", ")}\n` : "\n";
    }
    if (work) md += `- **Asked To Work On:** ${cell(describeWork(work))}\n`;
    if (backlog.last_wave) {
      md += `- **Last Wave Duration:** ${(backlog.last_wave.duration_ms / 60_000).toFixed(1)} minutes\n`;
      md += `- **Termination Reason:** **${backlog.last_wave.stop_reason}**\n`;
    }
    md += `- **Audit Passes:** ${backlog.audit_passes ?? 0}${lensNames.length > 0 ? ` (${[...new Set(lensNames)].join(" · ")})` : ""}\n`;
    md += `- **Completed Tasks:** ${completed.length} / ${backlog.tasks.length}\n`;
    md += `- **Failed Tasks:** ${failed.length}\n`;
    md += `- **Skipped Tasks:** ${skipped.length}\n`;
    md += `- **Pending Tasks:** ${pending.length}\n`;
    md += `- **Suggestions For Your Review:** ${suggestions.length}${stillOpen.length > 0 ? ` (plus ${stillOpen.length} still open from earlier cycles)` : ""}\n`;
    if (totalCostUsd > 0) {
      md += `- **Estimated Cost:** $${totalCostUsd.toFixed(2)} USD (notional API price of the work; a subscription is not billed for it)\n`;
    }
    md += `\n`;

    if (completed.length > 0) {
      md += `Review and merge:\n\n`;
      md += "```bash\n";
      md += `git log --oneline ${backlog.base_branch}..${auditBranch}\n`;
      md += `git diff ${backlog.base_branch}...${auditBranch}\n`;
      md += `git merge ${auditBranch}        # or cherry-pick single commits\n`;
      md += "```\n\n";
    }
    md += `---\n\n`;

    md += `## 2. Integrated Commits (Ready for PR)\n\n`;
    if (completed.length === 0) {
      md += `*No tasks were completed in this session.*\n\n`;
    } else {
      md += `| SHA | Task ID | Category | Finding | Change | Tests Added |\n`;
      md += `| :--- | :--- | :--- | :--- | :--- | :---: |\n`;
      for (const t of completed) {
        const sha = t.commit_sha ? t.commit_sha.slice(0, 7) : "N/A";
        // What the audit found, then what the agent says it did about it
        const change = t.digest?.summary && t.digest.summary !== "Completed without structured digest" ? t.digest.summary : "";
        const tests = t.digest?.tests_added ?? 0;
        md += `| \`${sha}\` | \`${t.id}\` | ${t.category} (${t.severity}) | ${cell(t.title)} | ${cell(change) || "—"} | +${tests} |\n`;
      }
      md += `\n`;
      const risks = completed.flatMap((t) => (t.digest?.risks ?? []).map((r) => `- \`${t.id}\`: ${cell(r)}`));
      if (risks.length > 0) {
        md += `Risks flagged by the agent:\n\n${risks.join("\n")}\n\n`;
      }
    }

    md += `## 3. Failed or Blocked Tasks (Monday Morning Review)\n\n`;
    const issues = [...failed, ...skipped];
    if (issues.length === 0) {
      md += `*None. All scheduled tasks passed successfully.*\n\n`;
    } else {
      md += `| Task ID | Status | Title | Reason |\n`;
      md += `| :--- | :--- | :--- | :--- |\n`;
      for (const t of issues) {
        md += `| \`${t.id}\` | **${t.status.toUpperCase()}** | ${cell(t.title)} | ${cell(t.failure_reason ?? "Unknown")} |\n`;
      }
      md += `\n`;
    }

    md += `## 4. Suggestions (Not Applied: They Need Your Decision)\n\n`;
    if (suggestions.length === 0) {
      md += `*No suggestions were raised.*\n\n`;
    } else {
      md +=
        work?.autonomy === "report"
          ? `Everything the audit found: wet was asked to report and to change nothing.\n\n`
          : `Improvements the audit considers valuable but that are not safe to apply unattended ` +
            `(UI/UX, product logic, architecture, larger refactors). Nothing below was changed in the code.\n\n`;
      for (const s of suggestions) {
        md += `### ${s.id} · ${s.title}\n\n`;
        md += `- **Area:** ${s.area} | **Impact:** ${s.impact} | **Effort:** ${s.effort}\n`;
        if (s.files.length > 0) md += `- **Files:** ${s.files.map((f) => `\`${f}\``).join(", ")}\n`;
        if (s.rationale) md += `- **Why:** ${s.rationale.replace(/\r?\n+/g, " ")}\n`;
        if (s.proposal) md += `- **Proposal:** ${s.proposal.replace(/\r?\n+/g, " ")}\n`;
        for (const r of s.also_reported ?? []) md += `- **Also reported as:** ${cell(r.title)}${r.proposal ? `. ${cell(r.proposal)}` : ""}\n`;
        if (s.related_tasks && s.related_tasks.length > 0) {
          md += `- **Already worked on by:** ${s.related_tasks.map((id) => `\`${id}\``).join(", ")}. Check what is left of it\n`;
        }
        md += `\n`;
      }
    }
    if (stillOpen.length > 0) {
      md += `Still open from earlier cycles:\n\n`;
      md += `| ID | Impact | Area | Suggestion |\n`;
      md += `| :--- | :--- | :--- | :--- |\n`;
      for (const s of stillOpen) md += `| \`${s.id}\` | ${s.impact} | ${cell(s.area)} | ${cell(s.title)} |\n`;
      md += `\n`;
    }
    if (solved.length > 0) {
      md += `Solved in the meantime: ${solved.map((s) => `\`${s.id}\` ${cell(s.title)}`).join(" · ")}\n\n`;
    }
    if (remembered && suggestions.length + stillOpen.length > 0) {
      md += `None of these will be raised again. \`wet suggestions --reject <ids>\` discards the ones you do not want, `;
      md += `\`wet suggestions --done <ids>\` closes the ones you took care of.\n\n`;
    }

    md += `## 5. Quality Gates\n\n`;
    const baseline = backlog.gates_baseline ?? [];
    if (baseline.length === 0 && work?.autonomy === "report") {
      md += `*Nothing was changed, so there was nothing to verify.*\n\n`;
    } else if (baseline.length === 0) {
      md += `*No quality gate was configured or detected: changes were not verified automatically. Review them with extra care.*\n\n`;
    } else {
      for (const g of baseline) {
        md += g.passed
          ? `- ✅ **${g.name}** (\`${g.cmd}\`): enforced on every task\n`
          : `- ⚠️ **${g.name}** (\`${g.cmd}\`): NOT enforced, ${cell(g.note ?? "it fails on the unmodified code")}\n`;
      }
      md += `\n`;
    }

    md += `## 6. Still Queued\n\n`;
    if (pending.length === 0) {
      md += `*No task is waiting.*\n\n`;
    } else {
      const runnable = new Set(config ? runnableTasks(backlog.tasks, config) : pending);
      for (const t of pending) {
        md += `- \`${t.id}\` (${t.severity}, ${t.category}) ${cell(t.title)}${runnable.has(t) ? "" : " (waits: not part of what wet was asked to do)"}\n`;
      }
      md += `\n`;
    }

    return md;
  }

  /** One report per cycle, rewritten after every wave so it always reflects the whole audit branch. */
  public static reportFileName(auditBranch: string): string {
    return `REPORT-${auditBranch.replace(/[^A-Za-z0-9._-]+/g, "-")}.md`;
  }

  public static saveReport(data: ReportData, outputDir = ".wet"): string {
    const fullPath = path.join(outputDir, this.reportFileName(data.auditBranch));
    fs.mkdirSync(outputDir, { recursive: true });
    writeFileAtomic(fullPath, this.generateMarkdown({ memory: loadMemory(outputDir), ...data }));
    return fullPath;
  }

  /** Most recently written report in a `.wet` directory, or null. */
  public static findLatestReport(wetDir: string): string | null {
    try {
      const files = fs
        .readdirSync(wetDir)
        .filter((f) => f.startsWith("REPORT-") && f.endsWith(".md"))
        .map((f) => ({ file: path.join(wetDir, f), mtime: fs.statSync(path.join(wetDir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      return files[0]?.file ?? null;
    } catch {
      return null;
    }
  }
}
