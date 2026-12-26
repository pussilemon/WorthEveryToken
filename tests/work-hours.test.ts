import { describe, expect, it } from "vitest";
import { GlobalConfigSchema, WorkHoursSchema } from "../src/config/schema.js";
import {
  ANY_TIME,
  addWorkTime,
  describeWorkHours,
  isWorkTime,
  sharedLimitAt,
  withoutShared,
  latestStartWithWork,
  nextWorkStart,
  parseRangeList,
  previousWorkMoment,
  renderWorkWeek,
  workIntervals,
  workTimeBetween
} from "../src/scheduler/work-hours.js";

const HOUR = 3600_000;
const NIGHTS = WorkHoursSchema.parse({});
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

describe("working hours", () => {
  it("default to weekday nights and the whole weekend, with the last six hours before a reset", () => {
    expect(NIGHTS).toEqual({ weekdays: ["22:00-08:00"], weekend: ["00:00-24:00"], anytime_before_reset_hours: 6 });
    // 2026-12-09 is a Wednesday, 2026-12-12 a Saturday
    expect(isWorkTime(new Date("2026-12-09T23:30:00Z"), NIGHTS, "UTC")).toBe(true);
    expect(isWorkTime(new Date("2026-12-09T07:59:00Z"), NIGHTS, "UTC")).toBe(true);
    expect(isWorkTime(new Date("2026-12-09T08:00:00Z"), NIGHTS, "UTC")).toBe(false);
    expect(isWorkTime(new Date("2026-12-09T14:00:00Z"), NIGHTS, "UTC")).toBe(false);
    expect(isWorkTime(new Date("2026-12-12T14:00:00Z"), NIGHTS, "UTC")).toBe(true);
    // Close to the reset any hour will do, unless the user said never
    expect(isWorkTime(new Date("2026-12-09T14:00:00Z"), NIGHTS, "UTC", 4)).toBe(true);
    expect(isWorkTime(new Date("2026-12-09T14:00:00Z"), NIGHTS, "UTC", 12)).toBe(false);
    expect(isWorkTime(new Date("2026-12-09T14:00:00Z"), { ...NIGHTS, anytime_before_reset_hours: 0 }, "UTC", 1)).toBe(false);
  });

  it("follow per-day exceptions, several ranges a day and the configured timezone", () => {
    const hours = WorkHoursSchema.parse({ weekdays: ["12:00-14:00", "20:00-24:00"], weekend: [], fri: ["18:00-24:00"] });
    expect(isWorkTime(new Date("2026-12-09T13:00:00Z"), hours, "UTC")).toBe(true);
    expect(isWorkTime(new Date("2026-12-09T15:00:00Z"), hours, "UTC")).toBe(false);
    expect(isWorkTime(new Date("2026-12-09T21:00:00Z"), hours, "UTC")).toBe(true);
    // Friday has its own hours, the weekend none
    expect(isWorkTime(new Date("2026-12-11T13:00:00Z"), hours, "UTC")).toBe(false);
    expect(isWorkTime(new Date("2026-12-11T19:00:00Z"), hours, "UTC")).toBe(true);
    expect(isWorkTime(new Date("2026-12-12T13:00:00Z"), hours, "UTC")).toBe(false);
    // 21:30 UTC is 22:30 in Rome in winter: a weekday night there, not in UTC
    expect(isWorkTime(new Date("2026-12-09T21:30:00Z"), NIGHTS, "Europe/Rome")).toBe(true);
    expect(isWorkTime(new Date("2026-12-09T21:30:00Z"), NIGHTS, "UTC")).toBe(false);
  });

  it("become exact intervals, nights joined across midnight and the time before the reset added", () => {
    // Wednesday 12:00 to Friday 12:00, with the quota expiring Friday 12:00
    const intervals = workIntervals(new Date("2026-12-09T12:00:00Z"), new Date("2026-12-11T12:00:00Z"), NIGHTS, "UTC", new Date("2026-12-11T12:00:00Z"));
    expect(intervals.map((i) => [iso(i.start), iso(i.end)])).toEqual([
      ["2026-12-09T22:00:00.000Z", "2026-12-10T08:00:00.000Z"],
      // Thursday night runs into the last six hours before the reset
      ["2026-12-10T22:00:00.000Z", "2026-12-11T12:00:00.000Z"]
    ]);
    expect(workTimeBetween(intervals, Date.parse("2026-12-09T12:00:00Z"), Date.parse("2026-12-11T12:00:00Z"))).toBe(24 * HOUR);
    expect(iso(nextWorkStart(intervals, Date.parse("2026-12-10T09:00:00Z")))).toBe("2026-12-10T22:00:00.000Z");
    expect(iso(nextWorkStart(intervals, Date.parse("2026-12-10T23:00:00Z")))).toBe("2026-12-10T23:00:00.000Z");
    expect(nextWorkStart(intervals, Date.parse("2026-12-11T12:00:00Z"))).toBeNull();
    // Ten hours of work from Wednesday 20:00 end on Thursday 08:00
    expect(iso(addWorkTime(intervals, Date.parse("2026-12-09T20:00:00Z"), 10 * HOUR))).toBe("2026-12-10T08:00:00.000Z");
    expect(iso(addWorkTime(intervals, Date.parse("2026-12-09T20:00:00Z"), 11 * HOUR))).toBe("2026-12-10T23:00:00.000Z");
    // The latest start for 16 hours of work before Friday 12:00: 14h on Thursday night, 2h the night before
    expect(iso(latestStartWithWork(intervals, Date.parse("2026-12-11T12:00:00Z"), 16 * HOUR))).toBe("2026-12-10T06:00:00.000Z");
    expect(latestStartWithWork(intervals, Date.parse("2026-12-11T12:00:00Z"), 30 * HOUR)).toBeNull();
    // Stepping back skips the user's hours
    expect(iso(previousWorkMoment(intervals, Date.parse("2026-12-10T22:00:00Z"), 15 * 60_000))).toBe("2026-12-10T07:45:00.000Z");
  });

  it("stay on the wall clock across a daylight saving change", () => {
    // Rome moves from UTC+1 to UTC+2 on Sunday 2026-03-29
    const intervals = workIntervals(new Date("2026-03-27T00:00:00Z"), new Date("2026-03-31T12:00:00Z"), NIGHTS, "Europe/Rome");
    expect(intervals.map((i) => [iso(i.start), iso(i.end)])).toEqual([
      ["2026-03-27T00:00:00.000Z", "2026-03-27T07:00:00.000Z"],
      // Friday 22:00 (UTC+1) through the weekend to Monday 08:00 (UTC+2)
      ["2026-03-27T21:00:00.000Z", "2026-03-30T06:00:00.000Z"],
      ["2026-03-30T20:00:00.000Z", "2026-03-31T06:00:00.000Z"]
    ]);
  });

  it("can mean any time", () => {
    const intervals = workIntervals(new Date("2026-12-09T12:00:00Z"), new Date("2026-12-11T12:00:00Z"), ANY_TIME, "UTC");
    expect(intervals).toEqual([{ start: Date.parse("2026-12-09T12:00:00Z"), end: Date.parse("2026-12-11T12:00:00Z") }]);
  });

  it("show the week at a glance and in words", () => {
    const week = renderWorkWeek(NIGHTS);
    expect(week[0]).toBe("     00    03    06    09    12    15    18    21");
    expect(week[1]).toBe(`Mon  ${"█".repeat(16)}${"·".repeat(28)}${"█".repeat(4)}`);
    expect(week[6]).toBe(`Sat  ${"█".repeat(48)}`);
    expect(week[7]).toBe(`Sun  ${"█".repeat(48)}`);
    expect(describeWorkHours(NIGHTS)).toBe("weekdays 22:00-08:00 · weekend all day · any time in the last 6h before the reset");
    expect(describeWorkHours(WorkHoursSchema.parse({ weekend: [], fri: ["18:00-24:00"], anytime_before_reset_hours: 0 }))).toBe(
      "weekdays 22:00-08:00 · weekend never · Fri 18:00-24:00 · never outside these hours"
    );
  });

  it("are read from what the user types", () => {
    expect(parseRangeList("22:00-08:00, 12:00-14:00")).toEqual(["22:00-08:00", "12:00-14:00"]);
    expect(parseRangeList("8:00-9:30")).toEqual(["08:00-09:30"]);
    expect(parseRangeList("none")).toEqual([]);
    expect(parseRangeList("")).toEqual([]);
    expect(parseRangeList("all day")).toEqual(["00:00-24:00"]);
    expect(() => parseRangeList("25:00-01:00")).toThrow();
    expect(() => parseRangeList("10:00-10:00")).toThrow();
    expect(() => parseRangeList("nights")).toThrow();
  });

  it("can be shared with the user, up to a part of the rolling window", () => {
    const hours = WorkHoursSchema.parse({
      weekdays: ["21:00-09:00"],
      weekend: ["21:00-06:15"],
      anytime_before_reset_hours: 3,
      shared: { weekend: ["06:15-15:00"] }
    });
    const sunday = (time: string) => new Date(`2026-12-27T${time}:00Z`);
    // Both kinds are working time, only the shared one has a limit
    expect([sunday("06:00"), sunday("06:15"), sunday("14:59"), sunday("15:00")].map((at) => isWorkTime(at, hours, "UTC"))).toEqual([true, true, true, false]);
    expect([sunday("06:00"), sunday("06:15"), sunday("14:59"), sunday("15:00")].map((at) => sharedLimitAt(at, hours, "UTC"))).toEqual([null, 50, 50, null]);
    // Close to the reset the whole window is wet's again; on a weekday nothing is shared
    expect(sharedLimitAt(sunday("14:30"), hours, "UTC", 2.5)).toBeNull();
    expect(isWorkTime(new Date("2026-12-28T10:00:00Z"), hours, "UTC")).toBe(false);

    expect(isWorkTime(sunday("10:00"), withoutShared(hours), "UTC")).toBe(false);
    const day = [sunday("00:00"), sunday("20:00")] as const;
    expect(workIntervals(...day, hours, "UTC").map((i) => [iso(i.start), iso(i.end)])).toEqual([["2026-12-27T00:00:00.000Z", "2026-12-27T15:00:00.000Z"]]);
    expect(describeWorkHours(hours)).toContain("shared, up to 50% of a window: weekdays never, weekend 06:15-15:00");
    const week = renderWorkWeek(hours);
    expect(week.at(-1)).toBe(`Sun  ${"█".repeat(13)}${"▒".repeat(17)}${"·".repeat(12)}${"█".repeat(6)}`);
    expect(week[1]).not.toContain("▒");
    expect(() => WorkHoursSchema.parse({ shared: { window_pct: 100 } })).toThrow();
  });

  it("replace the quiet hours of older configurations", () => {
    const nightly = GlobalConfigSchema.parse({
      schedule: { quiet_hours: { enabled: true, start: "23:00", end: "7:00", allow_daytime_if_expiring_within_hours: 3 } }
    }).schedule;
    expect(nightly.work_hours).toEqual({ weekdays: ["23:00-07:00"], weekend: ["00:00-24:00"], anytime_before_reset_hours: 3 });
    expect("quiet_hours" in nightly).toBe(false);
    const off = GlobalConfigSchema.parse({ schedule: { quiet_hours: { enabled: false } } }).schedule;
    expect(off.work_hours).toMatchObject({ weekdays: ["00:00-24:00"], weekend: ["00:00-24:00"] });
    // New settings win over the old ones
    const both = GlobalConfigSchema.parse({ schedule: { quiet_hours: { enabled: false }, work_hours: { weekdays: [] } } }).schedule;
    expect(both.work_hours.weekdays).toEqual([]);
    expect(() => GlobalConfigSchema.parse({ schedule: { work_hours: { weekdays: ["nights"] } } })).toThrow();
  });
});
