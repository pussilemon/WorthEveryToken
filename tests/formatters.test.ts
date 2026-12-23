import { describe, it, expect } from "vitest";
import {
  formatTopologyLabel,
  formatHeaderBanner,
  formatWaveTimelineTable,
  formatUsageReport
} from "../src/ui/formatters.js";
import type { WavePlan } from "../src/scheduler/wave-planner.js";
import type { UsageSnapshot } from "../src/adapters/agent-adapter.js";
import { ActiveProjectSchema } from "../src/config/schema.js";
import { getVersion } from "../src/utils/version.js";
import {
  formatBucketLine,
  formatPct,
  formatPlanPreview,
  formatStatusLabel,
  formatTable,
  formatWhen,
  formatWorkHoursPreview,
  formatYieldWarning
} from "../src/ui/formatters.js";
import { WorkHoursSchema } from "../src/config/schema.js";
import fs from "node:fs";

describe("UI Formatters", () => {
  it("does not raise an alarm for a quota that was simply not used yet", () => {
    const plan: WavePlan = {
      action: "FAIL_CLOSED_UNKNOWN_RESET", untouched: true, wavesNeeded: 0, remainingPct: 0, plannedStartAt: new Date(), hardStopAt: new Date(),
      nextWakeAt: null, waveIndex: 0, timeline: [], summary: "This quota has not been used since its last reset"
    };
    const banner = formatHeaderBanner({ provider: "agy", model: "gemini", plan });
    expect(banner).toContain("Not used since its reset: the clock starts at the first use");
    expect(banner).not.toContain("Fail-closed");
    expect(formatPlanPreview(plan)).toContain("Nothing expires until then.");
    expect(formatHeaderBanner({ provider: "agy", model: "gemini", plan: { ...plan, untouched: false } })).toContain("Fail-closed");
  });

  it("formats all quota topology labels cleanly", () => {
    expect(formatTopologyLabel("TWO_TIER_WINDOW")).toContain("2-Tier Window");
    expect(formatTopologyLabel("SINGLE_CYCLE_CAP")).toContain("Single-Cycle Cap");
    expect(formatTopologyLabel("ROLLING_ONLY")).toContain("Rolling-Only");
    expect(formatTopologyLabel("MULTI_BUCKET_CASCADE")).toContain("Multi-Model Cascade");
    expect(formatTopologyLabel("UNKNOWN")).toContain("Unknown");
    expect(formatTopologyLabel(null)).toContain("Unknown");
  });

  it("renders header banner, wave timeline table, and usage report", () => {
    const usage: UsageSnapshot = {
      provider: "agy",
      probedAt: new Date("2026-12-07T10:00:00Z"),
      source: "fallback_manual",
      buckets: [
        {
          id: "fallback_weekly",
          role: "primary",
          scope: "account",
          model: null,
          windowType: "fixed",
          durationHours: 168,
          usedPct: 20,
          resetAt: new Date("2026-12-14T08:00:00Z").toISOString(),
          confidence: "medium"
        }
      ],
      weeklyUsedPct: 20,
      weeklyResetAt: new Date("2026-12-14T08:00:00Z"),
      window5hUsedPct: 10,
      window5hResetAt: null
    };

    const plan: WavePlan = {
      action: "WAIT_UNTIL_START",
      wavesNeeded: 2,
      remainingPct: 79,
      plannedStartAt: new Date("2026-12-13T21:45:00Z"),
      hardStopAt: new Date("2026-12-14T07:40:00Z"),
      nextWakeAt: new Date("2026-12-13T21:45:00Z"),
      waveIndex: 1,
      timeline: [
        {
          waveIndex: 1,
          plannedStartAt: new Date("2026-12-13T21:45:00Z"),
          estimatedBurnPct: 12,
          description: "Wave 1",
          model: "gemini-4-hydrogen-xhigh"
        }
      ],
      summary: "Waiting"
    };

    const activeProject = ActiveProjectSchema.parse({
      repoPath: "/tmp/repo",
      repoName: "repo",
      armedAt: "2026-12-07T08:00:00.000Z",
      status: "armed"
    });

    const banner = formatHeaderBanner({
      provider: "agy",
      model: "gemini-4-hydrogen-xhigh",
      usage,
      activeProject,
      watcher: { installed: true, method: "systemd", active: true, details: "active" },
      plan,
      topologyType: "TWO_TIER_WINDOW"
    });

    expect(banner).toContain(`v${getVersion()}`);
    expect(banner).toContain("gemini-4-hydrogen-xhigh");
    expect(banner).toContain("Active (systemd)");
    expect(banner).toContain("repo");
    expect(banner).toContain("20%");
    expect(banner).toContain("2 waves planned");

    const timelineStr = formatWaveTimelineTable(plan);
    expect(timelineStr).toContain("Wave 1");
    expect(timelineStr).toContain("gemini-4-hydrogen-xhigh");
    expect(timelineStr).toContain("Zero-Bleed Hard Stop");

    const emptyTimeline = formatWaveTimelineTable({ ...plan, timeline: [] });
    expect(emptyTimeline).toContain("No waves scheduled");

    const usageReport = formatUsageReport(usage);
    expect(usageReport).toContain("fallback_manual");
    expect(usageReport).toContain("fallback_weekly");
  });

  it("marks the wave that is due and warns about quota that will expire", () => {
    const behind: WavePlan = {
      action: "START_WAVE_NOW",
      wavesNeeded: 4,
      remainingPct: 40,
      plannedStartAt: new Date("2026-12-09T15:45:00Z"),
      hardStopAt: new Date("2026-12-10T11:40:00Z"),
      nextWakeAt: null,
      waveIndex: 1,
      timeline: [
        { waveIndex: 1, plannedStartAt: new Date("2026-12-10T03:00:00Z"), estimatedBurnPct: 6, description: "Wave 1", due: true },
        { waveIndex: 2, plannedStartAt: new Date("2026-12-10T05:02:00Z"), estimatedBurnPct: 10, description: "Wave 2" }
      ],
      summary: "Time to work. Behind schedule: 2 of the 4 waves needed still fit before the reset, about 24% will expire unused.",
      expectedUnusedPct: 24
    };
    const table = formatWaveTimelineTable(behind).split("\n");
    expect(table.find((l) => l.includes("Wave 1"))).toMatch(/▶.*Wave 1.*now.*~6% of the cycle quota/);
    expect(table.find((l) => l.includes("Wave 2"))).not.toContain("▶");
    expect(table.find((l) => l.includes("Wave 2"))).toContain(formatWhen(new Date("2026-12-10T05:02:00Z")));
    expect(table.join("\n")).toContain("About 24% of the cycle quota will probably expire unused");

    const banner = formatHeaderBanner({ provider: "claude", model: "opus", plan: behind, topologyType: "TWO_TIER_WINDOW" });
    expect(banner).toContain("About 24% will probably expire unused");
    expect(banner).toContain("Due now: the first of 2 waves that fit before the reset");

    // On schedule nothing is said about waste
    const onTime = { ...behind, expectedUnusedPct: 0, summary: "Time to work. 2 waves to use the 16.0% that is left." };
    expect(formatWaveTimelineTable(onTime)).not.toContain("expire unused");
    expect(formatHeaderBanner({ provider: "claude", model: "opus", plan: onTime })).not.toContain("expire unused");
    expect(formatHeaderBanner({ provider: "claude", model: "opus", plan: { ...onTime, timeline: onTime.timeline.slice(0, 1) } })).toContain(
      "Due now: a wave can start"
    );
  });

  it("prints plain aligned tables", () => {
    const table = formatTable([
      { ID: "T-001", Status: "pending", Title: "Fix crash on\nempty input" },
      { ID: "T-002", Status: "completed", Title: "x".repeat(100) }
    ]).split("\n");
    expect(table).toHaveLength(4);
    expect(table[0]).toMatch(/^ID\s+Status\s+Title$/);
    expect(table[1]).toMatch(/^─+\s+─+\s+─+$/);
    expect(table[2]).toBe("T-001  pending    Fix crash on empty input");
    expect(table[3]!.startsWith("T-002  completed  xxxx")).toBe(true);
    expect(table[3]!.endsWith("…")).toBe(true);
    expect(table[3]!.length).toBe("T-002  completed  ".length + 72);
    expect(formatTable([])).toBe("");
  });

  it("takes the version from package.json", () => {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
    expect(getVersion()).toBe(pkg.version);
    expect(getVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("explains every project status and never prints a bare state name", () => {
    for (const status of ActiveProjectSchema.shape.status.options) {
      expect(formatStatusLabel(status)).not.toBe(status);
      expect(formatStatusLabel(status).length).toBeGreaterThan(3);
    }
    expect(formatPct(null)).toBe("n/a");
    expect(formatPct(58.08)).toBe("58.1%");
    expect(formatPct(20)).toBe("20%");
    expect(formatWhen(null)).toBe("unknown");
    expect(formatWhen(new Date("2026-12-14T08:00:00Z"))).toMatch(/\d/);
  });

  it("describes a quota bucket in one line", () => {
    const line = formatBucketLine({
      id: "gemini-5h",
      role: "sub_window",
      scope: "account",
      model: null,
      windowType: "rolling",
      durationHours: 5,
      usedPct: 99.7,
      resetAt: null,
      confidence: "high",
      group: "Gemini Models"
    });
    expect(line).toContain("[gemini-5h] rolling 5h");
    expect(line).toContain("Gemini Models");
    expect(line).toContain("used 99.7%");
    expect(line).toContain("resets unknown");
    expect(
      formatBucketLine({
        id: "weekly_opus",
        role: "primary",
        scope: "model",
        model: "opus",
        windowType: "fixed",
        durationHours: 168,
        usedPct: 40,
        resetAt: "2026-12-14T08:00:00.000Z",
        confidence: "high"
      })
    ).toContain("cycle 7d · model opus");
  });

  it("tells the user what is wrong instead of showing an empty plan", () => {
    const failClosed: WavePlan = {
      action: "FAIL_CLOSED_UNKNOWN_RESET",
      wavesNeeded: 0,
      remainingPct: 0,
      plannedStartAt: new Date(),
      hardStopAt: new Date(),
      nextWakeAt: null,
      waveIndex: 0,
      timeline: [],
      summary: "Fail-closed"
    };
    const project = ActiveProjectSchema.parse({
      repoPath: "/tmp/repo",
      repoName: "repo",
      armedAt: "2026-12-07T08:00:00.000Z",
      status: "cooling_down",
      lastRunError: "Audit pass 1 produced no usable backlog"
    });
    const banner = formatHeaderBanner({
      provider: "gemini",
      model: "auto",
      usage: null,
      activeProject: project,
      watcher: { installed: false, active: false, details: "none" },
      plan: failClosed,
      topologyType: "UNKNOWN",
      quotaNote: "Gemini CLI has no headless usage command"
    });
    expect(banner).toContain("not reported by the provider CLI");
    expect(banner).toContain("Gemini CLI has no headless usage command");
    expect(banner).toContain("the reset time is unknown, no tokens will be burned");
    expect(banner).toContain("Inactive: nothing runs in the background");
    expect(banner).toContain("cooling down after a failed wave");
    expect(banner).toContain("Last error: Audit pass 1 produced no usable backlog");
    expect(formatHeaderBanner({ provider: "claude", model: "opus" })).toContain("No armed project on this machine");
  });

  it("previews the working hours and what wet would do with them", () => {
    const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    const week = strip(formatWorkHoursPreview(WorkHoursSchema.parse({}))).split("\n");
    expect(week).toHaveLength(10);
    expect(week[1]).toBe(`Mon  ${"█".repeat(16)}${"·".repeat(28)}${"█".repeat(4)}`);
    expect(week[8]).toBe("█ wet may work   · left to you");
    expect(week[9]).toContain("weekdays 22:00-08:00");

    const wave = (index: number, start: string, end: string, burn: number) => ({
      waveIndex: index,
      plannedStartAt: new Date(start),
      endAt: new Date(end),
      workHours: 5,
      estimatedBurnPct: burn,
      description: ""
    });
    const base: WavePlan = {
      action: "WAIT_UNTIL_START",
      wavesNeeded: 2,
      remainingPct: 20,
      plannedStartAt: new Date("2026-12-12T22:00:00Z"),
      hardStopAt: new Date("2026-12-13T12:00:00Z"),
      nextWakeAt: new Date("2026-12-12T22:00:00Z"),
      waveIndex: 1,
      timeline: [wave(1, "2026-12-12T22:00:00Z", "2026-12-13T03:00:00Z", 10), wave(2, "2026-12-13T03:02:00Z", "2026-12-13T08:02:00Z", 10)],
      summary: "",
      expectedUnusedPct: 0
    };
    const waiting = strip(formatPlanPreview(base)).split("\n");
    expect(waiting[0]).toBe(`Until ${formatWhen(base.plannedStartAt)} the quota is all yours.`);
    expect(waiting).toHaveLength(4);
    expect(waiting[1]).toContain(" 1. ");
    expect(waiting[1]).toContain("5h");
    expect(waiting[3]).toBe(`Done by ${formatWhen(new Date("2026-12-13T08:02:00Z"))}, 4h before the stop.`);

    const late = strip(formatPlanPreview({ ...base, action: "START_WAVE_NOW", expectedUnusedPct: 12.5, timeline: [{ ...base.timeline[0]!, due: true }] }));
    expect(late).toContain("There is quota to use: the work would start now.");
    expect(late).toContain("would expire unused: too few working hours left.");
    expect(formatPlanPreview({ ...base, action: "FAIL_CLOSED_UNKNOWN_RESET" })).toContain("The reset time is unknown");
    expect(formatPlanPreview({ ...base, action: "QUOTA_ALREADY_BURNED" })).toContain("these hours apply from the next one");
  });

  it("warns when wet has been stepping aside for hours, and says why", () => {
    const now = new Date("2026-12-15T09:00:00Z");
    const lastOutcome = "YIELDED_TO_USER: Interactive AI CLI session detected: pid 20 on pts/7 (last keyboard input 4 days ago): agy";
    expect(formatYieldWarning({ yieldingSince: null, lastOutcome }, now)).toBeNull();
    expect(formatYieldWarning({ yieldingSince: "2026-12-15T08:30:00.000Z", lastOutcome }, now)).toBeNull();
    const warning = formatYieldWarning({ yieldingSince: "2026-12-12T20:00:00.000Z", lastOutcome }, now)!;
    expect(warning).toContain(`since ${formatWhen(new Date("2026-12-12T20:00:00.000Z"))} (61h): Interactive AI CLI session detected: pid 20 on pts/7`);
    expect(warning).toContain("left open by mistake, close it");
  });
});
