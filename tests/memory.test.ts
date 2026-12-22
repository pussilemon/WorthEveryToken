import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemorySchema, type Backlog, type Memory, type Suggestion } from "../src/config/schema.js";
import { archiveBacklog, saveBacklog } from "../src/config/loader.js";
import { KnownFindings, loadMemory, memoryPath, noteRepeated, setSuggestionStatus, tasksLeftBehind, updateMemory } from "../src/core/memory.js";
import { FindingIndex, normalizeTitle } from "../src/core/similarity.js";
import { logger } from "../src/utils/logger.js";
import { makeBacklog, makeTask } from "./helpers.js";

/** Real findings of a four-pass audit, where the same problems came back in other words. */
const DAILY: Array<Pick<Suggestion, "title" | "files" | "rationale" | "proposal">> = [
  {
    title: "Pass daily: true when launching today's puzzle from the Profile Challenge tab",
    files: ["frontend/app/profile.js"],
    rationale:
      "In profile.js (challengePanel), the 'Play today's puzzle' button calls openPregame(data.puzzle.id, data.puzzle.default_pieces || 48). Because openPregame() treats a numeric second argument as { pieces: options } with daily: false, launching today's puzzle from the Profile page opens it as Free Play, so completing it never counts for the Daily Challenge leaderboard.",
    proposal: "Change the call to openPregame(data.puzzle.id, { pieces: data.puzzle.default_pieces || 48, daily: true }), matching home.js."
  },
  {
    title: "Fix 'Play today’s puzzle' on Profile Challenge tab and variant switching in Pregame so Daily Challenges count properly",
    files: ["frontend/app/profile.js", "frontend/app/pregame.js"],
    rationale:
      "In profile.js, clicking 'Play today’s puzzle' on the Challenge tab calls openPregame(data.puzzle.id, data.puzzle.default_pieces || 48) with a numeric argument. A numeric argument sets daily = false, so play.html opens without daily=1 and the player gets no daily leaderboard entry. Also, clicking another variant in the strip keeps daily=1 attached to the sibling variant.",
    proposal: "Pass { pieces: data.puzzle.default_pieces || 48, daily: true } from profile.js, and apply daily only while the current variant is today's puzzle."
  }
];
const OTHER = [
  {
    title: "Add pagination ('Load more'), sort controls, and URL query sync to the Gallery wall",
    files: ["frontend/app/home.js"],
    rationale: "The gallery only shows the first page of puzzles.",
    proposal: "Add a Load more button."
  },
  {
    title: "Expose avatar selection and follow/player-search controls in the new frontend",
    files: ["frontend/app/profile.js", "frontend/app/settings.js"],
    rationale: "The API has endpoints for avatars and followers that no page of the new frontend uses.",
    proposal: "Add an avatar picker to the profile page."
  }
];

const suggestion = (id: string, base: Partial<Suggestion> & { title: string }, pass = 1): Suggestion => ({
  id,
  area: "logic",
  impact: "high",
  effort: "small",
  files: [],
  rationale: "",
  proposal: "",
  pass,
  ...base
});

let dir: string;
const wetDir = () => path.join(dir, ".wet");
const save = (backlog: Backlog) => saveBacklog(path.join(wetDir(), "tasks.json"), backlog);
const at = (day: number) => new Date(Date.now() - (30 - day) * 86_400_000).toISOString();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-memory-"));
  fs.mkdirSync(wetDir());
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("similarity of findings", () => {
  it("recognises a problem told in other words, and only that one", () => {
    const index = new FindingIndex([...OTHER, DAILY[0]!].map((s) => ({ ...s, text: `${s.rationale} ${s.proposal}` })));
    const [best, next] = index.matches({ ...DAILY[1]!, text: `${DAILY[1]!.rationale} ${DAILY[1]!.proposal}` });
    expect(best!.item.title).toBe(DAILY[0]!.title);
    expect(best!.score).toBeGreaterThan(0.34);
    expect(next?.score ?? 0).toBeLessThan(0.2);
  });

  it("does not confuse the same words about different files", () => {
    const index = new FindingIndex([{ title: "Validate input of the parser", files: ["a.ts"] }]);
    expect(index.matches({ title: "Validate the input of a parser module", files: ["b.ts"] })).toEqual([]);
    expect(index.matches({ title: "Validate the input of a parser module", files: ["a.ts"] })[0]!.score).toBeGreaterThan(0.6);
    // The same title is the same finding, whatever the punctuation and the files
    expect(index.matches({ title: "validate input, of the PARSER", files: [] })[0]!.score).toBe(1);
    expect(normalizeTitle("***")).toBe("***");
    expect(new FindingIndex([{ title: "***", files: [] }]).matches({ title: "???", files: [] })).toEqual([]);
  });
});

describe("memory across passes and cycles", () => {
  it("merges the rephrased suggestions of an archive written before the memory existed", () => {
    save(
      makeBacklog([makeTask("T-009", ["a.js"], [], { status: "completed" })], {
        generated_at: at(1),
        suggestions: [suggestion("S-001", DAILY[0]!), suggestion("S-002", OTHER[0]!), suggestion("S-003", DAILY[1]!, 3)]
      })
    );
    const name = path.basename(archiveBacklog(dir)!);

    const memory = loadMemory(wetDir());
    expect(fs.existsSync(memoryPath(wetDir()))).toBe(false);
    expect(memory).toMatchObject({ last_task_number: 9, last_suggestion_number: 3, archives: [name], tasks: [] });
    expect(memory.suggestions.map((s) => [s.id, s.status, s.also_reported.map((r) => r.title)])).toEqual([
      ["S-001", "open", [DAILY[1]!.title]],
      ["S-002", "open", []]
    ]);

    // Once saved the archive is not read again, and nothing doubles
    updateMemory(wetDir(), () => {});
    expect(loadMemory(wetDir())).toEqual(memory);
  });

  it("keeps the suggestions of one answer apart, however similar", () => {
    save(makeBacklog([], { suggestions: [suggestion("S-001", DAILY[0]!), suggestion("S-002", DAILY[1]!)] }));
    expect(loadMemory(wetDir()).suggestions.map((s) => s.id)).toEqual(["S-001", "S-002"]);
  });

  it("gives a new id to a suggestion of an old cycle that had the same one", () => {
    save(makeBacklog([], { generated_at: at(1), suggestions: [suggestion("S-001", DAILY[0]!)] }));
    fs.renameSync(path.join(wetDir(), "tasks.json"), path.join(wetDir(), "tasks-completed-1.json"));
    save(makeBacklog([], { generated_at: at(8), suggestions: [suggestion("S-001", OTHER[0]!)] }));
    updateMemory(wetDir(), () => {});
    const again = updateMemory(wetDir(), (m) => m.suggestions.map((s) => [s.id, s.title]));
    expect(again).toEqual([
      ["S-001", DAILY[0]!.title],
      ["S-002", OTHER[0]!.title]
    ]);
  });

  it("remembers what failed and what was a false positive, not what the code already shows", () => {
    const tasks = [
      makeTask("T-001", ["a.js"], [], { status: "completed" }),
      makeTask("T-002", ["b.js"], [], { status: "failed", failure_reason: "gate failed" }),
      makeTask("T-003", ["c.js"], [], { status: "skipped", failure_reason: "False positive" }),
      makeTask("T-004", ["d.js"], ["T-002"], { status: "skipped", failure_reason: "Dependency T-002 failed" }),
      makeTask("T-005", ["e.js"])
    ];
    const backlog = makeBacklog(tasks);
    save(backlog);
    expect(updateMemory(wetDir(), (m) => m.tasks.map((t) => [t.id, t.status, t.reason]))).toEqual([
      ["T-002", "failed", "gate failed"],
      ["T-003", "skipped", "False positive"]
    ]);
    // Retried by hand and fixed: no longer a failure
    backlog.tasks[1]!.status = "completed";
    save(backlog);
    expect(loadMemory(wetDir()).tasks.map((t) => t.id)).toEqual(["T-003"]);
  });

  it("says which completed task worked on an earlier suggestion", () => {
    const task = (id: string, pass: number) =>
      makeTask(id, DAILY[1]!.files, [], { title: DAILY[1]!.title, description: DAILY[1]!.rationale, status: "completed", pass });
    save(makeBacklog([task("T-001", 1), task("T-002", 2)], { suggestions: [suggestion("S-001", DAILY[0]!), suggestion("S-002", OTHER[0]!)] }));
    const memory = loadMemory(wetDir());
    expect(memory.suggestions.map((s) => s.related_tasks)).toEqual([["T-002"], []]);
    expect(new KnownFindings(memory, null).describe()).toContain("[T-002 already worked on it]");
  });

  it("keeps decisions, and forgets failures and solved suggestions after a while", () => {
    save(
      makeBacklog([makeTask("T-001", ["b.js"], [], { status: "failed" })], {
        suggestions: [suggestion("S-001", DAILY[0]!), suggestion("S-002", OTHER[0]!), suggestion("S-003", OTHER[1]!)]
      })
    );
    const missing = updateMemory(wetDir(), (m) => [
      ...setSuggestionStatus(m, ["s-001"], "rejected"),
      ...setSuggestionStatus(m, ["S-002", "S-099"], "done")
    ]);
    expect(missing).toEqual(["S-099"]);
    archiveBacklog(dir);
    const statuses = (m: Memory) => m.suggestions.map((s) => `${s.id} ${s.status}`);
    expect(statuses(loadMemory(wetDir()))).toEqual(["S-001 rejected", "S-002 done", "S-003 open"]);
    updateMemory(wetDir(), () => {});
    const later = loadMemory(wetDir(), new Date(Date.now() + 120 * 86_400_000));
    expect(statuses(later)).toEqual(["S-001 rejected", "S-003 open"]);
    expect(later.tasks).toEqual([]);
    // Ids are never used twice, even when the finding is gone
    expect(later.last_suggestion_number).toBe(3);
  });

  it("sets an unreadable memory aside and rebuilds it from the backlogs", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    save(makeBacklog([], { suggestions: [suggestion("S-001", DAILY[0]!)] }));
    fs.writeFileSync(memoryPath(wetDir()), "{ truncated");
    expect(loadMemory(wetDir()).suggestions).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(fs.readdirSync(wetDir()).some((f) => f.startsWith("memory-invalid-"))).toBe(true);
    expect(loadMemory(path.join(dir, "missing")).suggestions).toEqual([]);
  });

  it("adds to a suggestion only what is new", () => {
    save(makeBacklog([], { suggestions: [suggestion("S-001", DAILY[0]!)] }));
    const memory = loadMemory(wetDir());
    noteRepeated(memory, "S-001", { title: DAILY[0]!.title.toUpperCase() });
    noteRepeated(memory, "S-001", { title: "Another wording", proposal: "More" });
    noteRepeated(memory, "S-001", { title: "another wording!" });
    noteRepeated(memory, "S-404", { title: "Nobody" });
    expect(memory.suggestions[0]!.also_reported).toEqual([{ title: "Another wording", proposal: "More" }]);
    for (let i = 0; i < 20; i++) noteRepeated(memory, "S-001", { title: `Wording number ${i}` });
    expect(memory.suggestions[0]!.also_reported).toHaveLength(5);
  });

  it("hands over the tasks the last cycle did not get to", () => {
    expect(tasksLeftBehind(wetDir())).toEqual([]);
    save(
      makeBacklog([
        makeTask("T-001", ["a.js"], [], { status: "completed" }),
        makeTask("T-002", ["b.js"], ["T-001"], { pass: 2, lens: "reliability" }),
        makeTask("T-003", ["c.js"], ["T-002"], { status: "in_progress" }),
        makeTask("T-004", ["d.js"], [], { status: "failed" })
      ])
    );
    archiveBacklog(dir);
    const left = tasksLeftBehind(wetDir());
    expect(left.map((t) => [t.id, t.status, t.depends_on])).toEqual([
      ["T-002", "pending", []],
      ["T-003", "pending", ["T-002"]]
    ]);
    expect(left[0]).not.toHaveProperty("pass");
  });
});

describe("known findings", () => {
  const TITLE = "Validate options.id against path traversal in processImage";
  const finding = { title: "Validate the options.id against path traversal inside processImage", files: ["img.js"] };
  const memoryWith = (part: Partial<Memory>): Memory => ({ ...MemorySchema.parse({}), ...part });
  const failedIn = (cycle: string, status: "failed" | "skipped" = "failed") => ({
    id: "T-001",
    title: TITLE,
    description: "",
    files: ["img.js"],
    status,
    reason: "It cannot be done",
    cycle,
    updated_at: at(1)
  });
  const now = (status: "pending" | "completed" | "failed" | "skipped") =>
    new KnownFindings(memoryWith({}), makeBacklog([makeTask("T-005", ["img.js"], [], { title: TITLE, description: "", status })]));

  it("does not queue twice what is queued, skipped or failed in this cycle", () => {
    expect(now("pending").match("task", finding)).toEqual({ id: "T-005", title: TITLE, state: "queued" });
    expect(now("skipped").match("suggestion", finding)?.state).toBe("skipped");
    expect(now("failed").match("task", finding)?.state).toBe("failed");
    expect(now("failed").match("suggestion", finding)).toBeNull();
    expect(now("pending").match("task", { title: "Something else entirely", files: ["img.js"] })).toBeNull();
  });

  it("lets through what resembles a finished fix: the audited code has that fix already", () => {
    expect(now("completed").match("task", finding)).toBeNull();
    expect(now("completed").match("task", { title: TITLE, files: ["img.js"] })?.state).toBe("completed");
  });

  it("gives a task that failed in one cycle a second chance, not a third", () => {
    expect(new KnownFindings(memoryWith({ tasks: [failedIn("a")] }), null).match("task", finding)).toBeNull();
    expect(new KnownFindings(memoryWith({ tasks: [failedIn("a"), failedIn("b")] }), null).match("task", finding)?.state).toBe("failed_before");
    expect(new KnownFindings(memoryWith({ tasks: [failedIn("a", "skipped")] }), null).match("task", finding)?.state).toBe("skipped");
  });

  it("lets a task carry out an open suggestion, never a rejected one", () => {
    save(makeBacklog([], { suggestions: [suggestion("S-001", DAILY[0]!)] }));
    const memory = loadMemory(wetDir());
    const again = { title: DAILY[1]!.title, text: `${DAILY[1]!.rationale} ${DAILY[1]!.proposal}`, files: DAILY[1]!.files };
    const match = (kind: "task" | "suggestion") => new KnownFindings(memory, null).match(kind, again)?.state ?? null;
    expect([match("task"), match("suggestion")]).toEqual([null, "open"]);
    setSuggestionStatus(memory, ["S-001"], "rejected");
    expect([match("task"), match("suggestion")]).toEqual(["rejected", "rejected"]);
    // Solved, then found again: it came back
    setSuggestionStatus(memory, ["S-001"], "done");
    expect([match("task"), match("suggestion")]).toEqual([null, null]);
  });

  it("tells the agent everything, by kind, and says so when the list does not fit", () => {
    expect(new KnownFindings(memoryWith({}), null).describe()).toContain("first audit of this project");
    save(
      makeBacklog(
        [
          makeTask("T-001", ["src/a.ts"], [], { title: "Fix crash", status: "completed" }),
          makeTask("T-002", ["src/b.ts"], [], { title: "Fix leak", status: "failed", failure_reason: "Gate\nfailed" })
        ],
        { suggestions: [suggestion("S-001", { title: "Redesign menu" }), suggestion("S-002", { title: "Rewrite in Rust" })] }
      )
    );
    const memory = loadMemory(wetDir());
    setSuggestionStatus(memory, ["S-002"], "rejected");
    const backlog = JSON.parse(fs.readFileSync(path.join(wetDir(), "tasks.json"), "utf-8")) as Backlog;
    expect(new KnownFindings(memory, backlog).describe().split("\n")).toEqual([
      "Rejected by the developer: never propose them again, in any form:",
      "- S-002 Rewrite in Rust",
      "Suggestions already waiting for the developer:",
      "- S-001 Redesign menu",
      "Tried without success: report it again only with a different way to solve it:",
      "- T-002 Fix leak (src/b.ts) [Gate failed]",
      "Already fixed in the code you are reading:",
      "- T-001 Fix crash (src/a.ts)"
    ]);

    const many = new KnownFindings(
      memoryWith({}),
      makeBacklog(Array.from({ length: 400 }, (_, i) => makeTask(`T-${100 + i}`, [`src/${"deep/".repeat(20)}file-${i}.ts`])))
    );
    const all = many.describe();
    expect(all.match(/^- T-/gm)).toHaveLength(400);
    const tight = many.describe(5_000);
    expect(Buffer.byteLength(tight)).toBeLessThan(5_100);
    expect(tight).toMatch(/\(\d+ more not listed here\)$/);
  });
});
