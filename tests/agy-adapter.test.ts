import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_ARGV_PROMPT_BYTES, parseDigest, parseExitSignal } from "../src/adapters/agent-adapter.js";
import {
  AgyAdapter,
  clearAgyModelsCache,
  normalizeAgyOutput,
  parseAgyEnvelope,
  parseAgyModelsOutput,
  applyAgyEffort,
  resolveAgyModel,
  selectTopAgyModel,
  splitAgyModelId
} from "../src/adapters/agy-adapter.js";
import { GlobalConfigSchema } from "../src/config/schema.js";
import { ownSessionIds } from "../src/utils/own-sessions.js";
import { DIGEST, DONE, mockCli, removeDir } from "./helpers.js";

// Output of `agy models` (agy 1.5.25)
const MODELS_OUTPUT = `
⠋ Fetching available models...⠙ Fetching available models...
gemini-4-hydrogen-high    Gemini 4 Hydrogen (High)
gemini-4-hydrogen-xhigh   Gemini 4 Hydrogen (XHigh)
gemini-4-hydrogen-medium  Gemini 4 Hydrogen (Medium)
gemini-4-hydrogen-low     Gemini 4 Hydrogen (Low)
gemini-3.8-flash-high     Gemini 3.8 Flash (High)
claude-sonnet-4-6         Claude Sonnet 4.6 (Thinking)
claude-opus-4-6-thinking  Claude Opus 4.6 (Thinking)
gpt-oss-120b-medium       GPT-OSS 120B (Medium)
`;

// Output of `agy usage --json` (agy 1.5.25)
const USAGE_JSON = JSON.stringify({
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t42%\t2026-12-12T22:54:45Z\n",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.42, reset_time: "2026-12-12T22:54:45Z" },
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-07T14:53:28Z" }
          ]
        }
      ]
    }
  }
});

const envelope = (response: string, status = "SUCCESS") => JSON.stringify({ status, response });

describe("agy output parsing", () => {
  it("lists the models and picks the strongest reasoning one", () => {
    const models = parseAgyModelsOutput(MODELS_OUTPUT);
    expect(models).toHaveLength(8);
    expect(models).toContain("gemini-4-hydrogen-xhigh");
    expect(models).toContain("claude-opus-4-6-thinking");

    expect(selectTopAgyModel(models)).toBe("gemini-4-hydrogen-xhigh");
    expect(selectTopAgyModel(models.filter((m) => !m.includes("xhigh")))).toBe("claude-opus-4-6-thinking");
    expect(selectTopAgyModel(models, "claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
    expect(selectTopAgyModel([])).toBeNull();
  });

  it("turns a quota group name into a model the CLI accepts", () => {
    const models = parseAgyModelsOutput(MODELS_OUTPUT);
    expect(resolveAgyModel(models, undefined)).toBeNull();
    expect(resolveAgyModel(models, "auto")).toBeNull();
    expect(resolveAgyModel(models, "gemini-4-hydrogen-low")).toBe("gemini-4-hydrogen-low");
    expect(resolveAgyModel(models, "gemini")).toBe("gemini-4-hydrogen-xhigh");
    expect(resolveAgyModel(models, "Claude")).toBe("claude-opus-4-6-thinking");
    // Unknown names are passed through: the CLI reports its own error
    expect(resolveAgyModel(models, "mystery-model")).toBe("mystery-model");
    expect(resolveAgyModel([], "gemini")).toBe("gemini");
    // agy has no "max" effort for Gemini and rejects --effort next to a model id: the effort picks the variant
    expect(resolveAgyModel(models, "gemini", "max")).toBe("gemini-4-hydrogen-xhigh");
    expect(resolveAgyModel(models, "gemini", "high")).toBe("gemini-4-hydrogen-high");
    expect(resolveAgyModel(models, "auto", "medium")).toBe("gemini-4-hydrogen-medium");
    expect(resolveAgyModel([], "auto", "max")).toBeNull();
    // A model named exactly is used as it is
    expect(resolveAgyModel(models, "gemini-4-hydrogen-low", "max")).toBe("gemini-4-hydrogen-low");
  });

  it("reads the effort in agy's model names and picks the closest variant", () => {
    expect(splitAgyModelId("gemini-4-neon-xhigh")).toEqual({ base: "gemini-4-neon", effort: "xhigh" });
    expect(splitAgyModelId("claude-opus-4-6-thinking")).toEqual({ base: "claude-opus-4-6-thinking", effort: null });
    const models = ["claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high", "gemini-4-neon-low", "gemini-4-neon-xhigh"];
    // Opus stops at high: max and xhigh get the strongest there is
    expect(applyAgyEffort(models, "claude-opus-5-5-high", "max")).toBe("claude-opus-5-5-high");
    expect(applyAgyEffort(models, "claude-opus-5-5-high", "low")).toBe("claude-opus-5-5-low");
    // Nothing at or below "medium" but low... and nothing below "none": the weakest above
    expect(applyAgyEffort(models, "gemini-4-neon-xhigh", "medium")).toBe("gemini-4-neon-low");
    expect(applyAgyEffort(models, "gemini-4-neon-xhigh", "none")).toBe("gemini-4-neon-low");
    expect(applyAgyEffort(models, "gemini-4-neon-xhigh", null)).toBe("gemini-4-neon-xhigh");
    expect(applyAgyEffort(models, "claude-opus-4-6-thinking", "max")).toBe("claude-opus-4-6-thinking");
  });

  it("strips terminal escapes and unwraps the JSON envelope", () => {
    const raw = `\u001b[32mStarting...\u001b[0m\r\n${envelope(`${DIGEST(["src/foo.ts"], "Cleaned types")}\n${DONE}`)}`;
    const normalized = normalizeAgyOutput(raw);
    expect(normalized).not.toContain("\u001b[32m");
    expect(parseExitSignal(normalized).status).toBe("DONE");
    expect(parseDigest(normalized)).toMatchObject({ files_changed: ["src/foo.ts"], summary: "Cleaned types" });
    expect(normalizeAgyOutput("plain answer")).toBe("plain answer");
  });

  it("recovers an envelope broken by terminal line wrapping", () => {
    const padding = "x".repeat(140);
    const wrapped = `{\n"response": "Processed ${padding} and fixed HTTP 429\nretry bug.\\n${DIGEST(["src/api.ts"], "Fixed wrap", 1).replace(/"/g, '\\"')}\\n<WET_EXIT_SIGNAL status=\\"DONE\\"/>"\n}`;
    const unwrapped = normalizeAgyOutput(wrapped);
    expect(unwrapped).toContain(DONE);
    expect(parseDigest(unwrapped)?.files_changed).toEqual(["src/api.ts"]);
  });

  it("reads the status and the error of the envelope", () => {
    expect(parseAgyEnvelope(envelope("hi"))).toEqual({ status: "SUCCESS", error: null });
    expect(parseAgyEnvelope('{"status":"ERROR","error":"model not found"}')).toEqual({ status: "ERROR", error: "model not found" });
    expect(parseAgyEnvelope('{"status":"ERROR","error":{"message":"quota exceeded"}}')).toEqual({ status: "ERROR", error: "quota exceeded" });
    expect(parseAgyEnvelope("no json here")).toEqual({ status: null, error: null });
    expect(parseAgyEnvelope("{ broken")).toEqual({ status: null, error: null });
  });
});

describe("AgyAdapter", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-agy-test-"));
    clearAgyModelsCache();
  });
  afterEach(() => {
    clearAgyModelsCache();
    removeDir(dir);
  });

  const cliWith = (behavior: Parameters<typeof mockCli>[1] = {}, name?: string) =>
    mockCli(dir, { byFirstArg: { models: { stdout: MODELS_OUTPUT }, usage: { stdout: USAGE_JSON } }, ...behavior }, name);

  it("audits in plan mode and can never be given write permissions", async () => {
    const cli = cliWith({ stdout: envelope(`<WET_BACKLOG_JSON>{}</WET_BACKLOG_JSON>\n${DONE}`) });
    const adapter = new AgyAdapter({ binary: cli.bin });
    const result = await adapter.runAudit("Analyze repo", dir, {
      model: "gemini-4-hydrogen-xhigh",
      // Even if a caller asks for it, the audit stays read-only
      extraFlags: ["--effort", "max", "--mode", "accept-edits", "--dangerously-skip-permissions"],
      timeoutSec: 600
    });

    expect(result.status).toBe("DONE");
    expect(result.digest).toBeNull();
    // Never --effort: agy rejects it next to a model id that does not carry the same effort
    expect(cli.lastCall().argv).toEqual([
      "-p", "Analyze repo", "--output-format", "json", "--mode", "plan",
      "--model", "gemini-4-hydrogen-xhigh", "--print-timeout", "600s"
    ]);
    expect(cli.lastCall().stdin).toBe("");
  });

  it("remembers the conversations it started, so they are not taken for the user's", async () => {
    const cli = cliWith({ stdout: JSON.stringify({ conversation_id: "a2009627-f6e0-49c7-bdaa-8ed7d42e0f08", status: "SUCCESS", response: DONE }) });
    await new AgyAdapter({ binary: cli.bin }).runAudit("Audit", dir);
    expect(ownSessionIds().has("a2009627-f6e0-49c7-bdaa-8ed7d42e0f08")).toBe(true);
    expect(parseAgyEnvelope('{"conversation_id":"","status":"ERROR"}')).toEqual({ status: "ERROR", error: null });
  });

  it("executes and repairs with edits accepted inside the worktree", async () => {
    const cli = cliWith({ stdout: envelope(`${DIGEST(["src/fix.ts"], "Fixed", 1)}\n${DONE}`) });
    const adapter = new AgyAdapter({ binary: cli.bin });

    const task = await adapter.runTask("Fix bug", dir, { model: "gemini", extraFlags: ["--effort", "high"] });
    expect(task.status).toBe("DONE");
    expect(task.digest?.files_changed).toEqual(["src/fix.ts"]);
    expect(cli.lastCall().argv).toEqual([
      "-p", "Fix bug", "--output-format", "json", "--mode", "accept-edits", "--dangerously-skip-permissions",
      // "gemini" is a quota group: the best Gemini model of `agy models`, in the variant of the effort asked for
      "--model", "gemini-4-hydrogen-high", "--print-timeout", "1800s"
    ]);
    expect(fs.realpathSync(cli.lastCall().cwd)).toBe(fs.realpathSync(dir));

    const repair = await adapter.runRepair("Repair build", dir);
    expect(repair.status).toBe("DONE");
    const argv = cli.lastCall().argv;
    expect(argv).toContain("accept-edits");
    expect(argv).toContain("--dangerously-skip-permissions");
    // No model and no effort requested: the CLI decides
    expect(argv).not.toContain("--model");
    expect(argv).not.toContain("--effort");
  });

  it("keeps the JSON envelope even when the project config asks for another output format", async () => {
    const cli = cliWith({ stdout: envelope(DONE) });
    const adapter = new AgyAdapter({ binary: cli.bin, extraArgs: ["--output-format", "stream-json", "--sandbox"] });
    await adapter.runAudit("Audit", dir);
    const argv = cli.lastCall().argv;
    expect(argv.filter((a) => a === "--output-format")).toHaveLength(1);
    expect(argv).not.toContain("stream-json");
    expect(argv).toContain("--sandbox");
  });

  it("trims an over-long prompt to fit the command line, keeping its head and tail", async () => {
    const cli = cliWith({ stdout: envelope(DONE) });
    const prompt = `HEAD-INSTRUCTIONS ${"d".repeat(400_000)} TAIL-PROTOCOL`;
    const result = await new AgyAdapter({ binary: cli.bin }).runAudit(prompt, dir);
    expect(result.status).toBe("DONE");
    const sent = cli.lastCall().argv[1]!;
    expect(Buffer.byteLength(sent)).toBeLessThanOrEqual(MAX_ARGV_PROMPT_BYTES);
    expect(sent.startsWith("HEAD-INSTRUCTIONS")).toBe(true);
    expect(sent.endsWith("TAIL-PROTOCOL")).toBe(true);
    expect(sent).toContain("content trimmed by wet");
  });

  it("fails with the reason given in the envelope", async () => {
    const cli = cliWith({ stdout: '{"status":"ERROR","error":"model gemini-9 not found"}' });
    const result = await new AgyAdapter({ binary: cli.bin }).runTask("Work", dir);
    expect(result.status).toBe("FAILED");
    expect(result.exitCode).toBe(1);
    expect(result.error).toBe("agy reported status ERROR: model gemini-9 not found");
  });

  it("recognises quota errors on stderr and inside the envelope", async () => {
    const stderrLimit = cliWith({ exitCode: 1, stderr: "Error: Rate Limit Exceeded in Weekly Quota · Resets Mon 08:00 AM\n" }, "stderr.cjs");
    const res = await new AgyAdapter({ binary: stderrLimit.bin }).runTask("Do task", dir);
    expect(res).toMatchObject({ status: "RATE_LIMITED", exitCode: 429, rateLimitType: "weekly" });
    expect(new Date(res.rateLimitReset!).getDay()).toBe(1);

    const envelopeLimit = cliWith({ stdout: '{"status":"ERROR","error":"RESOURCE_EXHAUSTED: quota exceeded, try again in 2 hours 10 minutes"}' }, "envelope.cjs");
    const res2 = await new AgyAdapter({ binary: envelopeLimit.bin }).runTask("Do task", dir);
    expect(res2).toMatchObject({ status: "RATE_LIMITED", rateLimitType: "5h" });
    const waitMs = new Date(res2.rateLimitReset!).getTime() - Date.now();
    expect(waitMs).toBeGreaterThan(2 * 3600_000);
    expect(waitMs).toBeLessThan(2.25 * 3600_000);
  });

  it("does not mistake a completed answer about rate limits for a quota error", async () => {
    const cli = cliWith({ stdout: envelope("The rate limit middleware returns HTTP 429 too early. Nothing to change.") });
    const result = await new AgyAdapter({ binary: cli.bin }).runTask("Review the limiter", dir);
    expect(result.status).toBe("FAILED");
    expect(result.exitCode).toBe(0);
    expect(result.error).toContain("without the <WET_EXIT_SIGNAL");
  });

  it("stops a run that exceeds the wall clock", async () => {
    const cli = cliWith({ sleepMs: 10_000, stdout: envelope(DONE) });
    const started = Date.now();
    const result = await new AgyAdapter({ binary: cli.bin }).runTask("Slow", dir, { timeoutSec: 1 });
    expect(result.status).toBe("FAILED");
    expect(result.error).toContain("wall-clock timeout of 1s");
    expect(Date.now() - started).toBeLessThan(6000);
    expect(cli.lastCall().argv.slice(-2)).toEqual(["--print-timeout", "1s"]);

    const late = await new AgyAdapter({ binary: cli.bin }).runTask("Late", dir, { deadlineAt: new Date(Date.now() - 1) });
    expect(late).toMatchObject({ status: "FAILED", exitCode: 124 });
  });

  it("works through a pseudo-terminal when configured, including the time limit", async () => {
    const ok = cliWith({ stdout: envelope(`${DIGEST(["src/util.ts"], "Added tests", 2)}\n${DONE}`) }, "pty-ok.cjs");
    const adapter = new AgyAdapter({ binary: ok.bin, usePty: true, wallClockTimeoutSec: 20 });
    const result = await adapter.runTask("Do work", dir);
    expect(result.status).toBe("DONE");
    expect(result.digest).toMatchObject({ files_changed: ["src/util.ts"], tests_added: 2 });

    const hanging = cliWith({ sleepMs: 15_000, stdout: envelope(DONE) }, "pty-hang.cjs");
    const started = Date.now();
    const timedOut = await new AgyAdapter({ binary: hanging.bin, usePty: true }).runTask("Hang", dir, { timeoutSec: 1 });
    expect(timedOut).toMatchObject({ status: "FAILED", exitCode: 124, digest: null });
    expect(timedOut.error).toContain("wall-clock timeout");
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it("reads the quota from `agy usage --json` without spending tokens", async () => {
    const cli = cliWith();
    const usage = await new AgyAdapter({ binary: cli.bin }).probeUsage();
    expect(cli.lastCall().argv).toEqual(["usage", "--json"]);
    expect(usage.source).toBe("cli_probe");
    expect(usage.weeklyUsedPct).toBe(58);
    expect(usage.window5hUsedPct).toBe(10);
    expect(usage.weeklyResetAt?.toISOString()).toBe("2026-12-12T22:54:45.000Z");
    expect(usage.buckets).toHaveLength(2);
  });

  it("explains a failed quota probe instead of inventing figures", async () => {
    const old = mockCli(dir, { byFirstArg: { usage: { exitCode: 1, stderr: "error: unknown command 'usage'\n" } } }, "old.cjs");
    const usage = await new AgyAdapter({ binary: old.bin }).probeUsage();
    expect(usage.source).toBe("fallback_manual");
    expect(usage.buckets).toEqual([]);
    expect(usage.note).toContain("agy usage failed (exit 1)");
    expect(usage.note).toContain("unknown command");

    const empty = mockCli(dir, { byFirstArg: { usage: { stdout: '{"status":"SUCCESS","command":{"data":{"groups":[]}}}' } } }, "empty.cjs");
    expect((await new AgyAdapter({ binary: empty.bin }).probeUsage()).note).toBe("agy usage returned no quota buckets");

    const missing = await new AgyAdapter({ binary: path.join(dir, "no-such-agy") }).probeUsage();
    expect(missing.source).toBe("fallback_manual");
    expect(missing.note).toBeTruthy();
  });

  it("chooses the top model from the CLI's own list, or lets the CLI decide", async () => {
    const cli = cliWith();
    const adapter = new AgyAdapter({ binary: cli.bin });
    expect(adapter.getTopModelProfile(GlobalConfigSchema.parse({ provider: "agy" }))).toEqual({
      model: "gemini-4-hydrogen-xhigh",
      effort: "max",
      extraFlags: ["--effort", "max"]
    });
    // The effort chooses the variant of the best model
    expect(adapter.getTopModelProfile(GlobalConfigSchema.parse({ provider: "agy", reasoning_effort: "medium" })).model).toBe("gemini-4-hydrogen-medium");
    expect(adapter.getTopModelProfile(GlobalConfigSchema.parse({ provider: "agy", model_override: "claude-sonnet-4-6", reasoning_effort: "high" }))).toEqual({
      model: "claude-sonnet-4-6",
      effort: "high",
      extraFlags: ["--effort", "high"]
    });
    expect(await adapter.discoverTopModel()).toBe("gemini-4-hydrogen-xhigh");

    clearAgyModelsCache();
    const broken = new AgyAdapter({ binary: path.join(dir, "no-such-agy") });
    expect(broken.getTopModelProfile(GlobalConfigSchema.parse({ provider: "agy" })).model).toBe("auto");
    expect(await broken.checkInstalled()).toEqual({ available: false });
  });
});
