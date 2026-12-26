import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractTextFromClaudeStream, parseDigest, parseExitSignal } from "../src/adapters/agent-adapter.js";
import {
  CLAUDE_AUDIT_TOOLS,
  CLAUDE_EXEC_TOOLS,
  ClaudeAdapter,
  claudeResultSucceeded,
  extractClaudeResultError
} from "../src/adapters/claude-adapter.js";
import { GlobalConfigSchema } from "../src/config/schema.js";
import { DIGEST, DONE, mockCli, ndjson, removeDir } from "./helpers.js";

const assistant = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const success = (result: string, extra: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result,
  total_cost_usd: 0.08,
  ...extra
});
const USAGE_TEXT =
  "Current session: 13% used · resets Dec 7, 5:50pm (Europe/Rome)\nCurrent week (all models): 2% used · resets Dec 13, 6pm (Europe/Rome)";

describe("Claude stream-json transcript", () => {
  it("extracts the answer and the cost from the NDJSON events", () => {
    const transcript = ndjson(
      { type: "system", message: "Starting session" },
      assistant(`I have investigated the issue and applied the fix.\n${DIGEST(["src/auth.ts"], "Fixed session timeout", 1)}`),
      { type: "result", result: DONE, total_cost_usd: 0.042 }
    );
    const extracted = extractTextFromClaudeStream(transcript);
    expect(extracted.costUsd).toBe(0.042);
    expect(parseExitSignal(extracted.text).status).toBe("DONE");
    expect(parseDigest(extracted.text)).toMatchObject({ files_changed: ["src/auth.ts"], tests_added: 1 });
  });

  it("keeps plain text as it is", () => {
    const rawText = `Just simple output\n${DONE}`;
    const extracted = extractTextFromClaudeStream(rawText);
    expect(extracted.text).toBe(rawText);
    expect(extracted.costUsd).toBeUndefined();
  });

  it("tells a successful result from a failed one", () => {
    expect(claudeResultSucceeded(ndjson(assistant("hi"), success("ok")))).toBe(true);
    expect(claudeResultSucceeded(ndjson(assistant("hi")))).toBe(false);
    expect(claudeResultSucceeded("plain text")).toBe(false);

    const maxTurns = ndjson({ type: "result", subtype: "error_max_turns", is_error: true, terminal_reason: "max_turns" });
    expect(claudeResultSucceeded(maxTurns)).toBe(false);
    expect(extractClaudeResultError(maxTurns)).toBe("Claude Code ended with error_max_turns / max_turns");
    expect(
      extractClaudeResultError(ndjson({ type: "result", subtype: "error_during_execution", is_error: true, api_error_status: 529, result: "Overloaded" }))
    ).toBe("Claude Code ended with error_during_execution / HTTP 529: Overloaded");
    expect(extractClaudeResultError(ndjson(success("fine")))).toBeUndefined();
    expect(extractClaudeResultError("no result at all")).toBeUndefined();
  });
});

describe("ClaudeAdapter usage probe", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-claude-probe-"));
  });
  afterEach(() => removeDir(dir));

  const usageResult = (text: string, isError = false) => JSON.stringify({ type: "result", subtype: "success", is_error: isError, result: text });
  const cacheFile = (fetchedAtMs: number, sessionPct = 13.42, weekPct = 2.31) => {
    const file = path.join(dir, "claude.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        oauthAccount: { organizationType: "claude_pro" },
        cachedUsageUtilization: {
          fetchedAtMs,
          utilization: {
            five_hour: { utilization: Math.round(sessionPct), utilization_precise: sessionPct, resets_at: "2026-12-07T16:50:00.000Z" },
            seven_day: { utilization: Math.round(weekPct), utilization_precise: weekPct, resets_at: "2026-12-13T17:00:00.000Z" },
            seven_day_opus: null
          }
        }
      })
    );
    return file;
  };

  it("runs the zero-token /usage command and reads what it prints", async () => {
    const cli = mockCli(dir, { stdout: usageResult(USAGE_TEXT) });
    const usage = await new ClaudeAdapter({ binary: cli.bin, configFile: path.join(dir, "missing.json") }).probeUsage();

    expect(cli.lastCall().argv).toEqual(["-p", "/usage", "--output-format", "json", "--no-session-persistence"]);
    expect(usage.source).toBe("cli_probe");
    expect(usage.window5hUsedPct).toBe(13);
    expect(usage.weeklyUsedPct).toBe(2);
    expect(usage.buckets.map((b) => [b.role, b.durationHours])).toEqual([
      ["sub_window", 5],
      ["primary", 168]
    ]);
    expect(usage.plan).toBeNull();
  });

  it("prefers the exact figures Claude Code caches right after /usage", async () => {
    const cli = mockCli(dir, { stdout: usageResult("Current session: 50% used\nCurrent week (all models): 60% used") });
    const usage = await new ClaudeAdapter({ binary: cli.bin, configFile: cacheFile(Date.now()) }).probeUsage();

    expect(usage.source).toBe("cli_probe");
    expect(usage.window5hUsedPct).toBe(13.42);
    expect(usage.weeklyUsedPct).toBe(2.31);
    expect(usage.weeklyResetAt?.toISOString()).toBe("2026-12-13T17:00:00.000Z");
    expect(usage.window5hResetAt?.toISOString()).toBe("2026-12-07T16:50:00.000Z");
    expect(usage.plan).toBe("claude_pro");
    expect(usage.buckets.every((b) => b.confidence === "high")).toBe(true);
  });

  it("ignores a cache that /usage did not just refresh when the printed text is readable", async () => {
    const cli = mockCli(dir, { stdout: usageResult(USAGE_TEXT) });
    const usage = await new ClaudeAdapter({ binary: cli.bin, configFile: cacheFile(Date.now() - 5 * 60_000, 80, 90) }).probeUsage();
    expect(usage.window5hUsedPct).toBe(13);
    expect(usage.weeklyUsedPct).toBe(2);
  });

  it("falls back to a recent cache when the live probe fails, and says so", async () => {
    const adapter = new ClaudeAdapter({ binary: path.join(dir, "no-such-claude"), configFile: cacheFile(Date.now() - 5 * 60_000, 80, 90) });
    const usage = await adapter.probeUsage();
    expect(usage.source).toBe("local_logs");
    expect(usage.weeklyUsedPct).toBe(90);
    expect(usage.buckets.every((b) => b.confidence === "medium")).toBe(true);
    expect(usage.note).toContain("cached usage");
  });

  it("reports no quota at all rather than trusting an old cache", async () => {
    const adapter = new ClaudeAdapter({ binary: path.join(dir, "no-such-claude"), configFile: cacheFile(Date.now() - 2 * 3600_000) });
    const usage = await adapter.probeUsage();
    expect(usage.source).toBe("fallback_manual");
    expect(usage.buckets).toEqual([]);
    expect(usage.weeklyUsedPct).toBeNull();
    expect(usage.note).toBeTruthy();
  });

  it("explains why the quota is unknown when Claude Code is not signed in", async () => {
    const cli = mockCli(dir, { stdout: usageResult("Not logged in · Please run /login", true), exitCode: 1 });
    const usage = await new ClaudeAdapter({ binary: cli.bin, configFile: path.join(dir, "missing.json") }).probeUsage();
    expect(usage.source).toBe("fallback_manual");
    expect(usage.note).toBe("Not logged in · Please run /login");
  });

  it("checks whether the CLI is installed", async () => {
    const cli = mockCli(dir, { byFirstArg: { "--version": { stdout: "2.1.337 (Claude Code)\n" } } });
    expect(await new ClaudeAdapter({ binary: cli.bin }).checkInstalled()).toEqual({
      available: true,
      version: "2.1.337 (Claude Code)",
      binaryPath: cli.bin
    });
    expect(await new ClaudeAdapter({ binary: path.join(dir, "nope") }).checkInstalled()).toEqual({ available: false });
  });
});

describe("ClaudeAdapter execution", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-claude-exec-"));
  });
  afterEach(() => removeDir(dir));

  it("runs a task with edit permissions, limits and the prompt on stdin", async () => {
    const cli = mockCli(dir, {
      stdout: ndjson(assistant(`Handled HTTP 429 rate limit bug.\n${DIGEST(["src/a.ts"], "Fixed 429 handling", 1)}`), success(DONE))
    });
    const adapter = new ClaudeAdapter({ binary: cli.bin });
    const profile = adapter.getTopModelProfile(GlobalConfigSchema.parse({ provider: "claude" }));
    expect(profile).toEqual({ model: "opus", effort: "max", extraFlags: ["--effort", "max"] });

    const logFile = path.join(dir, "logs", "T-001.log");
    const res = await adapter.runTask("Fix HTTP 429 handler", dir, {
      model: profile.model,
      extraFlags: profile.extraFlags,
      maxTurns: 12,
      maxBudgetUsd: 1.5,
      logFile
    });

    // The answer talks about rate limits, but the run completed: it is not a quota error
    expect(res).toMatchObject({ status: "DONE", exitCode: 0 });
    expect(res.metrics?.estimatedCostUsd).toBe(0.08);
    expect(res.digest).toMatchObject({ files_changed: ["src/a.ts"], tests_added: 1 });

    const call = cli.lastCall();
    expect(call.argv).toEqual([
      "-p", "--model", "opus", "--output-format", "stream-json", "--verbose", "--no-session-persistence",
      "--effort", "max", "--permission-mode", "acceptEdits", "--max-turns", "12", "--max-budget-usd", "1.5",
      "--allowedTools", CLAUDE_EXEC_TOOLS
    ]);
    expect(call.stdin).toBe("Fix HTTP 429 handler");
    expect(fs.realpathSync(call.cwd)).toBe(fs.realpathSync(dir));
    expect(fs.readFileSync(logFile, "utf-8")).toContain("WET_DIGEST");
  });

  it("audits with read-only tools and never grants edit permissions", async () => {
    const cli = mockCli(dir, { stdout: ndjson(assistant("<WET_BACKLOG_JSON>{}</WET_BACKLOG_JSON>"), success(DONE)) });
    const adapter = new ClaudeAdapter({ binary: cli.bin, defaultModel: "opus", auditModel: "sonnet" });

    expect((await adapter.runAudit("Audit the repository", dir)).status).toBe("DONE");
    const argv = cli.lastCall().argv;
    expect(argv).not.toContain("--permission-mode");
    expect(argv).not.toContain("--max-turns");
    expect(argv[argv.indexOf("--allowedTools") + 1]).toBe(CLAUDE_AUDIT_TOOLS);
    expect(argv[argv.indexOf("--model") + 1]).toBe("sonnet");

    for (const tool of ["Edit", "Write", "Bash(npm", "Bash(node"]) {
      expect(CLAUDE_AUDIT_TOOLS).not.toContain(tool);
    }
    expect(CLAUDE_EXEC_TOOLS).toContain("Edit");
    // A PHP project has to be able to check its own syntax and run its tests
    expect(CLAUDE_EXEC_TOOLS).toContain("Bash(php *)");
    // The agent never commits, pushes or deletes on its own
    for (const forbidden of ["git commit", "git push", "git reset", "rm "]) {
      expect(CLAUDE_EXEC_TOOLS).not.toContain(forbidden);
    }

    // The default model maps to the audit model; an explicit other model (per-model quota) wins
    await adapter.runAudit("Audit", dir, { model: "opus" });
    expect(cli.lastCall().argv[2]).toBe("sonnet");
    await adapter.runAudit("Audit", dir, { model: "haiku" });
    expect(cli.lastCall().argv[2]).toBe("haiku");
    await adapter.runRepair("Repair", dir);
    expect(cli.lastCall().argv[2]).toBe("opus");
    expect(cli.lastCall().argv).toContain("acceptEdits");
  });

  it("recognises a rejected session or weekly limit from the structured event", async () => {
    const rejected = (windows: Record<string, unknown>) =>
      ndjson(
        { type: "rate_limit_event", rate_limit_info: { status: "rejected", unifiedWindows: windows } },
        { type: "result", subtype: "error_during_execution", is_error: true, result: "You've hit your limit" }
      );

    const session = mockCli(dir, {
      exitCode: 1,
      stdout: rejected({
        five_hour: { utilization: 1, resetsAt: 1796662200, status: "rejected" },
        seven_day: { utilization: 0.4, resetsAt: 1797181200, status: "allowed" }
      })
    }, "session.cjs");
    const res = await new ClaudeAdapter({ binary: session.bin }).runTask("Work", dir);
    expect(res).toMatchObject({ status: "RATE_LIMITED", exitCode: 429, rateLimitType: "5h" });
    expect(res.rateLimitReset).toBe(new Date(1796662200 * 1000).toISOString());
    expect(res.observedBuckets?.map((b) => [b.role, b.usedPct])).toEqual([
      ["sub_window", 100],
      ["primary", 40]
    ]);

    const weekly = mockCli(dir, {
      exitCode: 1,
      stdout: rejected({
        five_hour: { utilization: 0.2, resetsAt: 1796662200, status: "allowed" },
        seven_day: { utilization: 1, resetsAt: 1797181200, status: "rejected" }
      })
    }, "weekly.cjs");
    const weeklyRes = await new ClaudeAdapter({ binary: weekly.bin }).runTask("Work", dir);
    expect(weeklyRes).toMatchObject({ status: "RATE_LIMITED", rateLimitType: "weekly" });
    expect(weeklyRes.rateLimitReset).toBe(new Date(1797181200 * 1000).toISOString());
  });

  it("reports live quota figures observed during a normal run", async () => {
    const cli = mockCli(dir, {
      stdout: ndjson(
        {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            unifiedWindows: {
              five_hour: { utilization: 0.15, resetsAt: 1796662200, status: "allowed" },
              seven_day: { utilization: 0.03, resetsAt: 1797181200, status: "allowed" }
            }
          }
        },
        assistant(DIGEST(["a.ts"])),
        success(DONE)
      )
    });
    const res = await new ClaudeAdapter({ binary: cli.bin }).runTask("Work", dir);
    expect(res.status).toBe("DONE");
    expect(res.observedBuckets?.map((b) => b.usedPct)).toEqual([15, 3]);
  });

  it("recognises a limit message printed as plain text", async () => {
    const cli = mockCli(dir, { exitCode: 1, stderr: "You've hit your session limit · resets 5:50pm (Europe/Rome)\n" });
    const res = await new ClaudeAdapter({ binary: cli.bin }).runTask("Work", dir);
    expect(res).toMatchObject({ status: "RATE_LIMITED", exitCode: 429, rateLimitType: "5h" });
  });

  it("explains a run that ended on the turn or budget limit", async () => {
    const cli = mockCli(dir, {
      exitCode: 1,
      stdout: ndjson(assistant("Working on it..."), { type: "result", subtype: "error_max_turns", is_error: true })
    });
    const res = await new ClaudeAdapter({ binary: cli.bin }).runTask("Work", dir, { maxTurns: 3 });
    expect(res.status).toBe("FAILED");
    expect(res.error).toContain("error_max_turns");
  });

  it("does not mistake a completed answer about rate limits for a quota error", async () => {
    const cli = mockCli(dir, { stdout: ndjson(assistant("The rate limit handler returns 429 too early."), success("See above.")) });
    const res = await new ClaudeAdapter({ binary: cli.bin }).runTask("Review the limiter", dir);
    expect(res.status).toBe("FAILED");
    expect(res.exitCode).toBe(0);
    expect(res.error).toContain("without the <WET_EXIT_SIGNAL");
  });

  it("stops a run that exceeds its time limit, and never starts one past the deadline", async () => {
    const slow = mockCli(dir, { sleepMs: 8000, stdout: ndjson(success(DONE)) });
    const started = Date.now();
    const res = await new ClaudeAdapter({ binary: slow.bin }).runTask("Slow", dir, { timeoutSec: 1 });
    expect(res.status).toBe("FAILED");
    expect(res.error).toContain("exceeded the 1s time limit");
    expect(Date.now() - started).toBeLessThan(6000);

    const before = slow.calls().length;
    const late = await new ClaudeAdapter({ binary: slow.bin }).runTask("Late", dir, { deadlineAt: new Date(Date.now() - 1000) });
    expect(late).toMatchObject({ status: "FAILED", exitCode: 124 });
    expect(slow.calls().length).toBe(before);

    // The deadline shortens the time limit
    const capped = await new ClaudeAdapter({ binary: slow.bin }).runTask("Capped", dir, {
      timeoutSec: 600,
      deadlineAt: new Date(Date.now() + 1200)
    });
    expect(capped.status).toBe("FAILED");
    expect(capped.error).toContain("time limit");
  });

  it("reports a missing binary as a failure", async () => {
    const res = await new ClaudeAdapter({ binary: path.join(dir, "no-such-claude") }).runTask("Work", dir);
    expect(res.status).toBe("FAILED");
    expect(res.error).toBeTruthy();
  });
});
