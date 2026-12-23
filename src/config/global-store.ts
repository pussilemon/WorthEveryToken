import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import yaml from "yaml";
import {
  CURRENT_CONFIG_VERSION,
  GlobalConfigSchema,
  MachineStateSchema,
  type WetGlobalConfig,
  type MachineState,
  type ActiveProject,
  type LastKnownUsage
} from "./schema.js";
import { execaSync } from "execa";
import { logger } from "../utils/logger.js";
import { writeFileAtomic } from "../utils/fs.js";

/**
 * Machine-wide state directory. `WET_HOME` relocates it (tests, sandboxes, several accounts on
 * one machine); the default is `~/.wet`.
 */
export function getGlobalWetDir(): string {
  const override = process.env.WET_HOME?.trim();
  const dir = override ? path.resolve(override) : path.join(os.homedir(), ".wet");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getGlobalConfigPath(): string {
  return path.join(getGlobalWetDir(), "config.yaml");
}

export function getMachineStatePath(): string {
  return path.join(getGlobalWetDir(), "state.json");
}

export function hasGlobalConfig(): boolean {
  return fs.existsSync(getGlobalConfigPath());
}

/** Values that older releases wrote into every config file as "defaults" and that were far too low. */
const LEGACY_PINNED_DEFAULTS: Array<{ section: string; key: string; legacy: number }> = [
  { section: "execution", key: "task_timeout_sec", legacy: 300 },
  { section: "execution", key: "max_audit_passes_per_cycle", legacy: 3 }
];

/**
 * Brings a config file written by an older release up to date. Old files pinned the defaults of
 * their time (a 5 minute task timeout, for instance): those are dropped so the current defaults
 * apply, while anything the user actually changed is kept.
 */
export function migrateGlobalConfig(raw: unknown): { config: Record<string, any>; notes: string[] } {
  const config: Record<string, any> = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as object) } : {};
  const notes: string[] = [];
  const version = typeof config.config_version === "number" ? config.config_version : 1;

  if (version < CURRENT_CONFIG_VERSION) {
    for (const { section, key, legacy } of LEGACY_PINNED_DEFAULTS) {
      const block = config[section];
      if (block && typeof block === "object" && block[key] === legacy) {
        config[section] = { ...block };
        delete config[section][key];
        notes.push(`${section}.${key}: legacy default ${legacy} replaced by the current default`);
      }
    }
    if (config.calibration && typeof config.calibration === "object") {
      // The external benchmark feed was removed: rates are learned from this machine's own usage
      const { ema_alpha } = config.calibration;
      config.calibration = ema_alpha !== undefined ? { ema_alpha } : {};
    }
  }
  config.config_version = CURRENT_CONFIG_VERSION;
  return { config, notes };
}

/**
 * Loads `config.yaml`. A missing file means defaults; a file that exists but is invalid is an
 * error on purpose: silently falling back to defaults could point wet at the wrong provider.
 */
export function loadGlobalConfig(): WetGlobalConfig {
  const configPath = getGlobalConfigPath();
  if (!fs.existsSync(configPath)) {
    return GlobalConfigSchema.parse({ config_version: CURRENT_CONFIG_VERSION });
  }
  let parsed: unknown;
  try {
    parsed = yaml.parse(fs.readFileSync(configPath, "utf-8"));
  } catch (err: any) {
    throw new Error(`Cannot read ${configPath}: ${err?.message ?? String(err)}`);
  }
  const { config, notes } = migrateGlobalConfig(parsed);
  for (const note of notes) logger.debug({ note }, "Global config migration");
  const result = GlobalConfigSchema.safeParse(config);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(
      `Invalid ${configPath}: ${issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "unknown error"}. Fix the file or delete it to start from defaults.`
    );
  }
  return result.data;
}

export function saveGlobalConfig(config: WetGlobalConfig): void {
  const configPath = getGlobalConfigPath();
  writeFileAtomic(configPath, yaml.stringify({ ...config, config_version: CURRENT_CONFIG_VERSION }));
  logger.info({ configPath }, "Saved global configuration");
}

export function loadMachineState(): MachineState {
  const statePath = getMachineStatePath();
  if (!fs.existsSync(statePath)) {
    return MachineStateSchema.parse({});
  }
  try {
    const raw = fs.readFileSync(statePath, "utf-8");
    const parsed = JSON.parse(raw);
    return MachineStateSchema.parse(parsed ?? {});
  } catch (err) {
    logger.warn({ err }, "Failed to parse ~/.wet/state.json, initializing clean state");
    return MachineStateSchema.parse({});
  }
}

export function saveMachineState(state: MachineState): void {
  const statePath = getMachineStatePath();
  writeFileAtomic(statePath, JSON.stringify(state, null, 2));
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** When the process `pid` was started (1 second resolution), or null when that cannot be read. */
function getProcessStartMs(pid: number): number | null {
  try {
    const { stdout } = execaSync("ps", ["-p", String(pid), "-o", "lstart="], {
      timeout: 3000,
      env: { ...process.env, LC_ALL: "C" }
    });
    const ms = Date.parse(stdout.trim());
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

interface RunLockRecord {
  pid: number;
  startedAt?: string;
}

function readRunLock(): RunLockRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(getRunLockPath(), "utf-8"));
    return typeof parsed?.pid === "number" ? (parsed as RunLockRecord) : null;
  } catch {
    return null;
  }
}

/**
 * Whether the process that wrote a lock record is still running. PIDs are recycled by the OS: a
 * live process that was started after the lock was written is somebody else.
 */
function isLockOwnerAlive(lock: RunLockRecord): boolean {
  if (!isPidAlive(lock.pid)) return false;
  const lockedAt = lock.startedAt ? Date.parse(lock.startedAt) : Number.NaN;
  const startedAt = getProcessStartMs(lock.pid);
  if (!Number.isFinite(lockedAt) || startedAt === null) return true; // cannot tell: assume it is
  return startedAt <= lockedAt + 2000;
}

/** True when `pid` is another process that currently holds the run lock (i.e. a running wave). */
export function isRunLockHolder(pid: number): boolean {
  if (pid === process.pid) return false;
  const lock = readRunLock();
  return lock !== null && lock.pid === pid && isLockOwnerAlive(lock);
}

/** Asks the wave running on `repoPath` to stop (it saves its backlog and report before exiting). */
function stopActiveRun(state: MachineState, repoPath: string | undefined): void {
  const pid = state.activeRunPid;
  // Never signal a PID that is not provably the wave: a stale PID may belong to another program
  if (!pid || !isRunLockHolder(pid)) return;
  // A session the user started by hand on another repository is not ours to stop
  if (state.activeRunRepo && repoPath && state.activeRunRepo !== repoPath) return;
  try {
    process.kill(pid, "SIGTERM");
    logger.info({ pid }, "Sent SIGTERM to the running wave");
  } catch (err) {
    logger.warn({ err }, "Failed to stop the running wave");
  }
}

export interface ArmProjectResult {
  success: boolean;
  conflict?: boolean;
  existingProject?: ActiveProject;
  activeProject?: ActiveProject;
  /** The repository was armed already and has been left exactly as it was */
  alreadyArmed?: boolean;
}

export function armProject(
  repoPath: string,
  options: { forceReplace?: boolean } = {}
): ArmProjectResult {
  const state = loadMachineState();
  const canonicalPath = fs.realpathSync(path.resolve(repoPath));

  if (state.activeProject && state.activeProject.repoPath !== canonicalPath) {
    if (!options.forceReplace) {
      return {
        success: false,
        conflict: true,
        existingProject: state.activeProject
      };
    }

    // Force replacement: terminate any active process running on the previous project
    stopActiveRun(state, state.activeProject.repoPath);
  } else if (state.activeProject) {
    // Arming twice is not a reset: the schedule, the audit branch of the cycle and a pause the
    // user asked for all stay as they are. `forceReplace` starts the cycle over.
    if (!options.forceReplace) {
      return { success: true, activeProject: state.activeProject, alreadyArmed: true };
    }
    stopActiveRun(state, canonicalPath);
  }

  const newProject: ActiveProject = {
    repoPath: canonicalPath,
    repoName: path.basename(canonicalPath),
    armedAt: new Date().toISOString(),
    auditBranch: null,
    status: "armed",
    auditPassCount: 0,
    nextWakeAt: null,
    lastWaveStartedAt: null,
    lastWaveWeeklyPctBefore: null,
    lockedCycleResetAt: null,
    cyclePeakUsedPct: null,
    lastRunError: null,
    breakerTrips: 0,
    lastOutcome: null,
    lastTickAt: null,
    yieldingSince: null,
    // The wave may still be saving its backlog: it is set aside by the next check, which holds the lock
    startOver: state.activeProject?.repoPath === canonicalPath
  };

  state.activeProject = newProject;
  state.activeRunPid = null;
  saveMachineState(state);

  logger.info({ project: newProject.repoName, path: canonicalPath }, "Armed project as active");
  return {
    success: true,
    activeProject: newProject
  };
}

export function disarmProject(): ActiveProject | null {
  const state = loadMachineState();
  const previous = state.activeProject;
  stopActiveRun(state, previous?.repoPath);
  state.activeProject = null;
  state.activeRunPid = null;
  saveMachineState(state);
  logger.info("Disarmed active project");
  return previous;
}

export function isCurrentProjectActive(repoPath: string): boolean {
  const state = loadMachineState();
  if (!state.activeProject) return false;
  try {
    const canonicalPath = fs.realpathSync(path.resolve(repoPath));
    return state.activeProject.repoPath === canonicalPath;
  } catch {
    return false;
  }
}

export function updateMachineState(updater: (state: MachineState) => void): MachineState {
  const state = loadMachineState();
  updater(state);
  saveMachineState(state);
  return state;
}

export function updateActiveProject(
  updater: Partial<ActiveProject> | ((proj: ActiveProject) => void)
): ActiveProject | null {
  const state = loadMachineState();
  if (!state.activeProject) return null;
  if (typeof updater === "function") {
    updater(state.activeProject);
  } else {
    Object.assign(state.activeProject, updater);
  }
  saveMachineState(state);
  return state.activeProject;
}

export function updateLastKnownUsage(usage: LastKnownUsage): void {
  updateMachineState((state) => {
    state.lastKnownUsage = usage;
  });
}

export function getRunLockPath(): string {
  return path.join(getGlobalWetDir(), "run.lock");
}

/**
 * Atomically acquires the machine-wide execution lock to eliminate TOCTOU races
 * between concurrent `wet watch` ticks and manual `wet run` executions.
 */
export function tryAcquireRunLock(pid = process.pid): { acquired: boolean; holderPid?: number } {
  const lockPath = getRunLockPath();
  const tryCreate = (): boolean => {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid, startedAt: new Date().toISOString() }), "utf-8");
      fs.closeSync(fd);
      return true;
    } catch (err: any) {
      if (err?.code === "EEXIST") {
        return false;
      }
      throw err;
    }
  };

  if (tryCreate()) {
    installExitCleanup(pid);
    return { acquired: true, holderPid: pid };
  }

  // Is the existing lock held by a process that is still running?
  const existing = readRunLock();
  if (existing && existing.pid !== pid && isLockOwnerAlive(existing)) {
    return { acquired: false, holderPid: existing.pid };
  }

  // Stale lock (dead PID or malformed): clean up and retry once atomically
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Lost race to another cleaner
  }

  if (tryCreate()) {
    installExitCleanup(pid);
    return { acquired: true, holderPid: pid };
  }

  const winner = readRunLock();
  return { acquired: false, ...(winner ? { holderPid: winner.pid } : {}) };
}

let exitCleanupInstalled = false;

/**
 * A wave can end through `process.exit()` (Ctrl-C, SIGTERM from systemd): make sure the lock and
 * the recorded PID never outlive the process that owns them.
 */
function installExitCleanup(pid: number): void {
  if (exitCleanupInstalled || pid !== process.pid) return;
  exitCleanupInstalled = true;
  process.on("exit", () => {
    try {
      const lockPath = getRunLockPath();
      if (fs.existsSync(lockPath) && JSON.parse(fs.readFileSync(lockPath, "utf-8"))?.pid === process.pid) {
        fs.unlinkSync(lockPath);
      }
      const statePath = getMachineStatePath();
      if (fs.existsSync(statePath)) {
        const state = JSON.parse(fs.readFileSync(statePath, "utf-8"));
        if (state?.activeRunPid === process.pid) {
          state.activeRunPid = null;
          writeFileAtomic(statePath, JSON.stringify(state, null, 2));
        }
      }
    } catch {
      // Best effort: a stale lock is detected and replaced by the next run anyway
    }
  });
}

export function releaseRunLock(pid = process.pid): void {
  const lock = readRunLock();
  // Somebody else's live lock is not ours to remove
  if (lock && lock.pid !== pid && isLockOwnerAlive(lock)) return;
  try {
    fs.unlinkSync(getRunLockPath());
  } catch {
    // Already gone
  }
}
