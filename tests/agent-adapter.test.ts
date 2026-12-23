import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_ARGV_PROMPT_BYTES,
  TextCollector,
  buildDeadlineExpiredResult,
  extractBalancedJson,
  extractRateLimitInfo,
  finalizeAdapterExecution,
  fitPromptToArgv,
  formatTimeLimit,
  isRateLimitText,
  parseDigest,
  parseExitSignal,
  parseFixPlanMd,
  parseRetryDelayMs,
  resolveEffectiveTimeoutMs,
  shouldClassifyAsRateLimit,
  writeTranscript
} from "../src/adapters/agent-adapter.js";
import { DIGEST, DONE, removeDir } from "./helpers.js";

describe("completion protocol", () => {
  it("reads the exit signal in every spelling an agent produces", () => {
    expect(parseExitSignal('<WET_EXIT_SIGNAL status="DONE"/>').status).toBe("DONE");
    expect(parseExitSignal("<wet_exit_signal status='DONE' />").status).toBe("DONE");
    expect(parseExitSignal('<WET_EXIT_SIGNAL status="DONE">').status).toBe("DONE");
    expect(parseExitSignal('text before\n<WET_EXIT_SIGNAL status="BLOCKED" reason="needs a database"/>')).toEqual({
      status: "BLOCKED",
      reason: "needs a database"
    });
    expect(parseExitSignal('<WET_EXIT_SIGNAL status="BLOCKED"/>')).toEqual({ status: "BLOCKED", reason: "Unspecified reason" });
    expect(parseExitSignal("I am done").status).toBeNull();
    expect(parseExitSignal("").status).toBeNull();
  });

  it("keeps a reason with quotes and apostrophes, and believes the last verdict", () => {
    expect(parseExitSignal('<WET_EXIT_SIGNAL status="BLOCKED" reason="the file doesn\'t exist"/>')).toEqual({
      status: "BLOCKED",
      reason: "the file doesn't exist"
    });
    expect(parseExitSignal('<WET_EXIT_SIGNAL status="BLOCKED" reason="the "legacy" flag is gone"/>').reason).toBe('the "legacy" flag is gone');
    // The marker quoted while reasoning is not the verdict
    expect(parseExitSignal(`I will end with ${DONE} if it works.\nIt cannot work.\n<WET_EXIT_SIGNAL status="BLOCKED" reason="no database"/>`)).toEqual({
      status: "BLOCKED",
      reason: "no database"
    });
    // A CLI that echoes its prompt repeats the example of the prompt
    expect(parseExitSignal(`${DONE}\n<WET_EXIT_SIGNAL status="BLOCKED" reason="concise explanation"/>`)).toEqual({ status: "DONE" });
    expect(parseExitSignal('<WET_EXIT_SIGNAL status="BLOCKED" reason="..."/>')).toEqual({ status: null });
  });

  it("puts together the characters that two chunks of output split", () => {
    const seen: string[] = [];
    const collector = new TextCollector((text) => seen.push(text));
    const bytes = Buffer.from("perché 🙂 no");
    for (const byte of bytes) collector.add(Buffer.from([byte]));
    expect(collector.text).toBe("perché 🙂 no");
    expect(seen.join("")).toBe("perché 🙂 no");
  });

  it("reads the digest and rejects malformed ones", () => {
    expect(parseDigest(`intro ${DIGEST(["a.ts", "b.ts"], "Did it", 3)} outro`)).toEqual({
      files_changed: ["a.ts", "b.ts"],
      summary: "Did it",
      tests_added: 3,
      risks: []
    });
    expect(parseDigest("<WET_DIGEST>{ not json }</WET_DIGEST>")).toBeNull();
    expect(parseDigest('<WET_DIGEST>{"summary": 5}</WET_DIGEST>')).toBeNull();
    expect(parseDigest('<WET_DIGEST>{"files_changed": ["a.ts"]}</WET_DIGEST>')).toBeNull();
    expect(parseDigest("<WET_DIGEST>[1, 2]</WET_DIGEST>")).toBeNull();
    expect(parseDigest("no digest")).toBeNull();
  });

  it("reads a digest whatever a model does to its wrapping", () => {
    const expected = { files_changed: ["src/stats.js"], summary: "Sorted numerically {really}", tests_added: 3, risks: [] };
    const json = JSON.stringify(expected);
    // Closed with the wrong tag (seen with a real provider), not closed at all, or fenced
    expect(parseDigest(`Done.\n<WET_DIGEST>\n${json}\n</WET_EXIT_SIGNAL>\n${DONE}`)).toEqual(expected);
    expect(parseDigest(`<WET_DIGEST>${json}\n${DONE}`)).toEqual(expected);
    expect(parseDigest("<wet_digest>\n```json\n" + json + "\n```\n</wet_digest>")).toEqual(expected);
    // Fields a model left out or mistyped are filled in; the summary is what matters
    expect(parseDigest('<WET_DIGEST>{"summary": " Fixed it ", "tests_added": "2", "files_changed": "a.ts"}</WET_DIGEST>')).toEqual({
      files_changed: ["a.ts"],
      summary: "Fixed it",
      tests_added: 2,
      risks: []
    });
    expect(parseDigest('<WET_DIGEST>{"summary": "x", "tests_added": -4, "risks": ["r", 7, ""]}</WET_DIGEST>')).toMatchObject({ tests_added: 0, risks: ["r"] });
    // The answer ends with the digest: an example quoted earlier does not win over it
    expect(parseDigest(`As asked: <WET_DIGEST>{...}</WET_DIGEST>\nHere it is:\n${DIGEST(["b.ts"], "The real one", 1)}`)).toMatchObject({ summary: "The real one" });
  });

  it("finds where a JSON object really ends", () => {
    expect(extractBalancedJson('before {"a": {"b": "}"}, "c": "\\"{"} after }')).toBe('{"a": {"b": "}"}, "c": "\\"{"}');
    expect(extractBalancedJson('{"a": 1} {"b": 2}', 3)).toBe('{"b": 2}');
    expect(extractBalancedJson('{"never": "closed"')).toBeNull();
    expect(extractBalancedJson("no braces at all")).toBeNull();
  });

  it("reads the fix plan", () => {
    expect(parseFixPlanMd("<WET_FIX_PLAN_MD>\n# Plan\n- one\n</WET_FIX_PLAN_MD>")).toBe("# Plan\n- one");
    expect(parseFixPlanMd("nothing")).toBeNull();
  });
});

describe("quota error detection", () => {
  it("recognises the messages providers really print", () => {
    for (const text of [
      "Error: rate_limit_error",
      "Rate limit reached for requests",
      "You've hit your session limit · resets 5:50pm",
      "You have reached your weekly limit",
      "5-hour limit reached",
      "Weekly usage limit exceeded",
      "You've hit your usage limit. Try again in 2 hours.",
      "RESOURCE_EXHAUSTED: Quota exceeded for quota metric",
      "overloaded_error",
      "429 Too Many Requests",
      "HTTP 429",
      "status: 429",
      '{"error":{"code": 429,"message":"exhausted"}}',
      "error=429"
    ]) {
      expect(isRateLimitText(text), text).toBe(true);
    }
    for (const text of ["", "All 429 tests passed in 3s", "Port 4290 is busy", "limited edition", "The task hit a snag", "exit code 42"]) {
      expect(isRateLimitText(text), text).toBe(false);
    }
  });

  it("only treats text as a quota error when the run did not complete", () => {
    const base = { output: "", stderr: "", signalStatus: null } as const;
    expect(shouldClassifyAsRateLimit({ ...base, exitCode: 429 })).toBe(true);
    expect(shouldClassifyAsRateLimit({ ...base, exitCode: 1, stderr: "rate limit exceeded" })).toBe(true);
    expect(shouldClassifyAsRateLimit({ ...base, exitCode: 1, errMessage: "HTTP 429" })).toBe(true);
    expect(shouldClassifyAsRateLimit({ ...base, exitCode: 1, output: "usage limit reached" })).toBe(true);
    expect(shouldClassifyAsRateLimit({ ...base, exitCode: 1, output: "TypeError: x is undefined" })).toBe(false);

    // Completed or blocked runs whose answer mentions limits
    expect(shouldClassifyAsRateLimit({ exitCode: 0, signalStatus: "DONE", output: "Fixed the rate limit bug", stderr: "warning: rate limit near" })).toBe(false);
    expect(shouldClassifyAsRateLimit({ exitCode: 0, signalStatus: "BLOCKED", output: "quota exceeded in fixture" })).toBe(false);
    // The provider itself said the turn succeeded
    expect(shouldClassifyAsRateLimit({ exitCode: 0, signalStatus: null, output: "the rate limit is 5/min", providerReportedSuccess: true })).toBe(false);
    // ...but a non-zero exit overrides that
    expect(shouldClassifyAsRateLimit({ exitCode: 1, signalStatus: null, output: "rate limit", providerReportedSuccess: true })).toBe(true);
    // A long answer that discusses rate limits is an answer, not an error message
    expect(shouldClassifyAsRateLimit({ exitCode: 0, signalStatus: null, output: `rate limit ${"x".repeat(5000)}` })).toBe(false);
    expect(shouldClassifyAsRateLimit({ exitCode: 0, signalStatus: null, output: "Rate limit reached" })).toBe(true);
  });

  it("reads how long the provider asks to wait", () => {
    expect(parseRetryDelayMs("Try again in 3 days 4 hours 5 minutes.")).toBe(((3 * 24 + 4) * 60 + 5) * 60_000);
    expect(parseRetryDelayMs("try again in 2 hours 13 minutes")).toBe(133 * 60_000);
    expect(parseRetryDelayMs("Please retry after 45s")).toBe(45_000);
    expect(parseRetryDelayMs("retry in 1.5 hours")).toBe(5_400_000);
    expect(parseRetryDelayMs("available again in 2h 10m")).toBe(130 * 60_000);
    expect(parseRetryDelayMs("try again in about 20 minutes and 30 seconds")).toBe(20 * 60_000 + 30_000);
    expect(parseRetryDelayMs("try again later")).toBeNull();
    expect(parseRetryDelayMs("")).toBeNull();
  });

  it("works out which limit was hit and when it lifts", () => {
    const now = new Date("2026-12-07T10:00:00Z");
    expect(extractRateLimitInfo("5-hour limit reached. Resets in 1h 30m", now)).toEqual({
      rateLimitType: "5h",
      rateLimitReset: "2026-12-07T11:30:00.000Z"
    });
    expect(extractRateLimitInfo("Weekly limit reached. Resets in 2d 4h", now)).toEqual({
      rateLimitType: "weekly",
      rateLimitReset: "2026-12-09T14:00:00.000Z"
    });
    expect(extractRateLimitInfo("You've hit your usage limit. Try again in 3 days 1 hour.", now)).toEqual({
      rateLimitType: "weekly",
      rateLimitReset: "2026-12-10T11:00:00.000Z"
    });
    expect(extractRateLimitInfo("You've hit your usage limit. Try again in 40 minutes.", now)).toEqual({
      rateLimitType: "5h",
      rateLimitReset: "2026-12-07T10:40:00.000Z"
    });
    expect(extractRateLimitInfo("7-day limit exhausted", now)).toEqual({ rateLimitType: "weekly", rateLimitReset: undefined });
    expect(extractRateLimitInfo("HTTP 429", now)).toEqual({ rateLimitType: "5h", rateLimitReset: undefined });
  });
});

describe("turning a provider run into a result", () => {
  const base = { providerName: "Tool", durationMs: 1200 };

  it("requires the completion marker and a clean exit", () => {
    expect(finalizeAdapterExecution({ ...base, exitCode: 0, phase: "execute", output: `${DIGEST(["a.ts"])}\n${DONE}`, costUsd: 0.5 })).toMatchObject({
      status: "DONE",
      exitCode: 0,
      digest: { files_changed: ["a.ts"] },
      metrics: { durationMs: 1200, estimatedCostUsd: 0.5 }
    });
    // Audits and repairs have no digest; executions get a neutral one
    expect(finalizeAdapterExecution({ ...base, exitCode: 0, phase: "audit", output: DONE }).digest).toBeNull();
    expect(finalizeAdapterExecution({ ...base, exitCode: 0, phase: "repair", output: DONE }).digest).toBeNull();
    expect(finalizeAdapterExecution({ ...base, exitCode: 0, phase: "execute", output: DONE }).digest?.summary).toBe("Completed without structured digest");

    const noMarker = finalizeAdapterExecution({ ...base, exitCode: 0, output: "All done!" });
    expect(noMarker).toMatchObject({ status: "FAILED", exitCode: 0 });
    expect(noMarker.error).toBe('Tool finished without the <WET_EXIT_SIGNAL status="DONE"/> marker');

    // A marker printed by a crashing process does not count
    const crashed = finalizeAdapterExecution({ ...base, exitCode: 137, output: DONE, stderr: "line 1\nline 2\nKilled\n" });
    expect(crashed).toMatchObject({ status: "FAILED", exitCode: 137 });
    expect(crashed.error).toBe("Tool exited with code 137: line 1 | line 2 | Killed");
    expect(finalizeAdapterExecution({ ...base, exitCode: null, output: "" }).error).toBe("Tool exited with code unknown");
    expect(finalizeAdapterExecution({ ...base, exitCode: 2, output: "", errMessage: "spawn ENOENT" }).error).toBe("spawn ENOENT");
  });

  it("reports blocked work with its reason", () => {
    expect(finalizeAdapterExecution({ ...base, exitCode: 0, output: '<WET_EXIT_SIGNAL status="BLOCKED" reason="no API key"/>' })).toMatchObject({
      status: "BLOCKED",
      blockedReason: "no API key"
    });
  });

  it("gives structured quota signals priority over everything else", () => {
    const result = finalizeAdapterExecution({
      ...base,
      exitCode: 0,
      output: `${DIGEST(["a.ts"])}\n${DONE}`,
      structuredRateLimit: { type: "weekly", resetAt: "2026-12-13T17:00:00.000Z" },
      observedBuckets: [
        { id: "weekly_all", role: "primary", scope: "account", model: null, windowType: "fixed", durationHours: 168, usedPct: 100, resetAt: null, confidence: "high" }
      ]
    });
    expect(result).toMatchObject({ status: "RATE_LIMITED", exitCode: 429, rateLimitType: "weekly", rateLimitReset: "2026-12-13T17:00:00.000Z", digest: null });
    expect(result.observedBuckets).toHaveLength(1);
    expect(finalizeAdapterExecution({ ...base, exitCode: 1, output: "", stderr: "weekly limit reached" })).toMatchObject({
      status: "RATE_LIMITED",
      rateLimitType: "weekly",
      error: "weekly limit reached"
    });
  });
});

describe("time limits and prompt size", () => {
  it("caps the time limit at the hard deadline", () => {
    const now = 1_000_000;
    expect(resolveEffectiveTimeoutMs(600, undefined, now)).toEqual({ timeoutMs: 600_000, expired: false });
    expect(resolveEffectiveTimeoutMs(600, new Date(now + 120_000), now)).toEqual({ timeoutMs: 120_000, expired: false });
    expect(resolveEffectiveTimeoutMs(60, new Date(now + 120_000), now)).toEqual({ timeoutMs: 60_000, expired: false });
    expect(resolveEffectiveTimeoutMs(600, new Date(now), now)).toEqual({ timeoutMs: 0, expired: true });
    expect(resolveEffectiveTimeoutMs(600, new Date(now - 5), now).expired).toBe(true);
    expect(buildDeadlineExpiredResult()).toMatchObject({ status: "FAILED", exitCode: 124, digest: null });
  });

  it("names a time limit in the unit a person would use", () => {
    expect(formatTimeLimit(400)).toBe("400ms");
    expect(formatTimeLimit(45_000)).toBe("45s");
    expect(formatTimeLimit(90_000)).toBe("90s");
    expect(formatTimeLimit(1_800_000)).toBe("30m");
    expect(formatTimeLimit(2_700_000)).toBe("45m");
    expect(formatTimeLimit(0)).toBe("0ms");
  });

  it("fits a prompt into one command-line argument", () => {
    expect(fitPromptToArgv("short")).toBe("short");
    const exact = "a".repeat(MAX_ARGV_PROMPT_BYTES);
    expect(fitPromptToArgv(exact)).toBe(exact);

    const long = `START${"m".repeat(500_000)}END`;
    const fitted = fitPromptToArgv(long);
    expect(Buffer.byteLength(fitted)).toBeLessThanOrEqual(MAX_ARGV_PROMPT_BYTES);
    expect(fitted.startsWith("START")).toBe(true);
    expect(fitted.endsWith("END")).toBe(true);
    expect(fitted).toContain("[... content trimmed by wet to fit the command line ...]");

    // Multi-byte text is measured in bytes, not characters
    const emoji = "é".repeat(80_000);
    expect(Buffer.byteLength(fitPromptToArgv(emoji))).toBeLessThanOrEqual(MAX_ARGV_PROMPT_BYTES);
    expect(Buffer.byteLength(fitPromptToArgv("x".repeat(5000), 1000))).toBeLessThanOrEqual(1000);
  });

  it("stores transcripts without ever failing the run", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-transcript-"));
    try {
      const file = path.join(dir, "deep", "nested", "run.log");
      writeTranscript(file, "hello");
      expect(fs.readFileSync(file, "utf-8")).toBe("hello");
      expect(() => writeTranscript(undefined, "ignored")).not.toThrow();
      // A path that cannot be created (a file where a directory is needed)
      expect(() => writeTranscript(path.join(file, "child.log"), "x")).not.toThrow();
    } finally {
      removeDir(dir);
    }
  });
});
