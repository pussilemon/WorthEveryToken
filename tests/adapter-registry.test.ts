import { describe, it, expect } from "vitest";
import { getAdapter } from "../src/adapters/registry.js";
import { parseUsageText } from "../src/adapters/agent-adapter.js";
import { ConfigSchema, GlobalConfigSchema, type ProviderId } from "../src/config/schema.js";

describe("Universal Adapter Registry & Usage Parsing", () => {
  const providers: ProviderId[] = ["claude", "codex", "agy", "gemini", "custom"];

  it.each(providers)("instantiates adapter for provider '%s' with universal interface", (provider) => {
    const adapter = getAdapter(provider);

    expect(adapter.provider).toBe(provider);
    expect(typeof adapter.checkInstalled).toBe("function");
    expect(typeof adapter.getTopModelProfile).toBe("function");
    expect(typeof adapter.probeUsage).toBe("function");
    expect(typeof adapter.runAudit).toBe("function");
    expect(typeof adapter.runTask).toBe("function");
    expect(typeof adapter.runRepair).toBe("function");
  });

  it("parses realistic CLI usage text with percentages and reset timestamps", () => {
    const snippet = `
      Claude Code Usage Status:
      5-hour limit: 45% used · Resets in 2h 15m
      Weekly limit: 73% used · Resets Mon 8:00 AM
    `;

    const parsed = parseUsageText(snippet);

    expect(parsed.weeklyUsedPct).toBe(73);
    expect(parsed.window5hUsedPct).toBe(45);
    expect(parsed.window5hResetAt).toBeInstanceOf(Date);
    expect(parsed.weeklyResetAt).toBeInstanceOf(Date);

    // Verify window5hResetAt is in the future (~2h 15m from now)
    const diffMs = parsed.window5hResetAt!.getTime() - Date.now();
    const diffHours = diffMs / 3600_000;
    expect(diffHours).toBeGreaterThan(2.1);
    expect(diffHours).toBeLessThan(2.4);

    // Verify weeklyResetAt day of week is Monday (1)
    expect(parsed.weeklyResetAt!.getDay()).toBe(1);
  });

  it("handles relative time with only minutes", () => {
    const snippet = "5h limit: 95% used · Resets in 45m";
    const parsed = parseUsageText(snippet);

    expect(parsed.window5hUsedPct).toBe(95);
    expect(parsed.window5hResetAt).toBeInstanceOf(Date);

    const diffMinutes = (parsed.window5hResetAt!.getTime() - Date.now()) / 60_000;
    expect(diffMinutes).toBeGreaterThan(43);
    expect(diffMinutes).toBeLessThan(47);
  });

  it("gracefully returns nulls for unparseable snippet without throwing", () => {
    const snippet = "Random CLI stdout with no usage information";
    const parsed = parseUsageText(snippet);

    expect(parsed.weeklyUsedPct).toBeNull();
    expect(parsed.weeklyResetAt).toBeNull();
    expect(parsed.window5hUsedPct).toBeNull();
    expect(parsed.window5hResetAt).toBeNull();
  });

  it("correctly inverts 'remaining' / 'left' percentages to consumed percentages", () => {
    const snippet = `
      5-hour limit: 70% remaining · Resets in 1h 30m
      Weekly limit: 85% left · Resets Nov 30, 8:00 AM
    `;
    const now = new Date("2026-11-25T10:00:00Z");
    const parsed = parseUsageText(snippet, { now, timeZone: "UTC" });

    expect(parsed.window5hUsedPct).toBe(30);
    expect(parsed.weeklyUsedPct).toBe(15);
    expect(parsed.weeklyResetAt?.toISOString()).toBe("2026-11-30T08:00:00.000Z");
  });

  it("parses modern model bucket limits (e.g. claude-opus-4-6, gemini-4-hydrogen-xhigh)", () => {
    const snippet = `
      claude-opus-4-6: 80% used
      claude-sonnet-4-6: 25% remaining
      gemini-4-hydrogen-xhigh: 15% used
    `;
    const parsed = parseUsageText(snippet);
    expect(parsed.buckets.length).toBe(3);
    expect(parsed.buckets.find((b) => b.model === "claude-opus-4-6")?.usedPct).toBe(80);
    expect(parsed.buckets.find((b) => b.model === "claude-sonnet-4-6")?.usedPct).toBe(75);
    expect(parsed.buckets.find((b) => b.model === "gemini-4-hydrogen-xhigh")?.usedPct).toBe(15);
  });

  it("wires GlobalConfig and project WetConfig overrides through getAdapter", () => {
    const globalCfg = GlobalConfigSchema.parse({ model_override: "custom-model-override" });
    const projectCfg = ConfigSchema.parse({
      claude: { binary: "/custom/claude", model: "sonnet", audit_model: "opus-custom" }
    });

    const claude = getAdapter("claude", globalCfg, projectCfg);
    expect(claude.getTopModelProfile(globalCfg).model).toBe("custom-model-override");
  });
});
