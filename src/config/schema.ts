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

export const GlobalScheduleConfigSchema = z.object({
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
  quiet_hours: z
    .object({
      enabled: z.boolean().default(true),
      start: z.string().default("22:00"),
      end: z.string().default("08:00"),
      allow_daytime_if_expiring_within_hours: z.number().default(6)
    })
    .default(() => ({
      enabled: true,
      start: "22:00",
      end: "08:00",
      allow_daytime_if_expiring_within_hours: 6
    })),
  watcher_interval_minutes: z.number().min(1).default(15)
});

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
  lastTickAt: z.string().datetime().nullable().default(null)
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
  at: z.string().datetime(),
  subResetAt: z.string().datetime({ offset: true }),
  subUsedPct: z.number().min(0).max(100),
  primaryResetAt: z.string().datetime({ offset: true }),
  primaryUsedPct: z.number().min(0).max(100)
});

export const MachineStateSchema = z.object({
  activeProject: ActiveProjectSchema.nullable().default(null),
  activeRunPid: z.number().int().nullable().default(null),
  lastKnownUsage: LastKnownUsageSchema.nullable().default(null),
  calibrationRef: CalibrationRefSchema.nullable().default(null)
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
  // Consecutive audit passes that produced no new task
  empty_audit_streak: z.number().int().min(0).default(0),
  gates_baseline: z.array(GateBaselineSchema).default([])
});

export const QualityGateCommandSchema = z.object({
  name: z.string(),
  cmd: z.string()
});

export const ProjectConfigSchema = z.object({
  root: z.string().default("."),
  // "auto" = the repository's default branch (origin/HEAD, then main/master, then the current HEAD)
  base_branch: z.string().default("auto"),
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

export const ConfigSchema = z.object({
  project: ProjectConfigSchema.default(() => ProjectConfigSchema.parse({})),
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
export type WetConfig = z.infer<typeof ConfigSchema>;
export type QualityGateCommand = z.infer<typeof QualityGateCommandSchema>;
export type TaskCategory = z.infer<typeof TaskCategorySchema>;
export type TaskSeverity = z.infer<typeof TaskSeveritySchema>;
export type AgentType = z.infer<typeof AgentTypeSchema>;
export type TaskStatus = z.infer<typeof TaskStatusSchema>;
