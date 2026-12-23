import * as p from "@clack/prompts";
import pc from "picocolors";
import fs from "node:fs";
import path from "node:path";
import { execaSync } from "execa";
import { loadConfig, loadLocalConfig, saveLocalConfig } from "../config/loader.js";
import {
  WORK_AREAS,
  WorkConfigSchema,
  isSafeRepoRelativePath,
  type Autonomy,
  type WetConfig,
  type WorkArea,
  type WorkConfig
} from "../config/schema.js";
import { AREAS, AUTONOMY, coversEverything, describeFocus, describeWork, workFolders } from "../core/work-scope.js";
import { GitManager } from "../git/git-manager.js";

/** Ready-made choices: one question more (what it may do) and the work can start. */
const PRESETS: Array<{ id: string; label: string; hint: string; focus: WorkArea[] }> = [
  { id: "bugs", label: "Hunt bugs", hint: AREAS.bugs.hint, focus: ["bugs"] },
  { id: "security", label: "Security", hint: AREAS.security.hint, focus: ["security"] },
  { id: "design", label: "Design and UX", hint: AREAS.design.hint, focus: ["design"] },
  { id: "performance", label: "Performance", hint: AREAS.performance.hint, focus: ["performance"] },
  { id: "quality", label: "Tests and code quality", hint: "missing tests, types, dead code, duplication", focus: ["tests", "quality"] }
];

interface Draft {
  work: WorkConfig;
  /** Protected here, on top of what wet.config.yaml protects */
  protectedPaths: string[];
  baseBranch: string;
}

/** "backend/, src/app.js" → the paths, or an error for the prompt */
export function parsePathList(text: string, repoRoot: string): { paths: string[]; error?: string } {
  const paths = text
    .split(",")
    .map((item) => item.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+(?=.)/, "").replace(/(?<=.)\/+$/, ""))
    .filter(Boolean);
  for (const item of paths) {
    if (!isSafeRepoRelativePath(item)) return { paths, error: `${item}: use a path relative to the repository` };
    if (!fs.existsSync(path.join(repoRoot, item))) return { paths, error: `${item}: there is no such file or folder here` };
  }
  return { paths: [...new Set(paths)] };
}

function gitLines(repoRoot: string, args: string[]): string[] {
  try {
    return execaSync("git", args, { cwd: repoRoot, timeout: 5000 }).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function branchesToStartFrom(repoRoot: string, auditPrefix: string): { current: string | null; all: string[] } {
  const own = (branch: string): boolean => branch.startsWith(`${auditPrefix}-`) || branch.startsWith("wet-task-");
  const all = gitLines(repoRoot, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"]).filter((b) => !own(b));
  const current = gitLines(repoRoot, ["branch", "--show-current"])[0] ?? null;
  // Reviewing the work of wet is not a reason to start the next audit from there
  return { current: current && !own(current) ? current : null, all };
}

async function askAutonomy(current: Autonomy, focus: WorkArea[]): Promise<Autonomy | null> {
  // A pass on design that may not change what users see would only ever fill the report
  const visible = focus.every((area) => area === "design" || area === "ideas");
  const suggested: Autonomy = visible && current === "safe" ? "bold" : current;
  const order: Autonomy[] = ["safe", "bold", "report"];
  const answer = await p.select({
    message: "What may it do with what it finds?",
    options: order.map((id) => ({
      value: id,
      label: AUTONOMY[id].label,
      hint: id === (visible ? "bold" : "safe") ? `recommended${visible ? " for design" : ""}` : AUTONOMY[id].hint
    })),
    initialValue: suggested
  });
  return p.isCancel(answer) ? null : answer;
}

async function askPaths(message: string, current: string[], repoRoot: string): Promise<string[] | null> {
  const answer = await p.text({
    message,
    initialValue: current.join(", "),
    validate: (value) => parsePathList(value ?? "", repoRoot).error
  });
  return p.isCancel(answer) ? null : parsePathList(answer ?? "", repoRoot).paths;
}

/** The full tour: areas, autonomy, then only the extras that are ticked. Null when it was cancelled. */
async function askEverything(draft: Draft, repoRoot: string, config: WetConfig, resolvedBase: string): Promise<Draft | null> {
  const focus = await p.multiselect({
    message: "Which areas should it work on?",
    options: WORK_AREAS.map((area) => ({ value: area, label: AREAS[area].label, hint: AREAS[area].hint })),
    initialValues: coversEverything(draft.work.focus) ? [] : [...draft.work.focus],
    required: true
  });
  if (p.isCancel(focus)) return null;
  const autonomy = await askAutonomy(draft.work.autonomy, focus);
  if (autonomy === null) return null;
  const next: Draft = { ...draft, work: { ...draft.work, focus: WORK_AREAS.filter((area) => focus.includes(area)), autonomy } };

  const short = (list: string[], none: string): string => (list.length === 0 ? none : `now: ${list.join(", ").slice(0, 40)}`);
  const extras = await p.multiselect({
    message: "Anything else to set?",
    options: [
      { value: "folders", label: "Work only in some folders", hint: short(workFolders(next.work), "now: everywhere") },
      { value: "protected", label: "Files it must never touch", hint: short(next.protectedPaths, "now: none chosen here") },
      { value: "notes", label: "Notes for it, in your own words", hint: next.work.instructions ? "now: some" : "now: none" },
      { value: "branch", label: "The branch it starts from", hint: `now: ${resolvedBase}` }
    ],
    required: false
  });
  if (p.isCancel(extras)) return null;

  if (extras.includes("folders")) {
    const paths = await askPaths("Folders or files it may change, separated by commas (empty: everywhere).\nInclude the folder of the tests if you want tests.", next.work.paths, repoRoot);
    if (paths === null) return null;
    next.work.paths = paths;
  }
  if (extras.includes("protected")) {
    const paths = await askPaths("Files or folders it must never touch, separated by commas (empty: none)", next.protectedPaths, repoRoot);
    if (paths === null) return null;
    next.protectedPaths = paths;
  }
  if (extras.includes("notes")) {
    const notes = await p.text({
      message: "What should it know or prefer? (for example: keep every text in Italian)",
      initialValue: next.work.instructions,
      validate: (value) => ((value ?? "").length > 4000 ? "At most 4000 characters" : undefined)
    });
    if (p.isCancel(notes)) return null;
    next.work.instructions = (notes ?? "").trim();
  }
  if (extras.includes("branch")) {
    const { all } = branchesToStartFrom(repoRoot, config.project.audit_branch_prefix);
    const branch = await p.select({
      message: "Which branch should it start from?",
      options: [
        { value: "auto", label: "auto", hint: "the default branch of the repository" },
        ...all.slice(0, 15).map((name) => ({ value: name, label: name }))
      ],
      initialValue: all.includes(next.baseBranch) ? next.baseBranch : "auto"
    });
    if (p.isCancel(branch)) return null;
    next.baseBranch = branch;
  }
  return next;
}

function summary(draft: Draft, config: WetConfig, base: string, alwaysProtected: string[]): string {
  const folders = workFolders(draft.work);
  const protectedPaths = [...new Set([...alwaysProtected, ...draft.protectedPaths])];
  const row = (name: string, value: string): string => `${pc.bold(name.padEnd(14))}${value}`;
  const list = (items: string[]): string => (items.length > 4 ? `${items.slice(0, 4).join(", ")} and ${items.length - 4} more` : items.join(", "));
  return [
    row("Works on", describeFocus(draft.work.focus)),
    row("What it does", AUTONOMY[draft.work.autonomy].short),
    row("Where", folders.length > 0 ? `only in ${list(folders)}` : "the whole repository"),
    ...(protectedPaths.length > 0 ? [row("Never touches", list(protectedPaths))] : []),
    ...(draft.work.instructions ? [row("Your notes", draft.work.instructions.replace(/\s+/g, " ").slice(0, 200))] : []),
    row("Starts from", `${base}, on a new ${config.project.audit_branch_prefix}-<date> branch`)
  ].join("\n");
}

/**
 * Asks what wet should work on in a repository and saves the answer in `.wet/config.yaml`, so that
 * neither the project's own file nor `git status` changes. One Enter accepts the suggestion.
 * Returns the configuration that results, or null when it was cancelled (nothing is saved).
 */
export async function chooseWork(repoRoot: string): Promise<WetConfig | null> {
  const config = loadConfig(repoRoot);
  const local = loadLocalConfig(repoRoot);
  const own: string[] = local.project?.protected_paths ?? [];
  const alwaysProtected = config.project.protected_paths.filter((item) => !own.includes(item));
  const resolveBase = (branch: string): Promise<string> => new GitManager({ repoRoot, baseBranch: branch }).resolveBaseRef();
  const chosenBefore = local.work !== undefined || describeWork(config.work) !== describeWork(WorkConfigSchema.parse({}));

  let draft: Draft = { work: structuredClone(config.work), protectedPaths: [...own], baseBranch: config.project.base_branch };
  for (;;) {
    const choice = await p.select({
      message: `What should wet work on in ${path.basename(repoRoot)}?`,
      options: [
        ...(chosenBefore ? [{ value: "keep", label: "Keep the current choice", hint: describeWork(config.work).slice(0, 50) }] : []),
        { value: "everything", label: "Everything, safely", hint: `${chosenBefore ? "" : "recommended: "}risky ideas are only suggested` },
        ...PRESETS.map(({ id, label, hint }) => ({ value: id, label, hint })),
        { value: "custom", label: "Let me choose", hint: "areas, folders, forbidden files, notes, branch" }
      ],
      initialValue: chosenBefore ? "keep" : "everything"
    });
    if (p.isCancel(choice)) return null;

    const preset = PRESETS.find((item) => item.id === choice);
    if (choice === "everything") {
      draft.work = { ...draft.work, focus: [...WORK_AREAS], autonomy: "safe" };
    } else if (preset) {
      const autonomy = await askAutonomy("safe", preset.focus);
      if (autonomy === null) return null;
      draft.work = { ...draft.work, focus: [...preset.focus], autonomy };
    } else if (choice === "custom") {
      const answers = await askEverything(draft, repoRoot, config, await resolveBase(draft.baseBranch));
      if (answers === null) return null;
      draft = answers;
    }

    let base = await resolveBase(draft.baseBranch);
    // "auto" is the default branch: somebody working on another one would get fixes for code they left behind
    const { current } = branchesToStartFrom(repoRoot, config.project.audit_branch_prefix);
    if (draft.baseBranch === "auto" && current && current !== base) {
      const branch = await p.select({
        message: `You are on "${current}", the default branch is "${base}". Which one should wet improve?`,
        options: [
          { value: current, label: current, hint: "where you are working" },
          { value: base, label: base, hint: "the default branch" }
        ],
        initialValue: current
      });
      if (p.isCancel(branch)) return null;
      draft.baseBranch = branch;
      base = await resolveBase(branch);
    }

    p.note(summary(draft, config, base, alwaysProtected), "What wet will do here");
    if (choice === "custom") {
      const accept = await p.confirm({ message: "Is this right?", initialValue: true });
      if (p.isCancel(accept)) return null;
      if (!accept) continue;
    }

    const project = {
      ...(draft.baseBranch !== config.project.base_branch ? { base_branch: draft.baseBranch } : {}),
      ...(draft.protectedPaths.length > 0 || own.length > 0 ? { protected_paths: draft.protectedPaths } : {})
    };
    const change = {
      // Kept as it was: a choice written in wet.config.yaml goes on following that file
      ...(choice === "keep" ? {} : { work: { ...draft.work, focus: coversEverything(draft.work.focus) ? "everything" : draft.work.focus } }),
      ...(Object.keys(project).length > 0 ? { project } : {})
    };
    if (Object.keys(change).length > 0) saveLocalConfig(repoRoot, change);
    return loadConfig(repoRoot);
  }
}
