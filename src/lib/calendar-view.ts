import { CALENDAR_CATEGORIES, type CalendarCategory } from "@/lib/domain";

// Which month the Calendar shows and which chip is on live in the URL
// (?month=2027-01&show=unassigned), so any month can be opened, a link or a
// browser Back keeps them, and they are remembered with the other filters.

/** "unassigned" is the admins' chip: renewals of leads nobody owns yet. */
export type CalendarFilter = "all" | CalendarCategory | "unassigned";

export type CalendarView = { month: string; show: CalendarFilter };

type RawParams = Record<string, string | string[] | undefined>;

function one(params: RawParams, key: string): string {
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

/** Months further than this from today are not offered (a typo in the URL, not a plan). */
const MAX_YEARS_AWAY = 5;

export function parseCalendarView(params: RawParams, today: string, options: { admin: boolean }): CalendarView {
  const month = one(params, "month");
  const show = one(params, "show");
  const thisYear = Number(today.slice(0, 4));
  const valid =
    /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && Math.abs(Number(month.slice(0, 4)) - thisYear) <= MAX_YEARS_AWAY;
  const shows: readonly string[] = options.admin ? [...CALENDAR_CATEGORIES, "unassigned"] : CALENDAR_CATEGORIES;
  return {
    month: valid ? month : today.slice(0, 7),
    show: shows.includes(show) ? (show as CalendarFilter) : "all",
  };
}

/** The /calendar URL for a view; today's month and "all" are left out. */
export function calendarHref(view: CalendarView, today: string): string {
  const params = new URLSearchParams();
  if (view.month !== today.slice(0, 7)) params.set("month", view.month);
  if (view.show !== "all") params.set("show", view.show);
  const query = params.toString();
  return query ? `/calendar?${query}` : "/calendar";
}

export function shiftMonth(month: string, by: number): string {
  const d = new Date(`${month}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + by);
  return d.toISOString().slice(0, 7);
}

/** The 6-week grid (Monday first) covering a month: 42 dates, YYYY-MM-DD. */
export function gridDays(month: string): string[] {
  const first = new Date(`${month}-01T00:00:00Z`);
  const offset = (first.getUTCDay() + 6) % 7;
  const start = new Date(first);
  start.setUTCDate(start.getUTCDate() - offset);
  return Array.from({ length: 42 }, (_, i) => {
    const d = new Date(start);
    d.setUTCDate(d.getUTCDate() + i);
    return d.toISOString().slice(0, 10);
  });
}
