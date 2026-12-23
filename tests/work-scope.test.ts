import { describe, expect, it } from "vitest";
import { ConfigSchema, WORK_AREAS, WorkConfigSchema, type WetConfig } from "../src/config/schema.js";
import { auditsRanDry, finishedBacklogReason } from "../src/core/cycle.js";
import {
  countPasses,
  depthNote,
  describeWork,
  describeWorkForAudit,
  describeWorkForChanges,
  isWanted,
  lensHistory,
  lensName,
  lensesFor,
  nextLens,
  refusedChange,
  runnableTasks,
  workFolders
} from "../src/core/work-scope.js";
import { makeBacklog, makeTask } from "./helpers.js";

const work = (fields: Record<string, unknown> = {}) => WorkConfigSchema.parse(fields);
const config = (fields: Record<string, unknown> = {}, project: Record<string, unknown> = {}): WetConfig => ConfigSchema.parse({ work: fields, project });

describe("what to work on", () => {
  it("means everything, safely, when nothing was chosen", () => {
    expect(work()).toEqual({ focus: [...WORK_AREAS], autonomy: "safe", paths: [], instructions: "" });
    expect(describeWork(work())).toBe("Everything · fixes what is surely right, suggests the rest");
    // Nothing to add to the prompts either
    expect(describeWorkForAudit(work())).toBe("");
    expect(describeWorkForChanges(config())).toBe("");
  });

  it("accepts the ways a person writes the areas and refuses what does not exist", () => {
    expect(work({ focus: "security" }).focus).toEqual(["security"]);
    expect(work({ focus: "Bugs, tests, bugs" }).focus).toEqual(["bugs", "tests"]);
    expect(work({ focus: "everything" }).focus).toEqual([...WORK_AREAS]);
    for (const bad of [{ focus: [] }, { focus: "colours" }, { autonomy: "yolo" }, { paths: ["../other"] }, { paths: ["/etc"] }]) {
      expect(WorkConfigSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("describes a choice in one line", () => {
    const chosen = work({ focus: ["design", "security"], autonomy: "report", paths: ["./backend/"], instructions: "Italian only" });
    expect(describeWork(chosen)).toBe("Security, Design & UX · only reports, changes nothing · only in backend · with your notes");
    expect(workFolders(work({ paths: ["src", "."] }))).toEqual([]);
  });
});

describe("audit lenses", () => {
  const ids = (focus: unknown) => lensesFor(work({ focus }).focus).map((l) => l.id);

  it("groups the areas when there are many and gives each its own pass when there are few", () => {
    expect(ids("everything")).toEqual(["correctness", "reliability", "product"]);
    expect(ids("security")).toEqual(["security"]);
    expect(ids("design, bugs, tests")).toEqual(["bugs", "tests", "design"]);
    expect(ids("bugs, security, tests, quality, design")).toEqual(["correctness", "tests+quality", "design"]);
    expect(lensName("correctness")).toBe("Correctness & Security");
    expect(lensName("tests+quality")).toBe("Tests + Code quality");
    expect(lensName("security")).toBe("Security");
    expect(lensName("from-the-future")).toBe("from-the-future");
    // Every area is looked at, whatever the grouping, and alone it goes deeper
    const all = lensesFor(WORK_AREAS).map((l) => l.focus).join("\n");
    for (const area of WORK_AREAS) {
      const alone = lensesFor([area])[0]!.focus.split("\n");
      expect(all).toContain(alone[0]);
      expect(alone.length).toBeGreaterThan(1);
    }
    expect(all).toMatch(/User interface/);
    expect(all).toMatch(/Logic and flow/);
  });

  it("gives every lens its turn before one comes back", () => {
    const backlog = makeBacklog([], { audit_passes: 0 });
    const order: Array<[string, number]> = [];
    for (let i = 0; i < 5; i++) {
      const lens = nextLens(work(), backlog);
      order.push([lens.id, lens.round]);
      backlog.audit_lenses.push(lens.id);
      backlog.audit_passes++;
    }
    expect(order).toEqual([["correctness", 1], ["reliability", 1], ["product", 1], ["correctness", 2], ["reliability", 2]]);
    // A new choice in the middle of the cycle has its turn at once
    expect(nextLens(work({ focus: "security" }), backlog)).toMatchObject({ id: "security", round: 1 });
    expect(countPasses(work({ focus: "security" }), backlog)).toBe(0);
    expect(countPasses(work(), backlog)).toBe(5);
  });

  it("reads the passes of a backlog that did not name them", () => {
    const old = makeBacklog([], { audit_passes: 4, audit_lenses: [] });
    expect(lensHistory(old)).toEqual(["correctness", "reliability", "product", "correctness"]);
    expect(nextLens(work(), old)).toMatchObject({ id: "reliability", round: 2 });
    expect(lensHistory({ audit_passes: 3, audit_lenses: ["security"] })).toEqual(["correctness", "reliability", "security"]);
  });

  it("starts a repeated pass from somewhere else", () => {
    expect(depthNote(1)).toBe("");
    const notes = [2, 3, 4, 5, 6].map(depthNote);
    expect(new Set(notes).size).toBe(5);
    expect(notes[0]).toContain("already used 1 time(s)");
  });
});

describe("limits", () => {
  it("refuses changes to protected files and outside the chosen folders", () => {
    const limited = config({ paths: ["backend/"] }, { protected_paths: ["backend/policy.js"] });
    expect(refusedChange(["backend/a.js"], limited)).toBeNull();
    expect(refusedChange(["backend/a.js", "backend/policy.js"], limited)).toBe("Changed protected path(s), which only a human may edit: backend/policy.js");
    expect(refusedChange(["backend/a.js", "backend2/b.js"], limited)).toBe("Changed file(s) outside the folders wet may work in (backend): backend2/b.js");
    expect(refusedChange(["anything.js"], config())).toBeNull();
  });

  it("tells the agents what was asked", () => {
    const chosen = config({ focus: "security, bugs", paths: ["backend"], instructions: "No new libraries\nItalian texts" });
    const audit = describeWorkForAudit(chosen.work);
    expect(audit).toContain("Work only on: **Bugs, Security**");
    expect(audit).toContain("`backend`");
    expect(audit).toContain("  > No new libraries\n  > Italian texts");
    const changes = describeWorkForChanges(chosen);
    expect(changes).toContain("Change files only inside: `backend`");
    expect(changes).toContain("  > No new libraries");
  });
});

describe("the tasks that may run", () => {
  it("leaves the ones found before another choice in the queue", () => {
    const bug = makeTask("T-001", ["src/a.js"], [], { lens: "correctness" });
    const style = makeTask("T-002", ["src/b.js"], [], { category: "ui_ux", lens: "product" });
    expect([bug, style].map((t) => isWanted(t, config()))).toEqual([true, true]);
    expect([bug, style].map((t) => isWanted(t, config({ focus: "bugs" })))).toEqual([true, false]);
    expect([bug, style].map((t) => isWanted(t, config({ focus: "design, ideas" })))).toEqual([false, true]);
    expect(isWanted(bug, config({ autonomy: "report" }))).toBe(false);
    expect(isWanted(bug, config({ paths: ["lib"] }))).toBe(false);
    expect(isWanted(bug, config({}, { protected_paths: ["src"] }))).toBe(false);
    // What a pass over a chosen area found counts, whatever name the model gave to it
    expect(isWanted(makeTask("T-003", ["src/c.js"], [], { category: "tech_debt", lens: "security" }), config({ focus: "security" }))).toBe(true);
  });

  it("makes a task wait together with the one it builds on", () => {
    const tasks = [
      makeTask("T-001", ["a.js"], [], { category: "docs" }),
      makeTask("T-002", ["b.js"], ["T-001"]),
      makeTask("T-003", ["c.js"], ["T-002"]),
      makeTask("T-004", ["d.js"]),
      makeTask("T-005", ["e.js"], ["T-006"]),
      makeTask("T-006", ["f.js"], [], { category: "docs", status: "completed" })
    ];
    expect(runnableTasks(tasks, config({ focus: "bugs" })).map((t) => t.id)).toEqual(["T-004", "T-005"]);
  });

  it("knows when the work that was asked for is finished", () => {
    const limits = { maxAuditPasses: 6 };
    const done = makeBacklog([makeTask("T-001", ["a.js"], [], { category: "docs" })], { audit_passes: 6 });
    expect(finishedBacklogReason(done, config(), limits)).toBeNull();
    expect(finishedBacklogReason({ ...done, tasks: [] }, config(), limits)).toBe("all its audit passes are done");
    // The passes of another choice do not count for this one
    expect(finishedBacklogReason(done, config({ focus: "security" }), limits)).toBeNull();
    const dry = makeBacklog([], { audit_passes: 3, empty_audit_streak: 3 });
    expect(auditsRanDry(dry, work())).toBe(true);
    expect(auditsRanDry(dry, work({ focus: "security" }))).toBe(false);
    expect(auditsRanDry({ ...dry, audit_lenses: ["security"], audit_passes: 4 }, work({ focus: "security" }))).toBe(true);
  });
});
