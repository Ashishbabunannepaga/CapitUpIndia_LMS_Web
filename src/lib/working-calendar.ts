import { addDays, businessDateTimeToIso, todayInBusinessTz } from "@/lib/dates";

// The office's working calendar: which weekdays are working days, the office
// hours, and (from business_holidays) the holidays. Ash, 2026-12-12: WhatsApp
// messages to the team go out only Monday to Friday in office hours; anything
// raised outside them waits for the next working morning.
//
// The days and hours live in app_settings under WORKING_CALENDAR_KEY and the
// holidays in business_holidays, so other CapitUp apps can read the same
// calendar (GET /api/working-calendar) instead of keeping their own copy.

export const WORKING_CALENDAR_KEY = "working_calendar";

export type WorkingCalendar = {
  /** Working weekdays, 0 = Sunday ... 6 = Saturday. */
  days: number[];
  /** Office hours in India time, "HH:mm". `end` may be "24:00". */
  start: string;
  end: string;
  /** Always India time today; kept in the stored value so other apps know. */
  timezone: "Asia/Kolkata";
};

export const DEFAULT_WORKING_CALENDAR: WorkingCalendar = { days: [1, 2, 3, 4, 5], start: "09:30", end: "18:30", timezone: "Asia/Kolkata" };

export const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function minutesOf(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

/** Checks a calendar; returns an error message, or null when it is fine. */
export function workingCalendarProblem(value: { days: number[]; start: string; end: string }): string | null {
  if (!Array.isArray(value.days) || value.days.length === 0) return "Pick at least one working day.";
  if (value.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return "Working days must be weekdays.";
  if (!TIME.test(value.start)) return "Office hours start must be a time like 09:30.";
  if (!(TIME.test(value.end) || value.end === "24:00")) return "Office hours end must be a time like 18:30.";
  if (minutesOf(value.end) <= minutesOf(value.start)) return "Office hours must end after they start.";
  return null;
}

/** The stored value, or the default when it is missing or broken (never throws). */
export function parseWorkingCalendar(value: unknown): WorkingCalendar {
  if (!value || typeof value !== "object") return DEFAULT_WORKING_CALENDAR;
  const v = value as Record<string, unknown>;
  const candidate = {
    days: Array.isArray(v.days) ? [...new Set(v.days.map(Number))].sort((a, b) => a - b) : [],
    start: String(v.start ?? ""),
    end: String(v.end ?? ""),
  };
  if (workingCalendarProblem(candidate)) return DEFAULT_WORKING_CALENDAR;
  return { ...candidate, timezone: "Asia/Kolkata" };
}

/** 0 = Sunday, for a YYYY-MM-DD date. */
function weekdayOf(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

/** A working day: one of the calendar's weekdays and not a holiday. */
export function isWorkingDate(date: string, cal: WorkingCalendar, holidays: ReadonlySet<string>): boolean {
  return cal.days.includes(weekdayOf(date)) && !holidays.has(date);
}

/** When office hours start and end on `date`, as ISO timestamps. */
export function officeHoursOn(date: string, cal: WorkingCalendar): { opens: string; closes: string } {
  const closes = cal.end === "24:00" ? businessDateTimeToIso(addDays(date, 1), "00:00") : businessDateTimeToIso(date, cal.end);
  return { opens: businessDateTimeToIso(date, cal.start), closes };
}

/** Whether `at` falls in office hours on a working day. */
export function isWorkingTime(at: Date, cal: WorkingCalendar, holidays: ReadonlySet<string>): boolean {
  const today = todayInBusinessTz(at);
  if (!isWorkingDate(today, cal, holidays)) return false;
  const { opens, closes } = officeHoursOn(today, cal);
  const t = at.getTime();
  return t >= Date.parse(opens) && t < Date.parse(closes);
}

/** How far the calendar helpers look for a working day (long holiday breaks included). */
const LOOKAHEAD_DAYS = 60;

/** The next time office hours open after `at` (or `at`'s own opening when it's before it on a working day). */
export function nextOpening(at: Date, cal: WorkingCalendar, holidays: ReadonlySet<string>): string | null {
  const today = todayInBusinessTz(at);
  for (let i = 0; i <= LOOKAHEAD_DAYS; i++) {
    const date = addDays(today, i);
    if (!isWorkingDate(date, cal, holidays)) continue;
    const { opens } = officeHoursOn(date, cal);
    if (Date.parse(opens) > at.getTime()) return opens;
  }
  return null;
}

/**
 * The end of the last working period that closed at or before `at`: Friday's
 * 18:30 seen from a Saturday, or from Monday morning. Messages raised after it
 * are the ones held for the next opening. Null if there was none in 60 days.
 */
export function lastClosing(at: Date, cal: WorkingCalendar, holidays: ReadonlySet<string>): string | null {
  const today = todayInBusinessTz(at);
  for (let i = 0; i <= LOOKAHEAD_DAYS; i++) {
    const date = addDays(today, -i);
    if (!isWorkingDate(date, cal, holidays)) continue;
    const { closes } = officeHoursOn(date, cal);
    if (Date.parse(closes) <= at.getTime()) return closes;
  }
  return null;
}

/** "Mon-Fri, 09:30-18:30 IST" for screens and messages. */
export function describeWorkingCalendar(cal: WorkingCalendar): string {
  const short = cal.days.map((d) => WEEKDAY_NAMES[d].slice(0, 3));
  const consecutive = cal.days.every((d, i) => i === 0 || d === cal.days[i - 1] + 1);
  const days = cal.days.length > 2 && consecutive ? `${short[0]}-${short[short.length - 1]}` : short.join(", ");
  return `${days}, ${cal.start}-${cal.end} IST`;
}
