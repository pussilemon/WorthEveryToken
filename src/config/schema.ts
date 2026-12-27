import { z } from "zod";
import path from "node:path";

export function isSafeRepoRelativePath(targetPath: string): boolean {
  if (!targetPath || targetPath.includes("\0")) return false;
  if (path.isAbsolute(targetPath) || path.win32.isAbsolute(targetPath)) return false;
  const normalized = path.posix.normalize(targetPath.replace(/\\/g, "/"));
  if (normalized === ".." || normalized.startsWith("../")) return false;
  return true;
}

// Provider IDs
export const ProviderIdSchema = z.enum(["claude", "codex", "agy", "gemini", "custom"]);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const CustomProviderConfigSchema = z.object({
  binary: z.string(),
  audit_args: z.array(z.string()),
  exec_args: z.array(z.string()),
  usage_cmd: z.string().optional()
});
export type CustomProviderConfig = z.infer<typeof CustomProviderConfigSchema>;

export const QuotaBucketSchema = z.object({
  id: z.string(),
  role: z.enum(["primary", "sub_window"]),
  scope: z.enum(["account", "model"]),
  model: z.string().nullable().default(null),
  windowType: z.enum(["rolling", "fixed"]),
  durationHours: z.number().positive(),
  usedPct: z.number().min(0).max(100),
  resetAt: z.string().datetime({ offset: true }).nullable(),
  confidence: z.enum(["high", "medium", "low"]).default("medium"),
  // Quota group label (e.g. "Gemini Models"): buckets sharing a group form one independent pool
  group: z.string().nullable().optional()
});
export type QuotaBucket = z.infer<typeof QuotaBucketSchema>;

export const QuotaTopologyTypeSchema = z.enum([
  "TWO_TIER_WINDOW",
  "SINGLE_CYCLE_CAP",
  "ROLLING_ONLY",
  "MULTI_BUCKET_CASCADE",
  "UNKNOWN"
]);
export type QuotaTopologyType = z.infer<typeof QuotaTopologyTypeSchema>;

export const UsageSnapshotSchema = z.object({
  provider: ProviderIdSchema,
  probedAt: z.string().datetime(),
  source: z.enum([
    "cli_probe",
    "rate_limit_learned",
    "rate_limit_header",
    "local_logs",
    "benchmark_preset",
    "fallback_manual"
  ]),
  buckets: z.array(QuotaBucketSchema).default([]),
  detectedModel: z.string().nullable().default(null),
  rawSnippet: z.string().optional()
});
export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;

/** "22:00-08:00": local wall-clock hours. "24:00" closes a range at midnight. */
const TIME_RANGE_RE = /^([01]\d|2[0-3]):[0-5]\d-(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
export const TimeRangeSchema = z
  .string()
  .trim()
  .regex(TIME_RANGE_RE, 'a time range such as "22:00-08:00" (24-hour clock)')
  .refine((range) => range.split("-")[0] !== range.split("-")[1], "a range must not start and end at the same time");

const DayRangesSchema = z.array(TimeRangeSchema);

/**
 * Hours shared with the user: wet works in them too, but starts nothing new once the rolling window
 * is used (by anyone) up to `window_pct`, so that the rest of it stays free. Where they overlap the
 * working hours, the working hours win.
 */
const SharedHoursSchema = z.object({
  weekdays: DayRangesSchema.default([]),
  weekend: DayRangesSchema.default([]),
  window_pct: z.number().min(5).max(95).default(50)
});

/**
 * When wet may work. Every other hour is left to the user. A range that wraps past midnight
 * ("22:00-08:00") means the evening and the early morning of that same day; an empty list means no
 * work on that day. `mon` ... `sun` override `weekdays` / `weekend` for a single day.
 */
export const WorkHoursSchema = z.object({
  weekdays: DayRangesSchema.default(["22:00-08:00"]),
  weekend: DayRangesSchema.default(["00:00-24:00"]),
  mon: DayRangesSchema.optional(),
  tue: DayRangesSchema.optional(),
  wed: DayRangesSchema.optional(),
  thu: DayRangesSchema.optional(),
  fri: DayRangesSchema.optional(),
  sat: DayRangesSchema.optional(),
  sun: DayRangesSchema.optional(),
  // In the last hours before the quota resets wet may also work outside these ranges, so that the
  // quota is not lost (0 = never)
  anytime_before_reset_hours: z.number().min(0).max(48).default(6),
  shared: SharedHoursSchema.optional()
});
export type WorkHours = z.infer<typeof WorkHoursSchema>;

/**
 * Releases before 3.1 had `quiet_hours` (one nightly range on weekdays, weekends always free for
 * work). They become the equivalent `work_hours`.
 */
function legacyQuietHoursToWorkHours(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const { quiet_hours: quiet, ...rest } = raw as Record<string, any>;
  if (quiet === undefined || rest.work_hours !== undefined || !quiet || typeof quiet !== "object") return rest;
  const anytime = typeof quiet.allow_daytime_if_expiring_within_hours === "number" ? quiet.allow_daytime_if_expiring_within_hours : 6;
  if (quiet.enabled === false) {
    return { ...rest, work_hours: { weekdays: ["00:00-24:00"], weekend: ["00:00-24:00"], anytime_before_reset_hours: anytime } };
  }
  const start = typeof quiet.start === "string" ? quiet.start : "22:00";
  const end = typeof quiet.end === "string" ? quiet.end : "08:00";
  const pad = (t: string) => t.replace(/^(\d):/, "0$1:");
  return {
    ...rest,
    work_hours: { weekdays: [`${pad(start)}-${pad(end)}`], weekend: ["00:00-24:00"], anytime_before_reset_hours: anytime }
  };
}

const ScheduleFieldsSchema = z.object({
  auto_detect_reset: z.boolean().default(true),
  fallback_schedule_confirmed: z.boolean().default(false),
  fallback_weekly_reset_day: z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]).default("mon"),
  fallback_weekly_reset_time: z.string().default("08:00"),
  timezone: z.string().default("local"),
  window_hours: z.number().default(5),
  target_weekly_burn_pct: z.number().min(1).max(100).default(99),
  wave_buffer_minutes: z.number().min(0).default(15),
  hard_stop_before_reset_minutes: z.number().min(1).default(20),
  min_task_reserve_minutes: z.number().min(1).default(6),
  // Stop starting new tasks once the rolling sub-window reaches this usage (avoids half-finished tasks)
  sub_window_stop_pct: z.number().min(50).max(100).default(95),
  user_idle_minutes: z.number().min(1).default(15),
  work_hours: WorkHoursSchema.default(() => WorkHoursSchema.parse({})),
  // Slack in the plan, in rolling windows: work starts that much earlier than the quota strictly
  // needs, so that a wave delayed by the user's own work or burning less than estimated costs nothing
  margin_windows: z.number().int().min(0).max(5).default(1),
  watcher_interval_minutes: z.number().min(1).default(15)
});

export const GlobalScheduleConfigSchema = z.preprocess(legacyQuietHoursToWorkHours, ScheduleFieldsSchema);

export const GlobalExecutionConfigSchema = z.object({
  max_parallel_workers: z.number().int().min(1).default(1),
  max_tasks_per_audit: z.number().int().min(1).default(25),
  // Audit passes per quota cycle. Each pass looks at the project through a different lens.
  max_audit_passes_per_cycle: z.number().int().min(1).default(6),
  max_retries_per_task: z.number().int().min(0).default(3),
  max_consecutive_failures: z.number().int().min(1).default(3),
  // Wall-clock limit for one task / repair session (always clamped to the pre-reset hard stop)
  task_timeout_sec: z.number().int().min(10).default(1800),
  // Wall-clock limit for one read-only audit pass over the whole repository
  audit_timeout_sec: z.number().int().min(10).default(2700)
});

export const GlobalCalibrationConfigSchema = z.object({
  // Weight of the newest observation when learning how much of the cycle one sub-window burns
  ema_alpha: z.number().min(0.01).max(1).default(0.4)
});

export const CURRENT_CONFIG_VERSION = 3;

export const GlobalConfigSchema = z.object({
  config_version: z.number().int().default(1),
  provider: ProviderIdSchema.default("claude"),
  subscription_tier: z.string().default("auto"),
  model_override: z.string().default("auto"),
  reasoning_effort: z.enum(["max", "xhigh", "high", "medium", "low"]).default("max"),
  custom_provider: CustomProviderConfigSchema.optional(),
  schedule: GlobalScheduleConfigSchema.default(() => GlobalScheduleConfigSchema.parse({})),
  execution: GlobalExecutionConfigSchema.default(() => GlobalExecutionConfigSchema.parse({})),
  calibration: GlobalCalibrationConfigSchema.default(() => GlobalCalibrationConfigSchema.parse({}))
});
export type WetGlobalConfig = z.infer<typeof GlobalConfigSchema>;

export const ActiveProjectSchema = z.object({
  repoPath: z.string(),
  repoName: z.string(),
  armedAt: z.string().datetime(),
  auditBranch: z.string().nullable().default(null),
  status: z.enum([
    "armed",
    "running_wave",
    "waiting_window_reset",
    "completed_cycle",
    "paused",
    "yielded_to_user",
    "cooling_down"
  ]),
  auditPassCount: z.number().int().min(0).default(0),
  nextWakeAt: z.string().datetime().nullable().default(null),
  lastWaveStartedAt: z.string().datetime().nullable().default(null),
  lastWaveWeeklyPctBefore: z.number().min(0).max(100).nullable().default(null),
  lockedCycleResetAt: z.string().datetime({ offset: true }).nullable().default(null),
  cyclePeakUsedPct: z.number().min(0).max(100).nullable().default(null),
  lastRunError: z.string().nullable().default(null),
  // Consecutive waves stopped by the circuit breaker in the current cycle
  breakerTrips: z.number().int().min(0).default(0),
  lastOutcome: z.string().nullable().default(null),
  lastTickAt: z.string().datetime().nullable().default(null),
  // Since when every check has stepped aside for the user (null when the last one did not)
  yieldingSince: z.string().datetime().nullable().default(null),
  // `wet arm --force`: the next check sets the current backlog aside and starts a new one
  startOver: z.boolean().default(false)
});

export const LastKnownUsageSchema = z.object({
  provider: ProviderIdSchema,
  probedAt: z.string().datetime(),
  source: z.enum(["cli_probe", "rate_limit_learned", "rate_limit_header", "local_logs", "benchmark_preset", "fallback_manual"]),
  buckets: z.array(QuotaBucketSchema).default([]),
  weeklyUsedPct: z.number().min(0).max(100).nullable().optional(),
  weeklyResetAt: z.string().datetime().nullable().optional(),
  window5hUsedPct: z.number().min(0).max(100).nullable().optional(),
  window5hResetAt: z.string().datetime().nullable().optional(),
  detectedModel: z.string().nullable().optional(),
  plan: z.string().nullable().optional(),
  note: z.string().nullable().optional()
});

// Reference sample for passive calibration: usage is compared with a later probe of the same
// sub-window to learn how many primary points one full sub-window is worth.
export const CalibrationRefSchema = z.object({
  provider: ProviderIdSchema,
  // The model pool the reading belongs to, when the provider has one quota per model group
  model: z.string().nullable().default(null),
  at: z.string().datetime(),
  subResetAt: z.string().datetime({ offset: true }),
  subUsedPct: z.number().min(0).max(100),
  primaryResetAt: z.string().datetime({ offset: true }),
  primaryUsedPct: z.number().min(0).max(100)
});

export const MachineStateSchema = z.object({
  activeProject: ActiveProjectSchema.nullable().default(null),
  activeRunPid: z.number().int().nullable().default(null),
  // The repository that process works on: a session run by hand may be on another one than the armed
  activeRunRepo: z.string().nullable().default(null),
  lastKnownUsage: LastKnownUsageSchema.nullable().default(null),
  // Last quota reading per model pool ("" when the provider has a single pool), for passive calibration
  calibrationRefs: z.record(z.string(), CalibrationRefSchema).default({})
});

export type CalibrationRef = z.infer<typeof CalibrationRefSchema>;
export type ActiveProject = z.infer<typeof ActiveProjectSchema>;
export type LastKnownUsage = z.infer<typeof LastKnownUsageSchema>;
export type MachineState = z.infer<typeof MachineStateSchema>;

// Task & Backlog Schemas
export const TASK_CATEGORIES = [
  "bug",
  "race_condition",
  "memory_leak",
  "security",
  "edge_case",
  "error_handling",
  "logic",
  "performance",
  "test_coverage",
  "tech_debt",
  "typing_lint",
  "ui_ux",
  "accessibility",
  "docs",
  "dx"
] as const;
export const TaskCategorySchema = z.enum(TASK_CATEGORIES);

export const TaskSeveritySchema = z.enum(["critical", "high", "medium", "low"]);
export const AgentTypeSchema = z.enum(["claude", "codex", "agy", "gemini", "custom"]);
export const TaskComplexitySchema = z.enum(["small", "medium"]);
export const TaskStatusSchema = z.enum(["pending", "in_progress", "completed", "failed", "skipped"]);

export const TaskDigestSchema = z.object({
  files_changed: z.array(z.string()),
  summary: z.string(),
  tests_added: z.number().int().min(0),
  risks: z.array(z.string())
});

export const TaskMetricsSchema = z.object({
  agent_used: z.string().optional(),
  provider: ProviderIdSchema.optional(),
  fallback_triggered: z.boolean().default(false),
  duration_ms: z.number().optional(),
  estimated_cost_usd: z.number().optional()
});

export const TaskSchema = z.object({
  id: z.string().regex(/^T-\d{3,}$/),
  title: z.string().min(3).max(200),
  category: TaskCategorySchema,
  severity: TaskSeveritySchema,
  assigned_agent: AgentTypeSchema.optional(),
  target_files: z
    .array(
      z.string().refine(isSafeRepoRelativePath, {
        message: "Target file must be a relative path confined to the repository"
      })
    )
    .min(1)
    .max(12),
  depends_on: z.array(z.string()).default([]),
  description: z.string().min(1),
  acceptance_criteria: z.array(z.string()).min(1),
  estimated_complexity: TaskComplexitySchema.default("small"),
  // Audit pass (1-based) and lens that produced this task
  pass: z.number().int().min(1).optional(),
  lens: z.string().optional(),
  status: TaskStatusSchema.default("pending"),
  retries: z.number().int().min(0).default(0),
  commit_sha: z.string().nullable().default(null),
  failure_reason: z.string().nullable().default(null),
  digest: TaskDigestSchema.nullable().default(null),
  metrics: TaskMetricsSchema.optional()
});

// Improvements that need human judgment (UI/UX, product logic, architecture...). Never auto-applied:
// they are listed in the report for the developer to review.
export const SuggestionSchema = z.object({
  id: z.string().regex(/^S-\d{3,}$/),
  title: z.string().min(3).max(200),
  area: z.string().min(1).default("other"),
  impact: z.enum(["high", "medium", "low"]).default("medium"),
  effort: z.enum(["small", "medium", "large"]).default("medium"),
  files: z.array(z.string()).default([]),
  rationale: z.string().default(""),
  proposal: z.string().default(""),
  pass: z.number().int().min(1).optional(),
  lens: z.string().optional()
});

export const GateBaselineSchema = z.object({
  name: z.string(),
  cmd: z.string(),
  passed: z.boolean(),
  duration_ms: z.number().default(0),
  note: z.string().optional()
});

export const BacklogSchema = z.object({
  generated_at: z.string().datetime(),
  base_branch: z.string(),
  audit_branch: z.string(),
  tasks: z.array(TaskSchema),
  suggestions: z.array(SuggestionSchema).default([]),
  // Number of audit passes already executed in this cycle
  audit_passes: z.number().int().min(0).default(1),
  // The lens of each pass, the oldest first (shorter than audit_passes when older versions ran some)
  audit_lenses: z.array(z.string()).default([]),
  // Consecutive audit passes that produced no new task
  empty_audit_streak: z.number().int().min(0).default(0),
  gates_baseline: z.array(GateBaselineSchema).default([]),
  // Notional cost of the audit passes (the one of a task is in its own metrics)
  audit_cost_usd: z.number().min(0).default(0),
  // What other people committed to the base branch meanwhile and wet merged, the oldest first
  base_syncs: z
    .array(
      z.object({
        at: z.string().datetime(),
        ref: z.string(),
        sha: z.string(),
        commits: z.number().int().min(0),
        authors: z.array(z.string()).default([]),
        subjects: z.array(z.string()).default([]),
        files: z.array(z.string()).default([]),
        // Files in conflict that an agent put together: worth a look
        resolved: z.array(z.string()).default([]),
        // Tasks that were waiting on files these commits changed: to be checked again before doing them
        tasks: z.array(z.string()).default([])
      })
    )
    .default([]),
  // The commits of the base branch wet could not merge: it goes on without them, away from these files
  base_conflict: z
    .object({
      at: z.string().datetime(),
      ref: z.string(),
      sha: z.string(),
      commits: z.number().int().min(0),
      authors: z.array(z.string()).default([]),
      files: z.array(z.string()).default([]),
      reason: z.string(),
      attempts: z.number().int().min(1).default(1)
    })
    .nullable()
    .default(null),
  // How the last wave ended, for a report written later
  last_wave: z.object({ duration_ms: z.number().min(0), stop_reason: z.string() }).nullable().default(null)
});

// What wet remembers about a repository from one cycle to the next (.wet/memory.json): only what the
// code itself cannot tell. A completed task is in the code, so it is not kept here.
export const RememberedSuggestionSchema = SuggestionSchema.extend({
  // open: waiting for the developer; rejected: never to be raised again; done: solved in the code
  status: z.enum(["open", "rejected", "done"]).default("open"),
  // The cycle that raised it (`generated_at` of its backlog)
  cycle: z.string(),
  updated_at: z.string().datetime(),
  // The same finding in other words, reported by later passes
  also_reported: z.array(z.object({ title: z.string(), proposal: z.string().default("") })).default([]),
  // Completed tasks that worked on the same problem
  related_tasks: z.array(z.string()).default([])
});

export const RememberedTaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().default(""),
  files: z.array(z.string()).default([]),
  status: z.enum(["failed", "skipped"]),
  reason: z.string().default(""),
  cycle: z.string(),
  updated_at: z.string().datetime()
});

export const MemorySchema = z.object({
  version: z.literal(1).default(1),
  // Ids keep counting across cycles, so S-004 or T-012 always means one thing
  last_task_number: z.number().int().min(0).default(0),
  last_suggestion_number: z.number().int().min(0).default(0),
  // Archived backlogs already taken into account
  archives: z.array(z.string()).default([]),
  suggestions: z.array(RememberedSuggestionSchema).default([]),
  tasks: z.array(RememberedTaskSchema).default([])
});

export const QualityGateCommandSchema = z.object({
  name: z.string(),
  cmd: z.string()
});

export const ProjectConfigSchema = z.object({
  root: z.string().default("."),
  // "auto" = the repository's default branch (origin/HEAD, then main/master, then the current HEAD)
  base_branch: z.string().default("auto"),
  // Take in what others commit to the base branch while wet works (fetching it from its remote), as long as it merges and passes the checks
  follow_base: z.boolean().default(true),
  audit_branch_prefix: z.string().default("ai-weekend-audit"),
  worktree_dir: z.string().default(".wet/worktrees"),
  // Optional per-project override of execution.max_parallel_workers
  max_parallel_workers: z.number().int().min(1).optional(),
  // Files and folders only a human may change: a task that touches one is rejected, never committed
  protected_paths: z.array(z.string().trim().min(1)).default([])
});

// Per-project overrides. Every field is optional: when omitted the machine-wide value from
// ~/.wet/config.yaml (execution.*) applies.
export const LimitsConfigSchema = z.object({
  max_total_tasks: z.number().int().min(1).optional(),
  max_retries_per_task: z.number().int().min(0).optional(),
  max_consecutive_failures: z.number().int().min(1).optional(),
  task_timeout_sec: z.number().int().min(10).optional(),
  audit_timeout_sec: z.number().int().min(10).optional(),
  // Claude Code only: per-task guards against runaway sessions (0 disables the guard)
  claude_max_turns_per_task: z.number().int().min(0).default(80),
  claude_max_budget_usd_per_task: z.number().min(0).default(0),
  // Stop the wave when the summed (notional) cost reported by the provider reaches this value (0 = off)
  max_session_budget_usd: z.number().min(0).default(0)
});

export const QualityGatesConfigSchema = z.object({
  auto_detect: z.boolean().default(true),
  commands: z.array(QualityGateCommandSchema).default([]),
  gate_timeout_sec: z.number().int().min(5).default(900)
});

export const AgyConfigSchema = z.object({
  binary: z.string().default("agy"),
  // agy >= 1.5.25 runs fine on plain pipes; enable only for older builds that hang without a TTY
  use_pty: z.boolean().default(false),
  extra_args: z.array(z.string()).default([])
});

export const ClaudeConfigSchema = z.object({
  binary: z.string().default("claude"),
  // Optional explicit models; when unset the global model_override / top model is used
  model: z.string().optional(),
  audit_model: z.string().optional()
});

export const CodexConfigSchema = z.object({
  binary: z.string().default("codex")
});

export const GeminiConfigSchema = z.object({
  binary: z.string().default("gemini")
});

export const WORK_AREAS = ["bugs", "security", "tests", "quality", "performance", "design", "docs", "ideas"] as const;
export const WorkAreaSchema = z.enum(WORK_AREAS);

/** `focus: security`, `focus: "bugs, tests"` and `focus: everything` are as good as a list */
function toAreaList(raw: unknown): unknown {
  const list = typeof raw === "string" ? raw.split(",") : raw;
  if (!Array.isArray(list)) return raw;
  const names = list.map((item) => (typeof item === "string" ? item.trim().toLowerCase() : item));
  return names.includes("everything") ? [...WORK_AREAS] : [...new Set(names)];
}

export const AutonomySchema = z.enum(["safe", "bold", "report"]);

// What wet works on in this repository
export const WorkConfigSchema = z.object({
  // The kinds of findings to look for
  focus: z.preprocess(toAreaList, z.array(WorkAreaSchema).min(1)).default(() => [...WORK_AREAS]),
  // safe: change what is surely right, suggest the rest; bold: design and behaviour too; report: change nothing
  autonomy: AutonomySchema.default("safe"),
  // Files and folders it may change (empty: the whole repository)
  paths: z
    .array(z.string().trim().min(1).refine(isSafeRepoRelativePath, "must be a relative path inside the repository"))
    .default([]),
  // What the developer wants the agents to know, in their own words
  instructions: z.string().trim().max(4000).default("")
});

export const ConfigSchema = z.object({
  project: ProjectConfigSchema.default(() => ProjectConfigSchema.parse({})),
  work: WorkConfigSchema.default(() => WorkConfigSchema.parse({})),
  limits: LimitsConfigSchema.default(() => LimitsConfigSchema.parse({})),
  quality_gates: QualityGatesConfigSchema.default(() => QualityGatesConfigSchema.parse({})),
  agy: AgyConfigSchema.default(() => AgyConfigSchema.parse({})),
  claude: ClaudeConfigSchema.default(() => ClaudeConfigSchema.parse({})),
  codex: CodexConfigSchema.default(() => CodexConfigSchema.parse({})),
  gemini: GeminiConfigSchema.default(() => GeminiConfigSchema.parse({}))
});

export type Task = z.infer<typeof TaskSchema>;
export type Suggestion = z.infer<typeof SuggestionSchema>;
export type GateBaseline = z.infer<typeof GateBaselineSchema>;
export type TaskDigest = z.infer<typeof TaskDigestSchema>;
export type Backlog = z.infer<typeof BacklogSchema>;
export type RememberedSuggestion = z.infer<typeof RememberedSuggestionSchema>;
export type RememberedTask = z.infer<typeof RememberedTaskSchema>;
export type Memory = z.infer<typeof MemorySchema>;
export type WetConfig = z.infer<typeof ConfigSchema>;
export type WorkConfig = z.infer<typeof WorkConfigSchema>;
export type WorkArea = z.infer<typeof WorkAreaSchema>;
export type Autonomy = z.infer<typeof AutonomySchema>;
export type QualityGateCommand = z.infer<typeof QualityGateCommandSchema>;
export type TaskCategory = z.infer<typeof TaskCategorySchema>;
export type TaskSeverity = z.infer<typeof TaskSeveritySchema>;
export type AgentType = z.infer<typeof AgentTypeSchema>;
export type TaskStatus = z.infer<typeof TaskStatusSchema>;
