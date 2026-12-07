import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { CustomAdapter } from "../src/adapters/custom-adapter.js";
import { GlobalConfigSchema } from "../src/config/schema.js";

describe("CustomAdapter", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-custom-test-"));
  });

  afterEach(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("should execute usage_cmd via shell supporting quoted arguments and pipes", async () => {
    const adapter = new CustomAdapter({
      binary: "echo",
      audit_args: ["{{PROMPT}}"],
      exec_args: ["{{PROMPT}}"],
      usage_cmd: 'printf "5-hour limit: 30%% used\\nWeekly limit: 45%% used · Resets Mon 8:00 AM"',
      use_pty: false
    });

    const usage = await adapter.probeUsage();
    expect(usage.source).toBe("cli_probe");
    expect(usage.window5hUsedPct).toBe(30);
    expect(usage.weeklyUsedPct).toBe(45);
    expect(usage.weeklyResetAt).toBeInstanceOf(Date);
  });

  it("should substitute {{PROMPT}} preserving special $ sequences like $& and $$", async () => {
    const outFile = path.join(tmpDir, "prompt-seen.txt");
    const mockBin = path.join(tmpDir, "mock-custom.sh");
    fs.writeFileSync(
      mockBin,
      `#!/bin/bash
printf "%s" "$2" > "${outFile}"
echo '<WET_EXIT_SIGNAL status="DONE"/>'
exit 0
`,
      { mode: 0o755 }
    );

    const adapter = new CustomAdapter({
      binary: mockBin,
      audit_args: ["--prompt", "{{PROMPT}}"],
      exec_args: ["--exec", "{{PROMPT}}"],
      use_pty: false
    });

    const specialPrompt = "Check $& and $$ patterns inside diff";
    const res = await adapter.runTask(specialPrompt, tmpDir);
    expect(res.status).toBe("DONE");
    expect(res.digest).not.toBeNull(); // synthetic fallback digest
    expect(fs.readFileSync(outFile, "utf-8")).toBe(specialPrompt);
  });

  it("should handle BLOCKED, RATE_LIMITED (on error exit), and valid DONE mentioning 429", async () => {
    const mockBin = path.join(tmpDir, "mock-states.sh");
    fs.writeFileSync(
      mockBin,
      `#!/bin/bash
if [[ "$1" == "blocked" ]]; then
  echo '<WET_EXIT_SIGNAL status="BLOCKED" reason="Depends on external migration"/>'
  exit 0
elif [[ "$1" == "ratelimit" ]]; then
  echo "HTTP 429 Rate Limit Exceeded in weekly pool" >&2
  exit 1
else
  echo "Analyzed HTTP 429 quota guard cleanly"
  echo '<WET_EXIT_SIGNAL status="DONE"/>'
  exit 0
fi
`,
      { mode: 0o755 }
    );

    const blockedAdapter = new CustomAdapter({
      binary: mockBin,
      audit_args: ["blocked", "{{PROMPT}}"],
      exec_args: ["ratelimit", "{{PROMPT}}"],
      use_pty: false
    });

    const bRes = await blockedAdapter.runAudit("p", tmpDir);
    expect(bRes.status).toBe("BLOCKED");
    expect(bRes.blockedReason).toBe("Depends on external migration");

    const rRes = await blockedAdapter.runTask("p", tmpDir);
    expect(rRes.status).toBe("RATE_LIMITED");
    expect(rRes.rateLimitType).toBe("weekly");

    const okAdapter = new CustomAdapter({
      binary: mockBin,
      audit_args: ["ok", "{{PROMPT}}"],
      exec_args: ["ok", "{{PROMPT}}"],
      use_pty: false
    });
    const okRes = await okAdapter.runAudit("p", tmpDir);
    expect(okRes.status).toBe("DONE");

    const profile = okAdapter.getTopModelProfile(GlobalConfigSchema.parse({ model_override: "my-custom-v2" }));
    expect(profile.model).toBe("my-custom-v2");
  });
});
