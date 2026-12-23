import { describe, it, expect } from "vitest";
import {
  AUDIT_LENSES,
  extractAuditJson,
  highestItemNumber,
  lensForPass,
  parseAuditOutput,
  breakDependencyCycles
} from "../src/core/audit.js";
import type { KnownMatch } from "../src/core/memory.js";
import { auditAnswer, makeTask, rawTask } from "./helpers.js";

describe("audit lenses", () => {
  it("gives every pass its own lens and revisits them in later rounds", () => {
    expect(AUDIT_LENSES.map((l) => l.id)).toEqual(["correctness", "reliability", "product"]);
    expect(lensForPass(1)).toMatchObject({ id: "correctness", round: 1 });
    expect(lensForPass(2)).toMatchObject({ id: "reliability", round: 1 });
    expect(lensForPass(3)).toMatchObject({ id: "product", round: 1 });
    expect(lensForPass(4)).toMatchObject({ id: "correctness", round: 2 });
    expect(lensForPass(9)).toMatchObject({ id: "product", round: 3 });
    expect(lensForPass(0).id).toBe("correctness");
    // The product lens is the one that looks beyond bugs and tests
    expect(lensForPass(3).focus).toMatch(/User interface/);
    expect(lensForPass(3).focus).toMatch(/Logic and flow/);
  });
});

describe("audit answer parsing", () => {
  it("finds the JSON in tags, in a fenced block or bare in the text", () => {
    const payload = { tasks: [rawTask("Fix crash", ["src/a.ts"])], suggestions: [] };
    expect(extractAuditJson(auditAnswer(payload))).toMatchObject({ tasks: [{ title: "Fix crash" }] });
    expect(extractAuditJson("Sure!\n```json\n" + JSON.stringify(payload) + "\n```\nDone")).toMatchObject({ tasks: [{ title: "Fix crash" }] });
    expect(extractAuditJson(`Result: ${JSON.stringify(payload)} thanks`)).toMatchObject({ tasks: [{ title: "Fix crash" }] });
    expect(extractAuditJson("<WET_BACKLOG_JSON>{broken</WET_BACKLOG_JSON>")).toBeNull();
    // The wrong closing tag, or a plan with braces of its own after the payload
    expect(extractAuditJson(`<WET_BACKLOG_JSON>\n${JSON.stringify(payload)}\n</WET_FIX_PLAN_MD>\n<WET_EXIT_SIGNAL status="DONE"/>`)).toMatchObject({
      tasks: [{ title: "Fix crash" }]
    });
    expect(extractAuditJson(`Result: ${JSON.stringify(payload)}\nPlan: replace \`if (x) { return }\` with a guard.`)).toMatchObject({
      tasks: [{ title: "Fix crash" }]
    });
    expect(extractAuditJson("nothing to see")).toBeNull();
  });

  it("returns null when the answer holds no backlog at all", () => {
    expect(parseAuditOutput("The project looks fine.")).toBeNull();
    expect(parseAuditOutput('<WET_BACKLOG_JSON>{"foo": 1}</WET_BACKLOG_JSON>')).toBeNull();
  });

  it("accepts empty lists as a valid 'nothing found' answer", () => {
    expect(parseAuditOutput(auditAnswer({ tasks: [], suggestions: [] }))).toEqual({
      tasks: [],
      suggestions: [],
      repeated: [],
      resolved: [],
      notes: []
    });
  });

  it("assigns its own ids, continuing after the ones already used in the cycle", () => {
    const parsed = parseAuditOutput(
      auditAnswer({
        tasks: [rawTask("First", ["a.ts"], { id: "T-001" }), rawTask("Second", ["b.ts"], { id: "T-001" })],
        suggestions: [{ title: "Idea one" }, { title: "Idea two" }]
      }),
      { lastTaskNumber: 7, lastSuggestionNumber: 2, pass: 3, lens: "product" }
    )!;
    expect(parsed.tasks.map((t) => t.id)).toEqual(["T-008", "T-009"]);
    expect(parsed.suggestions.map((s) => s.id)).toEqual(["S-003", "S-004"]);
    expect(parsed.tasks[0]).toMatchObject({ pass: 3, lens: "product", status: "pending", retries: 0 });
    expect(parsed.suggestions[0]).toMatchObject({ pass: 3, lens: "product", area: "other", impact: "medium" });
  });

  it("normalises sloppy fields instead of throwing the audit away", () => {
    const parsed = parseAuditOutput(
      auditAnswer({
        tasks: [
          {
            title: "  Add tests for parser  ",
            category: "Tests",
            severity: "URGENT",
            target_files: "./src/parser.ts",
            description: "",
            acceptance_criteria: "Parser is covered",
            estimated_complexity: "MEDIUM"
          },
          { title: "Speed up loop", category: "perf", severity: "low", files: ["src\\loop.ts", "src/loop.ts"] },
          { title: "Unknown kind", category: "astrology", target_files: ["x.ts"] }
        ]
      })
    )!;
    expect(parsed.tasks).toHaveLength(3);
    expect(parsed.tasks[0]).toMatchObject({
      title: "Add tests for parser",
      category: "test_coverage",
      severity: "medium",
      target_files: ["src/parser.ts"],
      description: "Add tests for parser",
      acceptance_criteria: ["Parser is covered"],
      estimated_complexity: "medium"
    });
    expect(parsed.tasks[1]).toMatchObject({ category: "performance", severity: "low", target_files: ["src/loop.ts"] });
    expect(parsed.tasks[1]!.acceptance_criteria[0]).toContain("Speed up loop");
    expect(parsed.tasks[2]!.category).toBe("tech_debt");
  });

  it("keeps work that is not safe to run unattended as a suggestion", () => {
    const parsed = parseAuditOutput(
      auditAnswer({
        tasks: [
          rawTask("Rewrite the whole CLI", ["src/cli.ts"], { estimated_complexity: "large", severity: "critical" }),
          rawTask("Make onboarding friendlier", [], { category: "ui_ux" }),
          rawTask("Escape the repo", ["../../etc/passwd", "/etc/shadow"]),
          rawTask("Real fix", ["src/a.ts"])
        ],
        suggestions: [{ title: "Dark mode", area: "UI UX", impact: "HIGH", effort: "large", files: ["src/ui.ts"], rationale: "r", proposal: "p" }]
      })
    )!;
    expect(parsed.tasks.map((t) => t.title)).toEqual(["Real fix"]);
    expect(parsed.suggestions.map((s) => s.title)).toEqual([
      "Rewrite the whole CLI",
      "Make onboarding friendlier",
      "Escape the repo",
      "Dark mode"
    ]);
    expect(parsed.suggestions[0]).toMatchObject({ impact: "high", effort: "large", files: ["src/cli.ts"] });
    expect(parsed.suggestions[2]!.files).toEqual([]);
    expect(parsed.suggestions[3]).toMatchObject({ area: "ui_ux", impact: "high", effort: "large", rationale: "r", proposal: "p" });
    expect(parsed.notes.some((n) => n.includes("too large"))).toBe(true);
    expect(parsed.notes.some((n) => n.includes("no target files"))).toBe(true);
  });

  it("drops repetitions, keeps what they add to a known suggestion and respects the task limit", () => {
    const states: Record<string, KnownMatch> = {
      "Already known": { id: "T-007", title: "Known in other words", state: "queued" },
      "Old idea": { id: "S-002", title: "The old idea", state: "open" },
      "Unwanted idea": { id: "S-003", title: "The unwanted idea", state: "rejected" }
    };
    const parsed = parseAuditOutput(
      auditAnswer({
        tasks: [
          rawTask("Already known", ["a.ts"], { id: "K" }),
          rawTask("New one", ["b.ts"], { id: "N", depends_on: ["K"] }),
          rawTask("new ONE!", ["c.ts"]),
          rawTask("New two", ["d.ts"]),
          rawTask("New three", ["e.ts"])
        ],
        suggestions: [{ title: "Old idea", proposal: "One more detail" }, { title: "Unwanted idea" }, { title: "Fresh idea" }],
        resolved: ["S-001", "S-001", "nonsense", 4]
      }),
      { known: { match: (_kind, finding) => states[finding.title] ?? null }, maxTasks: 2, lastSuggestionNumber: 3 }
    )!;
    expect(parsed.tasks.map((t) => [t.title, t.depends_on])).toEqual([
      ["New one", ["T-007"]],
      ["New two", []]
    ]);
    expect(parsed.suggestions.map((s) => [s.id, s.title])).toEqual([["S-004", "Fresh idea"]]);
    expect(parsed.repeated).toEqual([{ id: "S-002", title: "Old idea", proposal: "One more detail" }]);
    expect(parsed.resolved).toEqual(["S-001"]);
    expect(parsed.notes).toContain('Skipped task "Already known": it repeats T-007 "Known in other words" (queued)');
  });

  it("translates dependencies to the new ids and forgets unknown ones", () => {
    const parsed = parseAuditOutput(
      auditAnswer({
        tasks: [
          rawTask("Base", ["a.ts"], { id: "A" }),
          rawTask("Depends on base", ["b.ts"], { id: "B", depends_on: ["A", "ZZZ", "B"] }),
          rawTask("Depends on dropped", ["c.ts"], { id: "C", depends_on: ["D"] }),
          rawTask("Too big", ["d.ts"], { id: "D", estimated_complexity: "large" })
        ]
      }),
      { lastTaskNumber: 10 }
    )!;
    expect(parsed.tasks.map((t) => [t.id, t.depends_on])).toEqual([
      ["T-011", []],
      ["T-012", ["T-011"]],
      ["T-013", []]
    ]);
  });

  it("accepts a tagged array of tasks and clips oversized text", () => {
    const tagged = parseAuditOutput(`<WET_BACKLOG_JSON>${JSON.stringify([rawTask("Only task", ["a.ts"])])}</WET_BACKLOG_JSON>`)!;
    expect(tagged.tasks.map((t) => t.title)).toEqual(["Only task"]);
    const fenced = parseAuditOutput("```json\n" + JSON.stringify({ tasks: [rawTask("T".repeat(400), ["a.ts"], { description: "x".repeat(10_000) })] }) + "\n```")!;
    expect(fenced.tasks[0]!.title.length).toBeLessThanOrEqual(200);
    expect(fenced.tasks[0]!.description.length).toBeLessThanOrEqual(4000);
  });

  it("finds the highest number in a list of ids", () => {
    expect(highestItemNumber([])).toBe(0);
    expect(highestItemNumber(["T-001", "T-012", "T-003"])).toBe(12);
    expect(highestItemNumber(["S-1000", "weird"])).toBe(1000);
  });

  it("drops a dependency that would make two tasks wait for each other", () => {
    const parsed = parseAuditOutput(
      auditAnswer({
        tasks: [
          rawTask("First", ["a.js"], { id: "A", depends_on: ["C"] }),
          rawTask("Second", ["b.js"], { id: "B", depends_on: ["A"] }),
          rawTask("Third", ["c.js"], { id: "C", depends_on: ["B", "A"] }),
          rawTask("Fourth", ["d.js"], { id: "D", depends_on: ["D", "B"] })
        ]
      })
    )!;
    // A -> C -> B -> A is a loop: the edge that closes it goes away, the rest stays
    expect(parsed.tasks.map((t) => [t.id, t.depends_on])).toEqual([
      ["T-001", ["T-003"]],
      ["T-002", []],
      ["T-003", ["T-002"]],
      ["T-004", ["T-002"]]
    ]);
    expect(parsed.notes.filter((n) => n.includes("circular"))).toEqual([
      "Dropped circular dependency T-002 -> T-001",
      "Dropped circular dependency T-003 -> T-001"
    ]);

    const tasks = [makeTask("T-001", ["a.js"], ["T-002"]), makeTask("T-002", ["b.js"], ["T-001", "T-009"])];
    expect(breakDependencyCycles(tasks)).toEqual(["T-002 -> T-001"]);
    // Unknown ids are left for the scheduler to report
    expect(tasks[1]!.depends_on).toEqual(["T-009"]);
    expect(breakDependencyCycles(tasks)).toEqual([]);
  });
});
