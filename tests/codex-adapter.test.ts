import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseDigest, parseExitSignal } from "../src/adapters/agent-adapter.js";
import {
  CodexAdapter,
  extractCodexStreamError,
  extractTextFromCodexStream,
  findRecentCodexRollouts
} from "../src/adapters/codex-adapter.js";
import { GlobalConfigSchema } from "../src/config/schema.js";
import { DIGEST, DONE, mockCli, ndjson, removeDir } from "./helpers.js";

const agentMessage = (text: string) => ({ type: "item.completed", item: { id: "item_0", type: "agent_message", text } });

describe("Codex event stream", () => {
  it("collects the assistant text from the JSON events", () => {
    const stream = ndjson(
      { type: "thread.started", thread_id: "t1" },
      {
        type: "item.created",
        item: { type: "message", role: "assistant", content: [{ type: "text", text: `Applied the fix.\n${DONE}\n${DIGEST(["src/auth.ts"], "Patched timing attack", 2)}` }] }
      },
      agentMessage("Second message"),
      { type: "turn.completed", usage: { input_tokens: 10 } }
    );
    const text = extractTextFromCodexStream(stream);
    expect(parseExitSignal(text).status).toBe("DONE");
    expect(parseDigest(text)).toMatchObject({ files_changed: ["src/auth.ts"], tests_added: 2 });
    expect(text).toContain("Second message");
    expect(extractTextFromCodexStream("plain text answer")).toBe("plain text answer");
  });

  it("finds the error that ended the turn", () => {
    expect(extractCodexStreamError(ndjson(agentMessage("working"), { type: "error", message: "You've hit your usage limit. Try again in 2 hours 13 minutes." }))).toBe(
      "You've hit your usage limit. Try again in 2 hours 13 minutes."
    );
    expect(extractCodexStreamError(ndjson({ type: "turn.failed", error: { message: "stream disconnected" } }))).toBe("stream disconnected");
    expect(extractCodexStreamError(ndjson(agentMessage('the "error" handling is fine')))).toBeUndefined();
    expect(extractCodexStreamError("not json")).toBeUndefined();
  });
});

describe("CodexAdapter", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-codex-test-"));
  });
  afterEach(() => removeDir(dir));

  it("audits in a read-only sandbox and works in a workspace-write sandbox", async () => {
    const cli = mockCli(dir, { stdout: ndjson(agentMessage(`${DIGEST(["a.ts"])}\n${DONE}`)) });
    const adapter = new CodexAdapter({ binary: cli.bin });

    expect((await adapter.runAudit("audit codebase prompt", dir)).status).toBe("DONE");
    const audit = cli.lastCall();
    expect(audit.argv.slice(0, 5)).toEqual(["exec", "--sandbox", "read-only", "--json", "--skip-git-repo-check"]);
    expect(audit.argv[5]).toBe("--output-last-message");
    expect(audit.argv[audit.argv.length - 1]).toBe("-");
    // The prompt travels on stdin, never on the command line
    expect(audit.stdin).toBe("audit codebase prompt");
    expect(audit.argv.join(" ")).not.toContain("audit codebase prompt");
    // Flags that current Codex releases reject or that would ask for approval
    for (const flag of ["--full-auto", "--ask-for-approval", "-p", "-m"]) {
      expect(audit.argv).not.toContain(flag);
    }
    expect(fs.realpathSync(audit.cwd)).toBe(fs.realpathSync(dir));

    expect((await adapter.runTask("execute task prompt", dir, { model: "auto" })).status).toBe("DONE");
    expect(cli.lastCall().argv.slice(0, 3)).toEqual(["exec", "--sandbox", "workspace-write"]);
    expect(cli.lastCall().argv).not.toContain("-m");

    await adapter.runRepair("repair prompt", dir, { model: "gpt-5.2-codex", extraFlags: ["-c", 'model_reasoning_effort="high"'] });
    const repair = cli.lastCall().argv;
    expect(repair.slice(0, 3)).toEqual(["exec", "--sandbox", "workspace-write"]);
    expect(repair.slice(-5)).toEqual(["-m", "gpt-5.2-codex", "-c", 'model_reasoning_effort="high"', "-"]);
  });

  it("sends very large prompts through stdin untouched", async () => {
    const cli = mockCli(dir, { stdout: ndjson(agentMessage(`Handled HTTP 429 quota edge case.\n${DONE}`)) });
    const hugePrompt = `Check quota 429 handling\n${"A".repeat(300_000)}`;
    const res = await new CodexAdapter({ binary: cli.bin }).runRepair(hugePrompt, dir);
    expect(res.status).toBe("DONE");
    expect(cli.lastCall().stdin).toBe(hugePrompt);
  });

  it("uses the final message file when the event stream does not carry the answer", async () => {
    const cli = mockCli(dir, {
      stdout: ndjson({ type: "thread.started" }, { type: "turn.completed" }),
      lastMessage: `${DIGEST(["src/b.ts"], "From the last message", 1)}\n${DONE}`
    });
    const res = await new CodexAdapter({ binary: cli.bin }).runTask("Work", dir);
    expect(res.status).toBe("DONE");
    expect(res.digest).toMatchObject({ files_changed: ["src/b.ts"], summary: "From the last message" });
    // The temporary file is gone
    const lastMessageFile = cli.lastCall().argv[cli.lastCall().argv.indexOf("--output-last-message") + 1]!;
    expect(fs.existsSync(path.dirname(lastMessageFile))).toBe(false);
  });

  it("maps the effort level to what Codex supports and never invents a model", () => {
    const adapter = new CodexAdapter();
    expect(adapter.getTopModelProfile(GlobalConfigSchema.parse({ provider: "codex", reasoning_effort: "max" }))).toEqual({
      model: "auto",
      effort: "max",
      extraFlags: ["-c", 'model_reasoning_effort="high"']
    });
    expect(adapter.getTopModelProfile(GlobalConfigSchema.parse({ provider: "codex", reasoning_effort: "xhigh" })).extraFlags).toEqual([
      "-c",
      'model_reasoning_effort="xhigh"'
    ]);
    expect(adapter.getTopModelProfile(GlobalConfigSchema.parse({ provider: "codex", model_override: "gpt-5.2-codex", reasoning_effort: "low" }))).toMatchObject({
      model: "gpt-5.2-codex",
      extraFlags: ["-c", 'model_reasoning_effort="low"']
    });
  });

  it("recognises usage limits on stderr and in the event stream", async () => {
    const stderr5h = mockCli(dir, { exitCode: 1, stderr: "Error 429: Rate limit reached. 5-hour quota exhausted. Resets at 14:00.\n" }, "a.cjs");
    expect(await new CodexAdapter({ binary: stderr5h.bin }).runTask("Work", dir)).toMatchObject({
      status: "RATE_LIMITED",
      exitCode: 429,
      rateLimitType: "5h"
    });

    const stderrWeekly = mockCli(dir, { exitCode: 1, stderr: "API Error: Weekly usage limit exceeded. Resets next Monday.\n" }, "b.cjs");
    expect(await new CodexAdapter({ binary: stderrWeekly.bin }).runTask("Work", dir)).toMatchObject({
      status: "RATE_LIMITED",
      rateLimitType: "weekly"
    });

    // A long transcript followed by the limit event: the wait time tells which limit it is
    const stream = mockCli(dir, {
      exitCode: 1,
      stdout: ndjson(agentMessage("x".repeat(6000)), { type: "error", message: "You've hit your usage limit. Try again in 3 days 4 hours 5 minutes." })
    }, "c.cjs");
    const res = await new CodexAdapter({ binary: stream.bin }).runTask("Work", dir);
    expect(res).toMatchObject({ status: "RATE_LIMITED", rateLimitType: "weekly" });
    const waitHours = (new Date(res.rateLimitReset!).getTime() - Date.now()) / 3600_000;
    expect(waitHours).toBeGreaterThan(75.9);
    expect(waitHours).toBeLessThan(76.2);

    const session = mockCli(dir, { exitCode: 1, stdout: ndjson({ type: "error", message: "You've hit your usage limit. Try again in 2 hours 13 minutes." }) }, "d.cjs");
    expect(await new CodexAdapter({ binary: session.bin }).runTask("Work", dir)).toMatchObject({ status: "RATE_LIMITED", rateLimitType: "5h" });
  });

  it("reports other failures with the reason Codex gave", async () => {
    const auth = mockCli(dir, { exitCode: 1, stdout: ndjson({ type: "error", message: "Not logged in. Run `codex login`." }) }, "auth.cjs");
    const res = await new CodexAdapter({ binary: auth.bin }).runTask("Work", dir);
    expect(res.status).toBe("FAILED");
    expect(res.error).toBe("Not logged in. Run `codex login`.");

    const slow = mockCli(dir, { sleepMs: 8000, stdout: ndjson(agentMessage(DONE)) }, "slow.cjs");
    const timedOut = await new CodexAdapter({ binary: slow.bin }).runTask("Slow", dir, { timeoutSec: 1 });
    expect(timedOut.status).toBe("FAILED");
    expect(timedOut.error).toContain("exceeded the 1s time limit");
  });

  it("reads the quota from the newest local session that recorded it", async () => {
    const sessions = path.join(dir, "sessions");
    const day = path.join(sessions, "2026", "12", "07");
    fs.mkdirSync(day, { recursive: true });
    const now = Date.now();
    const rateLimits = (subPct: number, weekPct: number) =>
      JSON.stringify({
        timestamp: new Date(now - 60_000).toISOString(),
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: subPct, window_minutes: 300, resets_in_seconds: 7200 },
            secondary: { used_percent: weekPct, window_minutes: 10080, resets_in_seconds: 400_000 }
          }
        }
      });

    const older = path.join(day, "rollout-a.jsonl");
    const newer = path.join(day, "rollout-b.jsonl");
    const newestWithoutLimits = path.join(day, "rollout-c.jsonl");
    fs.writeFileSync(older, `${rateLimits(10, 20)}\n`);
    fs.writeFileSync(newer, `{"type":"session_meta"}\n${rateLimits(42.5, 12)}\n`);
    fs.writeFileSync(newestWithoutLimits, '{"type":"session_meta"}\n');
    fs.utimesSync(older, new Date(now - 3600_000), new Date(now - 3600_000));
    fs.utimesSync(newer, new Date(now - 120_000), new Date(now - 120_000));
    fs.writeFileSync(path.join(day, "notes.txt"), "ignored");

    expect(findRecentCodexRollouts(sessions).map((f) => path.basename(f))).toEqual(["rollout-c.jsonl", "rollout-b.jsonl", "rollout-a.jsonl"]);
    expect(findRecentCodexRollouts(path.join(dir, "missing"))).toEqual([]);

    const usage = await new CodexAdapter({ sessionsDir: sessions }).probeUsage();
    expect(usage.source).toBe("local_logs");
    expect(usage.window5hUsedPct).toBe(42.5);
    expect(usage.weeklyUsedPct).toBe(12);
    expect(usage.weeklyResetAt).toBeInstanceOf(Date);

    const none = await new CodexAdapter({ sessionsDir: path.join(dir, "missing") }).probeUsage();
    expect(none.source).toBe("fallback_manual");
    expect(none.buckets).toEqual([]);
    expect(none.note).toContain("codex login");
  });
});
