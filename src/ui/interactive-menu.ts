import * as p from "@clack/prompts";
import pc from "picocolors";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { execa } from "execa";
import {
  hasGlobalConfig,
  getGlobalConfigPath,
  loadGlobalConfig,
  saveGlobalConfig,
  loadMachineState,
  armProject,
  disarmProject,
  updateLastKnownUsage,
  updateActiveProject,
  tryAcquireRunLock,
  releaseRunLock,
  updateMachineState
} from "../config/global-store.js";
import { WorkHoursSchema, type ProviderId, type WetConfig, type WetGlobalConfig, type WorkHours } from "../config/schema.js";
import { WORK_HOURS_PRESETS, describeWorkHours, parseRangeList } from "../scheduler/work-hours.js";
import { getAdapter } from "../adapters/registry.js";
import type { UsageSnapshot } from "../adapters/agent-adapter.js";
import { assessSchedule, fromLastKnownUsage, toLastKnownUsage } from "../scheduler/planning.js";
import { classifyTopology } from "../scheduler/quota-topology.js";
import {
  installBackgroundWatcher,
  uninstallBackgroundWatcher,
  getWatcherStatus
} from "../scheduler/service-installer.js";
import {
  formatHeaderBanner,
  formatWaveTimelineTable,
  formatUsageReport,
  formatTopologyLabel,
  formatStatusLabel,
  formatPlanPreview,
  formatWorkHoursPreview,
  formatWhen
} from "./formatters.js";
import type { WavePlan } from "../scheduler/wave-planner.js";
import { loadConfig, getWetDir } from "../config/loader.js";
import { describeWork } from "../core/work-scope.js";
import { chooseEffort, chooseModel, chooseModelAndEffort } from "./model-setup.js";
import { chooseWork } from "./work-setup.js";
import { runManualSession } from "../core/manual-run.js";
import { Reporter } from "../telemetry/reporter.js";
import { getVersion } from "../utils/version.js";
import { resolveGitRoot, ensureWetIgnored } from "../utils/git-root.js";
import { setConsoleLogLevel } from "../utils/logger.js";

async function isCommandAvailable(cmd: string): Promise<boolean> {
  try {
    await execa(cmd, ["--version"], { timeout: 15_000, stdin: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** What will happen from here on without any further action: shown once a repository is armed. */
export function describeNextSteps(params: {
  plan: WavePlan;
  watcherActive: boolean;
  intervalMinutes: number;
  /** Tells the branch and what it works on */
  config?: WetConfig;
}): string {
  const { plan } = params;
  const lines: string[] = [];
  // Every line fits an 80-column terminal inside the note's frame
  lines.push(
    params.watcherActive
      ? `• wet checks your quota every ${params.intervalMinutes} minutes (that costs no tokens).`
      : pc.yellow("• The background watcher is NOT installed: nothing starts by itself.\n  Install it with 'wet service install'.")
  );

  if (params.config) {
    const work = describeWork(params.config.work);
    lines.push(`• Works on: ${work.length > 60 ? `${work.slice(0, 59)}…` : work}`);
  }

  const nextWave = plan.timeline[0];
  const waves = `${plan.wavesNeeded} wave${plan.wavesNeeded === 1 ? "" : "s"}`;
  switch (plan.action) {
    case "FAIL_CLOSED_UNKNOWN_RESET":
      lines.push(
        plan.untouched
          ? "• The quota has not been used since its reset: its clock starts at the\n  first use, and wet plans from there. Nothing expires until then."
          : pc.yellow("• It does not know when your quota resets, so it will not start.\n  Confirm the reset day: wet → Settings.")
      );
      break;
    case "WAIT_UNTIL_START":
      lines.push(`• First wave: ${formatWhen(plan.plannedStartAt)} (${waves} planned before the reset).`);
      break;
    case "START_WAVE_NOW":
      lines.push(
        nextWave && !nextWave.due
          ? `• There is quota to use: the first wave starts ${formatWhen(nextWave.plannedStartAt)}.`
          : "• There is quota to use now: the first wave starts at the next check,\n  as soon as you are not working here."
      );
      break;
    case "WAIT_WINDOW_UNLOCK":
      lines.push(`• The rolling window is used up: work starts when it resets\n  (${formatWhen(plan.nextWakeAt)}).`);
      break;
    default:
      lines.push("• Nothing is left to use in this quota cycle: work starts in the next one.");
  }
  if ((plan.expectedUnusedPct ?? 0) >= 1) {
    lines.push(pc.yellow(`• Little time is left before the reset: about ${plan.expectedUnusedPct}% will expire this time.`));
  }
  lines.push(
    params.config?.work.autonomy === "report"
      ? "• It only reports: no file of yours is changed."
      : `• Changes go to the branch ${params.config?.project.audit_branch_prefix ?? "ai-weekend-audit"}-<date>.`
  );
  lines.push("• Your checkout and your branches are never touched.");
  lines.push("• 'wet status' shows what happened, 'wet report' the results.");
  lines.push("• Run 'wet' again to pause, disarm or change settings.");
  return lines.join("\n");
}

/** Title of the closing note: "automatic" is only promised when the watcher is really there. */
function armedTitle(repoName: string, watcherActive: boolean): string {
  return watcherActive ? `"${repoName}" is armed: the rest is automatic` : `"${repoName}" is armed, but nothing will start yet`;
}

/** Installs the background watcher and reports the outcome; a failure is explained, not thrown. */
async function installWatcherWithFeedback(intervalMinutes: number): Promise<boolean> {
  const s = p.spinner();
  s.start("Installing background watcher...");
  try {
    const res = await installBackgroundWatcher(intervalMinutes);
    s.stop(res.message);
    if (res.lingerWarning) {
      p.note(res.lingerWarning, "Notice for SSH Sessions");
    }
    return true;
  } catch (err: any) {
    s.stop("The background watcher could not be installed.");
    // What the system said is more useful than the command that failed
    const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
    const reason = stderr || err?.shortMessage || err?.message || String(err);
    p.note(
      `${reason}\n\nNothing will start by itself until the watcher is installed.\nFix the problem, then run: wet service install`,
      "Watcher not installed"
    );
    return false;
  }
}

const sameRanges = (a: string[], b: string[]): boolean => a.length === b.length && a.every((range, i) => range === b[i]);

/**
 * Asks when wet may work (every other hour stays free for the user), shows the week and what wet
 * would do with the quota left right now, and returns the hours the user confirmed (null: cancelled).
 */
export async function chooseWorkHours(params: {
  globalConfig: WetGlobalConfig;
  usage: UsageSnapshot | null;
  step?: string;
}): Promise<WorkHours | null> {
  let current = params.globalConfig.schedule.work_hours;
  for (;;) {
    const hasDayExceptions = (["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const).some((day) => current[day] !== undefined);
    const matching = hasDayExceptions
      ? undefined
      : WORK_HOURS_PRESETS.find((preset) => sameRanges(preset.hours.weekdays, current.weekdays) && sameRanges(preset.hours.weekend, current.weekend));
    const choice = await p.select({
      message: `${params.step ? `${params.step} — ` : ""}When may wet work? The other hours stay free for you.`,
      options: [
        ...WORK_HOURS_PRESETS.map((preset) => ({ value: preset.id, label: preset.label, hint: preset.hint })),
        { value: "custom", label: "Custom hours", hint: "your own ranges for weekdays and for the weekend" }
      ],
      initialValue: matching?.id ?? "custom"
    });
    if (p.isCancel(choice)) return null;

    let weekdays: string[];
    let weekend: string[];
    const preset = WORK_HOURS_PRESETS.find((candidate) => candidate.id === choice);
    if (preset) {
      ({ weekdays, weekend } = preset.hours);
    } else {
      const validate = (value: string | undefined) => {
        try {
          parseRangeList(value ?? "");
          return undefined;
        } catch (err: any) {
          return `${err?.message ?? err}. Example: 22:00-08:00, 12:00-14:00 (or none)`;
        }
      };
      const weekdayText = await p.text({
        message: "Monday to Friday: when may wet work? (e.g. 22:00-08:00, 12:00-14:00; none = never)",
        initialValue: current.weekdays.join(", ") || "none",
        validate
      });
      if (p.isCancel(weekdayText)) return null;
      const weekendText = await p.text({
        message: "Saturday and Sunday: when may wet work? (00:00-24:00 = all day; none = never)",
        initialValue: current.weekend.join(", ") || "none",
        validate
      });
      if (p.isCancel(weekendText)) return null;
      weekdays = parseRangeList(weekdayText);
      weekend = parseRangeList(weekendText);
    }

    const anytime = await p.select({
      message: "Close to the reset, may wet also work outside these hours, so the quota is not lost?",
      options: [
        { value: 6, label: "Yes, in the last 6 hours", hint: "recommended" },
        { value: 12, label: "Yes, in the last 12 hours" },
        { value: 0, label: "No, never outside these hours", hint: "what is left then expires" }
      ],
      initialValue: [0, 6, 12].includes(current.anytime_before_reset_hours) ? current.anytime_before_reset_hours : 6
    });
    if (p.isCancel(anytime)) return null;

    // The shared hours are set in the configuration file only: choosing the others must not lose them
    const hours = WorkHoursSchema.parse({
      weekdays,
      weekend,
      anytime_before_reset_hours: anytime,
      ...(current.shared ? { shared: current.shared } : {})
    });
    p.note(formatWorkHoursPreview(hours), "Your week");
    if (params.usage) {
      const { plan } = assessSchedule({
        globalConfig: { ...params.globalConfig, schedule: { ...params.globalConfig.schedule, work_hours: hours } },
        machineState: loadMachineState(),
        usage: params.usage
      });
      p.note(formatPlanPreview(plan), "What wet would do with the quota left now");
    }

    const accept = await p.confirm({ message: "Use these hours?", initialValue: true });
    if (p.isCancel(accept)) return null;
    if (accept) return hours;
    current = hours;
  }
}

export async function runFirstRunWizard(): Promise<{ globalConfig: WetGlobalConfig; armed: boolean }> {
  p.intro(pc.bold(pc.cyan(`Welcome to WorthEveryToken (wet) v${getVersion()} — Initial Setup`)));

  const s = p.spinner();
  s.start("Detecting installed AI CLIs in PATH...");

  const [hasClaude, hasCodex, hasAgy, hasGemini] = await Promise.all([
    isCommandAvailable("claude"),
    isCommandAvailable("codex"),
    isCommandAvailable("agy"),
    isCommandAvailable("gemini")
  ]);

  s.stop("Detection complete.");

  const providerOptions = [
    {
      value: "claude" as ProviderId,
      label: `Anthropic Claude Code ${hasClaude ? pc.green("(installed ✓)") : pc.dim("(not found)")}`,
      hint: "Claude Pro / Max subscriptions"
    },
    {
      value: "codex" as ProviderId,
      label: `OpenAI Codex CLI ${hasCodex ? pc.green("(installed ✓)") : pc.dim("(not found)")}`,
      hint: "ChatGPT Plus / Pro subscriptions"
    },
    {
      value: "agy" as ProviderId,
      label: `Google Antigravity CLI (agy) ${hasAgy ? pc.green("(installed ✓)") : pc.dim("(not found)")}`,
      hint: "Google AI Pro / Ultra subscriptions"
    },
    {
      value: "gemini" as ProviderId,
      label: `Google Gemini CLI ${hasGemini ? pc.green("(installed ✓)") : pc.dim("(not found)")}`,
      hint: "No live quota: needs a confirmed reset schedule"
    },
    {
      value: "custom" as ProviderId,
      label: "Custom Provider (generic external CLI)",
      hint: "Configurable with custom CLI commands"
    }
  ];

  // Step 1: Choose single active provider
  const globalConfig = loadGlobalConfig();
  // Run again from Settings: the provider in use is where the choice starts from
  const defaultProvider = hasGlobalConfig() ? globalConfig.provider : hasClaude ? "claude" : hasCodex ? "codex" : hasAgy ? "agy" : hasGemini ? "gemini" : "claude";

  const selectedProvider = await p.select({
    message: "Step 1 — Choose the active AI subscription to optimize:",
    options: providerOptions,
    initialValue: defaultProvider
  });

  if (p.isCancel(selectedProvider)) {
    p.cancel("Setup cancelled.");
    process.exit(0);
  }

  // The name of a model means nothing to another provider
  if (globalConfig.provider !== selectedProvider) globalConfig.model_override = "auto";
  globalConfig.provider = selectedProvider as ProviderId;
  if (globalConfig.provider === "custom" && !globalConfig.custom_provider) {
    p.note(
      `A custom provider is described by hand: add a custom_provider section to\n${getGlobalConfigPath()}\n(binary, audit_args, exec_args, optionally usage_cmd; the README has an example).\nUntil then no session can run.`,
      "Custom provider needs its commands"
    );
  }

  // A provider described by hand takes its model from its own command line: one step less
  const steps = globalConfig.provider === "custom" ? 4 : 5;

  // Step 2: Auto-detect live quota and topology
  s.start(`Step 2/${steps} — Detecting quota, buckets, and topology for ${selectedProvider}...`);
  const adapter = getAdapter(globalConfig.provider, globalConfig);
  const usage = await adapter.probeUsage();
  s.stop("Live detection complete.");

  updateLastKnownUsage(toLastKnownUsage(usage));

  const topology = classifyTopology(usage.buckets);
  const topologyLabel = formatTopologyLabel(topology.type);

  if (usage.weeklyResetAt || usage.window5hResetAt || usage.buckets.length > 0) {
    const resetText = usage.weeklyResetAt
      ? formatWhen(usage.weeklyResetAt)
      : usage.window5hResetAt
        ? formatWhen(usage.window5hResetAt)
        : "window active";
    const pctText =
      usage.weeklyUsedPct !== null
        ? `${usage.weeklyUsedPct}% (remaining ${(100 - usage.weeklyUsedPct).toFixed(0)}%)`
        : usage.window5hUsedPct !== null
          ? `${usage.window5hUsedPct}% rolling`
          : "detected";
    p.note(
      `Topology: ${pc.magenta(topologyLabel)}\nDetected reset: ${pc.cyan(resetText)}\nQuota used: ${pc.yellow(pctText)}`,
      "Topology and Quota detected successfully ✓"
    );
  } else {
    p.note(
      `${usage.note ? `${usage.note}\n` : ""}The CLI did not report when the quota resets. wet never burns tokens without knowing that:\nconfirm the day and time your subscription resets, or nothing will run.`,
      "Reset Timestamp Not Detected Live"
    );

    const confirmFallback = await p.confirm({
      message: `Would you like to confirm a weekly reset schedule (default: ${globalConfig.schedule.fallback_weekly_reset_day.toUpperCase()} at ${globalConfig.schedule.fallback_weekly_reset_time})?`,
      initialValue: true
    });

    if (confirmFallback && !p.isCancel(confirmFallback)) {
      const resetDay = await p.select({
        message: "Choose weekly subscription reset day:",
        options: [
          { label: "Monday (mon)", value: "mon" },
          { label: "Tuesday (tue)", value: "tue" },
          { label: "Wednesday (wed)", value: "wed" },
          { label: "Thursday (thu)", value: "thu" },
          { label: "Friday (fri)", value: "fri" },
          { label: "Saturday (sat)", value: "sat" },
          { label: "Sunday (sun)", value: "sun" }
        ],
        initialValue: globalConfig.schedule.fallback_weekly_reset_day
      });
      if (!p.isCancel(resetDay)) {
        globalConfig.schedule.fallback_weekly_reset_day = resetDay as any;
      }
      const resetTime = await p.text({
        message: "Enter weekly reset time (HH:MM):",
        initialValue: globalConfig.schedule.fallback_weekly_reset_time,
        validate: (val) =>
          typeof val === "string" && /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/.test(val)
            ? undefined
            : "Please enter HH:MM format (e.g. 08:00)"
      });
      if (!p.isCancel(resetTime)) {
        globalConfig.schedule.fallback_weekly_reset_time = resetTime;
      }
      globalConfig.schedule.fallback_schedule_confirmed = true;
      p.note(
        `Reset locked to every ${globalConfig.schedule.fallback_weekly_reset_day.toUpperCase()} at ${globalConfig.schedule.fallback_weekly_reset_time}. Level 5 Zero-Bleed Hard Stop armed at -${globalConfig.schedule.hard_stop_before_reset_minutes}m pre-reset.`,
        "Fallback Schedule Confirmed ✓"
      );
    }
  }

  // Step 3: the model, one Enter for the best there is
  if (globalConfig.provider !== "custom") {
    const model = await chooseModelAndEffort({ globalConfig, usage, step: `Step 3/${steps}` });
    if (model === null) {
      p.cancel("Setup cancelled.");
      process.exit(0);
    }
    Object.assign(globalConfig, model);
  }

  // The hours that belong to wet, with a preview of what it would do
  const hours = await chooseWorkHours({ globalConfig, usage, step: `Step ${steps - 1}/${steps}` });
  if (hours === null) {
    p.cancel("Setup cancelled.");
    process.exit(0);
  }
  globalConfig.schedule.work_hours = hours;

  // The background watcher is what makes everything else automatic
  const installWatcher = await p.confirm({
    message: `Step ${steps}/${steps} — Install the background watcher (it starts the work by itself)?`,
    initialValue: true
  });

  if (p.isCancel(installWatcher)) {
    p.cancel("Setup cancelled.");
    process.exit(0);
  }

  saveGlobalConfig(globalConfig);

  if (installWatcher) {
    await installWatcherWithFeedback(globalConfig.schedule.watcher_interval_minutes);
  }
  const watcherActive = (await getWatcherStatus()).active === true;

  const repoRoot = resolveGitRoot(process.cwd());
  const before = loadMachineState().activeProject;
  let armed = repoRoot !== null && before?.repoPath === repoRoot;
  if (repoRoot && !before) {
    const arm = await p.confirm({
      message: `Work on this repository (${path.basename(repoRoot)}) before the next reset?`,
      initialValue: true
    });
    if (arm === true) {
      if (await chooseWork(repoRoot)) {
        armProject(repoRoot, { forceReplace: false });
        ensureWetIgnored(repoRoot);
        armed = true;
      } else {
        p.note("Run 'wet' here again when you want to choose what it works on.", "This repository is not armed");
      }
    }
  } else if (!repoRoot) {
    p.note("To choose the repository to work on: cd into it and run 'wet' again.", "No repository here");
  }
  if (repoRoot && armed) {
    const { plan } = assessSchedule({ globalConfig, machineState: loadMachineState(), usage });
    p.note(
      describeNextSteps({
        plan,
        watcherActive,
        intervalMinutes: globalConfig.schedule.watcher_interval_minutes,
        config: loadConfig(repoRoot)
      }),
      armedTitle(path.basename(repoRoot), watcherActive)
    );
  }

  p.outro(pc.green(`WorthEveryToken v${getVersion()} configured successfully!`));
  return { globalConfig, armed };
}

/** What the armed project is worked on for, or null when its configuration cannot be read. */
function armedWork(repoPath: string | undefined): string | null {
  if (!repoPath || !fs.existsSync(repoPath)) return null;
  try {
    return describeWork(loadConfig(repoPath).work);
  } catch {
    return null;
  }
}

/** A cycle that was over because nothing was left to do has something to do again. */
function reopenCycle(repoRoot: string): void {
  const project = loadMachineState().activeProject;
  if (project?.repoPath !== repoRoot || project.status !== "completed_cycle") return;
  // Without the lock the next check treats the project as just armed: a finished backlog is set aside
  updateActiveProject({ status: "armed", nextWakeAt: null, lockedCycleResetAt: null });
}

export async function runInteractiveMenu(): Promise<void> {
  if (!hasGlobalConfig()) {
    const setup = await runFirstRunWizard();
    // Set up and armed: there is nothing left to choose
    if (setup.armed) return;
  }

  const globalConfig = loadGlobalConfig();
  const machineState = loadMachineState();
  const cwd = process.cwd();
  const repoRoot = resolveGitRoot(cwd);
  const projectConfig = repoRoot ? loadConfig(repoRoot) : undefined;
  const adapter = getAdapter(globalConfig.provider, globalConfig, projectConfig);
  const topModel = adapter.getTopModelProfile(globalConfig);
  const watcherStatus = await getWatcherStatus();

  // Live quota (costs no tokens); the last known figures are the fallback
  const spinner = p.spinner();
  spinner.start(`Reading ${globalConfig.provider} quota...`);
  let usage: UsageSnapshot;
  let quotaNote: string | null = null;
  try {
    usage = await adapter.probeUsage();
  } catch (err: any) {
    usage = {
      provider: globalConfig.provider,
      probedAt: new Date(),
      source: "fallback_manual",
      buckets: [],
      weeklyUsedPct: null,
      weeklyResetAt: null,
      window5hUsedPct: null,
      window5hResetAt: null,
      note: err?.message || String(err)
    };
  }
  spinner.stop(usage.buckets.length > 0 ? "Quota read." : "The provider did not report its quota.");
  if (usage.buckets.length > 0) {
    updateLastKnownUsage(toLastKnownUsage(usage));
  }

  const assessment = assessSchedule({ globalConfig, machineState, usage });
  const { topology, plan } = assessment;
  let displayUsage = usage;
  if (assessment.bucketsOrigin === "last_known" && machineState.lastKnownUsage) {
    displayUsage = fromLastKnownUsage(machineState.lastKnownUsage);
    quotaNote = `Live probe failed: showing the reading of ${formatWhen(displayUsage.probedAt)}`;
  } else if (assessment.bucketsOrigin === "manual_schedule") {
    quotaNote = `Planning on your confirmed reset schedule (${globalConfig.schedule.fallback_weekly_reset_day.toUpperCase()} ${globalConfig.schedule.fallback_weekly_reset_time})`;
  } else if (usage.buckets.length === 0 && usage.note) {
    quotaNote = usage.note;
  }

  // Display banner
  console.log(
    formatHeaderBanner({
      provider: globalConfig.provider,
      model: plan.selectedModel ?? topModel.model,
      usage: displayUsage,
      activeProject: machineState.activeProject,
      work: armedWork(machineState.activeProject?.repoPath),
      watcher: watcherStatus,
      plan,
      topologyType: topology.type,
      quotaNote
    })
  );

  const armed = machineState.activeProject;
  const isPaused = armed?.status === "paused";
  const armedHere = Boolean(armed && repoRoot && armed.repoPath === repoRoot);

  const action = await p.select({
    message: "What would you like to do?",
    // Labels and hints are kept short enough for an 80-column terminal
    options: [
      {
        value: "arm",
        label: armedHere ? "1. This repository is armed ✓ (show what happens next)" : "1. Arm this repository",
        hint: armedHere
          ? undefined
          : repoRoot
            ? path.basename(repoRoot)
            : "not a Git repository: cd into one first"
      },
      {
        value: "work",
        label: "2. Choose what wet works on here",
        hint: projectConfig ? describeWork(projectConfig.work).slice(0, 42) : "not a Git repository"
      },
      {
        value: "run_now",
        label: "3. Run a session now (audit + fix)",
        hint: "without waiting for the schedule"
      },
      {
        value: "view_plan",
        label: "4. View the wave plan and the quota",
        hint: "quota buckets, timeline, measured burn rate"
      },
      {
        value: "view_report",
        label: "5. Show the latest report",
        hint: ".wet/REPORT-*.md"
      },
      {
        value: "pause_resume",
        label: isPaused ? "6. Resume the paused project" : "6. Pause the armed project",
        hint: armed ? (isPaused ? armed.repoName : `${armed.repoName}: kept, but no wave starts`) : "none armed"
      },
      {
        value: "disarm",
        label: "7. Disarm the armed project",
        hint: armed ? armed.repoName : "none armed"
      },
      {
        value: "settings",
        label: "8. Settings",
        hint: "provider, model, reset schedule, background watcher"
      },
      {
        value: "exit",
        label: "9. Exit"
      }
    ]
  });

  if (p.isCancel(action) || action === "exit") {
    p.outro("Goodbye!");
    return;
  }

  switch (action) {
    case "arm": {
      if (!repoRoot) {
        p.note("Current directory is not a Git repository. Navigate to a Git repo before arming.", "Error");
        return;
      }

      if (armed && !armedHere) {
        const replace = await p.confirm({
          message: `The active project is currently "${armed.repoName}" (${armed.repoPath}).\nDo you want to disarm it and schedule this directory?`,
          initialValue: false
        });
        if (!replace || p.isCancel(replace)) {
          p.outro("Previous schedule preserved unchanged.");
          return;
        }
      }

      let config = loadConfig(repoRoot);
      if (!armedHere) {
        const chosen = await chooseWork(repoRoot);
        if (!chosen) {
          p.outro("Nothing was changed: this repository is not armed.");
          return;
        }
        config = chosen;
        armProject(repoRoot, { forceReplace: Boolean(armed) });
      }

      // Keep wet's working directory out of `git status` without touching tracked files
      ensureWetIgnored(repoRoot);

      const gates = config.quality_gates.commands;
      if (config.work.autonomy !== "report") {
        p.note(
          gates.length > 0
            ? gates.map((g) => `• ${g.name}: ${g.cmd}`).join("\n")
            : "No toolchain detected: changes will NOT be verified automatically.\nRun 'wet init' and add your checks under quality_gates.commands.",
          "Quality gates for this project"
        );
      }
      // Without the watcher nothing would ever start: offer it right here
      let watcherActive = watcherStatus.active === true;
      if (!watcherActive) {
        const install = await p.confirm({
          message: "The background watcher is not installed: nothing would start by itself. Install it?",
          initialValue: true
        });
        if (install === true) {
          await installWatcherWithFeedback(globalConfig.schedule.watcher_interval_minutes);
          watcherActive = (await getWatcherStatus()).active === true;
        }
      }

      p.note(
        describeNextSteps({
          plan,
          watcherActive,
          intervalMinutes: globalConfig.schedule.watcher_interval_minutes,
          config
        }),
        armedHere && armed
          ? `"${path.basename(repoRoot)}": ${formatStatusLabel(armed.status)}`
          : armedTitle(path.basename(repoRoot), watcherActive)
      );
      p.outro(pc.green(armedHere ? "Nothing to do: wet is taking care of it." : `Project ${path.basename(repoRoot)} armed successfully!`));
      break;
    }

    case "work": {
      if (!repoRoot) {
        p.note("Current directory is not a Git repository. Navigate to a Git repo first.", "Error");
        return;
      }
      const chosen = await chooseWork(repoRoot);
      if (!chosen) {
        p.outro("Nothing was changed.");
        return;
      }
      ensureWetIgnored(repoRoot);
      const changed = !isDeepStrictEqual([projectConfig?.work, projectConfig?.project], [chosen.work, chosen.project]);
      if (armedHere && changed) reopenCycle(repoRoot);
      p.outro(
        armedHere
          ? pc.green(changed ? "Saved. wet follows it from its next wave." : "Nothing was changed.")
          : `${pc.green("Saved.")} This repository is not armed: choose 1 in the menu, or run 'wet arm'.`
      );
      break;
    }

    case "run_now": {
      if (!repoRoot) {
        p.note("Current directory is not a Git repository.", "Error");
        return;
      }
      const lock = tryAcquireRunLock(process.pid);
      if (!lock.acquired) {
        p.note(`Another WorthEveryToken wave is running (PID ${lock.holderPid ?? "unknown"}).`, "Busy");
        return;
      }
      updateMachineState((s) => {
        s.activeRunPid = process.pid;
        s.activeRunRepo = repoRoot;
      });
      try {
        p.intro(pc.cyan("Starting immediate session..."));
        p.log.info(`Works on: ${describeWork(loadConfig(repoRoot).work)}`);
        ensureWetIgnored(repoRoot);
        // A session takes a long time: show what is going on
        setConsoleLogLevel("info");
        const result = await runManualSession(repoRoot).finally(() => setConsoleLogLevel("warn"));
        p.note(
          [
            `Outcome: ${result.outcome}`,
            `Reason: ${result.stopReason}`,
            `Tasks completed: ${result.tasksCompleted} (${result.tasksCompletedThisWave} in this session), failed: ${result.tasksFailed}`,
            result.reportPath ? `Report: ${result.reportPath}` : ""
          ]
            .filter(Boolean)
            .join("\n"),
          "Session finished"
        );
        p.outro(pc.green("Session completed!"));
      } catch (err: any) {
        p.note(err?.message || String(err), "Session failed");
      } finally {
        updateMachineState((s) => {
          if (s.activeRunPid === process.pid) s.activeRunPid = null;
        });
        releaseRunLock(process.pid);
      }
      break;
    }

    case "view_plan": {
      console.log("\n" + formatUsageReport(displayUsage, assessment.buckets) + "\n");
      console.log(
        `One rolling window burns ~${assessment.rate}% of the cycle (${assessment.rateSource === "observed" ? `measured, ${assessment.rateSamples} sample(s)` : "preset until measured"}).\n`
      );
      console.log(formatWaveTimelineTable(plan) + "\n");
      if (armed) {
        if (armed.nextWakeAt) console.log(`Next wake-up: ${formatWhen(new Date(armed.nextWakeAt))}`);
        if (armed.lastOutcome) console.log(`Last check: ${armed.lastOutcome}`);
        if (armed.lastRunError) console.log(pc.red(`Last error: ${armed.lastRunError}`));
        console.log("");
      }
      p.outro("Plan displayed.");
      break;
    }

    case "view_report": {
      const wetDir = getWetDir(repoRoot ?? armed?.repoPath ?? cwd);
      const latest = fs.existsSync(wetDir) ? Reporter.findLatestReport(wetDir) : null;
      if (!latest) {
        p.note(`No generated report found in ${wetDir}`, "Info");
        return;
      }
      console.log("\n" + fs.readFileSync(latest, "utf-8") + "\n");
      p.outro(`Report displayed: ${latest}`);
      break;
    }

    case "pause_resume": {
      if (!armed) {
        p.outro("No project is armed.");
        break;
      }
      updateActiveProject({ status: isPaused ? "armed" : "paused", nextWakeAt: null });
      p.outro(isPaused ? pc.green(`Project ${armed.repoName} resumed.`) : pc.yellow(`Project ${armed.repoName} paused. No wave will start until you resume it.`));
      break;
    }

    case "disarm": {
      const disarmed = disarmProject();
      if (disarmed) {
        p.outro(pc.yellow(`Project ${disarmed.repoName} disarmed. No automated work queued.`));
      } else {
        p.outro("No project was armed.");
      }
      break;
    }

    case "settings": {
      const settingChoice = await p.select({
        message: "What would you like to configure?",
        options: [
          { value: "provider", label: "Change active provider" },
          { value: "model", label: "Select AI model" },
          { value: "effort", label: "Reasoning effort" },
          { value: "work_hours", label: "Working hours (when wet may work, with a preview)" },
          { value: "fallback_schedule", label: "Configure manual weekly reset fallback" },
          { value: "watcher_install", label: "Reinstall background watcher" },
          { value: "watcher_uninstall", label: "Remove background watcher" }
        ]
      });

      if (p.isCancel(settingChoice)) return;

      if (settingChoice === "provider") {
        await runFirstRunWizard();
      } else if (settingChoice === "model") {
        const model = await chooseModel({ globalConfig, projectConfig, usage });
        if (model !== null) {
          globalConfig.model_override = model;
          saveGlobalConfig(globalConfig);
          p.outro(`Model updated to: ${globalConfig.model_override}`);
        }
      } else if (settingChoice === "effort") {
        const effort = await chooseEffort(globalConfig.reasoning_effort);
        if (effort !== null) {
          globalConfig.reasoning_effort = effort;
          saveGlobalConfig(globalConfig);
          p.outro(`Reasoning effort set to: ${globalConfig.reasoning_effort}`);
        }
      } else if (settingChoice === "work_hours") {
        const hours = await chooseWorkHours({ globalConfig, usage });
        if (hours) {
          globalConfig.schedule.work_hours = hours;
          saveGlobalConfig(globalConfig);
          p.outro(`Working hours saved: ${describeWorkHours(hours)}`);
        }
      } else if (settingChoice === "fallback_schedule") {
        if (usage.buckets.length > 0) {
          p.note(
            "This provider reports its quota live, so the manual schedule is only used if a probe fails for more than a day.",
            "Info"
          );
        }
        const resetDay = await p.select({
          message: "Choose weekly subscription reset day:",
          options: [
            { label: "Monday (mon)", value: "mon" },
            { label: "Tuesday (tue)", value: "tue" },
            { label: "Wednesday (wed)", value: "wed" },
            { label: "Thursday (thu)", value: "thu" },
            { label: "Friday (fri)", value: "fri" },
            { label: "Saturday (sat)", value: "sat" },
            { label: "Sunday (sun)", value: "sun" }
          ],
          initialValue: globalConfig.schedule.fallback_weekly_reset_day
        });
        if (p.isCancel(resetDay)) return;
        const resetTime = await p.text({
          message: "Enter weekly reset time (HH:MM):",
          initialValue: globalConfig.schedule.fallback_weekly_reset_time,
          validate: (val) =>
            typeof val === "string" && /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/.test(val)
              ? undefined
              : "Please enter HH:MM format (e.g. 08:00)"
        });
        if (p.isCancel(resetTime)) return;
        globalConfig.schedule.fallback_weekly_reset_day = resetDay as WetGlobalConfig["schedule"]["fallback_weekly_reset_day"];
        globalConfig.schedule.fallback_weekly_reset_time = resetTime;
        globalConfig.schedule.fallback_schedule_confirmed = true;
        saveGlobalConfig(globalConfig);
        p.outro(
          `Fallback reset configured: ${globalConfig.schedule.fallback_weekly_reset_day.toUpperCase()} at ${globalConfig.schedule.fallback_weekly_reset_time}`
        );
      } else if (settingChoice === "watcher_install") {
        const installed = await installWatcherWithFeedback(globalConfig.schedule.watcher_interval_minutes);
        p.outro(installed ? "Background watcher ready." : "Background watcher not installed.");
      } else if (settingChoice === "watcher_uninstall") {
        const res = await uninstallBackgroundWatcher();
        p.outro(res.message);
      }
      break;
    }
  }
}
