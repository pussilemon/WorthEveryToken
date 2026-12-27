#!/usr/bin/env node

import { Command, InvalidArgumentError } from "commander";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { loadConfig, autoDetectQualityGates, loadBacklog, getWetDir } from "./config/loader.js";
import { Orchestrator, type WaveRunResult } from "./core/orchestrator.js";
import { runManualSession } from "./core/manual-run.js";
import { describeWork } from "./core/work-scope.js";
import { loadMemory, setSuggestionStatus, updateMemory } from "./core/memory.js";
import { GitManager } from "./git/git-manager.js";
import { Reporter } from "./telemetry/reporter.js";
import { logger, setConsoleLogLevel } from "./utils/logger.js";
import { getVersion } from "./utils/version.js";
import { resolveGitRoot, ensureWetIgnored } from "./utils/git-root.js";
import { runInteractiveMenu } from "./ui/interactive-menu.js";
import { runWatchTick } from "./scheduler/watcher.js";
import {
  armProject,
  disarmProject,
  loadGlobalConfig,
  loadMachineState,
  getGlobalConfigPath,
  tryAcquireRunLock,
  releaseRunLock,
  updateMachineState,
  updateActiveProject
} from "./config/global-store.js";
import { getAdapter } from "./adapters/registry.js";
import { loadNodePty } from "./utils/pty.js";
import { CalibrationEngine } from "./scheduler/calibration-engine.js";
import { assessSchedule, toLastKnownUsage } from "./scheduler/planning.js";
import { checkUserActivity } from "./scheduler/activity-guard.js";
import { describeWorkHours } from "./scheduler/work-hours.js";
import { classifyTopology } from "./scheduler/quota-topology.js";
import {
  installBackgroundWatcher,
  uninstallBackgroundWatcher,
  getWatcherStatus
} from "./scheduler/service-installer.js";
import {
  formatWaveTimelineTable,
  formatWorkHoursPreview,
  formatUsageReport,
  formatTopologyLabel,
  formatStatusLabel,
  formatBucketLine,
  formatTable,
  formatWhen,
  formatBaseState,
  formatYieldWarning
} from "./ui/formatters.js";

const program = new Command();
const VERSION = getVersion();

// Quick commands print their own result and nothing else; the long-running ones (watch, run,
// audit) narrate what they are doing. The log file receives everything in both cases.
setConsoleLogLevel("warn");
const narrate = (verbose?: boolean): void => setConsoleLogLevel(verbose ? "debug" : "info");

function parsePositiveInt(val: string): number {
  const n = Number.parseInt(val, 10);
  if (!Number.isFinite(n) || n < 1 || !/^\d+$/.test(val.trim())) {
    throw new InvalidArgumentError(`Must be a positive integer (received "${val}").`);
  }
  return n;
}

function parseNonNegativeFloat(val: string): number {
  const n = Number.parseFloat(val);
  if (!Number.isFinite(n) || n < 0) {
    throw new InvalidArgumentError(`Must be a non-negative number (received "${val}").`);
  }
  return n;
}

async function withRunLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const lock = tryAcquireRunLock(process.pid);
  if (!lock.acquired) {
    console.error(`Another WorthEveryToken run is active (PID ${lock.holderPid ?? "unknown"}). Aborting.`);
    process.exit(1);
  }
  updateMachineState((s) => {
    s.activeRunPid = process.pid;
    s.activeRunRepo = repoRoot;
  });
  try {
    return await fn();
  } finally {
    updateMachineState((s) => {
      if (s.activeRunPid === process.pid) s.activeRunPid = null;
    });
    releaseRunLock(process.pid);
  }
}

/** The repository the command applies to: the Git root of the current directory. */
function requireRepoRoot(): string {
  const root = resolveGitRoot(process.cwd());
  if (!root) {
    console.error("Error: the current directory is not inside a Git repository.");
    process.exit(1);
  }
  return root;
}

/** Suggestions of this and earlier cycles that still wait for a decision. */
function countOpenSuggestions(repoRoot: string): number {
  return loadMemory(getWetDir(repoRoot)).suggestions.filter((s) => s.status === "open").length;
}

function printWaveSummary(result: WaveRunResult, repoRoot: string): void {
  const backlog = loadBacklog(path.join(getWetDir(repoRoot), "tasks.json"));
  console.log(`\n=== Session finished: ${result.outcome} ===`);
  console.log(`Reason:            ${result.stopReason}`);
  console.log(`Tasks completed:   ${result.tasksCompleted} (${result.tasksCompletedThisWave} in this session)`);
  console.log(`Tasks failed:      ${result.tasksFailed}`);
  if (backlog) {
    console.log(`Suggestions:       ${countOpenSuggestions(repoRoot)} (for your review, not applied: 'wet suggestions')`);
    console.log(`Audit branch:      ${backlog.audit_branch}`);
  }
  if (result.reportPath) console.log(`Report:            ${result.reportPath}`);
}

program
  .name("wet")
  .description(`WorthEveryToken (wet) v${VERSION} — turns the AI subscription quota you would lose at the next reset into reviewed repository work`)
  .version(VERSION);

// 1. Interactive TUI default when no args are passed
if (process.argv.length <= 2) {
  runInteractiveMenu().catch((err) => {
    logger.error({ err }, "Fatal error in interactive menu");
    console.error("Fatal error:", err?.message || String(err));
    process.exit(1);
  });
} else {
  // wet watch
  program
    .command("watch")
    .description("Execute one background watcher tick (designed for systemd timer or cron)")
    .option("--ignore-activity", "Skip the user-activity and working-hours guards for this tick")
    .option("-v, --verbose", "Show debug messages")
    .action(async (opts) => {
      narrate(opts.verbose);
      try {
        const result = await runWatchTick({ ignoreActivity: Boolean(opts.ignoreActivity) });
        logger.debug(result, "Watch tick completed");
        console.log(`${result.action}: ${result.reason}`);
        if (result.action === "ERROR") process.exitCode = 1;
      } catch (err: any) {
        logger.error({ err }, "Watch tick failed");
        console.error("Watch tick error:", err.message);
        process.exit(1);
      }
    });

  // wet arm [--force]
  program
    .command("arm")
    .description("Schedule the current repository for autonomous pre-reset wave execution")
    .option("-f, --force", "Replace another armed repository, or start this one's cycle over")
    .action((opts) => {
      const root = requireRepoRoot();
      const res = armProject(root, { forceReplace: Boolean(opts.force) });
      if (res.conflict && res.existingProject) {
        console.error(
          `Conflict: Project "${res.existingProject.repoName}" (${res.existingProject.repoPath}) is already armed.\nUse 'wet arm --force' to replace it, or run 'wet disarm' first.`
        );
        process.exit(1);
      }
      ensureWetIgnored(root);

      if (res.alreadyArmed && res.activeProject) {
        console.log(`✓ Already armed: ${res.activeProject.repoName} — ${formatStatusLabel(res.activeProject.status)}`);
        console.log("  Nothing was changed ('wet arm --force' starts its cycle over).");
      } else {
        console.log(`✓ Successfully armed project: ${res.activeProject?.repoName ?? path.basename(root)}`);
      }
      console.log(`  Path: ${res.activeProject?.repoPath ?? root}`);
      const config = loadConfig(root);
      console.log(`  Works on: ${describeWork(config.work)} (change it with 'wet')`);
      const gates = config.quality_gates.commands;
      if (gates.length > 0) {
        console.log(`  Quality gates: ${gates.map((g) => g.cmd).join(" · ")}`);
      } else {
        console.log("  Quality gates: none detected. Changes will not be verified automatically (run 'wet init' to configure them).");
      }
      console.log("  Run 'wet probe' to see when the first wave is planned.");
    });

  // wet disarm
  program
    .command("disarm")
    .description("Cancel scheduled execution for the currently armed project")
    .action(() => {
      const disarmed = disarmProject();
      if (disarmed) {
        console.log(`✓ Disarmed project: ${disarmed.repoName} (${disarmed.repoPath})`);
      } else {
        console.log("No project was currently armed.");
      }
    });

  // wet pause / wet resume
  program
    .command("pause")
    .description("Keep the armed project but stop starting waves until 'wet resume'")
    .action(() => {
      const project = updateActiveProject({ status: "paused", nextWakeAt: null });
      console.log(project ? `✓ Paused: ${project.repoName}. Run 'wet resume' to continue.` : "No project is armed.");
    });

  program
    .command("resume")
    .description("Resume a paused project")
    .action(() => {
      const state = loadMachineState();
      if (!state.activeProject) {
        console.log("No project is armed.");
        return;
      }
      if (state.activeProject.status !== "paused") {
        console.log(`Project ${state.activeProject.repoName} is not paused (${formatStatusLabel(state.activeProject.status)}).`);
        return;
      }
      updateActiveProject({ status: "armed", nextWakeAt: null });
      console.log(`✓ Resumed: ${state.activeProject.repoName}`);
    });

  // wet probe
  program
    .command("probe")
    .description("Interrogate active provider CLI for usage, reset timestamps, and computed wave plan")
    .option("--json", "Print the raw assessment as JSON")
    .action(async (opts) => {
      try {
        const globalConfig = loadGlobalConfig();
        const root = resolveGitRoot(process.cwd());
        const projectConfig = root ? loadConfig(root) : undefined;
        const adapter = getAdapter(globalConfig.provider, globalConfig, projectConfig);
        const topModel = adapter.getTopModelProfile(globalConfig);
        const usage = await adapter.probeUsage();
        const machineState = loadMachineState();
        const assessment = assessSchedule({ globalConfig, machineState, usage });
        const { topology, plan } = assessment;
        if (usage.buckets.length > 0) {
          updateMachineState((s) => {
            s.lastKnownUsage = toLastKnownUsage(usage);
          });
        }

        if (opts.json) {
          console.log(
            JSON.stringify(
              {
                provider: usage.provider,
                source: usage.source,
                quotaOrigin: assessment.bucketsOrigin,
                note: usage.note ?? null,
                buckets: assessment.buckets,
                topology: topology.type,
                ratePerWindowPct: assessment.rate,
                rateSource: assessment.rateSource,
                pctPerWorkHour: plan.pctPerWorkHour ?? null,
                measuredPctPerWorkHour: assessment.pctPerHour,
                workHours: globalConfig.schedule.work_hours,
                plan: {
                  action: plan.action,
                  summary: plan.summary,
                  wavesNeeded: plan.wavesNeeded,
                  remainingPct: plan.remainingPct,
                  plannedStartAt: plan.plannedStartAt.toISOString(),
                  hardStopAt: plan.hardStopAt.toISOString(),
                  nextWakeAt: plan.nextWakeAt ? plan.nextWakeAt.toISOString() : null,
                  selectedModel: plan.selectedModel ?? null,
                  expectedUnusedPct: plan.expectedUnusedPct ?? 0,
                  waves: plan.timeline.map((wave) => ({
                    start: wave.plannedStartAt.toISOString(),
                    end: wave.endAt ? wave.endAt.toISOString() : null,
                    workHours: wave.workHours ?? null,
                    burnPct: wave.estimatedBurnPct
                  }))
                }
              },
              null,
              2
            )
          );
          return;
        }

        console.log("\n" + formatUsageReport(usage, assessment.buckets));
        if (assessment.bucketsOrigin === "last_known") {
          console.log("• The live probe failed: planning on the figures of the last successful probe.");
        } else if (assessment.bucketsOrigin === "manual_schedule") {
          console.log("• The provider does not report its quota: planning on the reset schedule you confirmed.");
        }
        console.log(`\n• Detected topology: ${formatTopologyLabel(topology.type)}`);
        console.log(
          `• One rolling window holds ~${assessment.rate}% of the cycle (${assessment.rateSource === "observed" ? `measured, ${assessment.rateSamples} sample(s)` : "preset, will be measured"})`
        );
        console.log(
          assessment.pctPerHour !== null
            ? `• The agent burns ~${assessment.pctPerHour}% of the cycle per hour of work (measured)`
            : "• Speed of the agent: not measured yet (assumed to fill each window)"
        );
        console.log(`• Model: ${plan.selectedModel ?? topModel.model}${topModel.effort ? ` (effort: ${topModel.effort})` : ""}`);
        if (plan.untouched) {
          console.log(`\n${plan.summary}.`);
          console.log("Nothing expires until then: an unused quota has no reset to lose it at.\n");
        } else if (plan.action === "FAIL_CLOSED_UNKNOWN_RESET") {
          console.log(`\n⚠️  FAIL-CLOSED ACTIVE: ${plan.summary}`);
          console.log("   No tokens will be burned until the reset timestamp is authoritatively known.");
          console.log("   Run 'wet' → Settings → Configure manual weekly reset fallback to confirm your reset day.\n");
        } else {
          console.log(`\nWorking hours (${globalConfig.schedule.timezone === "local" ? "local time" : globalConfig.schedule.timezone}):`);
          console.log(formatWorkHoursPreview(globalConfig.schedule.work_hours));
          console.log("\n" + formatWaveTimelineTable(plan) + "\n");
        }
      } catch (err: any) {
        console.error("Probe error:", err.message);
        process.exit(1);
      }
    });

  // wet service <install|uninstall|status>
  program
    .command("service <action>")
    .description("Manage system background watcher service (systemd timer on Linux or cron fallback)")
    .action(async (action) => {
      if (action === "install") {
        const globalConfig = loadGlobalConfig();
        const res = await installBackgroundWatcher(globalConfig.schedule.watcher_interval_minutes);
        console.log(`✓ ${res.message}`);
        if (res.lingerWarning) {
          console.log(`\n${res.lingerWarning}`);
        }
      } else if (action === "uninstall") {
        const res = await uninstallBackgroundWatcher();
        console.log(`✓ ${res.message}`);
      } else if (action === "status") {
        const status = await getWatcherStatus();
        console.log(`Status: ${status.details} (Installed: ${status.installed}, Active: ${status.active ?? false})`);
      } else {
        console.error(`Unknown service action: ${action}. Use 'install', 'uninstall', or 'status'.`);
        process.exit(1);
      }
    });

  // wet init
  program
    .command("init")
    .description("Write a wet.config.yaml for this repository with the quality gates that were detected")
    .option("-f, --force", "Overwrite an existing wet.config.yaml")
    .action((opts) => {
      const root = requireRepoRoot();
      const configPath = path.join(root, "wet.config.yaml");
      if (fs.existsSync(configPath) && !opts.force) {
        console.error(`wet.config.yaml already exists in ${root}. Use 'wet init --force' to overwrite it.`);
        process.exit(1);
      }

      const gates = autoDetectQualityGates(root);
      const header = [
        "# WorthEveryToken project configuration.",
        "# Every key is optional: machine-wide defaults live in ~/.wet/config.yaml.",
        "#",
        "# quality_gates.commands are the checks every change must pass before it is committed",
        "# to the audit branch. Gates that fail on the untouched code are switched off automatically.",
        ""
      ].join("\n");
      const body = yaml.stringify({
        project: { base_branch: "auto", audit_branch_prefix: "ai-weekend-audit" },
        quality_gates: {
          auto_detect: gates.length === 0,
          commands: gates,
          gate_timeout_sec: 900
        }
      });
      const footer = [
        "",
        "# Optional per-project limits (defaults come from ~/.wet/config.yaml):",
        "# limits:",
        "#   max_total_tasks: 25          # tasks per audit pass",
        "#   task_timeout_sec: 1800       # wall clock for one task",
        "#   max_retries_per_task: 3      # repair attempts when a gate fails",
        "#   claude_max_turns_per_task: 80",
        ""
      ].join("\n");

      fs.writeFileSync(configPath, header + body + footer, "utf-8");
      ensureWetIgnored(root);

      console.log(`✓ Wrote ${configPath}`);
      if (gates.length > 0) {
        for (const g of gates) console.log(`  gate ${g.name}: ${g.cmd}`);
      } else {
        console.log("  No toolchain detected: add your checks under quality_gates.commands, otherwise changes are not verified.");
      }
    });

  // wet audit
  program
    .command("audit")
    .description("Run one read-only audit pass and add its findings to the backlog (no code is changed)")
    .option("--max-tasks <number>", "Maximum number of audit tasks to generate", parsePositiveInt)
    .option("-v, --verbose", "Show debug messages")
    .action(async (opts) => {
      narrate(opts.verbose);
      try {
        const root = requireRepoRoot();
        await withRunLock(root, async () => {
          const config = loadConfig(root);
          const globalConfig = loadGlobalConfig();
          const adapter = getAdapter(globalConfig.provider, globalConfig, config);
          const orchestrator = new Orchestrator(config, adapter, globalConfig);
          const backlog = await orchestrator.runAudit(opts.maxTasks);

          console.log(`\n--- Backlog after audit pass ${backlog.audit_passes} ---`);
          if (backlog.tasks.length > 0) {
            console.log(
              formatTable(
                backlog.tasks.map((t) => ({
                  ID: t.id,
                  Status: t.status,
                  Severity: t.severity,
                  Category: t.category,
                  Title: t.title
                }))
              )
            );
          } else {
            console.log("No executable task found.");
          }
          if (backlog.suggestions.length > 0) {
            console.log("\n--- Suggestions (need your decision, never applied automatically) ---");
            console.log(formatTable(backlog.suggestions.map((s) => ({ ID: s.id, Impact: s.impact, Area: s.area, Title: s.title }))));
          }
          console.log("\nRun 'wet run' to execute the tasks, 'wet report' for the full write-up.");
        });
      } catch (err: any) {
        console.error("Audit failed:", err.message);
        process.exit(1);
      }
    });

  // wet run
  program
    .command("run")
    .description("Run a session now: audit, fix, verify and commit on the audit branch")
    .option("--dry-run", "Verify configuration, repository and quality gates without spending tokens")
    .option("--workers <number>", "Number of parallel workers", parsePositiveInt)
    .option("--max-budget <usd>", "Stop when the notional cost reported by the provider reaches this amount", parseNonNegativeFloat)
    .option("--max-passes <number>", "Upper bound of audit passes for this cycle", parsePositiveInt)
    .option("--model <name>", "Model to use for this session")
    .option("--resume", "Accepted for compatibility: an existing backlog is always resumed")
    .option("-v, --verbose", "Show debug messages")
    .action(async (opts) => {
      if (!opts.dryRun || opts.verbose) narrate(opts.verbose);
      try {
        const root = requireRepoRoot();
        const session = async (): Promise<void> => {
          ensureWetIgnored(root);
          const result = await runManualSession(root, {
            dryRun: opts.dryRun,
            workers: opts.workers,
            maxBudget: opts.maxBudget,
            maxAuditPasses: opts.maxPasses,
            model: opts.model
          });
          if (opts.dryRun) {
            const config = loadConfig(root);
            console.log("✓ Dry run: configuration and repository are ready.");
            console.log(`  Works on: ${describeWork(config.work)}`);
            console.log(
              config.quality_gates.commands.length > 0
                ? `  Quality gates: ${config.quality_gates.commands.map((g) => g.cmd).join(" · ")}`
                : "  Quality gates: none (changes would not be verified automatically)"
            );
            return;
          }
          printWaveSummary(result, root);
        };
        await (opts.dryRun ? session() : withRunLock(root, session));
      } catch (err: any) {
        console.error("Execution error:", err.message);
        process.exit(1);
      }
    });

  // wet status
  program
    .command("status")
    .description("Show the schedule, the last known quota and the backlog (no provider call)")
    .action(async () => {
      const globalConfig = loadGlobalConfig();
      const machineState = loadMachineState();
      const project = machineState.activeProject;
      const watcher = await getWatcherStatus();

      console.log(`\n=== WorthEveryToken (wet) v${VERSION} Status ===`);
      console.log(`Active Provider: ${globalConfig.provider} (model: ${globalConfig.model_override}, effort: ${globalConfig.reasoning_effort})`);
      console.log(`Background Watcher: ${watcher.details}`);
      if (project) {
        console.log(`Scheduled Project: ${project.repoName} — ${formatStatusLabel(project.status)}`);
        console.log(`  Path: ${project.repoPath}`);
        try {
          if (fs.existsSync(project.repoPath)) console.log(`  Works On: ${describeWork(loadConfig(project.repoPath).work)}`);
        } catch (err: any) {
          console.log(`  Works On: ${err.message}`);
        }
        if (project.auditBranch) console.log(`  Audit Branch: ${project.auditBranch} (${project.auditPassCount} audit pass(es))`);
        if (project.lockedCycleResetAt) console.log(`  Cycle Resets: ${formatWhen(new Date(project.lockedCycleResetAt))}`);
        if (project.nextWakeAt) console.log(`  Next Wakeup: ${formatWhen(new Date(project.nextWakeAt))}`);
        if (project.lastTickAt) console.log(`  Last Check: ${formatWhen(new Date(project.lastTickAt))}${project.lastOutcome ? ` → ${project.lastOutcome}` : ""}`);
        if (project.lastRunError) console.log(`  Last Error: ${project.lastRunError}`);
        const yieldWarning = formatYieldWarning(project);
        if (yieldWarning) console.log(yieldWarning.split("\n").map((text) => `  ⚠ ${text}`).join("\n"));
      } else {
        console.log("Scheduled Project: None (run 'wet arm' inside a repository)");
      }

      console.log("\n=== Quota & Schedule ===");
      const last = machineState.lastKnownUsage;
      if (last && last.buckets.length > 0) {
        console.log(`Last read ${formatWhen(new Date(last.probedAt))} (source: ${last.source}):`);
        for (const b of last.buckets) console.log(`  - ${formatBucketLine(b)}`);
      } else {
        console.log(`Live quota: not reported by '${globalConfig.provider}'${last?.note ? ` (${last.note})` : ""}. Run 'wet probe' to retry.`);
        console.log(
          `Reset schedule: ${
            globalConfig.schedule.fallback_schedule_confirmed || !globalConfig.schedule.auto_detect_reset
              ? `${globalConfig.schedule.fallback_weekly_reset_day.toUpperCase()} at ${globalConfig.schedule.fallback_weekly_reset_time} (${globalConfig.schedule.timezone})`
              : "Unconfirmed (Fail-Closed active; configure in 'wet' -> Settings)"
          }`
        );
      }
      // Same plan the scheduler assumes: the configured tier, else the one the provider reported
      const tier = globalConfig.subscription_tier !== "auto" ? globalConfig.subscription_tier : (last?.plan ?? "auto");
      const engine = new CalibrationEngine();
      const describeRate = (rate: ReturnType<CalibrationEngine["getRateForProvider"]>): string =>
        `~${rate.rate}% of the cycle per rolling window (${rate.source === "observed" ? `measured, ${rate.samples} sample(s)` : "preset"})`;
      // A provider with one quota per model group (agy) measures each group on its own, as the planner does
      const topology = last && last.buckets.length > 0 ? classifyTopology(last.buckets) : null;
      const pools = topology?.type === "MULTI_BUCKET_CASCADE" ? (topology.pools ?? []).filter((pool) => pool.model) : [];
      if (pools.length > 0) {
        console.log("Burn rate:");
        for (const pool of pools) {
          console.log(`  - ${pool.model}: ${describeRate(engine.getRateForProvider(globalConfig.provider, tier, pool.model))}`);
        }
      } else {
        console.log(`Burn rate: ${describeRate(engine.getRateForProvider(globalConfig.provider, tier))}`);
      }

      const root = resolveGitRoot(process.cwd()) ?? project?.repoPath;
      if (!root) return;
      const tasksPath = path.join(getWetDir(root), "tasks.json");
      const backlog = loadBacklog(tasksPath);
      console.log(`\n=== Backlog (${root}) ===`);
      const openSuggestions = countOpenSuggestions(root);
      if (!backlog) {
        console.log(`No backlog at ${tasksPath}. It is created by the first wave (or by 'wet audit' / 'wet run').`);
        if (openSuggestions > 0) console.log(`Suggestions for your review: ${openSuggestions} ('wet suggestions')`);
        return;
      }
      const count = (status: string): number => backlog.tasks.filter((t) => t.status === status).length;
      console.log(
        `Tasks: ${backlog.tasks.length} total · ${count("completed")} completed · ${count("pending") + count("in_progress")} pending · ${count("failed")} failed · ${count("skipped")} skipped`
      );
      console.log(`Suggestions for your review: ${openSuggestions}${openSuggestions > 0 ? " ('wet suggestions')" : ""}`);
      console.log(`Audit branch: ${backlog.audit_branch} · audit passes: ${backlog.audit_passes}`);
      for (const line of formatBaseState(backlog)) console.log(line);
      const report = Reporter.findLatestReport(getWetDir(root));
      if (report) console.log(`Latest report: ${report}`);
    });

  // wet report
  program
    .command("report")
    .description("Generate and output final markdown report")
    .action(() => {
      const root = resolveGitRoot(process.cwd()) ?? process.cwd();
      const wetDir = getWetDir(root);
      const tasksPath = path.join(wetDir, "tasks.json");
      const backlog = loadBacklog(tasksPath);
      if (!backlog) {
        // Between two cycles there is no backlog, but the report of the last one is still there
        const latest = Reporter.findLatestReport(wetDir);
        if (!latest) {
          console.error(`No backlog and no report found in ${wetDir}`);
          process.exit(1);
        }
        console.log(`✓ Report of the last cycle: ${latest}\n`);
        console.log(fs.readFileSync(latest, "utf-8"));
        return;
      }

      const reportPath = Reporter.saveReport(
        { auditBranch: backlog.audit_branch, backlog, provider: loadGlobalConfig().provider, config: loadConfig(root) },
        wetDir
      );

      console.log(`✓ Report generated: ${reportPath}`);
      const content = fs.readFileSync(reportPath, "utf-8");
      console.log("\n" + content);
    });

  // wet suggestions
  program
    .command("suggestions [ids...]")
    .description("List the improvements waiting for your decision (with ids: their details), or record what you decided")
    .option("--reject <ids...>", "Never raise these again (for example: --reject S-004 S-010)")
    .option("--done <ids...>", "Close these: you took care of them")
    .option("--reopen <ids...>", "Put these back among the open ones")
    .option("--all", "List the rejected and closed ones too")
    .action((ids: string[], opts: { reject?: string[]; done?: string[]; reopen?: string[]; all?: boolean }) => {
      const wetDir = getWetDir(requireRepoRoot());
      const splitIds = (list: string[] = []): string[] => list.flatMap((id) => id.split(",")).map((id) => id.trim().toUpperCase()).filter(Boolean);
      const changes = [
        { ids: splitIds(opts.reject), status: "rejected" as const },
        { ids: splitIds(opts.done), status: "done" as const },
        { ids: splitIds(opts.reopen), status: "open" as const }
      ].filter((c) => c.ids.length > 0);
      if (changes.length > 0) {
        const missing = updateMemory(wetDir, (memory) => changes.flatMap((c) => setSuggestionStatus(memory, c.ids, c.status)));
        for (const c of changes) {
          const found = c.ids.filter((id) => !missing.includes(id));
          if (found.length > 0) console.log(`✓ ${c.status}: ${found.join(", ")}`);
        }
        if (missing.length > 0) {
          console.error(`Unknown suggestion: ${missing.join(", ")} (see 'wet suggestions --all')`);
          process.exitCode = 1;
        }
        return;
      }

      const all = loadMemory(wetDir).suggestions;
      const wanted = splitIds(ids);
      if (wanted.length > 0) {
        for (const id of wanted) {
          const s = all.find((item) => item.id === id);
          if (!s) {
            console.error(`Unknown suggestion: ${id} (see 'wet suggestions --all')`);
            process.exitCode = 1;
            continue;
          }
          console.log(`\n${s.id} · ${s.title}`);
          console.log(`  ${s.status} · area ${s.area} · impact ${s.impact} · effort ${s.effort}`);
          if (s.files.length > 0) console.log(`  Files: ${s.files.join(", ")}`);
          if (s.rationale) console.log(`  Why: ${s.rationale}`);
          if (s.proposal) console.log(`  Proposal: ${s.proposal}`);
          for (const r of s.also_reported) console.log(`  Also reported as: ${r.title}${r.proposal ? `. ${r.proposal}` : ""}`);
          if (s.related_tasks.length > 0) console.log(`  Already worked on by: ${s.related_tasks.join(", ")} (check what is left of it)`);
        }
        return;
      }
      const order = { high: 0, medium: 1, low: 2 };
      const listed = all.filter((s) => opts.all || s.status === "open").sort((a, b) => order[a.impact] - order[b.impact]);
      if (listed.length === 0) {
        console.log(all.length > 0 ? "No suggestion is waiting for your decision ('--all' lists the closed ones)." : "No suggestions yet.");
        return;
      }
      console.log(
        formatTable(
          listed.map((s) => ({
            ID: s.id,
            ...(opts.all ? { Status: s.status } : {}),
            Impact: s.impact,
            Effort: s.effort,
            Title: s.title,
            "Worked on by": s.related_tasks.join(", ")
          }))
        )
      );
      console.log("\n'wet suggestions S-001' shows the details · --reject <ids>: never raise them again · --done <ids>: you took care of them");
    });

  // wet cleanup
  program
    .command("cleanup")
    .description("Clean up orphan worktrees and temporary branches")
    .action(async () => {
      const root = requireRepoRoot();
      const config = loadConfig(root);
      const gitManager = new GitManager({
        repoRoot: config.project.root,
        baseBranch: config.project.base_branch,
        auditBranchPrefix: config.project.audit_branch_prefix,
        worktreeDir: config.project.worktree_dir
      });

      // A running wave is working in those very worktrees
      await withRunLock(root, () => gitManager.cleanupAll());
      console.log("✓ Successfully cleaned up worktrees and temporary branches.");
    });

  // wet doctor
  program
    .command("doctor")
    .description("Check that everything wet needs is in place (provider CLI, quota probe, watcher, project)")
    .action(async () => {
      let failures = 0;
      const ok = (msg: string) => console.log(`✓ ${msg}`);
      const warn = (msg: string) => console.log(`! ${msg}`);
      const fail = (msg: string) => {
        failures++;
        console.log(`✗ ${msg}`);
      };

      const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
      if (major >= 20) ok(`Node.js ${process.versions.node}`);
      else fail(`Node.js ${process.versions.node}: version 20 or newer is required`);

      let globalConfig;
      try {
        globalConfig = loadGlobalConfig();
        ok(`Configuration ${getGlobalConfigPath()} (provider: ${globalConfig.provider})`);
      } catch (err: any) {
        fail(err.message);
        process.exit(1);
      }

      const adapter = getAdapter(globalConfig.provider, globalConfig);
      const installed = await adapter.checkInstalled();
      if (installed.available) ok(`Provider CLI '${globalConfig.provider}' found (${installed.version ?? "unknown version"})`);
      else fail(`Provider CLI '${globalConfig.provider}' is not installed or not in PATH`);

      let hoursUntilReset: number | null = null;
      if (installed.available) {
        const usage = await adapter.probeUsage();
        const assessment = assessSchedule({ globalConfig, machineState: loadMachineState(), usage });
        if (assessment.cycleResetAt) hoursUntilReset = Math.max(0, (assessment.cycleResetAt.getTime() - Date.now()) / 3600_000);
        if (usage.buckets.length > 0) {
          ok(`Quota probe works (${formatTopologyLabel(assessment.topology.type)})`);
          for (const b of usage.buckets) console.log(`    ${formatBucketLine(b)}`);
        } else if (assessment.bucketsOrigin === "manual_schedule") {
          warn(`The provider does not report its quota (${usage.note ?? "no data"}): using your confirmed reset schedule`);
        } else {
          fail(
            `Quota cannot be read (${usage.note ?? "no data"}) and no reset schedule is confirmed: wet stays fail-closed. Confirm one in 'wet' → Settings.`
          );
        }
        console.log(`    Plan: ${assessment.plan.action} — ${assessment.plan.summary}`);
      }

      const watcher = await getWatcherStatus();
      if (watcher.active) ok(`Background watcher: ${watcher.details}`);
      else warn("Background watcher is not installed: nothing runs by itself ('wet service install')");

      const project = loadMachineState().activeProject;
      if (!project) {
        warn("No project is armed ('wet arm' inside a repository)");
      } else if (!fs.existsSync(project.repoPath) || !resolveGitRoot(project.repoPath)) {
        fail(`Armed project ${project.repoPath} is missing or not a Git repository`);
      } else {
        ok(`Armed project: ${project.repoName} — ${formatStatusLabel(project.status)}`);
        try {
          const projectConfig = loadConfig(project.repoPath);
          ok(`Works on: ${describeWork(projectConfig.work)}`);
          const gates = projectConfig.quality_gates.commands;
          if (gates.length > 0) ok(`Quality gates: ${gates.map((g) => g.cmd).join(" · ")}`);
          else warn("No quality gate detected for the armed project: changes would not be verified automatically");
          if (globalConfig.provider === "agy" && projectConfig.agy.use_pty) {
            await loadNodePty().then(
              () => ok("node-pty loads (needed by agy.use_pty)"),
              (err: Error) => fail(err.message)
            );
          }
        } catch (err: any) {
          fail(err.message);
        }
        if (project.lastRunError) warn(`Last error: ${project.lastRunError}`);

        // What would keep a wave from starting right now
        const activity = await checkUserActivity(project.repoPath, globalConfig.provider, globalConfig, hoursUntilReset);
        if (!activity.active) ok("Nothing in the way: a wave could start now");
        else if (activity.reason?.startsWith("Outside the working hours")) ok(`Working hours: ${describeWorkHours(globalConfig.schedule.work_hours)} (now outside them)`);
        else warn(`wet would step aside now: ${activity.reason}${activity.detail ? `: ${activity.detail}` : ""}`);
        const yieldWarning = formatYieldWarning(project);
        if (yieldWarning) warn(yieldWarning.replace("\n", "\n  "));
      }

      console.log(failures === 0 ? "\nAll essential checks passed." : `\n${failures} problem(s) need attention.`);
      if (failures > 0) process.exitCode = 1;
    });

  program.parseAsync(process.argv).catch((err) => {
    console.error("Error:", err?.message || String(err));
    process.exit(1);
  });
}
