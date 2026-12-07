import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { writeFileAtomic } from "../src/utils/fs.js";
import { getZonedDateParts, zonedWallTimeToUtc, isValidTimeZone } from "../src/utils/time.js";
import { parseUsageText } from "../src/adapters/agent-adapter.js";

describe("Utils: Atomic FS & IANA Timezone Helpers", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wet-utils-test-"));
  });

  afterEach(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writeFileAtomic creates nested directories, overwrites atomically, and leaves no temp files", () => {
    const target = path.join(tmpDir, "nested", "state.json");
    writeFileAtomic(target, '{"step":1}\n');
    writeFileAtomic(target, '{"step":2,"msg":"ok ✓"}\n');

    expect(fs.readFileSync(target, "utf-8")).toBe('{"step":2,"msg":"ok ✓"}\n');
    const files = fs.readdirSync(path.dirname(target));
    expect(files).toEqual(["state.json"]);
  });

  it("validates IANA timezones and converts wall clock times accurately across DST", () => {
    expect(isValidTimeZone("local")).toBe(true);
    expect(isValidTimeZone("America/New_York")).toBe(true);
    expect(isValidTimeZone("Invalid/Zone_XYZ")).toBe(false);

    // Winter EST (UTC-5): 2026-01-15 08:00 America/New_York === 13:00Z
    const winterUtc = zonedWallTimeToUtc(2026, 1, 15, 8, 0, "America/New_York");
    expect(winterUtc.toISOString()).toBe("2026-01-15T13:00:00.000Z");

    // Summer EDT (UTC-4): 2026-07-15 08:00 America/New_York === 12:00Z
    const summerUtc = zonedWallTimeToUtc(2026, 7, 15, 8, 0, "America/New_York");
    expect(summerUtc.toISOString()).toBe("2026-07-15T12:00:00.000Z");

    const nyParts = getZonedDateParts(new Date("2026-07-15T12:30:00.000Z"), "America/New_York");
    expect(nyParts.year).toBe(2026);
    expect(nyParts.month).toBe(7);
    expect(nyParts.day).toBe(15);
    expect(nyParts.hour).toBe(8);
    expect(nyParts.minute).toBe(30);
    expect(nyParts.dayOfWeek).toBe(3); // Wednesday
  });

  it("falls back safely to local date parts when invalid timezone string is supplied", () => {
    const sample = new Date("2026-12-07T10:15:00.000Z");
    const parts = getZonedDateParts(sample, "Not/A_Real_Zone");
    expect(parts.year).toBe(sample.getFullYear());
    expect(parts.hour).toBe(sample.getHours());
  });

  it("parseUsageText separates multi-line 5-hour vs Daily relative resets and computes remaining/left %", () => {
    const now = new Date("2026-12-07T10:00:00.000Z");
    const parsed = parseUsageText(
      "5-hour limit: 80% remaining · Resets in 2 hours\nDaily limit: 60% used · Resets in 4 hours\n",
      { now, timeZone: "UTC" }
    );

    expect(parsed.window5hUsedPct).toBe(20);
    expect(parsed.window5hResetAt?.toISOString()).toBe("2026-12-07T12:00:00.000Z");
    const dailyBucket = parsed.buckets.find((b) => b.id === "daily_24h");
    expect(dailyBucket?.usedPct).toBe(60);
    expect(dailyBucket?.resetAt).toBe("2026-12-07T14:00:00.000Z");
  });

  it("parseUsageText rolls month-day resets into next year cleanly when date already passed", () => {
    const now = new Date("2026-12-20T12:00:00.000Z");
    const parsed = parseUsageText("Weekly limit: 45% used · Resets Jan 4, 08:00 AM", {
      now,
      timeZone: "UTC"
    });

    expect(parsed.weeklyUsedPct).toBe(45);
    expect(parsed.weeklyResetAt?.toISOString()).toBe("2027-01-04T08:00:00.000Z");
  });
});
