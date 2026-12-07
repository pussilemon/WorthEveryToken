export interface ZonedDateParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
  dayOfWeek: number; // 0 (Sun) - 6 (Sat)
}

const WEEKDAY_MAP: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6
};

export function isLocalTimeZone(timeZone?: string): boolean {
  return !timeZone || timeZone === "local";
}

export function isValidTimeZone(timeZone: string): boolean {
  if (isLocalTimeZone(timeZone)) return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function getZonedDateParts(date: Date, timeZone = "local"): ZonedDateParts {
  if (isLocalTimeZone(timeZone) || !isValidTimeZone(timeZone)) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      second: date.getSeconds(),
      dayOfWeek: date.getDay()
    };
  }

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hour12: false
  });

  const parts = formatter.formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  let hour = parseInt(get("hour"), 10);
  if (hour === 24) hour = 0;

  const weekdayKey = get("weekday").slice(0, 3).toLowerCase();

  return {
    year: parseInt(get("year"), 10),
    month: parseInt(get("month"), 10),
    day: parseInt(get("day"), 10),
    hour,
    minute: parseInt(get("minute"), 10),
    second: parseInt(get("second"), 10),
    dayOfWeek: WEEKDAY_MAP[weekdayKey] ?? date.getUTCDay()
  };
}

/**
 * Converts a wall-clock date/time in a specific IANA timezone (or "local") into an exact UTC Date.
 */
export function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone = "local"
): Date {
  if (isLocalTimeZone(timeZone) || !isValidTimeZone(timeZone)) {
    return new Date(year, month - 1, day, hour, minute, 0, 0);
  }

  const targetUtcApprox = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetUtcApprox;

  // Two-pass fixed-point iteration resolves DST transitions cleanly
  for (let i = 0; i < 3; i++) {
    const parts = getZonedDateParts(new Date(guess), timeZone);
    const representedUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
    const diffMs = targetUtcApprox - representedUtc;
    if (diffMs === 0) break;
    guess += diffMs;
  }

  return new Date(guess);
}

/** "Sat, Dec 12, 11:54 PM" in the machine's locale: a moment is always shown with its day. */
export function formatWhen(date: Date | null | undefined): string {
  if (!date || Number.isNaN(date.getTime())) return "unknown";
  return date.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
