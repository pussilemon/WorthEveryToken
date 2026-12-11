import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// A machine where the optional native module node-pty could not be compiled
vi.mock("node-pty", () => {
  throw new Error("Cannot find module 'node-pty'");
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-no-pty-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("without node-pty", () => {
  it("still loads every adapter", async () => {
    const { getAdapter } = await import("../src/adapters/registry.js");
    for (const provider of ["claude", "codex", "agy", "gemini"] as const) {
      expect(getAdapter(provider)).toBeDefined();
    }
  });

  it("fails an agy task that needs a terminal with a message saying how to fix it", async () => {
    const { AgyAdapter } = await import("../src/adapters/agy-adapter.js");
    const result = await new AgyAdapter({ binary: path.join(dir, "agy"), usePty: true }).runTask("Do work", dir);
    expect(result.status).toBe("FAILED");
    expect(result.error).toContain("node-pty");
    expect(result.error).toContain("build-essential");
  });
});
