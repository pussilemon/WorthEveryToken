import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CustomAdapter } from "../src/adapters/custom-adapter.js";
import { CustomProviderConfigSchema, GlobalConfigSchema } from "../src/config/schema.js";
import { DIGEST, DONE, mockCli, removeDir } from "./helpers.js";

describe("CustomAdapter", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-custom-test-"));
  });
  afterEach(() => removeDir(dir));

  it("reads the quota from the configured shell command, quotes and pipes included", async () => {
    const adapter = new CustomAdapter({
      binary: "echo",
      audit_args: ["{{PROMPT}}"],
      exec_args: ["{{PROMPT}}"],
      usage_cmd: 'printf "5-hour limit: 30%% used\\nWeekly limit: 45%% used · Resets Mon 8:00 AM\\n" | cat'
    });
    const usage = await adapter.probeUsage();
    expect(usage.source).toBe("cli_probe");
    expect(usage.window5hUsedPct).toBe(30);
    expect(usage.weeklyUsedPct).toBe(45);
    expect(usage.weeklyResetAt).toBeInstanceOf(Date);
    expect(usage.note).toBeUndefined();
  });

  it("explains why the quota is unknown", async () => {
    const base = { binary: "echo", audit_args: ["{{PROMPT}}"], exec_args: ["{{PROMPT}}"] };
    const none = await new CustomAdapter(base).probeUsage();
    expect(none.source).toBe("fallback_manual");
    expect(none.buckets).toEqual([]);
    expect(none.note).toContain("No custom_provider.usage_cmd configured");

    const useless = await new CustomAdapter({ ...base, usage_cmd: "echo hello" }).probeUsage();
    expect(useless.note).toContain("printed no recognisable quota figures");

    const failing = await new CustomAdapter({ ...base, usage_cmd: "exit 3" }).probeUsage();
    expect(failing.source).toBe("fallback_manual");
  });

  it("puts the prompt where {{PROMPT}} is, keeping $& and $$ literal", async () => {
    const cli = mockCli(dir, { stdout: `${DONE}\n` });
    const adapter = new CustomAdapter({
      binary: cli.bin,
      audit_args: ["--read-only", "--prompt={{PROMPT}}"],
      exec_args: ["--exec", "{{PROMPT}}"]
    });

    const specialPrompt = "Check $& and $$ patterns inside diff";
    const res = await adapter.runTask(specialPrompt, dir, { extraFlags: ["--verbose"] });
    expect(res.status).toBe("DONE");
    // Custom tools rarely print a digest: a neutral one is supplied
    expect(res.digest).toEqual({ files_changed: [], summary: "Completed without structured digest", tests_added: 0, risks: [] });
    expect(cli.lastCall()).toMatchObject({ argv: ["--exec", specialPrompt, "--verbose"], stdin: "" });

    await adapter.runAudit("Look around", dir);
    expect(cli.lastCall().argv).toEqual(["--read-only", "--prompt=Look around"]);
    await adapter.runRepair("Repair it", dir);
    expect(cli.lastCall().argv).toEqual(["--exec", "Repair it"]);
  });

  it("sends the prompt on stdin when the arguments have no placeholder", async () => {
    const cli = mockCli(dir, { stdout: `${DIGEST(["a.js"])}\n${DONE}\n` });
    const adapter = new CustomAdapter({ binary: cli.bin, audit_args: ["audit", "--stdin"], exec_args: ["run", "--stdin"] });
    const prompt = `Large prompt ${"x".repeat(300_000)}`;
    const res = await adapter.runTask(prompt, dir, { logFile: path.join(dir, "log", "t.log") });
    expect(res.status).toBe("DONE");
    expect(cli.lastCall().argv).toEqual(["run", "--stdin"]);
    expect(cli.lastCall().stdin).toBe(prompt);
    expect(fs.readFileSync(path.join(dir, "log", "t.log"), "utf-8")).toContain("WET_DIGEST");
  });

  it("tells blocked, rate limited, failed and timed out runs apart", async () => {
    const blocked = mockCli(dir, { stdout: '<WET_EXIT_SIGNAL status="BLOCKED" reason="Depends on external migration"/>\n' }, "blocked.cjs");
    const limited = mockCli(dir, { exitCode: 1, stderr: "HTTP 429 Rate Limit Exceeded in weekly pool\n" }, "limited.cjs");
    const ok = mockCli(dir, { stdout: `Analyzed HTTP 429 quota guard cleanly\n${DONE}\n` }, "ok.cjs");
    const crash = mockCli(dir, { exitCode: 2, stderr: "Traceback...\nValueError: boom\n" }, "crash.cjs");
    const slow = mockCli(dir, { sleepMs: 8000, stdout: DONE }, "slow.cjs");
    const adapterFor = (bin: string) => new CustomAdapter({ binary: bin, audit_args: ["{{PROMPT}}"], exec_args: ["{{PROMPT}}"] });

    expect(await adapterFor(blocked.bin).runAudit("p", dir)).toMatchObject({ status: "BLOCKED", blockedReason: "Depends on external migration" });
    expect(await adapterFor(limited.bin).runTask("p", dir)).toMatchObject({ status: "RATE_LIMITED", rateLimitType: "weekly" });
    expect(await adapterFor(ok.bin).runAudit("p", dir)).toMatchObject({ status: "DONE", exitCode: 0 });

    const crashed = await adapterFor(crash.bin).runTask("p", dir);
    expect(crashed).toMatchObject({ status: "FAILED", exitCode: 2 });
    expect(crashed.error).toBeTruthy();

    const timedOut = await adapterFor(slow.bin).runTask("p", dir, { timeoutSec: 1 });
    expect(timedOut.status).toBe("FAILED");
    expect(timedOut.error).toContain("exceeded the 1s time limit");
    expect((await adapterFor(ok.bin).runTask("p", dir, { deadlineAt: new Date(Date.now() - 1) })).exitCode).toBe(124);
  });

  it("labels the model without pretending to choose it", async () => {
    const adapter = new CustomAdapter({ binary: "echo", audit_args: ["{{PROMPT}}"], exec_args: ["{{PROMPT}}"] });
    expect(adapter.getTopModelProfile(GlobalConfigSchema.parse({ model_override: "my-custom-v2" })).model).toBe("my-custom-v2");
    expect(adapter.getTopModelProfile(GlobalConfigSchema.parse({}))).toEqual({ model: "auto", effort: "max", extraFlags: [] });
    expect(await new CustomAdapter({ binary: path.join(dir, "nope"), audit_args: [], exec_args: [] }).checkInstalled()).toEqual({ available: false });
    // Settings written by older releases still load
    expect(CustomProviderConfigSchema.parse({ binary: "x", audit_args: [], exec_args: [], use_pty: true })).toEqual({ binary: "x", audit_args: [], exec_args: [] });
  });
});
