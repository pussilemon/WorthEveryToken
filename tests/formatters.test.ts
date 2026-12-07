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

describe("UI Formatters", () => {
  it("formats all quota topology labels cleanly", () => {
    expect(formatTopologyLabel("TWO_TIER_WINDOW")).toContain("2-Tier Window");
    expect(formatTopologyLabel("SINGLE_CYCLE_CAP")).toContain("Single-Cycle Cap");
    expect(formatTopologyLabel("ROLLING_ONLY")).toContain("Rolling-Only");
    expect(formatTopologyLabel("MULTI_BUCKET_CASCADE")).toContain("Multi-Model Cascade");
    expect(formatTopologyLabel("UNKNOWN")).toContain("Adaptive Topology");
    expect(formatTopologyLabel(null)).toContain("Adaptive Topology");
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

    expect(banner).toContain("v2.3.0");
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
});
