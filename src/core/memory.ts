import fs from "node:fs";
import path from "node:path";
import {
  MemorySchema,
  type Backlog,
  type Memory,
  type RememberedSuggestion,
  type RememberedTask,
  type Suggestion,
  type Task
} from "../config/schema.js";
import { loadBacklog } from "../config/loader.js";
import { writeFileAtomic } from "../utils/fs.js";
import { logger } from "../utils/logger.js";
import { wasNeverTried } from "./dag-scheduler.js";
import { FindingIndex, normalizeTitle, type Finding } from "./similarity.js";

/**
 * From this score on two suggestions are the same one. Measured on the 41 suggestions of a real
 * four-pass cycle: the seven rephrased pairs scored 0.37 or more, distinct problems 0.30 or less.
 */
export const SAME_SUGGESTION_SCORE = 0.34;

/**
 * Tasks need a much closer wording: two of them often say the same thing about different functions
 * (0.52 in the same cycle), and dropping a real fix costs more than a session that finds it done.
 */
export const SAME_TASK_SCORE = 0.6;

/** A failed attempt, a false positive or a solved suggestion may be looked at again after this time. */
const FORGET_AFTER_DAYS = 90;

/** A problem that two cycles failed to fix is not tried a third time. */
const MAX_FAILED_CYCLES = 2;

/** Rewordings kept next to a suggestion: a problem raised every week must not grow forever. */
const MAX_REWORDINGS = 5;

/** Room for what is already known in an audit prompt (~12k tokens, ~300 findings). */
export const KNOWN_ITEMS_MAX_BYTES = 48_000;

const pad = (n: number): string => String(n).padStart(3, "0");
const numberOf = (id: string): number => parseInt(id.match(/-(\d+)$/)?.[1] ?? "0", 10);

const suggestionFinding = (s: Suggestion): Finding => ({ title: s.title, text: `${s.rationale} ${s.proposal}`, files: s.files });

export function memoryPath(wetDir: string): string {
  return path.join(wetDir, "memory.json");
}

function readMemoryFile(wetDir: string): Memory {
  const file = memoryPath(wetDir);
  if (!fs.existsSync(file)) return MemorySchema.parse({});
  try {
    return MemorySchema.parse(JSON.parse(fs.readFileSync(file, "utf-8")));
  } catch (err) {
    // The archived backlogs still hold the findings: only decisions made by hand are in this file alone
    const aside = path.join(wetDir, `memory-invalid-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    try {
      fs.renameSync(file, aside);
    } catch {
      // Read-only directory: go on without it
    }
    logger.warn({ err, aside }, "The memory of earlier cycles is unreadable: set aside and rebuilt from the archived backlogs");
    return MemorySchema.parse({});
  }
}

/** Backlogs of finished cycles, the oldest first (their names carry the date). */
function listArchives(wetDir: string): string[] {
  try {
    return fs
      .readdirSync(wetDir)
      .filter((f) => f.startsWith("tasks-completed-") && f.endsWith(".json"))
      .sort();
  } catch {
    return [];
  }
}

/** Takes over what a backlog knows. Doing it twice changes nothing. */
export function absorbBacklog(memory: Memory, backlog: Backlog, now = new Date()): void {
  const cycle = backlog.generated_at;
  const stamp = now.toISOString();

  for (const suggestion of backlog.suggestions) {
    memory.last_suggestion_number = Math.max(memory.last_suggestion_number, numberOf(suggestion.id));
    const title = normalizeTitle(suggestion.title);
    const known = memory.suggestions.some(
      (s) => (s.cycle === cycle && normalizeTitle(s.title) === title) || s.also_reported.some((r) => normalizeTitle(r.title) === title)
    );
    if (known) continue;

    // One answer lists distinct problems: only compare with what other passes and cycles said
    const others = memory.suggestions.filter((s) => s.status !== "done" && (s.cycle !== cycle || s.pass !== suggestion.pass));
    const same = new FindingIndex(others.map((s) => ({ ...suggestionFinding(s), id: s.id }))).matches(suggestionFinding(suggestion))[0];
    if (same && same.score >= SAME_SUGGESTION_SCORE) {
      noteRepeated(memory, same.item.id, suggestion);
      continue;
    }

    // Before ids counted across cycles every cycle had its own S-001
    const taken = memory.suggestions.some((s) => s.id === suggestion.id);
    const id = taken ? `S-${pad(++memory.last_suggestion_number)}` : suggestion.id;
    memory.suggestions.push({ ...suggestion, id, status: "open", cycle, updated_at: stamp, also_reported: [], related_tasks: [] });
  }

  const earlier = memory.tasks.filter((t) => t.cycle === cycle);
  memory.tasks = memory.tasks.filter((t) => t.cycle !== cycle);
  for (const task of backlog.tasks) {
    memory.last_task_number = Math.max(memory.last_task_number, numberOf(task.id));
    if ((task.status !== "failed" && task.status !== "skipped") || wasNeverTried(task)) continue;
    const before = earlier.find((t) => t.id === task.id && t.status === task.status);
    memory.tasks.push({
      id: task.id,
      title: task.title,
      description: task.description,
      files: task.target_files,
      status: task.status,
      reason: task.failure_reason ?? "",
      cycle,
      updated_at: before?.updated_at ?? stamp
    });
  }

  linkCompletedTasks(memory, backlog);
}

/** A later pass often turns part of a suggestion into a task: say so, or the developer redoes that work. */
function linkCompletedTasks(memory: Memory, backlog: Backlog): void {
  const open = memory.suggestions.filter((s) => s.status === "open");
  if (open.length === 0) return;
  const index = new FindingIndex(open.map((s) => ({ ...suggestionFinding(s), suggestion: s })));
  for (const task of backlog.tasks) {
    if (task.status !== "completed") continue;
    for (const { item, score } of index.matches({ title: task.title, text: task.description, files: task.target_files })) {
      if (score < SAME_SUGGESTION_SCORE) break;
      const { suggestion } = item;
      // What was suggested after the fix is what the fix left out
      const cameFirst = suggestion.cycle < backlog.generated_at || (suggestion.cycle === backlog.generated_at && (suggestion.pass ?? 0) < (task.pass ?? 0));
      if (cameFirst && !suggestion.related_tasks.includes(task.id)) suggestion.related_tasks.push(task.id);
    }
  }
}

/** Keeps what a repeated finding adds next to the original one, instead of listing it again. */
export function noteRepeated(memory: Memory, id: string, repeated: { title: string; proposal?: string }): void {
  const original = memory.suggestions.find((s) => s.id === id);
  if (!original || original.also_reported.length >= MAX_REWORDINGS) return;
  const title = normalizeTitle(repeated.title);
  if (normalizeTitle(original.title) === title || original.also_reported.some((r) => normalizeTitle(r.title) === title)) return;
  original.also_reported.push({ title: repeated.title, proposal: repeated.proposal ?? "" });
}

/** Records a decision. Returns the ids that do not exist. */
export function setSuggestionStatus(memory: Memory, ids: string[], status: RememberedSuggestion["status"], now = new Date()): string[] {
  const missing: string[] = [];
  for (const id of ids) {
    const suggestion = memory.suggestions.find((s) => s.id.toLowerCase() === id.trim().toLowerCase());
    if (!suggestion) {
      missing.push(id);
    } else if (suggestion.status !== status) {
      suggestion.status = status;
      suggestion.updated_at = now.toISOString();
    }
  }
  return missing;
}

function forgetOld(memory: Memory, now: Date): void {
  const oldest = new Date(now.getTime() - FORGET_AFTER_DAYS * 86_400_000).toISOString();
  memory.tasks = memory.tasks.filter((t) => t.updated_at >= oldest);
  memory.suggestions = memory.suggestions.filter((s) => s.status !== "done" || s.updated_at >= oldest);
}

/**
 * What is known about the repository: the saved memory, plus every backlog that is not in it yet (the
 * current one and the archived ones, those of versions without a memory included). Writes nothing.
 */
export function loadMemory(wetDir: string, now = new Date()): Memory {
  const memory = readMemoryFile(wetDir);
  const archives = listArchives(wetDir);
  for (const name of archives) {
    if (memory.archives.includes(name)) continue;
    const backlog = loadBacklog(path.join(wetDir, name));
    // Dated when it was made: an old archive must not look like news
    if (backlog) absorbBacklog(memory, backlog, new Date(backlog.generated_at));
  }
  memory.archives = archives;
  const current = loadBacklog(path.join(wetDir, "tasks.json"));
  if (current) absorbBacklog(memory, current, now);
  forgetOld(memory, now);
  return memory;
}

/** Reads, changes and saves in one step, so a decision made by hand during a wave is not lost. */
export function updateMemory<T>(wetDir: string, change: (memory: Memory) => T): T {
  const memory = loadMemory(wetDir);
  const result = change(memory);
  writeFileAtomic(memoryPath(wetDir), JSON.stringify(memory, null, 2));
  return result;
}

/**
 * Tasks the last cycle found but had no quota left to run. The audit that found them is paid for:
 * the new cycle starts from them (each session first checks that its finding still holds).
 */
export function tasksLeftBehind(wetDir: string): Task[] {
  const last = listArchives(wetDir).at(-1);
  const backlog = last ? loadBacklog(path.join(wetDir, last)) : null;
  const left = (backlog?.tasks ?? []).filter((t) => t.status === "pending" || t.status === "in_progress");
  const ids = new Set(left.map((t) => t.id));
  return left.map(({ pass: _pass, lens: _lens, ...task }) => ({
    ...task,
    status: "pending",
    depends_on: task.depends_on.filter((id) => ids.has(id))
  }));
}

type KnownState = "open" | "rejected" | "queued" | "completed" | "failed" | "failed_before" | "skipped";

interface KnownItem extends Finding {
  id: string;
  state: KnownState;
  /** Why it failed or was skipped, or what else was done about it */
  note: string;
}

export interface KnownMatch {
  id: string;
  title: string;
  state: KnownState;
}

/** Everything a new audit must not report again: told to the agent first, enforced on its answer after. */
export class KnownFindings {
  private readonly items: KnownItem[];
  private readonly index: FindingIndex<KnownItem>;

  constructor(memory: Memory, backlog: Backlog | null) {
    const cycle = backlog?.generated_at;
    const fromTask = (t: Task, state: KnownState): KnownItem => ({
      id: t.id,
      title: t.title,
      text: t.description,
      files: t.target_files,
      state,
      note: t.failure_reason ?? ""
    });
    const fromMemory = (t: RememberedTask): KnownItem => ({
      id: t.id,
      title: t.title,
      text: t.description,
      files: t.files,
      state: t.status === "failed" ? "failed_before" : "skipped",
      note: t.reason
    });
    const newestFirst = [...memory.suggestions].reverse();
    this.items = [
      ...newestFirst
        .filter((s) => s.status !== "done")
        .map((s): KnownItem => ({
          ...suggestionFinding(s),
          id: s.id,
          state: s.status === "rejected" ? "rejected" : "open",
          note: s.related_tasks.length > 0 ? `${s.related_tasks.join(", ")} already worked on it` : ""
        })),
      ...memory.tasks.filter((t) => t.cycle !== cycle).map(fromMemory),
      ...(backlog?.tasks ?? []).map((t) =>
        fromTask(t, t.status === "in_progress" || t.status === "pending" ? "queued" : t.status)
      )
    ];
    this.index = new FindingIndex(this.items);
  }

  /** The known item a new finding repeats, or null when it is news. */
  public match(kind: "task" | "suggestion", finding: Finding): KnownMatch | null {
    let failedBefore = 0;
    for (const { item, score } of this.index.matches(finding)) {
      if (!this.isRepeat(kind, item.state, score)) continue;
      if (item.state === "failed_before" && ++failedBefore < MAX_FAILED_CYCLES) continue;
      return { id: item.id, title: item.title, state: item.state };
    }
    return null;
  }

  private isRepeat(kind: "task" | "suggestion", state: KnownState, score: number): boolean {
    switch (state) {
      case "rejected":
        return score >= SAME_SUGGESTION_SCORE;
      case "open":
        // A pass that sees how to do it safely may turn a suggestion into a task
        return kind === "suggestion" && score >= SAME_SUGGESTION_SCORE;
      case "queued":
      case "skipped":
        return score >= SAME_TASK_SCORE;
      case "failed":
      case "failed_before":
        // What the agent could not do may well become a suggestion for the developer
        return kind === "task" && score >= SAME_TASK_SCORE;
      case "completed":
        // The audited code has the fix already: something similar is another place, or what is left
        return score === 1;
    }
  }

  /**
   * The list for the audit prompt. When it does not fit it first gives up files and notes, then the
   * findings that matter least; `match` still knows every one of them.
   */
  public describe(maxBytes = KNOWN_ITEMS_MAX_BYTES): string {
    if (this.items.length === 0) return "(none: this is the first audit of this project)";
    const sections: Array<{ heading: string; states: KnownState[] }> = [
      { heading: "Rejected by the developer: never propose them again, in any form", states: ["rejected"] },
      { heading: "Suggestions already waiting for the developer", states: ["open"] },
      { heading: "Checked and found not to be a problem, or impossible to do", states: ["skipped"] },
      { heading: "Tried without success: report it again only with a different way to solve it", states: ["failed", "failed_before"] },
      { heading: "Tasks already queued", states: ["queued"] },
      { heading: "Already fixed in the code you are reading", states: ["completed"] }
    ];
    const render = (line: (item: KnownItem) => string, limit: number): { text: string; omitted: number } => {
      const lines: string[] = [];
      let used = 0;
      let omitted = 0;
      for (const { heading, states } of sections) {
        const items = this.items.filter((i) => states.includes(i.state));
        let headed = false;
        for (const item of items) {
          const text = headed ? line(item) : `${heading}:\n${line(item)}`;
          const size = Buffer.byteLength(text, "utf-8") + 1;
          if (used + size > limit) {
            omitted++;
            continue;
          }
          lines.push(text);
          used += size;
          headed = true;
        }
      }
      return { text: lines.join("\n"), omitted };
    };
    const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

    const full = render((i) => {
      const files = i.files.length > 0 ? ` (${i.files.slice(0, 3).join(", ")})` : "";
      const note = i.note ? ` [${clip(i.note.replace(/\s+/g, " "), 160)}]` : "";
      return `- ${i.id} ${i.title}${files}${note}`;
    }, maxBytes);
    if (full.omitted === 0) return full.text;
    const short = render((i) => `- ${i.id} ${clip(i.title, 110)}`, maxBytes);
    return short.omitted === 0 ? short.text : `${short.text}\n(${short.omitted} more not listed here)`;
  }
}
