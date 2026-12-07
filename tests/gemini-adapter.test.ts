import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { GeminiAdapter, unwrapGeminiOutput } from "../src/adapters/gemini-adapter.js";
import { GlobalConfigSchema } from "../src/config/schema.js";

describe("GeminiAdapter (Flags, Unwrapping, Approval Mode & Rate Limits)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-gemini-test-"));
  });

  afterEach(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("should NOT emit duplicate --output-format flags from getTopModelProfile", () => {
    const adapter = new GeminiAdapter();
    const cfg = GlobalConfigSchema.parse({ provider: "gemini" });
    const profile = adapter.getTopModelProfile(cfg);
    expect(profile.model).toBe("gemini-2.5-pro");
    expect(profile.extraFlags).not.toContain("--output-format");
  });

  it("should exclude -y in runAudit and include -y in runTask and runRepair", async () => {
    const argsLog = path.join(tmpDir, "gemini-args.log");
    const mockBin = path.join(tmpDir, "mock-gemini.sh");
    fs.writeFileSync(
      mockBin,
      `#!/bin/bash
echo "$@" >> "${argsLog}"
echo '{"response": "<WET_DIGEST>{\\"files_changed\\":[\\"a.ts\\"],\\"summary\\":\\"ok\\",\\"tests_added\\":1,\\"risks\\":[]}</WET_DIGEST><WET_EXIT_SIGNAL status=\\"DONE\\"/>"}'
exit 0
`,
      { mode: 0o755 }
    );

    const adapter = new GeminiAdapter({ binary: mockBin });

    const auditRes = await adapter.runAudit("Audit codebase", tmpDir);
    expect(auditRes.status).toBe("DONE");

    const taskRes = await adapter.runTask("Fix code", tmpDir);
    expect(taskRes.status).toBe("DONE");
    expect(taskRes.digest?.files_changed).toEqual(["a.ts"]);

    const repairRes = await adapter.runRepair("Repair test", tmpDir);
    expect(repairRes.status).toBe("DONE");

    const lines = fs.readFileSync(argsLog, "utf-8").trim().split("\n");
    expect(lines.length).toBe(3);

    // Run 1: audit (no -y, exactly one --output-format json)
    expect(lines[0]).not.toMatch(/(^|\s)-y(\s|$)/);
    expect(lines[0]!.match(/--output-format json/g)?.length).toBe(1);

    // Run 2 & 3: execute and repair (must include -y)
    expect(lines[1]).toMatch(/(^|\s)-y(\s|$)/);
    expect(lines[2]).toMatch(/(^|\s)-y(\s|$)/);
  });

  it("should NOT falsely trigger RATE_LIMITED when valid completed output discusses 429 or quota", async () => {
    const mockBin = path.join(tmpDir, "mock-gemini-429-doc.sh");
    fs.writeFileSync(
      mockBin,
      `#!/bin/bash
echo '{"response": "Fixed rate limit check for HTTP 429 quota exceeded handler.\\n<WET_EXIT_SIGNAL status=\\"DONE\\"/>"}'
exit 0
`,
      { mode: 0o755 }
    );

    const adapter = new GeminiAdapter({ binary: mockBin });
    const res = await adapter.runAudit("Audit rate limit handler", tmpDir);
    expect(res.status).toBe("DONE");
    expect(res.exitCode).toBe(0);
  });

  it("should classify RESOURCE_EXHAUSTED on failure exit code as RATE_LIMITED", async () => {
    const mockBin = path.join(tmpDir, "mock-gemini-limit.sh");
    fs.writeFileSync(
      mockBin,
      `#!/bin/bash
echo "Error: RESOURCE_EXHAUSTED quota exceeded. Weekly limit resets Mon 08:00 AM" >&2
exit 1
`,
      { mode: 0o755 }
    );

    const adapter = new GeminiAdapter({ binary: mockBin });
    const res = await adapter.runTask("Run task", tmpDir);
    expect(res.status).toBe("RATE_LIMITED");
    expect(res.exitCode).toBe(429);
    expect(res.rateLimitType).toBe("weekly");
  });

  it("should unwrap JSON response fields cleanly and fallback to raw text", () => {
    expect(unwrapGeminiOutput('{"response":"hello"}')).toBe("hello");
    expect(unwrapGeminiOutput('{"result":"world"}')).toBe("world");
    expect(unwrapGeminiOutput('{"content":"abc"}')).toBe("abc");
    expect(unwrapGeminiOutput("plain text output")).toBe("plain text output");
  });
});
