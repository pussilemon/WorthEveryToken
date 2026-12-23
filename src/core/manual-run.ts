import { loadConfig } from "../config/loader.js";
import { loadGlobalConfig, loadMachineState, updateMachineState } from "../config/global-store.js";
import { getAdapter } from "../adapters/registry.js";
import { Orchestrator, type WaveRunResult } from "./orchestrator.js";
import { createWaveGuards } from "../scheduler/wave-guards.js";
import { assessSchedule, cycleStartOf, toLastKnownUsage, waveModel } from "../scheduler/planning.js";
import { retireFinishedBacklog } from "./cycle.js";
import { logger } from "../utils/logger.js";

export interface ManualRunOptions {
  dryRun?: boolean;
  workers?: number;
  maxBudget?: number;
  maxAuditPasses?: number;
  model?: string;
}

/**
 * An immediate session started by the user (`wet run`, menu). It does not wait for the planned
 * start and ignores the working hours, but still stops cleanly when the rolling window or the cycle
 * quota is about to run out, so no task is cut off half-way by a rate limit.
 * The caller holds the run lock.
 */
export async function runManualSession(repoRoot: string, options: ManualRunOptions = {}): Promise<WaveRunResult> {
  const configured = loadGlobalConfig();
  // A model named for this session counts like one chosen in the settings: it also decides which quota is watched
  const globalConfig = options.model ? { ...configured, model_override: options.model } : configured;
  const config = loadConfig(repoRoot);
  const adapter = getAdapter(globalConfig.provider, globalConfig, config);
  const orchestrator = new Orchestrator(config, adapter, globalConfig);

  if (options.dryRun) {
    return orchestrator.runWave({ dryRun: true });
  }

  const usage = await adapter.probeUsage();
  const assessment = assessSchedule({ globalConfig, machineState: loadMachineState(), usage });
  if (usage.buckets.length > 0) {
    updateMachineState((s) => {
      s.lastKnownUsage = toLastKnownUsage(usage);
    });
  } else if (usage.note) {
    logger.warn({ note: usage.note }, "Quota could not be read: running without quota thresholds");
  }

  // Asked for by the user: with the backlog finished, a new one is started instead of doing nothing
  retireFinishedBacklog(config.project.root, {
    maxAuditPasses: globalConfig.execution.max_audit_passes_per_cycle,
    cycleStart: cycleStartOf(assessment)
  });

  const selectedModel = waveModel(globalConfig, assessment.plan);
  const guards = createWaveGuards({
    adapter,
    globalConfig,
    repoPath: config.project.root,
    activityGuard: false,
    preResetHardStop: false,
    initialUsage: usage,
    selectedModel
  });

  return orchestrator.runWave({
    workers: options.workers,
    maxBudget: options.maxBudget,
    maxAuditPasses: options.maxAuditPasses,
    selectedModel,
    onBeforeTaskCheck: guards.onBeforeTaskCheck,
    onUsageObserved: guards.onUsageObserved
  });
}
