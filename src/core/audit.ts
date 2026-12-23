import { parseLenientJson } from "../utils/lenient-json.js";
import {
  TASK_CATEGORIES,
  TaskSchema,
  SuggestionSchema,
  isSafeRepoRelativePath,
  type Task,
  type Suggestion,
  type TaskCategory
} from "../config/schema.js";
import { extractBalancedJson } from "../adapters/agent-adapter.js";
import type { KnownFindings } from "./memory.js";
import { normalizeTitle } from "./similarity.js";

/**
 * Phase 1 looks at the project through one "lens" per pass, so that a whole quota cycle covers
 * every point of view (correctness, reliability, product/UX...) instead of repeating one audit.
 */
export interface AuditLens {
  id: string;
  name: string;
  focus: string;
}

export const AUDIT_LENSES: AuditLens[] = [
  {
    id: "correctness",
    name: "Correctness & Security",
    focus: [
      "Hidden bugs, wrong results, unhandled edge cases and off-by-one errors.",
      "Race conditions, resource/memory leaks, missing cleanup, unsafe concurrency.",
      "Error handling: swallowed errors, missing validation of external input, crashes on bad data.",
      "Security: injection, path traversal, unsafe deserialization, auth flaws, leaked secrets."
    ].join("\n")
  },
  {
    id: "reliability",
    name: "Tests & Maintainability",
    focus: [
      "Critical business logic without unit/integration tests; regressions that no test would catch.",
      "Weak or misleading tests (assert nothing, depend on timing, over-mocked).",
      "Strict typing and lint violations, unsafe casts, dead code, duplicated logic.",
      "High-leverage tech debt that makes the next change risky; confusing or missing documentation of non-obvious behaviour."
    ].join("\n")
  },
  {
    id: "product",
    name: "Product Logic, UX & Performance",
    focus: [
      "Logic and flow from the user's point of view: inconsistent behaviour, confusing states, features that do not do what their name promises.",
      "User interface and experience: unclear messages, missing feedback/empty/error states, accessibility problems, awkward CLI/API ergonomics.",
      "Performance: needless work, N+1 patterns, blocking calls, unbounded growth.",
      "Developer experience, architecture and missing capabilities that would make the project clearly better."
    ].join("\n")
  }
];

/** Lens used by a given 1-based audit pass. Later rounds revisit the same lenses more deeply. */
export function lensForPass(pass: number): AuditLens & { round: number } {
  const index = Math.max(0, pass - 1);
  const lens = AUDIT_LENSES[index % AUDIT_LENSES.length]!;
  return { ...lens, round: Math.floor(index / AUDIT_LENSES.length) + 1 };
}

const CATEGORY_ALIASES: Record<string, TaskCategory> = {
  bugs: "bug",
  bugfix: "bug",
  correctness: "bug",
  race: "race_condition",
  concurrency: "race_condition",
  leak: "memory_leak",
  resource_leak: "memory_leak",
  vulnerability: "security",
  validation: "error_handling",
  errors: "error_handling",
  robustness: "error_handling",
  perf: "performance",
  optimization: "performance",
  test: "test_coverage",
  tests: "test_coverage",
  testing: "test_coverage",
  coverage: "test_coverage",
  refactor: "tech_debt",
  refactoring: "tech_debt",
  maintainability: "tech_debt",
  cleanup: "tech_debt",
  typing: "typing_lint",
  types: "typing_lint",
  lint: "typing_lint",
  ui: "ui_ux",
  ux: "ui_ux",
  usability: "ui_ux",
  a11y: "accessibility",
  documentation: "docs",
  doc: "docs",
  developer_experience: "dx",
  tooling: "dx",
  business_logic: "logic"
};

function normalizeCategory(raw: unknown): TaskCategory {
  const key = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if ((TASK_CATEGORIES as readonly string[]).includes(key)) return key as TaskCategory;
  return CATEGORY_ALIASES[key] ?? "tech_debt";
}

function normalizeEnum<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  const key = String(raw ?? "").trim().toLowerCase();
  return (allowed as readonly string[]).includes(key) ? (key as T) : fallback;
}

function asStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v) => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
  if (typeof raw === "string" && raw.trim().length > 0) return [raw.trim()];
  return [];
}

function normalizePaths(raw: unknown): string[] {
  const seen = new Set<string>();
  for (const p of asStringArray(raw)) {
    const clean = p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^`|`$/g, "");
    if (clean && isSafeRepoRelativePath(clean)) seen.add(clean);
  }
  return [...seen];
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Finds the JSON payload of an audit answer: tagged block, fenced block or the outermost object. */
export function extractAuditJson(output: string): unknown | null {
  const candidates: string[] = [];
  const tagged = output.match(/<WET_BACKLOG_JSON>([\s\S]*?)<\/WET_BACKLOG_JSON>/i);
  if (tagged?.[1]) candidates.push(tagged[1]);
  // Wrong or missing closing tag: the object after the opening tag is still the payload
  const opening = /<WET_BACKLOG_JSON>/i.exec(output);
  const afterOpening = opening ? extractBalancedJson(output, opening.index + opening[0].length) : null;
  if (afterOpening) candidates.push(afterOpening);
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fence: RegExpExecArray | null;
  while ((fence = fenceRe.exec(output)) !== null) {
    if (fence[1] && fence[1].includes("tasks")) candidates.push(fence[1]);
  }
  const tasksIdx = output.indexOf('"tasks"');
  if (tasksIdx !== -1) {
    const start = output.lastIndexOf("{", tasksIdx);
    const end = output.lastIndexOf("}");
    if (start !== -1 && end > start) candidates.push(output.slice(start, end + 1));
    // Text with braces of its own after the payload (a plan, an explanation)
    const balanced = start !== -1 ? extractBalancedJson(output, start) : null;
    if (balanced) candidates.push(balanced);
  }

  for (const candidate of candidates) {
    const text = candidate.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    try {
      const parsed = parseLenientJson(text);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Try the next candidate
    }
  }
  return null;
}

export interface ParsedAudit {
  tasks: Task[];
  suggestions: Suggestion[];
  /** Findings that repeat a known suggestion in other words (`id` is the known one) */
  repeated: Array<{ id: string; title: string; proposal: string }>;
  /** Known suggestions the agent says are solved in the code it read */
  resolved: string[];
  /** Human readable notes about items that were dropped or converted */
  notes: string[];
}

export interface ParseAuditOptions {
  /** Highest numeric task / suggestion id already used */
  lastTaskNumber?: number;
  lastSuggestionNumber?: number;
  maxTasks?: number;
  pass?: number;
  lens?: string;
  /** What earlier passes and cycles found: repetitions are dropped */
  known?: Pick<KnownFindings, "match">;
}

const pad = (n: number): string => String(n).padStart(3, "0");

/**
 * Lenient parser for the audit answer. A model that gets one field slightly wrong must not waste
 * a whole (expensive) audit: every item is normalized on its own and only truly unusable ones are
 * dropped. Ids are always re-assigned by wet so they stay unique across passes.
 */
export function parseAuditOutput(output: string, options: ParseAuditOptions = {}): ParsedAudit | null {
  const payload = extractAuditJson(output) as any;
  if (!payload) return null;
  const rawTasks: any[] = Array.isArray(payload) ? payload : Array.isArray(payload.tasks) ? payload.tasks : [];
  const rawSuggestions: any[] = Array.isArray(payload.suggestions) ? payload.suggestions : [];
  if (!Array.isArray(payload) && !Array.isArray(payload.tasks) && !Array.isArray(payload.suggestions)) {
    return null;
  }

  const notes: string[] = [];
  // Titles of this same answer
  const seen = new Set<string>();
  const repeated: ParsedAudit["repeated"] = [];
  let taskNumber = options.lastTaskNumber ?? 0;
  let suggestionNumber = options.lastSuggestionNumber ?? 0;
  const idMap = new Map<string, string>();
  const tasks: Task[] = [];
  const suggestions: Suggestion[] = [];

  const pushSuggestion = (raw: any, origin: string) => {
    const title = clip(String(raw?.title ?? "").trim(), 200);
    if (title.length < 3 || seen.has(normalizeTitle(title))) return;
    const candidate = {
      id: `S-${pad(suggestionNumber + 1)}`,
      title,
      area: String(raw?.area ?? raw?.category ?? "other").trim().toLowerCase().replace(/[\s-]+/g, "_") || "other",
      // A task turned into a suggestion brings its severity: "critical" is a high impact, not an unknown word
      impact: normalizeEnum(/^\s*critical\s*$/i.test(String(raw?.impact ?? raw?.severity)) ? "high" : (raw?.impact ?? raw?.severity), ["high", "medium", "low"] as const, "medium"),
      effort: normalizeEnum(raw?.effort ?? raw?.estimated_complexity, ["small", "medium", "large"] as const, "medium"),
      files: normalizePaths(raw?.files ?? raw?.target_files),
      rationale: clip(String(raw?.rationale ?? raw?.description ?? "").trim(), 3000),
      proposal: clip(String(raw?.proposal ?? asStringArray(raw?.acceptance_criteria).join("; ")).trim(), 3000),
      ...(options.pass ? { pass: options.pass } : {}),
      ...(options.lens ? { lens: options.lens } : {})
    };
    const valid = SuggestionSchema.safeParse(candidate);
    if (!valid.success) {
      notes.push(`Dropped ${origin} "${title}": ${valid.error.issues[0]?.message ?? "invalid"}`);
      return;
    }
    seen.add(normalizeTitle(title));
    const { rationale, proposal, files } = valid.data;
    const same = options.known?.match("suggestion", { title, text: `${rationale} ${proposal}`, files });
    if (same) {
      notes.push(`Skipped suggestion "${title}": it repeats ${same.id} "${same.title}" (${same.state})`);
      if (same.state === "open") repeated.push({ id: same.id, title, proposal });
      return;
    }
    suggestionNumber++;
    suggestions.push(valid.data);
  };

  for (const raw of rawTasks) {
    if (!raw || typeof raw !== "object") continue;
    const title = clip(String(raw.title ?? "").trim(), 200);
    if (title.length < 3) {
      notes.push("Dropped a task without a title");
      continue;
    }
    if (seen.has(normalizeTitle(title))) {
      notes.push(`Skipped duplicate task "${title}"`);
      continue;
    }
    const targetFiles = normalizePaths(raw.target_files ?? raw.files);
    const complexity = String(raw.estimated_complexity ?? "small").trim().toLowerCase();

    // Work that cannot be scoped to concrete files, or that is too large to be atomic, is not safe
    // to run unattended: keep the idea as a suggestion for the developer.
    if (targetFiles.length === 0 || complexity === "large") {
      pushSuggestion(raw, "unscoped task");
      notes.push(`Converted task "${title}" into a suggestion (${targetFiles.length === 0 ? "no target files" : "too large"})`);
      continue;
    }
    const description = clip(String(raw.description ?? "").trim() || title, 4000);
    const same = options.known?.match("task", { title, text: description, files: targetFiles });
    if (same) {
      seen.add(normalizeTitle(title));
      notes.push(`Skipped task "${title}": it repeats ${same.id} "${same.title}" (${same.state})`);
      // Tasks of this answer that depend on it wait for the one already queued
      if (same.state === "queued" && typeof raw.id === "string") idMap.set(raw.id.trim(), same.id);
      continue;
    }
    if (options.maxTasks !== undefined && tasks.length >= options.maxTasks) {
      notes.push(`Dropped task "${title}": over the limit of ${options.maxTasks} tasks`);
      continue;
    }
    const criteria = asStringArray(raw.acceptance_criteria)
      .slice(0, 12)
      .map((c) => clip(c, 600));
    const newId = `T-${pad(taskNumber + 1)}`;
    const candidate = {
      id: newId,
      title,
      category: normalizeCategory(raw.category),
      severity: normalizeEnum(raw.severity, ["critical", "high", "medium", "low"] as const, "medium"),
      target_files: targetFiles.slice(0, 12),
      depends_on: asStringArray(raw.depends_on),
      description,
      acceptance_criteria: criteria.length > 0 ? criteria : [`"${title}" is implemented and every quality gate passes`],
      estimated_complexity: complexity === "medium" ? "medium" : "small",
      ...(options.pass ? { pass: options.pass } : {}),
      ...(options.lens ? { lens: options.lens } : {})
    };
    const valid = TaskSchema.safeParse(candidate);
    if (!valid.success) {
      notes.push(`Dropped task "${title}": ${valid.error.issues[0]?.message ?? "invalid"}`);
      continue;
    }
    taskNumber++;
    seen.add(normalizeTitle(title));
    if (typeof raw.id === "string") idMap.set(raw.id.trim(), newId);
    tasks.push(valid.data);
  }

  // Dependencies refer to the ids the model invented: translate them, drop the unknown ones
  for (const task of tasks) {
    task.depends_on = [
      ...new Set(task.depends_on.map((dep) => idMap.get(dep.trim())).filter((dep): dep is string => !!dep && dep !== task.id))
    ];
  }
  for (const dropped of breakDependencyCycles(tasks)) {
    notes.push(`Dropped circular dependency ${dropped}`);
  }

  for (const raw of rawSuggestions) {
    if (raw && typeof raw === "object") pushSuggestion(raw, "suggestion");
  }

  const resolved = Array.isArray(payload) ? [] : asStringArray(payload.resolved).filter((id) => /^S-\d{3,}$/.test(id));
  return { tasks, suggestions, repeated, resolved: [...new Set(resolved)], notes };
}

/**
 * Removes the dependency that closes a cycle (A needs B, B needs A): such tasks could never be
 * scheduled. Returns the removed edges as "T-002 -> T-001".
 */
export function breakDependencyCycles(tasks: Task[]): string[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map<string, "visiting" | "done">();
  const dropped: string[] = [];

  const visit = (task: Task): void => {
    state.set(task.id, "visiting");
    const kept: string[] = [];
    for (const depId of task.depends_on) {
      const dep = byId.get(depId);
      if (dep) {
        const depState = state.get(depId);
        if (depState === "visiting") {
          dropped.push(`${task.id} -> ${depId}`);
          continue;
        }
        if (depState === undefined) visit(dep);
      }
      kept.push(depId);
    }
    task.depends_on = kept;
    state.set(task.id, "done");
  };

  for (const task of tasks) {
    if (!state.has(task.id)) visit(task);
  }
  return dropped;
}

export function highestItemNumber(ids: string[]): number {
  let max = 0;
  for (const id of ids) {
    const m = id.match(/-(\d+)$/);
    if (m?.[1]) max = Math.max(max, parseInt(m[1], 10));
  }
  return max;
}
