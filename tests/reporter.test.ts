import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemorySchema, type RememberedSuggestion } from "../src/config/schema.js";
import { Reporter } from "../src/telemetry/reporter.js";
import { makeBacklog, makeTask, removeDir } from "./helpers.js";

describe("Reporter", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-report-"));
  });
  afterEach(() => removeDir(dir));

  const backlog = makeBacklog(
    [
      makeTask("T-001", ["src/a.ts"], [], {
        title: "Fix crash on empty input",
        status: "completed",
        commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
        digest: { files_changed: ["src/a.ts"], summary: "Guard against empty | input", tests_added: 2, risks: ["Touches the parser"] }
      }),
      makeTask("T-002", ["src/b.ts"], [], { status: "failed", failure_reason: "Quality gate 'test' failed\nafter 3 attempts" }),
      makeTask("T-003", ["src/c.ts"], [], { status: "skipped", failure_reason: "False positive" }),
      makeTask("T-004", ["src/d.ts"], [], { title: "Add retry to fetch", category: "error_handling", severity: "medium" }),
      makeTask("T-005", ["src/e.ts"], [], {
        status: "completed",
        commit_sha: null,
        digest: { files_changed: [], summary: "Completed without structured digest", tests_added: 0, risks: [] }
      })
    ],
    {
      base_branch: "main",
      audit_branch: "ai-weekend-audit-20261207",
      audit_passes: 4,
      suggestions: [
        { id: "S-001", title: "Low value idea", area: "docs", impact: "low", effort: "small", files: [], rationale: "", proposal: "" },
        {
          id: "S-002",
          title: "Rework the onboarding flow",
          area: "ui_ux",
          impact: "high",
          effort: "large",
          files: ["src/ui/menu.ts"],
          rationale: "New users do not\nunderstand the first screen.",
          proposal: "Ask one question at a time."
        }
      ],
      gates_baseline: [
        { name: "test", cmd: "npm test", passed: true, duration_ms: 1200 },
        { name: "lint", cmd: "npm run lint", passed: false, duration_ms: 300, note: "already failing on the unmodified code: 3 errors" }
      ]
    }
  );

  it("summarises the cycle, the commits and how to review them", () => {
    const md = Reporter.generateMarkdown({
      auditBranch: backlog.audit_branch,
      backlog: {
        ...backlog,
        // The audits cost too, not only the tasks
        audit_cost_usd: 1.25,
        tasks: backlog.tasks.map((t) => (t.id === "T-001" ? { ...t, metrics: { fallback_triggered: false, estimated_cost_usd: 0.25 } } : t)),
        last_wave: { duration_ms: 90_000, stop_reason: "Rate limit encountered (5h)" }
      },
      provider: "claude"
    });
    expect(md).toContain("**Audit Branch:** `ai-weekend-audit-20261207` (started from `main`)");
    expect(md).toContain("**Provider:** claude");
    expect(md).toContain("**Last Wave Duration:** 1.5 minutes");
    expect(md).toContain("**Termination Reason:** **Rate limit encountered (5h)**");
    expect(md).toContain("**Audit Passes:** 4 (Correctness & Security · Tests & Maintainability · Product Logic, UX & Performance)");
    expect(md).toContain("**Completed Tasks:** 2 / 5");
    expect(md).toContain("**Failed Tasks:** 1");
    expect(md).toContain("**Skipped Tasks:** 1");
    expect(md).toContain("**Pending Tasks:** 1");
    expect(md).toContain("**Suggestions For Your Review:** 2");
    expect(md).toContain("$1.50 USD");
    expect(md).toContain("git diff main...ai-weekend-audit-20261207");
    expect(md).toContain("git merge ai-weekend-audit-20261207");
  });

  it("lists commits, failures and queued work in tables that survive odd characters", () => {
    const md = Reporter.generateMarkdown({ auditBranch: backlog.audit_branch, backlog });
    // What the audit found next to what the agent did about it
    expect(md).toContain("| SHA | Task ID | Category | Finding | Change | Tests Added |");
    expect(md).toContain("| `abcdef1` | `T-001` | bug (high) | Fix crash on empty input | Guard against empty \\| input | +2 |");
    // No digest summary: only the finding is known; no commit: N/A
    expect(md).toContain("| `N/A` | `T-005` | bug (high) | Task T-005 implementation | — | +0 |");
    expect(md).toContain("- `T-001`: Touches the parser");
    expect(md).toContain("| `T-002` | **FAILED** | Task T-002 implementation | Quality gate 'test' failed after 3 attempts |");
    expect(md).toContain("| `T-003` | **SKIPPED** | Task T-003 implementation | False positive |");
    expect(md).toContain("- `T-004` (medium, error_handling) Add retry to fetch");
    expect(md).not.toContain("Estimated Cost");
    expect(md).not.toContain("**Provider:**");
  });

  it("presents suggestions for human review, most valuable first", () => {
    const md = Reporter.generateMarkdown({ auditBranch: backlog.audit_branch, backlog });
    expect(md).toContain("## 4. Suggestions (Not Applied: They Need Your Decision)");
    expect(md).toContain("Nothing below was changed in the code.");
    expect(md.indexOf("S-002 · Rework the onboarding flow")).toBeLessThan(md.indexOf("S-001 · Low value idea"));
    expect(md).toContain("- **Area:** ui_ux | **Impact:** high | **Effort:** large");
    expect(md).toContain("- **Files:** `src/ui/menu.ts`");
    expect(md).toContain("- **Why:** New users do not understand the first screen.");
    expect(md).toContain("- **Proposal:** Ask one question at a time.");
  });

  it("leaves out what was decided and adds what is still open, when it knows the earlier cycles", () => {
    const now = new Date().toISOString();
    const remember = (id: string, extra: Partial<RememberedSuggestion>): RememberedSuggestion => ({
      ...backlog.suggestions[0]!,
      id,
      title: `Idea ${id}`,
      status: "open",
      cycle: backlog.generated_at,
      updated_at: now,
      also_reported: [],
      related_tasks: [],
      ...extra
    });
    const memory = MemorySchema.parse({
      suggestions: [
        remember("S-001", { also_reported: [{ title: "Same idea | reworded", proposal: "Do it" }], related_tasks: ["T-001"] }),
        remember("S-002", { status: "rejected" }),
        remember("S-003", { status: "done" }),
        remember("S-004", { cycle: "2026-01-01T00:00:00.000Z" }),
        remember("S-005", { cycle: "2026-01-01T00:00:00.000Z", status: "rejected" })
      ]
    });
    const md = Reporter.generateMarkdown({ auditBranch: backlog.audit_branch, backlog, memory });
    expect(md).toContain("**Suggestions For Your Review:** 1 (plus 1 still open from earlier cycles)");
    expect(md).toContain("### S-001 · Idea S-001");
    expect(md).toContain("- **Also reported as:** Same idea \\| reworded. Do it");
    expect(md).toContain("- **Already worked on by:** `T-001`. Check what is left of it");
    expect(md).toContain("| `S-004` | low | docs | Idea S-004 |");
    expect(md).toContain("Solved in the meantime: `S-003` Idea S-003");
    expect(md).toContain("wet suggestions --reject <ids>");
    expect(md).not.toMatch(/Idea S-00[25]/);
  });

  it("says which quality gates were enforced and which were not", () => {
    const md = Reporter.generateMarkdown({ auditBranch: backlog.audit_branch, backlog });
    expect(md).toContain("- ✅ **test** (`npm test`): enforced on every task");
    expect(md).toContain("- ⚠️ **lint** (`npm run lint`): NOT enforced, already failing on the unmodified code: 3 errors");

    const bare = Reporter.generateMarkdown({ auditBranch: "b", backlog: makeBacklog([], { audit_passes: 0 }) });
    expect(bare).toContain("No quality gate was configured or detected");
    expect(bare).toContain("*No tasks were completed in this session.*");
    expect(bare).toContain("*None. All scheduled tasks passed successfully.*");
    expect(bare).toContain("*No suggestions were raised.*");
    expect(bare).toContain("*No task is waiting.*");
    expect(bare).toContain("**Audit Passes:** 0\n");
    expect(bare).not.toContain("git merge");
  });

  it("keeps one report per audit branch and finds the most recent one", () => {
    const first = Reporter.saveReport({ auditBranch: "ai-weekend-audit-20261130", backlog }, dir);
    expect(path.basename(first)).toBe("REPORT-ai-weekend-audit-20261130.md");
    const past = new Date(Date.now() - 3600_000);
    fs.utimesSync(first, past, past);

    const withWave = (reason: string) => ({ ...backlog, last_wave: { duration_ms: 0, stop_reason: reason } });
    const second = Reporter.saveReport({ auditBranch: "ai-weekend-audit-20261207", backlog: withWave("wave 1") }, dir);
    const again = Reporter.saveReport({ auditBranch: "ai-weekend-audit-20261207", backlog: withWave("wave 2") }, dir);
    expect(again).toBe(second);
    expect(fs.readFileSync(second, "utf-8")).toContain("wave 2");
    expect(fs.readdirSync(dir).filter((f) => f.startsWith("REPORT-")).sort()).toEqual([
      "REPORT-ai-weekend-audit-20261130.md",
      "REPORT-ai-weekend-audit-20261207.md"
    ]);
    expect(Reporter.findLatestReport(dir)).toBe(second);
    expect(Reporter.findLatestReport(path.join(dir, "missing"))).toBeNull();
    expect(Reporter.reportFileName("feature/audit branch")).toBe("REPORT-feature-audit-branch.md");
  });
});
