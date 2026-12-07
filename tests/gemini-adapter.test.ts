import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GeminiAdapter, unwrapGeminiOutput } from "../src/adapters/gemini-adapter.js";
import { GlobalConfigSchema } from "../src/config/schema.js";
import { DIGEST, DONE, mockCli, removeDir } from "./helpers.js";

const answer = (text: string) => JSON.stringify({ response: text, stats: { models: {} } });

describe("GeminiAdapter", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-gemini-test-"));
  });
  afterEach(() => removeDir(dir));

  it("never invents a model name or duplicates the output format", () => {
    const adapter = new GeminiAdapter();
    expect(adapter.getTopModelProfile(GlobalConfigSchema.parse({ provider: "gemini" }))).toEqual({ model: "auto", effort: "max", extraFlags: [] });
    expect(adapter.getTopModelProfile(GlobalConfigSchema.parse({ provider: "gemini", model_override: "gemini-3-pro" })).model).toBe("gemini-3-pro");
    expect(new GeminiAdapter({ defaultModel: "gemini-x" }).getTopModelProfile(GlobalConfigSchema.parse({})).model).toBe("gemini-x");
  });

  it("audits in plan mode and auto-approves edits only when executing", async () => {
    const cli = mockCli(dir, { stdout: answer(`${DIGEST(["a.ts"], "ok", 1)}${DONE}`) });
    const adapter = new GeminiAdapter({ binary: cli.bin });

    expect((await adapter.runAudit("Audit codebase", dir)).status).toBe("DONE");
    expect(cli.lastCall().argv).toEqual(["-p", "Audit codebase", "--skip-trust", "--output-format", "json", "--approval-mode", "plan"]);
    expect(cli.lastCall().stdin).toBe("");

    const task = await adapter.runTask("Fix code", dir, { model: "gemini-3-pro" });
    expect(task.status).toBe("DONE");
    expect(task.digest?.files_changed).toEqual(["a.ts"]);
    expect(cli.lastCall().argv).toEqual([
      "-p", "Fix code", "--skip-trust", "--output-format", "json", "--approval-mode", "yolo", "-m", "gemini-3-pro"
    ]);

    await adapter.runRepair("Repair test", dir, { model: "auto" });
    expect(cli.lastCall().argv).toEqual(["-p", "Repair test", "--skip-trust", "--output-format", "json", "--approval-mode", "yolo"]);

    // Explicit flags from the caller are not doubled
    await adapter.runTask("Custom", dir, { extraFlags: ["--approval-mode", "auto_edit", "-o", "json"] });
    const argv = cli.lastCall().argv;
    expect(argv.filter((a) => a === "--approval-mode")).toHaveLength(1);
    expect(argv).not.toContain("--output-format");
    expect(argv).not.toContain("yolo");
  });

  it("does not mistake a completed answer about quotas for a quota error", async () => {
    const cli = mockCli(dir, { stdout: answer(`Fixed rate limit check for HTTP 429 quota exceeded handler.\n${DONE}`) });
    const res = await new GeminiAdapter({ binary: cli.bin }).runAudit("Audit rate limit handler", dir);
    expect(res).toMatchObject({ status: "DONE", exitCode: 0 });
  });

  it("recognises quota errors in every shape the CLI prints them", async () => {
    const stderr = mockCli(dir, { exitCode: 1, stderr: "Error: RESOURCE_EXHAUSTED quota exceeded. Weekly limit resets Mon 08:00 AM\n" }, "a.cjs");
    expect(await new GeminiAdapter({ binary: stderr.bin }).runTask("Run task", dir)).toMatchObject({
      status: "RATE_LIMITED",
      exitCode: 429,
      rateLimitType: "weekly"
    });

    const jsonError = mockCli(dir, {
      exitCode: 1,
      stdout: JSON.stringify({ error: { type: "Error", message: "You have exhausted your capacity on this model.", code: 429 } })
    }, "b.cjs");
    expect(await new GeminiAdapter({ binary: jsonError.bin }).runTask("Run task", dir)).toMatchObject({ status: "RATE_LIMITED", rateLimitType: "5h" });
  });

  it("has no headless quota command, and says what to do about it", async () => {
    const cli = mockCli(dir, {});
    const usage = await new GeminiAdapter({ binary: cli.bin }).probeUsage();
    expect(usage.source).toBe("fallback_manual");
    expect(usage.buckets).toEqual([]);
    expect(usage.note).toContain("no headless usage command");
    // Nothing was sent to the model
    expect(cli.calls()).toEqual([]);
  });

  it("stops a run that exceeds its time limit", async () => {
    const cli = mockCli(dir, { sleepMs: 8000, stdout: answer(DONE) });
    const res = await new GeminiAdapter({ binary: cli.bin }).runTask("Slow", dir, { timeoutSec: 1 });
    expect(res.status).toBe("FAILED");
    expect(res.error).toContain("exceeded the 1s time limit");
    expect((await new GeminiAdapter({ binary: cli.bin }).runTask("Late", dir, { deadlineAt: new Date(Date.now() - 1) })).exitCode).toBe(124);
  });

  it("unwraps the JSON answer and leaves plain text alone", () => {
    expect(unwrapGeminiOutput('{"response":"hello"}')).toBe("hello");
    expect(unwrapGeminiOutput('{"result":"world"}')).toBe("world");
    expect(unwrapGeminiOutput('{"content":"abc"}')).toBe("abc");
    expect(unwrapGeminiOutput("plain text output")).toBe("plain text output");
    expect(unwrapGeminiOutput('{"error":{"code":429}}')).toBe('{"error":{"code":429}}');
  });
});
