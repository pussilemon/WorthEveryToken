import fs from "node:fs";
import yaml from "yaml";
import { describe, it, expect } from "vitest";
import {
  ActiveProjectSchema,
  BacklogSchema,
  ConfigSchema,
  GlobalConfigSchema,
  MachineStateSchema,
  QuotaBucketSchema,
  SuggestionSchema,
  TASK_CATEGORIES,
  TaskSchema
} from "../src/config/schema.js";

describe("project configuration schema", () => {
  it("fills every default from an empty object", () => {
    const config = ConfigSchema.parse({});

    expect(config.project.root).toBe(".");
    expect(config.project.base_branch).toBe("auto");
    expect(config.project.audit_branch_prefix).toBe("ai-weekend-audit");
    expect(config.project.worktree_dir).toBe(".wet/worktrees");
    // Per-project overrides are absent unless written: the machine-wide values apply
    expect(config.project.max_parallel_workers).toBeUndefined();
    expect(config.limits.max_total_tasks).toBeUndefined();
    expect(config.limits.task_timeout_sec).toBeUndefined();
    expect(config.limits.claude_max_turns_per_task).toBe(80);
    expect(config.limits.claude_max_budget_usd_per_task).toBe(0);
    expect(config.limits.max_session_budget_usd).toBe(0);

    // No invented commands: gates are detected from the repository or written by the user
    expect(config.quality_gates).toEqual({ auto_detect: true, commands: [], gate_timeout_sec: 900 });
    expect(config.agy).toEqual({ binary: "agy", use_pty: false, extra_args: [] });
    expect(config.claude.binary).toBe("claude");
    expect(config.claude.model).toBeUndefined();
    expect(config.codex.binary).toBe("codex");
    expect(config.gemini.binary).toBe("gemini");
  });

  it("keeps defaults for whatever a partial config leaves out, and ignores retired keys", () => {
    const config = ConfigSchema.parse({
      limits: { max_total_tasks: 5, claude_max_turns_per_task: 10, stop_at_weekly_quota_pct: 95 },
      routing: { agy_fallback_to_claude: true },
      claude: { model: "sonnet" }
    });
    expect(config.limits.max_total_tasks).toBe(5);
    expect(config.limits.claude_max_turns_per_task).toBe(10);
    expect(config.claude.model).toBe("sonnet");
    expect(config.project.base_branch).toBe("auto");
    expect("routing" in config).toBe(false);
    expect("stop_at_weekly_quota_pct" in config.limits).toBe(false);
  });

  it("rejects values that cannot work", () => {
    expect(ConfigSchema.safeParse({ limits: { task_timeout_sec: 1 } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ limits: { max_total_tasks: 0 } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ quality_gates: { commands: [{ name: "x" }] } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ project: { max_parallel_workers: 0 } }).success).toBe(false);
  });
});

describe("documented configuration", () => {
  /** Every key of `raw` must survive parsing: a key the schema does not know is silently dropped. */
  const unknownKeys = (raw: unknown, parsed: unknown, prefix = ""): string[] => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    return Object.entries(raw).flatMap(([key, value]) => {
      const known = parsed && typeof parsed === "object" && key in parsed;
      return known ? unknownKeys(value, (parsed as Record<string, unknown>)[key], `${prefix}${key}.`) : [`${prefix}${key}`];
    });
  };
  const yamlBlocks = (markdown: string): string[] => [...markdown.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!);

  it("ships an example project configuration that matches the schema", () => {
    const raw = yaml.parse(fs.readFileSync(new URL("../wet.config.example.yaml", import.meta.url), "utf-8"));
    const parsed = ConfigSchema.parse(raw);
    expect(unknownKeys(raw, parsed)).toEqual([]);
    expect(parsed.quality_gates.commands.map((g) => g.name)).toEqual(["typecheck", "lint", "test"]);
    // The example shows the defaults, not different values
    expect({ ...parsed, quality_gates: { ...parsed.quality_gates, commands: [] } }).toEqual(ConfigSchema.parse({}));
  });

  it("documents the machine-wide configuration with real keys and the real defaults", () => {
    const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf-8");
    const blocks = yamlBlocks(readme).map((block) => yaml.parse(block));
    const machineWide = blocks.find((b) => b?.schedule && b?.execution);
    expect(machineWide).toBeDefined();
    const parsed = GlobalConfigSchema.parse(machineWide);
    expect(unknownKeys(machineWide, parsed)).toEqual([]);
    expect(parsed).toEqual(GlobalConfigSchema.parse({}));

    const custom = blocks.find((b) => b?.custom_provider);
    expect(custom).toBeDefined();
    expect(unknownKeys(custom, GlobalConfigSchema.parse(custom))).toEqual([]);
  });
});

describe("global configuration schema", () => {
  it("has working defaults for an unattended overnight run", () => {
    const config = GlobalConfigSchema.parse({});
    expect(config.provider).toBe("claude");
    expect(config.model_override).toBe("auto");
    expect(config.reasoning_effort).toBe("max");
    expect(config.schedule).toMatchObject({
      auto_detect_reset: true,
      fallback_schedule_confirmed: false,
      window_hours: 5,
      target_weekly_burn_pct: 99,
      hard_stop_before_reset_minutes: 20,
      sub_window_stop_pct: 95,
      watcher_interval_minutes: 15,
      margin_windows: 1,
      work_hours: { weekdays: ["22:00-08:00"], weekend: ["00:00-24:00"], anytime_before_reset_hours: 6 }
    });
    expect(config.execution).toEqual({
      max_parallel_workers: 1,
      max_tasks_per_audit: 25,
      max_audit_passes_per_cycle: 6,
      max_retries_per_task: 3,
      max_consecutive_failures: 3,
      task_timeout_sec: 1800,
      audit_timeout_sec: 2700
    });
    expect(config.calibration).toEqual({ ema_alpha: 0.4 });
  });

  it("validates providers, effort levels and thresholds", () => {
    expect(GlobalConfigSchema.safeParse({ provider: "copilot" }).success).toBe(false);
    expect(GlobalConfigSchema.safeParse({ reasoning_effort: "ultra" }).success).toBe(false);
    expect(GlobalConfigSchema.safeParse({ reasoning_effort: "xhigh" }).success).toBe(true);
    expect(GlobalConfigSchema.safeParse({ schedule: { sub_window_stop_pct: 10 } }).success).toBe(false);
    expect(GlobalConfigSchema.safeParse({ schedule: { target_weekly_burn_pct: 120 } }).success).toBe(false);
    expect(GlobalConfigSchema.safeParse({ execution: { task_timeout_sec: 5 } }).success).toBe(false);
  });
});

describe("backlog schema", () => {
  const baseTask = {
    id: "T-001",
    title: "Security check task",
    category: "security" as const,
    severity: "critical" as const,
    description: "Validate path safety across target files array",
    acceptance_criteria: ["No path traversal"],
    estimated_complexity: "small" as const
  };

  it("rejects path traversal and absolute paths in target files", () => {
    expect(TaskSchema.safeParse({ ...baseTask, target_files: ["src/auth.ts"] }).success).toBe(true);
    expect(TaskSchema.safeParse({ ...baseTask, target_files: ["../../.ssh/authorized_keys"] }).success).toBe(false);
    expect(TaskSchema.safeParse({ ...baseTask, target_files: ["/etc/passwd"] }).success).toBe(false);
    expect(TaskSchema.safeParse({ ...baseTask, target_files: ["a\\..\\..\\secret"] }).success).toBe(false);
    expect(TaskSchema.safeParse({ ...baseTask, target_files: [] }).success).toBe(false);
    expect(TaskSchema.safeParse({ ...baseTask, target_files: Array.from({ length: 13 }, (_, i) => `f${i}.ts`) }).success).toBe(false);
  });

  it("covers every point of view of a project, not only bugs and tests", () => {
    for (const category of ["bug", "security", "test_coverage", "logic", "ui_ux", "accessibility", "performance", "docs", "dx"]) {
      expect(TASK_CATEGORIES).toContain(category);
      expect(TaskSchema.safeParse({ ...baseTask, category, target_files: ["a.ts"] }).success).toBe(true);
    }
    expect(TaskSchema.safeParse({ ...baseTask, category: "astrology", target_files: ["a.ts"] }).success).toBe(false);
    // Tasks no longer need to name an agent: the armed provider runs them
    expect(TaskSchema.parse({ ...baseTask, target_files: ["a.ts"] }).assigned_agent).toBeUndefined();
    expect(TaskSchema.safeParse({ ...baseTask, id: "TASK-1", target_files: ["a.ts"] }).success).toBe(false);
  });

  it("stores suggestions next to tasks and loads backlogs written before they existed", () => {
    expect(SuggestionSchema.parse({ id: "S-001", title: "Simplify the menu" })).toEqual({
      id: "S-001",
      title: "Simplify the menu",
      area: "other",
      impact: "medium",
      effort: "medium",
      files: [],
      rationale: "",
      proposal: ""
    });
    expect(SuggestionSchema.safeParse({ id: "T-001", title: "Wrong id" }).success).toBe(false);

    const legacy = BacklogSchema.parse({
      generated_at: "2026-11-20T10:00:00.000Z",
      base_branch: "main",
      audit_branch: "ai-weekend-audit-20261120",
      tasks: [{ ...baseTask, target_files: ["a.ts"], assigned_agent: "claude" }]
    });
    expect(legacy.suggestions).toEqual([]);
    expect(legacy.audit_passes).toBe(1);
    expect(legacy.gates_baseline).toEqual([]);
    expect(legacy.tasks[0]!.status).toBe("pending");
  });
});

describe("machine state schema", () => {
  it("defaults to an idle machine and accepts every project status", () => {
    expect(MachineStateSchema.parse({})).toEqual({ activeProject: null, activeRunPid: null, activeRunRepo: null, lastKnownUsage: null, calibrationRefs: {} });
    const project = ActiveProjectSchema.parse({ repoPath: "/r", repoName: "r", armedAt: "2026-12-07T08:00:00.000Z", status: "cooling_down" });
    expect(project).toMatchObject({ breakerTrips: 0, lastOutcome: null, lastTickAt: null, auditPassCount: 0, nextWakeAt: null });
    expect(ActiveProjectSchema.safeParse({ ...project, status: "sleeping" }).success).toBe(false);
    // Reset stamps come from providers in several ISO flavours
    expect(ActiveProjectSchema.safeParse({ ...project, lockedCycleResetAt: "2026-12-12T23:54:45+01:00" }).success).toBe(true);
  });

  it("accepts reset times with an offset in quota buckets", () => {
    const b = {
      id: "weekly",
      role: "primary",
      scope: "account",
      model: null,
      windowType: "fixed",
      durationHours: 168,
      usedPct: 12,
      confidence: "high"
    };
    expect(QuotaBucketSchema.safeParse({ ...b, resetAt: "2026-12-12T22:54:45Z" }).success).toBe(true);
    expect(QuotaBucketSchema.safeParse({ ...b, resetAt: "2026-12-12T23:54:45+01:00" }).success).toBe(true);
    expect(QuotaBucketSchema.safeParse({ ...b, resetAt: null }).success).toBe(true);
    expect(QuotaBucketSchema.safeParse({ ...b, resetAt: "next monday" }).success).toBe(false);
    expect(QuotaBucketSchema.safeParse({ ...b, usedPct: 140 }).success).toBe(false);
  });
});
