import { describe, it, expect } from "vitest";
import {
  buildSnapshot,
  parseAgyUsageJson,
  parseAgyUsageText,
  parseClaudeRateLimitEvents,
  parseClaudeResetStamp,
  parseClaudeUsageCache,
  parseClaudeUsageText,
  parseCodexRolloutRateLimits,
  windowLabelToHours,
  withClaudeFallbackModel
} from "../src/adapters/usage-parsers.js";
import { classifyTopology } from "../src/scheduler/quota-topology.js";

// Output of `agy usage --json` (agy 1.5.25), captured from a real account
const AGY_USAGE_JSON = JSON.stringify({
  status: "SUCCESS",
  response:
    "Gemini Models\tWeekly Limit Remaining\t42%\t2026-12-12T22:54:45Z\nGemini Models\tFive Hour Limit Remaining\t0%\t2026-12-07T14:53:28Z\n",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Hydrogen",
          buckets: [
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.41917645931243896, reset_time: "2026-12-12T22:54:45Z" },
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.0030274665914475918, reset_time: "2026-12-07T14:53:28Z" }
          ]
        }
      ]
    }
  }
});

describe("usage parsers: Antigravity CLI", () => {
  it("reads the weekly cap and the 5-hour window of a single quota group", () => {
    const buckets = parseAgyUsageJson(AGY_USAGE_JSON);
    expect(buckets).toHaveLength(2);

    const weekly = buckets.find((b) => b.id === "gemini-weekly")!;
    expect(weekly.role).toBe("primary");
    expect(weekly.durationHours).toBe(168);
    expect(weekly.usedPct).toBe(58.08);
    expect(weekly.resetAt).toBe("2026-12-12T22:54:45.000Z");
    expect(weekly.scope).toBe("account");
    expect(weekly.model).toBeNull();
    expect(weekly.group).toBe("Gemini Models");

    const sub = buckets.find((b) => b.id === "gemini-5h")!;
    expect(sub.role).toBe("sub_window");
    expect(sub.durationHours).toBe(5);
    expect(sub.usedPct).toBe(99.7);
    expect(sub.resetAt).toBe("2026-12-07T14:53:28.000Z");

    expect(classifyTopology(buckets).type).toBe("TWO_TIER_WINDOW");
  });

  it("turns several quota groups into per-model pools", () => {
    const multi = JSON.parse(AGY_USAGE_JSON);
    multi.command.data.groups.push({
      name: "Claude Models",
      buckets: [
        { id: "claude-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: "2026-12-13T10:00:00Z" },
        { id: "claude-5h", window: "5h", remaining_fraction: 1, reset_time: "2026-12-07T18:00:00Z" }
      ]
    });
    const buckets = parseAgyUsageJson(JSON.stringify(multi));
    expect(buckets).toHaveLength(4);
    expect(buckets.every((b) => b.scope === "model")).toBe(true);
    expect(new Set(buckets.map((b) => b.model))).toEqual(new Set(["gemini", "claude"]));

    const topology = classifyTopology(buckets);
    expect(topology.type).toBe("MULTI_BUCKET_CASCADE");
    expect(topology.pools).toHaveLength(2);
    const claudePool = topology.pools!.find((p) => p.model === "claude")!;
    expect(claudePool.primary?.id).toBe("claude-weekly");
    expect(claudePool.subWindow?.id).toBe("claude-5h");
  });

  it("falls back to the tab-separated text when the structured data is missing", () => {
    const textOnly = JSON.stringify({ status: "SUCCESS", response: JSON.parse(AGY_USAGE_JSON).response });
    const buckets = parseAgyUsageJson(textOnly);
    expect(buckets.map((b) => [b.durationHours, b.usedPct, b.resetAt])).toEqual([
      [168, 58, "2026-12-12T22:54:45.000Z"],
      [5, 100, "2026-12-07T14:53:28.000Z"]
    ]);
    expect(parseAgyUsageText("Gemini Models\tWeekly Limit Remaining\t42%\t2026-12-12T22:54:45Z")).toHaveLength(1);
  });

  it("returns no buckets for output it does not understand", () => {
    expect(parseAgyUsageJson("")).toEqual([]);
    expect(parseAgyUsageJson("Error: not signed in")).toEqual([]);
    expect(parseAgyUsageJson('{"status":"ERROR","error":"unauthenticated"}')).toEqual([]);
    expect(parseAgyUsageJson('{"command":{"data":{"groups":[{"name":"X","buckets":[{"window":"??","remaining_fraction":0.5}]}]}}}')).toEqual([]);
  });
});

describe("usage parsers: Claude Code", () => {
  const cache = {
    fetchedAtMs: 1796647920000,
    accountUuid: "00000000-0000-0000-0000-000000000000",
    utilization: {
      five_hour: { utilization: 13, utilization_precise: 13.42, resets_at: "2026-12-07T16:50:00.000Z" },
      seven_day: { utilization: 2, utilization_precise: 2.31, resets_at: "2026-12-13T17:00:00.000Z" },
      seven_day_opus: null,
      seven_day_sonnet: null,
      limits: []
    }
  };

  it("reads exact percentages and reset times from Claude Code's usage cache", () => {
    const { buckets, fetchedAtMs } = parseClaudeUsageCache(cache);
    expect(fetchedAtMs).toBe(1796647920000);
    expect(buckets.map((b) => [b.id, b.role, b.usedPct, b.resetAt])).toEqual([
      ["session_5h", "sub_window", 13.42, "2026-12-07T16:50:00.000Z"],
      ["weekly_all", "primary", 2.31, "2026-12-13T17:00:00.000Z"]
    ]);
    expect(classifyTopology(buckets).type).toBe("TWO_TIER_WINDOW");
  });

  it("accepts epoch reset stamps and per-model weekly limits", () => {
    const { buckets } = parseClaudeUsageCache({
      fetchedAtMs: 1,
      utilization: {
        five_hour: { utilization: 50, resets_at: 1796662200 },
        seven_day: { utilization: 20, resets_at: 1797181200000 },
        seven_day_opus: { utilization: 80, resets_at: 1797181200 }
      }
    });
    expect(buckets.find((b) => b.id === "session_5h")!.resetAt).toBe(new Date(1796662200 * 1000).toISOString());
    expect(buckets.find((b) => b.id === "weekly_all")!.resetAt).toBe(new Date(1797181200000).toISOString());
    const opus = buckets.find((b) => b.id === "weekly_opus")!;
    expect(opus.scope).toBe("model");
    expect(opus.model).toBe("opus");
  });

  it("ignores a missing or malformed cache", () => {
    expect(parseClaudeUsageCache(null).buckets).toEqual([]);
    expect(parseClaudeUsageCache({ utilization: "nope" }).buckets).toEqual([]);
    expect(parseClaudeUsageCache({ utilization: { five_hour: { resets_at: "x" } } }).buckets).toEqual([]);
  });

  it("lets Sonnet draw on the all-models limit when only Opus has its own cap", () => {
    const { buckets } = parseClaudeUsageCache({
      utilization: {
        five_hour: { utilization: 10, resets_at: "2026-12-07T16:50:00Z" },
        seven_day: { utilization: 30, resets_at: "2026-12-13T17:00:00Z" },
        seven_day_opus: { utilization: 99, resets_at: "2026-12-13T17:00:00Z" }
      }
    });
    const withFallback = withClaudeFallbackModel(buckets);
    const sonnet = withFallback.find((b) => b.model === "sonnet")!;
    expect(sonnet.usedPct).toBe(30);
    expect(sonnet.scope).toBe("model");
    const topology = classifyTopology(withFallback);
    expect(topology.type).toBe("MULTI_BUCKET_CASCADE");
    expect(topology.pools!.map((p) => p.model)).toEqual(["opus", "sonnet"]);
    // A plan without per-model caps is left alone
    const plain = parseClaudeUsageCache(cache).buckets;
    expect(withClaudeFallbackModel(plain)).toBe(plain);
  });

  it("parses the text printed by /usage, including its time zone", () => {
    const now = new Date("2026-12-07T12:00:00Z");
    const text =
      "Current session: 13% used · resets Dec 7, 5:50pm (Europe/Rome)\nCurrent week (all models): 2% used · resets Dec 13, 6pm (Europe/Rome)";
    const buckets = parseClaudeUsageText(text, now);
    expect(buckets.map((b) => [b.id, b.usedPct, b.resetAt])).toEqual([
      ["session_5h", 13, "2026-12-07T16:50:00.000Z"],
      ["weekly_all", 2, "2026-12-13T17:00:00.000Z"]
    ]);
    const withOpus = parseClaudeUsageText(`${text}\nCurrent week (Opus): 40% used · resets Dec 13, 6pm (Europe/Rome)`, now);
    expect(withOpus.find((b) => b.id === "weekly_opus")?.model).toBe("opus");
    expect(parseClaudeUsageText("You are not logged in", now)).toEqual([]);
  });

  it("resolves reset stamps without a date or across a new year", () => {
    const now = new Date("2026-12-07T12:00:00Z");
    expect(parseClaudeResetStamp("6pm (Europe/Rome)", now)?.toISOString()).toBe("2026-12-07T17:00:00.000Z");
    // Already past today: it means tomorrow
    expect(parseClaudeResetStamp("9am (UTC)", now)?.toISOString()).toBe("2026-12-08T09:00:00.000Z");
    expect(parseClaudeResetStamp("12am (UTC)", now)?.toISOString()).toBe("2026-12-08T00:00:00.000Z");
    expect(parseClaudeResetStamp("Jan 2, 9:30am (UTC)", new Date("2026-12-30T12:00:00Z"))?.toISOString()).toBe(
      "2027-01-02T09:30:00.000Z"
    );
    expect(parseClaudeResetStamp("soon", now)).toBeNull();
    expect(parseClaudeResetStamp("Foo 99, 25:00", now)).toBeNull();
  });

  it("reads live utilization from rate_limit_event lines of a stream-json transcript", () => {
    const stream = [
      '{"type":"system","subtype":"init"}',
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed",
          resetsAt: 1796662200,
          rateLimitType: "five_hour",
          unifiedWindows: {
            five_hour: { utilization: 0.15, resetsAt: 1796662200, status: "allowed" },
            seven_day: { utilization: 0.03, resetsAt: 1797181200, status: "allowed" }
          }
        }
      }),
      '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'
    ].join("\n");
    const signal = parseClaudeRateLimitEvents(stream)!;
    expect(signal.rejected).toBe(false);
    expect(signal.rejectedWindow).toBeNull();
    expect(signal.buckets.map((b) => [b.id, b.usedPct])).toEqual([
      ["session_5h", 15],
      ["weekly_all", 3]
    ]);
    expect(parseClaudeRateLimitEvents("no events here")).toBeNull();
  });

  it("tells which window rejected the request", () => {
    const event = (windows: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", unifiedWindows: windows, ...extra } });

    const session = parseClaudeRateLimitEvents(
      event({
        five_hour: { utilization: 1, resetsAt: 1796662200, status: "rejected" },
        seven_day: { utilization: 0.4, resetsAt: 1797181200, status: "allowed" }
      })
    )!;
    expect(session.rejected).toBe(true);
    expect(session.rejectedWindow).toBe("sub_window");
    expect(session.resetAt).toBe(new Date(1796662200 * 1000).toISOString());

    const weekly = parseClaudeRateLimitEvents(
      event({
        five_hour: { utilization: 0.2, resetsAt: 1796662200, status: "allowed" },
        seven_day: { utilization: 1, resetsAt: 1797181200, status: "rejected" }
      })
    )!;
    expect(weekly.rejectedWindow).toBe("primary");
    expect(weekly.resetAt).toBe(new Date(1797181200 * 1000).toISOString());

    // Older shape: only the top-level type says which limit was hit
    const legacy = parseClaudeRateLimitEvents(event({}, { rateLimitType: "seven_day_opus", resetsAt: 1797181200 }))!;
    expect(legacy.rejected).toBe(true);
    expect(legacy.rejectedWindow).toBe("primary");
  });
});

describe("usage parsers: Codex session rollouts", () => {
  const line = (at: string, limits: unknown) =>
    JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", rate_limits: limits } });

  it("uses the newest rate limit snapshot of a rollout file", () => {
    const now = new Date("2026-12-07T12:00:00Z");
    const jsonl = [
      line("2026-12-07T10:00:00Z", { primary: { used_percent: 10, window_minutes: 300, resets_in_seconds: 9000 } }),
      "not json",
      line("2026-12-07T11:30:00Z", {
        primary: { used_percent: 42.5, window_minutes: 300, resets_in_seconds: 7200 },
        secondary: { used_percent: 12, window_minutes: 10080, resets_in_seconds: 400000 }
      })
    ].join("\n");
    const buckets = parseCodexRolloutRateLimits(jsonl, now);
    expect(buckets.map((b) => [b.id, b.role, b.usedPct, b.resetAt, b.confidence])).toEqual([
      ["rolling_5h", "sub_window", 42.5, "2026-12-07T13:30:00.000Z", "high"],
      ["weekly_all", "primary", 12, new Date(Date.parse("2026-12-07T11:30:00Z") + 400000 * 1000).toISOString(), "high"]
    ]);
  });

  it("treats a window whose reset already passed as refilled, and old snapshots as less reliable", () => {
    const now = new Date("2026-12-07T20:00:00Z");
    const jsonl = line("2026-12-07T10:00:00Z", {
      primary: { used_percent: 90, window_minutes: 300, resets_in_seconds: 3600 },
      secondary: { used_percent: 55, window_minutes: 10080, resets_at: 1797181200 }
    });
    const buckets = parseCodexRolloutRateLimits(jsonl, now);
    const sub = buckets.find((b) => b.role === "sub_window")!;
    expect(sub.usedPct).toBe(0);
    expect(sub.resetAt).toBeNull();
    expect(sub.confidence).toBe("medium");
    expect(buckets.find((b) => b.role === "primary")!.usedPct).toBe(55);
    expect(parseCodexRolloutRateLimits("", now)).toEqual([]);
    expect(parseCodexRolloutRateLimits('{"payload":{"rate_limits":null}}', now)).toEqual([]);
  });
});

describe("usage parsers: shared helpers", () => {
  it("maps window labels to hours", () => {
    expect(windowLabelToHours("weekly")).toBe(168);
    expect(windowLabelToHours("5h")).toBe(5);
    expect(windowLabelToHours("five_hour")).toBe(5);
    expect(windowLabelToHours("daily")).toBe(24);
    expect(windowLabelToHours("30d")).toBe(720);
    expect(windowLabelToHours("3 hours")).toBe(3);
    expect(windowLabelToHours("90m")).toBe(1.5);
    expect(windowLabelToHours("fortnight")).toBeNull();
    expect(windowLabelToHours(null)).toBeNull();
  });

  it("derives the flat snapshot fields from the buckets", () => {
    const buckets = parseAgyUsageJson(AGY_USAGE_JSON);
    const snapshot = buildSnapshot("agy", "cli_probe", buckets, { plan: "pro", note: "n" });
    expect(snapshot.weeklyUsedPct).toBe(58.08);
    expect(snapshot.weeklyResetAt?.toISOString()).toBe("2026-12-12T22:54:45.000Z");
    expect(snapshot.window5hUsedPct).toBe(99.7);
    expect(snapshot.plan).toBe("pro");
    const empty = buildSnapshot("gemini", "fallback_manual", []);
    expect(empty.weeklyUsedPct).toBeNull();
    expect(empty.window5hResetAt).toBeNull();
  });
});
