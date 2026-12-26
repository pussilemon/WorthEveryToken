/**
 * The hours in which wet may work (`schedule.work_hours`), turned into exact time intervals.
 *
 * Ranges are local wall-clock times of one calendar day. A range that wraps past midnight
 * ("22:00-08:00") means the evening and the early morning of that same day, so the night between
 * two days is covered by the two days together. In the last `anytime_before_reset_hours` before the
 * quota resets wet may also work outside the ranges, so that the quota is not lost.
 */
import { WorkHoursSchema, type WorkHours } from "../config/schema.js";
import { getZonedDateParts, zonedWallTimeToUtc } from "../utils/time.js";

/** [start, end) in epoch milliseconds. */
export interface Interval {
  start: number;
  end: number;
}

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const ANY_TIME: WorkHours = WorkHoursSchema.parse({
  weekdays: ["00:00-24:00"],
  weekend: ["00:00-24:00"],
  anytime_before_reset_hours: 0
});

export interface WorkHoursPreset {
  id: string;
  label: string;
  hint: string;
  hours: Pick<WorkHours, "weekdays" | "weekend">;
}

export const WORK_HOURS_PRESETS: WorkHoursPreset[] = [
  {
    id: "nights-weekends",
    label: "Nights and weekends",
    hint: "weekdays 22:00-08:00, Saturday and Sunday all day",
    hours: { weekdays: ["22:00-08:00"], weekend: ["00:00-24:00"] }
  },
  { id: "nights", label: "Nights only", hint: "every day 22:00-08:00", hours: { weekdays: ["22:00-08:00"], weekend: ["22:00-08:00"] } },
  { id: "weekends", label: "Weekends only", hint: "Saturday and Sunday all day", hours: { weekdays: [], weekend: ["00:00-24:00"] } },
  {
    id: "anytime",
    label: "Any time",
    hint: "it still steps aside while you use the agent or edit the repository",
    hours: { weekdays: ["00:00-24:00"], weekend: ["00:00-24:00"] }
  }
];

/** The ranges of one day of the week (0 = Sunday). */
export function rangesForDay(hours: WorkHours, dayOfWeek: number): string[] {
  const own = hours[DAY_KEYS[dayOfWeek]!];
  if (own) return own;
  return dayOfWeek === 0 || dayOfWeek === 6 ? hours.weekend : hours.weekdays;
}

function minutesOf(time: string): number {
  const [h, m] = time.split(":");
  return Number(h) * 60 + Number(m);
}

/** The pieces of one day ([from, to) in minutes since midnight) that a range covers. */
function rangePieces(range: string): Array<[number, number]> {
  const [from, to] = range.split("-");
  const start = minutesOf(from ?? "00:00");
  const end = minutesOf(to ?? "24:00");
  if (start < end) return [[start, end]];
  const pieces: Array<[number, number]> = [];
  if (end > 0) pieces.push([0, end]);
  if (start < 1440) pieces.push([start, 1440]);
  return pieces;
}

/** The shared ranges of one day of the week (0 = Sunday). */
function sharedRangesForDay(hours: WorkHours, dayOfWeek: number): string[] {
  if (!hours.shared) return [];
  return dayOfWeek === 0 || dayOfWeek === 6 ? hours.shared.weekend : hours.shared.weekdays;
}

/** The same hours without the shared ones: what is left when there is no rolling window to share. */
export function withoutShared(hours: WorkHours): WorkHours {
  return { ...hours, shared: undefined };
}

/** Whether wet may work at this moment. `hoursUntilExpiry`: time left before the quota resets. */
export function isWorkTime(at: Date, hours: WorkHours, timezone = "local", hoursUntilExpiry?: number | null): boolean {
  return isOwnTime(at, hours, timezone, hoursUntilExpiry) || isWithin(at, (day) => sharedRangesForDay(hours, day), timezone);
}

/**
 * How full the rolling window may get at this moment (percent) before wet leaves the rest of it to
 * the user, or null outside the shared hours.
 */
export function sharedLimitAt(at: Date, hours: WorkHours, timezone = "local", hoursUntilExpiry?: number | null): number | null {
  if (!hours.shared || isOwnTime(at, hours, timezone, hoursUntilExpiry)) return null;
  return isWithin(at, (day) => sharedRangesForDay(hours, day), timezone) ? hours.shared.window_pct : null;
}

/**
 * How much of the cycle quota (percent) wet may have used before it stops in the shared hours: the
 * user's part of the window is worth nothing when the quota of the whole cycle is spent.
 */
export function sharedCycleLimit(targetPct: number, windowPct: number, pctPerWindow: number): number {
  return targetPct - pctPerWindow * (1 - windowPct / 100);
}

function isWithin(at: Date, rangesOf: (dayOfWeek: number) => string[], timezone: string): boolean {
  const parts = getZonedDateParts(at, timezone);
  const minute = parts.hour * 60 + parts.minute;
  return rangesOf(parts.dayOfWeek).some((range) => rangePieces(range).some(([start, end]) => minute >= start && minute < end));
}

/** The hours in which wet may fill the whole window. */
function isOwnTime(at: Date, hours: WorkHours, timezone: string, hoursUntilExpiry?: number | null): boolean {
  if (
    hours.anytime_before_reset_hours > 0 &&
    hoursUntilExpiry !== null &&
    hoursUntilExpiry !== undefined &&
    hoursUntilExpiry <= hours.anytime_before_reset_hours
  ) {
    return true;
  }
  return isWithin(at, (day) => rangesForDay(hours, day), timezone);
}

function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = intervals.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
    else merged.push({ ...interval });
  }
  return merged;
}

/**
 * The working time between `from` and `to`, as sorted, non-overlapping intervals. With `expiryAt`
 * the last `anytime_before_reset_hours` before it are working time as well. The shared hours are
 * included (see withoutShared).
 */
export function workIntervals(from: Date, to: Date, hours: WorkHours, timezone = "local", expiryAt?: Date | null): Interval[] {
  const lo = from.getTime();
  const hi = to.getTime();
  if (!(hi > lo)) return [];

  const pieces: Interval[] = [];
  const first = getZonedDateParts(from, timezone);
  for (let k = 0; k < 400; k++) {
    // Noon is never skipped or repeated by a daylight saving change
    const noon = getZonedDateParts(zonedWallTimeToUtc(first.year, first.month, first.day + k, 12, 0, timezone), timezone);
    const dayStart = zonedWallTimeToUtc(noon.year, noon.month, noon.day, 0, 0, timezone).getTime();
    if (dayStart >= hi) break;
    for (const range of [...rangesForDay(hours, noon.dayOfWeek), ...sharedRangesForDay(hours, noon.dayOfWeek)]) {
      for (const [startMin, endMin] of rangePieces(range)) {
        const at = (min: number) =>
          zonedWallTimeToUtc(noon.year, noon.month, noon.day, Math.floor(min / 60), min % 60, timezone).getTime();
        pieces.push({ start: Math.max(lo, at(startMin)), end: Math.min(hi, at(endMin)) });
      }
    }
  }

  if (expiryAt && hours.anytime_before_reset_hours > 0) {
    const expiry = expiryAt.getTime();
    pieces.push({ start: Math.max(lo, expiry - hours.anytime_before_reset_hours * HOUR), end: Math.min(hi, expiry) });
  }
  return mergeIntervals(pieces);
}

/** Working time (ms) between two moments. */
export function workTimeBetween(intervals: Interval[], from: number, to: number): number {
  let total = 0;
  for (const interval of intervals) {
    if (interval.start >= to) break;
    total += Math.max(0, Math.min(to, interval.end) - Math.max(from, interval.start));
  }
  return total;
}

/** The first working moment at or after `at`, or null when there is none. */
export function nextWorkStart(intervals: Interval[], at: number): number | null {
  for (const interval of intervals) {
    if (interval.end <= at) continue;
    return Math.max(at, interval.start);
  }
  return null;
}

/** The moment at which `workMs` of working time, counted from `from`, has elapsed (or null). */
export function addWorkTime(intervals: Interval[], from: number, workMs: number): number | null {
  let left = workMs;
  for (const interval of intervals) {
    if (interval.end <= from) continue;
    const start = Math.max(from, interval.start);
    const available = interval.end - start;
    if (available >= left) return start + left;
    left -= available;
  }
  return null;
}

/**
 * The latest moment from which `leadMs` of working time still fits before `deadline`, or null
 * when the intervals do not hold that much.
 */
export function latestStartWithWork(intervals: Interval[], deadline: number, leadMs: number): number | null {
  let left = leadMs;
  for (let i = intervals.length - 1; i >= 0; i--) {
    const interval = intervals[i]!;
    if (interval.start >= deadline) continue;
    const end = Math.min(deadline, interval.end);
    const available = end - interval.start;
    if (available >= left) return end - left;
    left -= available;
  }
  return null;
}

/** The working moment just before `at` (in `stepMs` steps, skipping the gaps), or null. */
export function previousWorkMoment(intervals: Interval[], at: number, stepMs: number): number | null {
  const candidate = at - stepMs;
  for (let i = intervals.length - 1; i >= 0; i--) {
    const interval = intervals[i]!;
    if (interval.start > candidate) continue;
    if (candidate < interval.end) return candidate;
    return Math.max(interval.start, interval.end - stepMs);
  }
  return null;
}

function describeRanges(ranges: string[]): string {
  if (ranges.length === 0) return "never";
  if (ranges.length === 1 && ranges[0] === "00:00-24:00") return "all day";
  return ranges.join(", ");
}

/** "weekdays 22:00-08:00 · weekend all day · Fri never · any time in the last 6h before the reset" */
export function describeWorkHours(hours: WorkHours): string {
  const parts = [`weekdays ${describeRanges(hours.weekdays)}`, `weekend ${describeRanges(hours.weekend)}`];
  for (const [index, key] of DAY_KEYS.entries()) {
    const own = hours[key];
    if (own) parts.push(`${DAY_LABELS[index]} ${describeRanges(own)}`);
  }
  parts.push(
    hours.anytime_before_reset_hours > 0
      ? `any time in the last ${hours.anytime_before_reset_hours}h before the reset`
      : "never outside these hours"
  );
  if (hours.shared && hours.shared.weekdays.length + hours.shared.weekend.length > 0) {
    const { weekdays, weekend, window_pct } = hours.shared;
    parts.push(`shared, up to ${window_pct}% of a window: weekdays ${describeRanges(weekdays)}, weekend ${describeRanges(weekend)}`);
  }
  return parts.join(" · ");
}

/**
 * A week at a glance, Monday first: one character per half hour, `█` when wet may work, `▒` when it
 * shares the window with the user and `·` when the time is left to the user.
 */
export function renderWorkWeek(hours: WorkHours): string[] {
  let axis = "";
  for (let h = 0; h < 24; h += 3) axis += String(h).padStart(2, "0").padEnd(6, " ");
  const lines = [`     ${axis.trimEnd()}`];
  for (const day of [1, 2, 3, 4, 5, 6, 0]) {
    const pieces = rangesForDay(hours, day).flatMap(rangePieces);
    const shared = sharedRangesForDay(hours, day).flatMap(rangePieces);
    const covers = (list: Array<[number, number]>, minute: number) => list.some(([start, end]) => minute >= start && minute < end);
    let row = "";
    for (let slot = 0; slot < 48; slot++) {
      const minute = slot * 30;
      row += covers(pieces, minute) ? "█" : covers(shared, minute) ? "▒" : "·";
    }
    lines.push(`${DAY_LABELS[day]}  ${row}`);
  }
  return lines;
}

/** Parses "22:00-08:00, 12:00-14:00" (empty or "none" = never); throws on a malformed range. */
export function parseRangeList(input: string): string[] {
  const text = input.trim().toLowerCase();
  if (text === "" || text === "none" || text === "never") return [];
  if (text === "all day" || text === "always") return ["00:00-24:00"];
  const ranges = text.split(/[,;\s]+/).filter(Boolean).map((r) => r.replace(/^(\d):/, "0$1:").replace(/-(\d):/, "-0$1:"));
  const schema = WorkHoursSchema.shape.weekdays;
  const result = schema.safeParse(ranges);
  if (!result.success) throw new Error(result.error.issues[0]?.message ?? "invalid time range");
  return result.data;
}
