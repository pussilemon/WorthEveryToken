import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execa } from "execa";
import { runWatchTick } from "../src/scheduler/watcher.js";
import {
  armProject,
  saveGlobalConfig,
  loadGlobalConfig,
  loadMachineState,
  updateActiveProject
} from "../src/config/global-store.js";
import { loadBacklog } from "../src/config/loader.js";

describe("E2E Pipeline (Audit -> RateLimit Pause -> Auto-Repair Resume -> Cycle Renewal)", () => {
  let tmpHome: string;
  let origHome: string | undefined;
  let tmpRepo: string;
  let stateDir: string;

  beforeEach(async () => {
    origHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "wet-e2e-home-"));
    process.env.HOME = tmpHome;

    stateDir = path.join(tmpHome, "mock-state");
    fs.mkdirSync(stateDir, { recursive: true });

    tmpRepo = path.join(tmpHome, "e2e-repo");
    fs.mkdirSync(path.join(tmpRepo, "src"), { recursive: true });

    await execa("git", ["init", "-b", "main"], { cwd: tmpRepo });
    await execa("git", ["config", "user.name", "Test User"], { cwd: tmpRepo });
    await execa("git", ["config", "user.email", "test@user.com"], { cwd: tmpRepo });

    fs.writeFileSync(
      path.join(tmpRepo, "src", "math.ts"),
      "export function add(a, b) { return a - b; }\n",
      "utf-8"
    );
    fs.writeFileSync(
      path.join(tmpRepo, "package.json"),
      JSON.stringify({
        name: "e2e-sample",
        scripts: {
          test: "node -e \"const fs=require('fs'); process.exit(fs.readFileSync('src/math.ts','utf8').includes('a + b')?0:1)\""
        }
      }),
      "utf-8"
    );

    await execa("git", ["add", "."], { cwd: tmpRepo });
    await execa("git", ["commit", "-m", "initial commit on main"], { cwd: tmpRepo });

    // Switch repoRoot to user feature branch with dirty WIP edits
    await execa("git", ["checkout", "-b", "feature/user-wip"], { cwd: tmpRepo });
    const wipFile = path.join(tmpRepo, "user-wip.txt");
    fs.writeFileSync(wipFile, "UNCOMMITTED HUMAN WORK - NEVER TOUCH\n", "utf-8");

    // Backdate files by 2h so UserActivityGuard sees idle repo
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    fs.utimesSync(path.join(tmpRepo, "src", "math.ts"), twoHoursAgo, twoHoursAgo);
    fs.utimesSync(path.join(tmpRepo, "package.json"), twoHoursAgo, twoHoursAgo);
    fs.utimesSync(wipFile, twoHoursAgo, twoHoursAgo);
  });

  afterEach(async () => {
    process.env.HOME = origHome;
    await execa("git", ["worktree", "prune"], { cwd: tmpRepo }).catch(() => {});
    if (fs.existsSync(tmpHome)) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("executes full multi-wave E2E lifecycle cleanly while maintaining Zero-Touch Git", async () => {
    const mockAi = path.join(tmpHome, "mock-ai.sh");
    const usageScript = path.join(tmpHome, "mock-usage.sh");

    const modeFile = path.join(stateDir, "mode.txt");
    const usageFile = path.join(stateDir, "usage.txt");
    const callLog = path.join(stateDir, "calls.log");

    // Helper script outputting dynamic usage probe lines
    fs.writeFileSync(
      usageScript,
      `#!/bin/bash
cat "${usageFile}"
`,
      { mode: 0o755 }
    );

    // Stateful mock AI CLI handling audit, execute (rate-limit or broken code), and repair
    fs.writeFileSync(
      mockAi,
      `#!/bin/bash
MODE="$1"
echo "CALL:$MODE:$(pwd)" >> "${callLog}"

if [[ "$MODE" == "audit" ]]; then
  AUDIT_CNT_FILE="${stateDir}/audit-count.txt"
  CNT=0
  if [ -f "$AUDIT_CNT_FILE" ]; then CNT=$(cat "$AUDIT_CNT_FILE"); fi
  CNT=$((CNT + 1))
  echo "$CNT" > "$AUDIT_CNT_FILE"

  cat <<'EOF'
<WET_BACKLOG_JSON>
{
  "generated_at": "2026-12-07T10:00:00.000Z",
  "base_branch": "main",
  "audit_branch": "ai-weekend-audit-e2e",
  "tasks": [
    {
      "id": "T-001",
      "title": "Fix add function implementation",
      "category": "bug",
      "severity": "critical",
      "assigned_agent": "custom",
      "target_files": ["src/math.ts"],
      "depends_on": [],
      "description": "Replace subtraction with addition inside src/math.ts",
      "acceptance_criteria": ["add(a, b) returns a + b"],
      "estimated_complexity": "small"
    }
  ]
}
</WET_BACKLOG_JSON>
<WET_EXIT_SIGNAL status="DONE"/>
EOF
  exit 0
fi

# Phase 2 / 3 execution depends on mock state mode
CUR_MODE=$(cat "${modeFile}")
if [[ "$CUR_MODE" == "hit_rate_limit" ]]; then
  echo "Error 429: 5-hour quota exceeded. Resets in 2 hours." >&2
  exit 1
elif [[ "$CUR_MODE" == "fail_then_repair" ]]; then
  # On first attempt (Phase 2), write broken file so gate fails and repair is invoked
  if grep -q "a - b" src/math.ts; then
    echo "export function add(a, b) { return a * b; }" > src/math.ts
    echo "broken_once" > "${modeFile}"
    echo '<WET_DIGEST>{"files_changed":["src/math.ts"],"summary":"Attempted fix","tests_added":0,"risks":[]}</WET_DIGEST>'
    echo '<WET_EXIT_SIGNAL status="DONE"/>'
    exit 0
  fi
fi

# Repair (or clean execute on cycle 2): write valid fix
echo "export function add(a, b) { return a + b; }" > src/math.ts
echo '<WET_DIGEST>{"files_changed":["src/math.ts"],"summary":"Fixed addition operator","tests_added":1,"risks":[]}</WET_DIGEST>'
echo '<WET_EXIT_SIGNAL status="DONE"/>'
exit 0
`,
      { mode: 0o755 }
    );

    // Configure global config with quiet_hours disabled (or always active) and active custom provider
    const cfg = loadGlobalConfig();
    saveGlobalConfig({
      ...cfg,
      provider: "custom",
      schedule: {
        ...cfg.schedule,
        auto_detect_reset: false,
        fallback_schedule_confirmed: false,
        window_hours: 5,
        wave_buffer_minutes: 15,
        hard_stop_before_reset_minutes: 10,
        quiet_hours: {
          enabled: false,
          start: "22:00",
          end: "08:00",
          allow_daytime_if_expiring_within_hours: 6
        }
      },
      calibration: {
        ...cfg.calibration,
        sync_external_benchmarks: false
      },
      custom_provider: {
        binary: mockAi,
        audit_args: ["audit", "{{PROMPT}}"],
        exec_args: ["exec", "{{PROMPT}}"],
        usage_cmd: usageScript,
        use_pty: false
      }
    });

    armProject(tmpRepo, { forceReplace: true });

    // ─── WAVE 1: Runs Audit, then hits 5h RATE LIMIT on T-001 ───
    fs.writeFileSync(modeFile, "hit_rate_limit", "utf-8");
    fs.writeFileSync(
      usageFile,
      "5-hour limit: 20% used · Resets in 2 hours\nWeekly limit: 85% used · Resets Mon 08:00\n",
      "utf-8"
    );

    // Ensure reset is close enough (in < 10h) by computing weekday/time or relative hours:
    // Actually `Resets in 3 days` vs close weekly reset: let's check wave timing!
    // Wait: if today is e.g. Mon, next Mon might be > 10h away (WAIT_UNTIL_START)!
    // So set usage to Daily 24h cap resetting in 4 hours -> 80% used -> remaining 19% -> starts NOW!
    fs.writeFileSync(
      usageFile,
      "5-hour limit: 20% used · Resets in 2 hours\nDaily limit: 60% used · Resets in 4 hours\n",
      "utf-8"
    );

    // Wait: parseUsageText parses Daily limit -> daily_24h ONLY when weeklyUsedPct is null!
    // AND in parseUsageText, weeklyUsedPct was null, so primary = daily_24h (durationHours: 24, usedPct: 60, resetAt: +4h)!
    // With sub_window (5h) + primary (daily 24h), remaining = 39% -> ceil(39/10) = 4 waves -> plannedStartAt in past -> START_WAVE_NOW!
    const tick1 = await runWatchTick();
    expect(tick1.executed).toBe(true);
    expect(tick1.action).toBe("RATE_LIMITED_5H");

    const stateAfterWave1 = loadMachineState();
    expect(stateAfterWave1.activeProject?.status).toBe("waiting_window_reset");
    expect(stateAfterWave1.activeProject?.nextWakeAt).not.toBeNull();

    const backlog1 = loadBacklog(path.join(tmpRepo, ".wet", "tasks.json"));
    expect(backlog1?.tasks[0]?.status).toBe("pending");

    // ─── WAVE 2: Resumes T-001, fails gate, auto-repairs, integrates commit ───
    fs.writeFileSync(modeFile, "fail_then_repair", "utf-8");
    const tick2 = await runWatchTick();
    expect(tick2.executed).toBe(true);
    expect(tick2.action).toBe("COMPLETED");

    const stateAfterWave2 = loadMachineState();
    expect(stateAfterWave2.activeProject?.status).toBe("completed_cycle");

    const backlog2 = loadBacklog(path.join(tmpRepo, ".wet", "tasks.json"));
    expect(backlog2?.tasks[0]?.status).toBe("completed");
    expect(backlog2?.tasks[0]?.retries).toBe(1);
    expect(backlog2?.tasks[0]?.commit_sha).toMatch(/^[a-f0-9]{40}$/);

    // Verify Zero-Touch Git on repoRoot!
    const { stdout: currentBranch } = await execa("git", ["branch", "--show-current"], { cwd: tmpRepo });
    expect(currentBranch.trim()).toBe("feature/user-wip");
    expect(fs.readFileSync(path.join(tmpRepo, "user-wip.txt"), "utf-8")).toBe("UNCOMMITTED HUMAN WORK - NEVER TOUCH\n");
    expect(fs.readFileSync(path.join(tmpRepo, "src", "math.ts"), "utf-8")).toContain("a - b"); // Untouched in user's branch!

    // Verify audit branch contains fixed code!
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const expectedAuditBranch = `ai-weekend-audit-${dateStr}`;
    const { stdout: fixedContent } = await execa(
      "git",
      ["show", `${expectedAuditBranch}:src/math.ts`],
      { cwd: tmpRepo }
    );
    expect(fixedContent.trim()).toBe("export function add(a, b) { return a + b; }");

    // Verify auto-repair actually invoked runRepair
    expect(fs.readFileSync(modeFile, "utf-8").trim()).toBe("broken_once");

    // ─── TICK 3: Post-Reset Auto-Renewal archives old tasks.json & triggers fresh audit ───
    updateActiveProject({
      lockedCycleResetAt: new Date(Date.now() - 45 * 60_000).toISOString() // 45m past reset (>30m grace)
    });

    const tick3 = await runWatchTick();
    expect(tick3.executed).toBe(true);

    // Old backlog was archived and a second audit ran!
    const archivedFiles = fs
      .readdirSync(path.join(tmpRepo, ".wet"))
      .filter((f) => f.startsWith("tasks-completed-") && f.endsWith(".json"));
    expect(archivedFiles.length).toBe(1);
    expect(fs.readFileSync(path.join(stateDir, "audit-count.txt"), "utf-8").trim()).toBe("2");
  }, 20000);
});
