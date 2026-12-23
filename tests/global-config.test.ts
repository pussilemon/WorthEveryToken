import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { execa } from "execa";
import {
  armProject,
  disarmProject,
  getGlobalConfigPath,
  getGlobalWetDir,
  getRunLockPath,
  isRunLockHolder,
  loadGlobalConfig,
  loadMachineState,
  migrateGlobalConfig,
  releaseRunLock,
  saveGlobalConfig,
  tryAcquireRunLock,
  updateMachineState
} from "../src/config/global-store.js";
import { CURRENT_CONFIG_VERSION, GlobalConfigSchema } from "../src/config/schema.js";
import { removeDir } from "./helpers.js";

describe("global configuration store", () => {
  let wetHome: string;
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.WET_HOME;
    wetHome = fs.mkdtempSync(path.join(os.tmpdir(), "wet-home-"));
    process.env.WET_HOME = wetHome;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.WET_HOME;
    else process.env.WET_HOME = previous;
    removeDir(wetHome);
  });

  it("keeps all machine state under WET_HOME when it is set", () => {
    expect(getGlobalWetDir()).toBe(path.resolve(wetHome));
    expect(getGlobalConfigPath()).toBe(path.join(wetHome, "config.yaml"));
    saveGlobalConfig(GlobalConfigSchema.parse({ provider: "agy" }));
    updateMachineState((s) => {
      s.activeRunPid = null;
    });
    expect(fs.readdirSync(wetHome).sort()).toEqual(["config.yaml", "state.json"]);

    delete process.env.WET_HOME;
    expect(getGlobalWetDir()).toBe(path.join(os.homedir(), ".wet"));
    // The suite runs with a throwaway HOME: the developer's real ~/.wet is never touched
    expect(os.homedir().startsWith(os.tmpdir())).toBe(true);
  });

  it("returns defaults without a file and writes the current version on save", () => {
    expect(loadGlobalConfig().provider).toBe("claude");
    expect(fs.existsSync(getGlobalConfigPath())).toBe(false);
    saveGlobalConfig(GlobalConfigSchema.parse({ provider: "codex", config_version: 1 }));
    const raw = yaml.parse(fs.readFileSync(getGlobalConfigPath(), "utf-8"));
    expect(raw.config_version).toBe(CURRENT_CONFIG_VERSION);
    expect(loadGlobalConfig().provider).toBe("codex");
  });

  it("refuses a broken config file instead of quietly switching provider", () => {
    fs.writeFileSync(getGlobalConfigPath(), "provider: [agy", "utf-8");
    expect(() => loadGlobalConfig()).toThrow(/Cannot read .*config\.yaml/);
    fs.writeFileSync(getGlobalConfigPath(), yaml.stringify({ provider: "copilot" }), "utf-8");
    expect(() => loadGlobalConfig()).toThrow(/Invalid .*config\.yaml: provider/);
    fs.writeFileSync(getGlobalConfigPath(), yaml.stringify({ schedule: { sub_window_stop_pct: 5 } }), "utf-8");
    expect(() => loadGlobalConfig()).toThrow(/schedule\.sub_window_stop_pct/);
  });

  it("drops the far too low defaults pinned by older releases but keeps the user's own values", () => {
    // What `wet` 2.3 wrote for every user
    const legacy = {
      provider: "agy",
      subscription_tier: "pro",
      execution: { max_parallel_workers: 2, task_timeout_sec: 300, max_audit_passes_per_cycle: 3, silence_watchdog_sec: 90 },
      calibration: {
        sync_external_benchmarks: true,
        benchmark_source_url: "https://example.invalid/usage",
        benchmark_cache_ttl_hours: 168,
        ema_alpha: 0.25
      }
    };
    const { config, notes } = migrateGlobalConfig(legacy);
    expect(config.config_version).toBe(CURRENT_CONFIG_VERSION);
    expect(config.execution).toEqual({ max_parallel_workers: 2, silence_watchdog_sec: 90 });
    expect(config.calibration).toEqual({ ema_alpha: 0.25 });
    expect(notes).toHaveLength(2);
    // The input is not modified
    expect(legacy.execution.task_timeout_sec).toBe(300);

    fs.writeFileSync(getGlobalConfigPath(), yaml.stringify(legacy), "utf-8");
    const loaded = loadGlobalConfig();
    expect(loaded.provider).toBe("agy");
    expect(loaded.execution.task_timeout_sec).toBe(1800);
    expect(loaded.execution.max_audit_passes_per_cycle).toBe(6);
    expect(loaded.execution.max_parallel_workers).toBe(2);
    expect(loaded.calibration).toEqual({ ema_alpha: 0.25 });

    // Values that differ from the old defaults were chosen by the user: untouched
    const custom = migrateGlobalConfig({ execution: { task_timeout_sec: 600, max_audit_passes_per_cycle: 2 } });
    expect(custom.config.execution).toEqual({ task_timeout_sec: 600, max_audit_passes_per_cycle: 2 });
    // A current file is left alone even if it holds the same numbers
    const current = migrateGlobalConfig({ config_version: CURRENT_CONFIG_VERSION, execution: { task_timeout_sec: 300 } });
    expect(current.config.execution).toEqual({ task_timeout_sec: 300 });
    expect(migrateGlobalConfig(null).config).toEqual({ config_version: CURRENT_CONFIG_VERSION });
    expect(migrateGlobalConfig("garbage").config).toEqual({ config_version: CURRENT_CONFIG_VERSION });
  });

  it("starts from a clean state when state.json is unreadable", () => {
    fs.writeFileSync(path.join(wetHome, "state.json"), "{ nope", "utf-8");
    expect(loadMachineState()).toEqual({ activeProject: null, activeRunPid: null, activeRunRepo: null, lastKnownUsage: null, calibrationRefs: {} });
  });
});

describe("run lock and process safety", () => {
  let wetHome: string;
  let previous: string | undefined;
  let repo: string;

  beforeEach(() => {
    previous = process.env.WET_HOME;
    wetHome = fs.mkdtempSync(path.join(os.tmpdir(), "wet-home-"));
    process.env.WET_HOME = wetHome;
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "wet-lock-repo-"));
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.WET_HOME;
    else process.env.WET_HOME = previous;
    removeDir(wetHome);
    removeDir(repo);
  });

  it("gives the lock to one live process at a time", () => {
    expect(tryAcquireRunLock(process.pid)).toEqual({ acquired: true, holderPid: process.pid });
    // Another live process (our parent) cannot take it
    expect(tryAcquireRunLock(process.ppid)).toEqual({ acquired: false, holderPid: process.pid });
    // Releasing on behalf of someone else does nothing while the owner is alive
    releaseRunLock(process.ppid);
    expect(fs.existsSync(getRunLockPath())).toBe(true);
    releaseRunLock(process.pid);
    expect(fs.existsSync(getRunLockPath())).toBe(false);
  });

  it("takes over a lock left behind by a dead process or a damaged lock file", () => {
    fs.writeFileSync(getRunLockPath(), JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString() }));
    expect(tryAcquireRunLock(process.pid).acquired).toBe(true);
    releaseRunLock(process.pid);

    fs.writeFileSync(getRunLockPath(), "not json");
    expect(tryAcquireRunLock(process.pid).acquired).toBe(true);
    releaseRunLock(process.pid);
    expect(fs.existsSync(getRunLockPath())).toBe(false);
  });

  it("only signals a recorded PID that provably is the running wave", async () => {
    const child = execa("sleep", ["60"], { reject: false });
    const pid = child.pid!;
    try {
      expect(isRunLockHolder(process.pid)).toBe(false); // never ourselves
      expect(isRunLockHolder(99999999)).toBe(false); // dead
      expect(isRunLockHolder(pid)).toBe(false); // alive, but holds no lock

      // The PID was recycled: the lock is older than the process that now has this PID
      fs.writeFileSync(getRunLockPath(), JSON.stringify({ pid, startedAt: "2020-01-01T00:00:00.000Z" }));
      expect(isRunLockHolder(pid)).toBe(false);
      // ...so the lock is free to take, and a disarm must leave the stranger alone
      expect(tryAcquireRunLock(process.pid).acquired).toBe(true);
      releaseRunLock(process.pid);

      armProject(repo);
      fs.writeFileSync(getRunLockPath(), JSON.stringify({ pid, startedAt: "2020-01-01T00:00:00.000Z" }));
      updateMachineState((s) => {
        s.activeRunPid = pid;
      });
      expect(disarmProject()?.repoPath).toBe(fs.realpathSync(repo));
      expect(loadMachineState()).toMatchObject({ activeProject: null, activeRunPid: null });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(() => process.kill(pid, 0)).not.toThrow();

      // The real thing: the process that took the lock is asked to stop
      armProject(repo);
      fs.writeFileSync(getRunLockPath(), JSON.stringify({ pid, startedAt: new Date().toISOString() }));
      updateMachineState((s) => {
        s.activeRunPid = pid;
      });
      expect(isRunLockHolder(pid)).toBe(true);
      expect(tryAcquireRunLock(process.pid)).toEqual({ acquired: false, holderPid: pid });
      disarmProject();
      const result = await child;
      expect(result.signal).toBe("SIGTERM");
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("does not stop a session started by hand on another repository", async () => {
    const child = execa("sleep", ["60"], { reject: false });
    const pid = child.pid!;
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "wet-lock-other-"));
    try {
      armProject(repo);
      fs.writeFileSync(getRunLockPath(), JSON.stringify({ pid, startedAt: new Date().toISOString() }));
      updateMachineState((s) => {
        s.activeRunPid = pid;
        s.activeRunRepo = fs.realpathSync(other);
      });
      disarmProject();
      armProject(repo);
      armProject(repo, { forceReplace: true });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(isRunLockHolder(pid)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      removeDir(other);
    }
  });
});
