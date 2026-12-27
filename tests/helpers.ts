import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execa } from "execa";
import pty from "node-pty";
import yaml from "yaml";
import {
  GlobalConfigSchema,
  type Backlog,
  type QuotaBucket,
  type Task,
  type WetGlobalConfig
} from "../src/config/schema.js";
import type { AgentAdapter, AgentExecutionOptions, ExecutionResult, UsageSnapshot } from "../src/adapters/agent-adapter.js";
import { buildSnapshot } from "../src/adapters/usage-parsers.js";

export const FAKE_PROVIDER = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-provider.mjs");

export function makeTask(id: string, targetFiles: string[], dependsOn: string[] = [], overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id} implementation`,
    category: "bug",
    severity: "high",
    target_files: targetFiles,
    depends_on: dependsOn,
    description: `Detailed description for executing task ${id} cleanly`,
    acceptance_criteria: ["Passes all quality checks"],
    estimated_complexity: "small",
    status: "pending",
    retries: 0,
    commit_sha: null,
    failure_reason: null,
    digest: null,
    ...overrides
  };
}

export function makeBacklog(tasks: Task[], overrides: Partial<Backlog> = {}): Backlog {
  return {
    generated_at: new Date().toISOString(),
    base_branch: "main",
    audit_branch: "ai-weekend-audit-test",
    tasks,
    suggestions: [],
    audit_passes: 1,
    audit_lenses: [],
    empty_audit_streak: 0,
    gates_baseline: [],
    audit_cost_usd: 0,
    base_syncs: [],
    base_conflict: null,
    last_wave: null,
    ...overrides
  };
}

export function bucket(overrides: Partial<QuotaBucket> & Pick<QuotaBucket, "id">): QuotaBucket {
  const durationHours = overrides.durationHours ?? (overrides.role === "sub_window" ? 5 : 168);
  const role = overrides.role ?? (durationHours < 24 ? "sub_window" : "primary");
  return {
    role,
    scope: overrides.model ? "model" : "account",
    model: null,
    windowType: role === "sub_window" ? "rolling" : "fixed",
    durationHours,
    usedPct: 0,
    resetAt: null,
    confidence: "high",
    ...overrides
  };
}

/** A weekly cap plus a 5-hour rolling window, the shape of most subscriptions. */
export function twoTierBuckets(params: {
  now: Date;
  weeklyUsedPct: number;
  weeklyResetInHours: number;
  subUsedPct: number;
  subResetInHours?: number | null;
}): QuotaBucket[] {
  const at = (hours: number) => new Date(params.now.getTime() + hours * 3600_000).toISOString();
  return [
    bucket({
      id: "rolling_5h",
      role: "sub_window",
      durationHours: 5,
      usedPct: params.subUsedPct,
      resetAt: params.subResetInHours === null ? null : at(params.subResetInHours ?? 3)
    }),
    bucket({ id: "weekly_all", role: "primary", durationHours: 168, usedPct: params.weeklyUsedPct, resetAt: at(params.weeklyResetInHours) })
  ];
}

/** agy: one weekly and one 5-hour quota per model group. Null: never used, so it has no reset yet. */
export function agyBuckets(used: { gemini: number | null; claude: number | null }, now = new Date(), weeklyResetInHours = 20): QuotaBucket[] {
  const at = (hours: number) => new Date(now.getTime() + hours * 3600_000).toISOString();
  return (["gemini", "claude"] as const).flatMap((model) => {
    const pct = used[model];
    const group = model === "gemini" ? "Gemini Models" : "Claude and GPT models";
    const id = model === "gemini" ? "gemini" : "3p";
    return [
      bucket({ id: `${id}-weekly`, model, group, usedPct: pct ?? 0, resetAt: pct === null ? null : at(weeklyResetInHours) }),
      bucket({ id: `${id}-5h`, model, group, role: "sub_window", durationHours: 5, usedPct: 0, resetAt: null })
    ];
  });
}

export function usageOf(buckets: QuotaBucket[], provider: UsageSnapshot["provider"] = "custom", extra: Partial<UsageSnapshot> = {}): UsageSnapshot {
  return { ...buildSnapshot(provider, buckets.length > 0 ? "cli_probe" : "fallback_manual", buckets), ...extra };
}

export interface AdapterCalls {
  audit: Array<{ prompt: string; workdir: string; options?: AgentExecutionOptions }>;
  task: Array<{ prompt: string; workdir: string; options?: AgentExecutionOptions }>;
  repair: Array<{ prompt: string; workdir: string; options?: AgentExecutionOptions }>;
  probes: number;
}

type Handler = (prompt: string, workdir: string, options?: AgentExecutionOptions) => Promise<ExecutionResult>;

const ok = async (): Promise<ExecutionResult> => ({ exitCode: 0, status: "DONE", digest: null, output: "", metrics: { durationMs: 10 } });

export function makeAdapter(
  handlers: {
    runAudit?: Handler;
    runTask?: Handler;
    runRepair?: Handler;
    probeUsage?: () => Promise<UsageSnapshot>;
  } = {}
): AgentAdapter & { calls: AdapterCalls } {
  const calls: AdapterCalls = { audit: [], task: [], repair: [], probes: 0 };
  return {
    calls,
    provider: "custom",
    checkInstalled: async () => ({ available: true, version: "1.0.0" }),
    getTopModelProfile: () => ({ model: "test-top", extraFlags: [] }),
    probeUsage: async () => {
      calls.probes++;
      return handlers.probeUsage ? handlers.probeUsage() : usageOf([]);
    },
    runAudit: async (prompt, workdir, options) => {
      calls.audit.push({ prompt, workdir, options });
      return (handlers.runAudit ?? (async () => auditResult({ tasks: [], suggestions: [] })))(prompt, workdir, options);
    },
    runTask: async (prompt, workdir, options) => {
      calls.task.push({ prompt, workdir, options });
      return (handlers.runTask ?? ok)(prompt, workdir, options);
    },
    runRepair: async (prompt, workdir, options) => {
      calls.repair.push({ prompt, workdir, options });
      return (handlers.runRepair ?? ok)(prompt, workdir, options);
    }
  };
}

/** The text an agent prints at the end of a Phase 1 audit. */
export interface AuditPayload {
  tasks?: unknown[];
  suggestions?: unknown[];
  resolved?: unknown[];
}

export function auditAnswer(payload: AuditPayload): string {
  return [
    "Here is what I found.",
    "<WET_BACKLOG_JSON>",
    JSON.stringify({ ...payload, tasks: payload.tasks ?? [], suggestions: payload.suggestions ?? [] }, null, 2),
    "</WET_BACKLOG_JSON>",
    "<WET_FIX_PLAN_MD>",
    "Summary of the plan",
    "</WET_FIX_PLAN_MD>",
    '<WET_EXIT_SIGNAL status="DONE"/>'
  ].join("\n");
}

export function auditResult(payload: AuditPayload): ExecutionResult {
  return { exitCode: 0, status: "DONE", digest: null, output: auditAnswer(payload), metrics: { durationMs: 10 } };
}

/** A raw audit task as a model would write it. */
export function rawTask(title: string, files: string[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "T-001",
    title,
    category: "bug",
    severity: "high",
    target_files: files,
    depends_on: [],
    description: `Fix: ${title}`,
    acceptance_criteria: ["Tests pass"],
    estimated_complexity: "small",
    ...extra
  };
}

/**
 * A small Node project in a fresh Git repository: `src/math.js`, a test script that exercises it
 * and a `test` quality gate.
 */
export async function initRepo(prefix = "wet-repo-", options: { gate?: boolean } = {}): Promise<string> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  await execa("git", ["init", "-b", "main"], { cwd: dir });
  await execa("git", ["config", "user.name", "Test User"], { cwd: dir });
  await execa("git", ["config", "user.email", "test@user.com"], { cwd: dir });
  await execa("git", ["config", "commit.gpgsign", "false"], { cwd: dir });

  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "math.js"), "exports.add = (a, b) => a + b;\n");
  fs.writeFileSync(path.join(dir, "src", "app.js"), "exports.version = 1;\n");
  fs.writeFileSync(path.join(dir, "src", "util.js"), "exports.noop = () => {};\n");
  fs.writeFileSync(
    path.join(dir, "test.js"),
    'const { add } = require("./src/math.js");\nif (add(2, 3) !== 5) { console.error("add is broken"); process.exit(1); }\n'
  );
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "sample-app", version: "1.0.0", scripts: options.gate === false ? {} : { test: "node test.js" } }, null, 2)
  );
  await execa("git", ["add", "."], { cwd: dir });
  await execa("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execa("git", args, { cwd });
  return stdout.trim();
}

export function removeDir(dir: string | undefined): void {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore
  }
}

export interface FakeProviderState {
  weeklyUsedPct: number;
  weeklyResetAtMs: number;
  subUsedPct: number;
  subResetAtMs: number;
  windowMinutes?: number;
  burn?: { weekly: number; sub: number };
  audits?: Array<{ tasks?: unknown[]; suggestions?: unknown[] } | "garbage">;
  behaviors?: Record<string, string>;
  usageUnavailable?: boolean;
  auditCalls?: number;
  /** How long a task with the "slow" behaviour takes */
  slowMs?: number;
  runs?: Array<{ mode: string; taskId?: string; behavior?: string; result?: string; lens?: string; cwd?: string; pid?: number }>;
}

/** Global configuration that drives the scripted fake provider through the `custom` adapter. */
export function fakeProviderConfig(overrides: Record<string, unknown> = {}): WetGlobalConfig {
  const base = {
    config_version: 3,
    provider: "custom",
    custom_provider: {
      binary: process.execPath,
      audit_args: [FAKE_PROVIDER, "audit", "{{PROMPT}}"],
      exec_args: [FAKE_PROVIDER, "exec", "{{PROMPT}}"],
      usage_cmd: `"${process.execPath}" "${FAKE_PROVIDER}" usage`
    },
    schedule: { work_hours: { weekdays: ["00:00-24:00"], weekend: ["00:00-24:00"] } },
    ...overrides
  };
  return GlobalConfigSchema.parse(base);
}

export function writeFakeState(file: string, state: Partial<FakeProviderState> = {}): void {
  const now = Date.now();
  const full: FakeProviderState = {
    weeklyUsedPct: 40,
    weeklyResetAtMs: now + 3 * 3600_000,
    subUsedPct: 0,
    subResetAtMs: now + 2 * 3600_000,
    windowMinutes: 300,
    burn: { weekly: 2, sub: 10 },
    audits: [],
    behaviors: {},
    auditCalls: 0,
    runs: [],
    ...state
  };
  fs.writeFileSync(file, JSON.stringify(full, null, 2));
}

export function readFakeState(file: string): FakeProviderState {
  return JSON.parse(fs.readFileSync(file, "utf-8")) as FakeProviderState;
}

export function writeGlobalConfig(wetHome: string, config: WetGlobalConfig): void {
  fs.mkdirSync(wetHome, { recursive: true });
  fs.writeFileSync(path.join(wetHome, "config.yaml"), yaml.stringify(config));
}

// ---------------------------------------------------------------------------------------------
// Scriptable stand-in for a provider CLI: records how it was called and answers as told
// ---------------------------------------------------------------------------------------------

export interface MockCliBehavior {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** Delay before answering */
  sleepMs?: number;
  /** Written to the file named after `--output-last-message` (Codex) */
  lastMessage?: string;
}

export interface MockCliOptions extends MockCliBehavior {
  /** Behaviour for one specific first argument ("usage", "models", "--version"...) */
  byFirstArg?: Record<string, MockCliBehavior>;
}

export interface MockCliCall {
  argv: string[];
  stdin: string;
  cwd: string;
}

export interface MockCli {
  bin: string;
  calls: () => MockCliCall[];
  lastCall: () => MockCliCall;
}

export function mockCli(dir: string, options: MockCliOptions = {}, name = "mock-cli.cjs"): MockCli {
  const bin = path.join(dir, name);
  const callsFile = `${bin}.calls.jsonl`;
  const script = `#!${process.execPath}
const fs = require("node:fs");
const cfg = ${JSON.stringify(options)};
const argv = process.argv.slice(2);
const behavior = Object.assign({}, cfg, (cfg.byFirstArg || {})[argv[0]] || {});
let stdin = "";
let done = false;
const finish = () => {
  if (done) return;
  done = true;
  fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ argv, stdin, cwd: process.cwd() }) + "\\n");
  const i = argv.indexOf("--output-last-message");
  if (i !== -1 && argv[i + 1] && typeof behavior.lastMessage === "string") fs.writeFileSync(argv[i + 1], behavior.lastMessage);
  setTimeout(() => {
    process.stdout.write(behavior.stdout || "", () => {
      process.stderr.write(behavior.stderr || "", () => process.exit(behavior.exitCode || 0));
    });
  }, behavior.sleepMs || 0);
};
if (process.stdin.isTTY) {
  finish();
} else {
  process.stdin.on("data", (chunk) => { stdin += chunk; });
  process.stdin.on("end", finish);
  process.stdin.on("error", finish);
  // A pipe that is never closed must not hang the stand-in
  setTimeout(finish, 1500).unref();
}
`;
  fs.writeFileSync(bin, script, { mode: 0o755 });
  const calls = (): MockCliCall[] => {
    try {
      return fs
        .readFileSync(callsFile, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as MockCliCall);
    } catch {
      return [];
    }
  };
  return {
    bin,
    calls,
    lastCall: () => {
      const all = calls();
      const last = all[all.length - 1];
      if (!last) throw new Error("The mock CLI was never called");
      return last;
    }
  };
}

/** NDJSON as printed by `claude --output-format stream-json` or `codex exec --json`. */
export const ndjson = (...events: unknown[]): string => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

export const DIGEST = (files: string[], summary = "Done", tests = 0): string =>
  `<WET_DIGEST>${JSON.stringify({ files_changed: files, summary, tests_added: tests, risks: [] })}</WET_DIGEST>`;

export const DONE = '<WET_EXIT_SIGNAL status="DONE"/>';

// ---------------------------------------------------------------------------------------------
// Black-box runs of the real command line
// ---------------------------------------------------------------------------------------------

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The sources by default; WET_TEST_CLI points the same tests at a compiled copy, which starts twice as fast */
const CLI_ENTRY = process.env.WET_TEST_CLI ?? path.join(REPO_ROOT, "src", "cli.ts");
const LOADER = CLI_ENTRY.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : [];

export interface SystemTools {
  /** Directory to put first in PATH */
  binDir: string;
  /** Arguments of every systemctl call, one entry per call */
  systemctlCalls(): string[];
  /** Current content of the fake crontab ("" when there is none) */
  crontab(): string;
}

/**
 * Stand-ins for systemctl, loginctl and crontab, so that no test ever reads or changes the
 * services of the machine it runs on. `systemd: false` simulates a system without a user manager.
 */
export function mockSystemTools(dir: string, options: { systemd?: boolean; enableFails?: boolean; hideProviders?: boolean } = {}): SystemTools {
  const binDir = path.join(dir, "system-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const log = path.join(binDir, "systemctl.log");
  const timer = path.join(binDir, "timer.enabled");
  const cron = path.join(binDir, "crontab.txt");
  const script = (name: string, body: string) => fs.writeFileSync(path.join(binDir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });

  script(
    "systemctl",
    [
      `echo "$*" >> "${log}"`,
      options.systemd === false ? 'if [[ "$*" == *show-environment* ]]; then exit 1; fi' : "",
      `if [[ "$*" == *is-active* ]]; then if [ -f "${timer}" ]; then echo active; exit 0; fi; echo inactive; exit 3; fi`,
      options.enableFails
        ? 'if [[ "$*" == *"enable --now"* ]]; then echo "Failed to enable unit: Access denied" >&2; exit 1; fi'
        : `if [[ "$*" == *"enable --now"* ]]; then touch "${timer}"; fi`,
      `if [[ "$*" == *"disable --now"* ]]; then rm -f "${timer}"; fi`,
      "exit 0"
    ].join("\n")
  );
  script("loginctl", 'echo "Linger=no"');
  if (options.hideProviders) {
    // The machine running the tests may have real agent CLIs installed: they must not be found
    for (const name of ["claude", "codex", "agy", "gemini"]) script(name, "exit 127");
  }
  script(
    "crontab",
    [`if [ "$1" = "-l" ]; then if [ -f "${cron}" ]; then cat "${cron}"; exit 0; fi; echo "no crontab for user" >&2; exit 1; fi`, `if [ "$1" = "-" ]; then cat > "${cron}"; exit 0; fi`, "exit 1"].join(
      "\n"
    )
  );

  return {
    binDir,
    systemctlCalls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter(Boolean) : []),
    crontab: () => (fs.existsSync(cron) ? fs.readFileSync(cron, "utf-8") : "")
  };
}

export interface WetRunOptions {
  cwd: string;
  /** wet's own state directory (config.yaml, state.json, run.lock, logs) */
  wetHome: string;
  /** Home directory of the simulated user */
  home: string;
  /** Extra directories to put first in PATH (see mockSystemTools) */
  binDirs?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface WetRunResult {
  exitCode: number | undefined;
  stdout: string;
  stderr: string;
}

function wetEnvironment(options: WetRunOptions): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    // The program must behave as it does for a user: no trace of the test runner in its environment
    if (value === undefined || key === "NODE_ENV" || key === "VITEST" || key.startsWith("VITEST_") || key.startsWith("WET_")) continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: options.home,
    WET_HOME: options.wetHome,
    PATH: [...(options.binDirs ?? []), process.env.PATH ?? ""].join(path.delimiter),
    NO_COLOR: "1",
    ...options.env
  };
}

function wetProcess(args: string[], options: WetRunOptions) {
  return execa(process.execPath, [...LOADER, CLI_ENTRY, ...args], {
    cwd: options.cwd,
    env: wetEnvironment(options),
    extendEnv: false,
    reject: false,
    stdin: "ignore",
    timeout: options.timeoutMs ?? 60_000
  });
}

/** Runs `wet <args>` from the sources, the way a user would, and returns what it printed. */
export async function runWet(args: string[], options: WetRunOptions): Promise<WetRunResult> {
  const result = await wetProcess(args, options);
  return { exitCode: result.exitCode, stdout: String(result.stdout), stderr: String(result.stderr) };
}

/** Starts `wet <args>` without waiting for it: for tests that act while a wave is running. */
export function startWet(args: string[], options: WetRunOptions): { pid: number | undefined; done: Promise<WetRunResult> } {
  const child = wetProcess(args, options);
  return {
    pid: child.pid,
    done: child.then((result) => ({ exitCode: result.exitCode, stdout: String(result.stdout), stderr: String(result.stderr) }))
  };
}

/** Polls until `check` returns something truthy; fails with `what` after the time limit. */
export async function waitFor<T>(check: () => T | null | undefined | false, what: string, timeoutMs = 20_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// ---------------------------------------------------------------------------------------------
// The interactive menu, driven through a pseudo-terminal like a person at a keyboard
// ---------------------------------------------------------------------------------------------

export const KEY = { enter: "\r", down: "\x1b[B", up: "\x1b[A", ctrlC: "\x03" } as const;

/**
 * An entry point that looks like a built checkout (`<dir>/app/dist/cli.js`) and runs the sources.
 * The background watcher can only be installed from a compiled command line; this lets the tests
 * install it without depending on whether `pnpm run build` was run.
 */
export function builtCliEntry(dir: string): string {
  const dist = path.join(dir, "app", "dist");
  fs.mkdirSync(dist, { recursive: true });
  const entry = path.join(dist, "cli.js");
  fs.writeFileSync(entry, `import(${JSON.stringify(pathToFileURL(CLI_ENTRY).href)});\n`);
  return entry;
}

export interface WetSession {
  /** Everything that was shown, without control sequences and without repeated redraws */
  screen: string;
  exitCode: number | null;
}

/**
 * Starts `wet` (no arguments: the interactive menu) in a pseudo-terminal and plays `steps`:
 * each one waits for a text to appear and then types the keys.
 */
export async function driveWet(
  options: WetRunOptions & { steps: Array<[waitFor: string, keys: string]>; entry?: string; args?: string[] }
): Promise<WetSession> {
  const child = pty.spawn(process.execPath, [...LOADER, options.entry ?? CLI_ENTRY, ...(options.args ?? [])], {
    cwd: options.cwd,
    cols: 100,
    rows: 50,
    env: { ...wetEnvironment(options), TERM: "xterm-256color" }
  });
  let raw = "";
  child.onData((data) => {
    raw += data;
  });
  // A prompt redraws itself by moving the cursor and erasing: each redraw becomes a line of its
  // own here, so text that replaced a spinner frame is not glued to it.
  const plain = (): string =>
    raw
      .replace(/\x1b\[[0-9;?]*[ABCDEFGHJKST]/g, "\n")
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
      .replace(/\x1b[()][A-Z0-9]/g, "")
      .replace(/\r/g, "\n");
  const exited = new Promise<number>((resolve) => child.onExit(({ exitCode }) => resolve(exitCode)));
  const screen = (): string => {
    const lines: string[] = [];
    for (const line of plain().split("\n").map((l) => l.trimEnd())) {
      if (line.trim().length === 0 || /^[◒◐◓◑]/.test(line.trim())) continue;
      if (lines[lines.length - 1] === line) continue;
      lines.push(line);
    }
    return lines.join("\n");
  };

  const limit = options.timeoutMs ?? 60_000;
  let cursor = 0;
  try {
    for (const [text, keys] of options.steps) {
      const started = Date.now();
      for (;;) {
        const at = plain().indexOf(text, cursor);
        if (at !== -1) {
          cursor = at + text.length;
          break;
        }
        if (Date.now() - started > limit) {
          throw new Error(`The menu never showed "${text}". Screen so far:\n${screen()}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      // Give the prompt the time to start listening
      await new Promise((resolve) => setTimeout(resolve, 200));
      child.write(keys);
    }
    const exitCode = await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), limit))]);
    if (exitCode === null) throw new Error(`wet did not exit. Screen so far:\n${screen()}`);
    return { screen: screen(), exitCode };
  } finally {
    try {
      child.kill();
    } catch {
      // Already gone
    }
  }
}
