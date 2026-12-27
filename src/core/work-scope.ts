import {
  WORK_AREAS,
  type Autonomy,
  type Backlog,
  type Task,
  type TaskCategory,
  type WetConfig,
  type WorkArea,
  type WorkConfig
} from "../config/schema.js";
import { describeProtectedChange, describeProtectedPaths, touchedProtectedPaths } from "./protected-paths.js";

/**
 * What wet works on in a repository: which kinds of findings (`work.focus`), what it may do with them
 * (`work.autonomy`), where (`work.paths`) and what the developer said about it (`work.instructions`).
 */

interface AreaDefinition {
  label: string;
  hint: string;
  /** What to look for */
  focus: string[];
  /** Looked for as well when the area has an audit pass of its own */
  alone: string[];
}

export const AREAS: Record<WorkArea, AreaDefinition> = {
  bugs: {
    label: "Bugs",
    hint: "wrong results, crashes, race conditions, leaks",
    focus: [
      "Hidden bugs, wrong results, unhandled edge cases and off-by-one errors.",
      "Race conditions, resource/memory leaks, missing cleanup, unsafe concurrency.",
      "Error handling: swallowed errors, missing validation of external input, crashes on bad data."
    ],
    alone: [
      "State that gets out of step: caches, duplicated data, partial writes, retries that repeat an effect.",
      "Dates and time zones, encodings, empty inputs, very large inputs."
    ]
  },
  security: {
    label: "Security",
    hint: "injection, access checks, leaked secrets, unsafe input",
    focus: ["Security: injection, path traversal, unsafe deserialization, auth flaws, leaked secrets."],
    alone: [
      "Access control: routes without checks, data of other users within reach, weak sessions, tokens and password handling.",
      "Input from outside that reaches queries, commands, file paths, templates or the page without validation or escaping.",
      "Secrets in code, logs or error messages; missing rate limits, security headers, safe cookie and CORS settings.",
      "Uploads, redirects and requests to addresses a user can choose."
    ]
  },
  tests: {
    label: "Tests",
    hint: "missing, weak or unreliable tests",
    focus: [
      "Critical business logic without unit/integration tests; regressions that no test would catch.",
      "Weak or misleading tests (assert nothing, depend on timing, over-mocked)."
    ],
    alone: [
      "Error paths and limits that are never exercised; bugs fixed in the past without a regression test (see `git log`).",
      "Slow or order-dependent tests that make people stop running them."
    ]
  },
  quality: {
    label: "Code quality",
    hint: "types, dead code, duplication, risky debt",
    focus: [
      "Strict typing and lint violations, unsafe casts, dead code, duplicated logic.",
      "High-leverage tech debt that makes the next change risky."
    ],
    alone: ["Functions that do too much, names that mislead, the same rule written in several places with small differences."]
  },
  performance: {
    label: "Performance",
    hint: "slow paths, needless work, unbounded growth",
    focus: ["Performance: needless work, N+1 patterns, blocking calls, unbounded growth."],
    alone: [
      "What a user waits for: page weight, images, scripts that block rendering, requests that could be avoided, cached or grouped.",
      "Queries without an index or a limit, work repeated on every request, data kept in memory for ever."
    ]
  },
  design: {
    label: "Design & UX",
    hint: "interface, texts, flow, accessibility",
    focus: [
      "Logic and flow from the user's point of view: inconsistent behaviour, confusing states, features that do not do what their name promises.",
      "User interface and experience: unclear messages, missing feedback/empty/error states, accessibility problems, awkward CLI/API ergonomics."
    ],
    alone: [
      "Visual consistency: spacing, alignment, type sizes, colours and components that differ for no reason from page to page.",
      "Small screens, keyboard use, contrast, labels, focus order, text that overflows or is cut.",
      "Steps that could be fewer, choices that need a better default, actions without confirmation or without a way back."
    ]
  },
  docs: {
    label: "Documentation",
    hint: "README, comments, examples that no longer match",
    focus: ["Confusing or missing documentation of non-obvious behaviour."],
    alone: ["Instructions, examples and comments that no longer match the code; setup steps that a newcomer could not follow."]
  },
  ideas: {
    label: "New ideas",
    hint: "missing features, architecture, developer experience",
    focus: ["Developer experience, architecture and missing capabilities that would make the project clearly better."],
    alone: ["What the people who use this product would ask for next, judging from what it already does."]
  }
};

export const AUTONOMY: Record<Autonomy, { label: string; hint: string; short: string }> = {
  safe: {
    label: "Fix what is surely right, suggest the rest",
    hint: "design stays as it is",
    short: "fixes what is surely right, suggests the rest"
  },
  bold: {
    label: "Also improve what users see and how it behaves",
    hint: "easy to undo",
    short: "also improves design and behaviour"
  },
  report: {
    label: "Only report, change nothing",
    hint: "every finding becomes a suggestion",
    short: "only reports, changes nothing"
  }
};

/**
 * Phase 1 looks at the project through one "lens" per pass, so that a whole quota cycle covers
 * every point of view instead of repeating one audit.
 */
export interface AuditLens {
  id: string;
  name: string;
  focus: string;
}

/** With many areas to cover the related ones share a pass: a cycle has about six. */
const GROUPS: Array<{ id: string; name: string; areas: WorkArea[] }> = [
  { id: "correctness", name: "Correctness & Security", areas: ["bugs", "security"] },
  { id: "reliability", name: "Tests & Maintainability", areas: ["tests", "quality", "docs"] },
  { id: "product", name: "Product Logic, UX & Performance", areas: ["design", "performance", "ideas"] }
];

/** Up to this many areas each one gets a pass of its own, which goes deeper. */
const MAX_SINGLE_AREAS = GROUPS.length;

const areaLens = (area: WorkArea): AuditLens => ({
  id: area,
  name: AREAS[area].label,
  focus: [...AREAS[area].focus, ...AREAS[area].alone].join("\n")
});

export function coversEverything(focus: readonly WorkArea[]): boolean {
  return WORK_AREAS.every((area) => focus.includes(area));
}

/** The lenses that cover the chosen areas, in the order they are used. */
export function lensesFor(focus: readonly WorkArea[]): AuditLens[] {
  const chosen = WORK_AREAS.filter((area) => focus.includes(area));
  if (chosen.length <= MAX_SINGLE_AREAS) return chosen.map(areaLens);
  return GROUPS.flatMap((group) => {
    const members = group.areas.filter((area) => chosen.includes(area));
    if (members.length === 0) return [];
    if (members.length === 1) return [areaLens(members[0]!)];
    const whole = members.length === group.areas.length;
    return [
      {
        id: whole ? group.id : members.join("+"),
        name: whole ? group.name : members.map((area) => AREAS[area].label).join(" + "),
        focus: members.flatMap((area) => AREAS[area].focus).join("\n")
      }
    ];
  });
}

/** The areas behind the id of a lens (empty for an id of another version). */
function areasOfLens(id: string): WorkArea[] {
  const group = GROUPS.find((g) => g.id === id);
  if (group) return group.areas;
  const parts = id.split("+");
  return parts.every((part) => part in AREAS) ? (parts as WorkArea[]) : [];
}

export function lensName(id: string): string {
  return GROUPS.find((g) => g.id === id)?.name ?? (areasOfLens(id).map((area) => AREAS[area].label).join(" + ") || id);
}

/** The lens of every audit pass of the cycle. Backlogs without the list come from versions with one fixed rotation. */
export function lensHistory(backlog: Pick<Backlog, "audit_passes" | "audit_lenses">): string[] {
  const unnamed = Math.max(0, backlog.audit_passes - backlog.audit_lenses.length);
  return [...Array.from({ length: unnamed }, (_, i) => GROUPS[i % GROUPS.length]!.id), ...backlog.audit_lenses];
}

/** Audit passes of this cycle that looked at what is asked for now: a new choice starts counting again. */
export function countPasses(work: WorkConfig, backlog: Pick<Backlog, "audit_passes" | "audit_lenses">): number {
  const current = new Set(lensesFor(work.focus).map((lens) => lens.id));
  return lensHistory(backlog).filter((id) => current.has(id)).length;
}

/** The next lens: the one used least in this cycle, so that every area has its turn before one comes back. */
export function nextLens(work: WorkConfig, backlog: Pick<Backlog, "audit_passes" | "audit_lenses">): AuditLens & { round: number } {
  const history = lensHistory(backlog);
  const uses = lensesFor(work.focus).map((lens) => ({ lens, count: history.filter((id) => id === lens.id).length }));
  const least = uses.reduce((best, item) => (item.count < best.count ? item : best));
  return { ...least.lens, round: least.count + 1 };
}

/** Where a repeated pass starts from: with a single area every pass has the same lens, and must not read the same code first. */
const STARTING_POINTS = [
  "Start from the code that handles data from outside: requests, files, network, database.",
  "Start from the longest and most complex functions.",
  "Start from what changed most recently (`git log`) and from the code that calls it.",
  "Start from the least used features, the configuration, the scripts and the setup code.",
  "Follow one complete user journey from start to end, across every layer."
];

export function depthNote(round: number): string {
  if (round <= 1) return "";
  return (
    `This lens was already used ${round - 1} time(s) in this cycle. Go deeper: read the modules and code paths that the ` +
    `findings listed below do not touch. ${STARTING_POINTS[(round - 2) % STARTING_POINTS.length]}`
  );
}

const CATEGORY_AREAS: Record<TaskCategory, WorkArea[]> = {
  bug: ["bugs"],
  race_condition: ["bugs"],
  memory_leak: ["bugs", "performance"],
  security: ["security"],
  edge_case: ["bugs"],
  error_handling: ["bugs"],
  logic: ["bugs", "design"],
  performance: ["performance"],
  test_coverage: ["tests"],
  tech_debt: ["quality"],
  typing_lint: ["quality"],
  ui_ux: ["design"],
  accessibility: ["design"],
  docs: ["docs"],
  dx: ["quality", "docs", "ideas"]
};

type Scope = Pick<WetConfig, "work" | "project">;

/** The folders and files wet may change, without the trailing slashes. Empty: the whole repository. */
export function workFolders(work: Pick<WorkConfig, "paths">): string[] {
  const folders = work.paths.map((p) => p.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") || ".");
  return folders.includes(".") ? [] : folders;
}

/** Why a change to these files is refused, or null when it is allowed. */
export function refusedChange(files: string[], config: Scope): string | null {
  const isProtected = touchedProtectedPaths(files, config.project.protected_paths);
  if (isProtected.length > 0) return describeProtectedChange(isProtected);
  const folders = workFolders(config.work);
  if (folders.length === 0) return null;
  const inside = new Set(touchedProtectedPaths(files, folders));
  const outside = files.filter((file) => !inside.has(file));
  return outside.length > 0 ? `Changed file(s) outside the folders wet may work in (${folders.join(", ")}): ${outside.join(", ")}` : null;
}

/** Whether a task that is waiting is among the things wet was asked to do. The choice may be newer than the task. */
export function isWanted(task: Pick<Task, "category" | "lens" | "target_files">, config: Scope): boolean {
  const { work } = config;
  if (work.autonomy === "report") return false;
  if (refusedChange(task.target_files, config)) return false;
  if (coversEverything(work.focus)) return true;
  // What a pass over the chosen areas found counts, whatever category it was given
  const from = task.lens ? areasOfLens(task.lens) : [];
  if (from.length > 0 && from.every((area) => work.focus.includes(area))) return true;
  return CATEGORY_AREAS[task.category].some((area) => work.focus.includes(area));
}

/** The waiting tasks wet may run now. One that builds on a task it may not run has to wait with it. */
export function runnableTasks(tasks: Task[], config: Scope): Task[] {
  const waiting = tasks.filter((t) => t.status === "pending" || t.status === "in_progress");
  const left = new Set(waiting.filter((t) => !isWanted(t, config)).map((t) => t.id));
  for (let before = -1; before !== left.size; ) {
    before = left.size;
    for (const t of waiting) if (t.depends_on.some((id) => left.has(id))) left.add(t.id);
  }
  return waiting.filter((t) => !left.has(t.id));
}

/** The tasks that can run without touching these files: those on one of them wait, and so do the ones that build on them. */
export function awayFrom(tasks: Task[], files: readonly string[]): Task[] {
  if (files.length === 0) return tasks;
  const normalize = (file: string): string => file.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const busy = new Set(files.map(normalize));
  const waiting = new Set(tasks.filter((t) => t.target_files.some((file) => busy.has(normalize(file)))).map((t) => t.id));
  for (let before = -1; before !== waiting.size; ) {
    before = waiting.size;
    for (const t of tasks) if (t.depends_on.some((id) => waiting.has(id))) waiting.add(t.id);
  }
  return tasks.filter((t) => !waiting.has(t.id));
}

const quote = (text: string): string =>
  text
    .split(/\r?\n/)
    .map((line) => `  > ${line}`)
    .join("\n");

/** The choices of the developer as the audit prompt states them. Empty when nothing was chosen. */
export function describeWorkForAudit(work: WorkConfig): string {
  const lines: string[] = [];
  if (!coversEverything(work.focus)) {
    const labels = WORK_AREAS.filter((area) => work.focus.includes(area)).map((area) => AREAS[area].label);
    lines.push(
      `- Work only on: **${labels.join(", ")}**. Leave out findings of any other kind, however good. The one exception is a ` +
        "defect that loses data or opens a security hole: report it as a suggestion."
    );
  }
  const folders = workFolders(work);
  if (folders.length > 0) {
    lines.push(
      `- Only these files and folders may be changed: ${describeProtectedPaths(folders)}. Read the rest as much as you need, but ` +
        "every file a task touches, its tests included, must be in there. A problem whose fix is elsewhere is a suggestion."
    );
  }
  if (work.instructions) {
    lines.push(`- In their own words (they set the direction; the rules below still hold):\n${quote(work.instructions)}`);
  }
  return lines.length > 0 ? `## What the developer asked for\n${lines.join("\n")}\n` : "";
}

/** The same choices for the sessions that change the code. */
export function describeWorkForChanges(config: Scope): string {
  const lines: string[] = [];
  const folders = workFolders(config.work);
  if (folders.length > 0) {
    lines.push(
      `- Change files only inside: ${describeProtectedPaths(folders)}. A change anywhere else is rejected with the whole task. When the ` +
        "tests of this code live elsewhere, add none and say so in the digest."
    );
  }
  if (config.work.instructions) {
    lines.push(`- Follow these notes of the developer where they concern this task:\n${quote(config.work.instructions)}`);
  }
  return lines.length > 0 ? `## What the developer asked for\n${lines.join("\n")}\n` : "";
}

/** Which rules of the audit prompt say what may become a task. */
export function taskRulesTemplate(autonomy: Autonomy): string {
  return `prompts/phase1-tasks-${autonomy}.md`;
}

export function describeFocus(focus: readonly WorkArea[]): string {
  if (coversEverything(focus)) return "Everything";
  return WORK_AREAS.filter((area) => focus.includes(area))
    .map((area) => AREAS[area].label)
    .join(", ");
}

/** The choice in one line: "Security, Bugs · only reports, changes nothing · only in backend". */
export function describeWork(work: WorkConfig): string {
  const folders = workFolders(work);
  return [
    describeFocus(work.focus),
    AUTONOMY[work.autonomy].short,
    ...(folders.length > 0 ? [`only in ${folders.join(", ")}`] : []),
    ...(work.instructions ? ["with your notes"] : [])
  ].join(" · ");
}
