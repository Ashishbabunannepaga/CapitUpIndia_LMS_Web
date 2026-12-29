import "server-only";

import { and, asc, eq, gte, lte } from "drizzle-orm";

import { addDays, todayInBusinessTz } from "@/lib/dates";
import {
  parseWorkingCalendar,
  WORKING_CALENDAR_KEY,
  workingCalendarProblem,
  type WorkingCalendar,
} from "@/lib/working-calendar";

import { appSettings, businessHolidays } from "../db/schema";
import { assertTech, type Actor } from "./actor";
import { auditInsert } from "./audit";
import type { DataContext } from "./context";
import { InvalidInputError } from "./errors";

// The shared working calendar (src/lib/working-calendar.ts): days and office
// hours in app_settings, holidays in business_holidays (Admin > Task rules).

const DESCRIPTION =
  "Working days (0 = Sunday) and office hours (India time) for the whole office. WhatsApp messages to the team wait for these; holidays are in business_holidays.";

/** The stored days and hours (the default when nothing is saved yet). */
export async function readWorkingCalendar(ctx: Pick<DataContext, "db">): Promise<WorkingCalendar> {
  const row = await ctx.db.query.appSettings.findFirst({ where: eq(appSettings.key, WORKING_CALENDAR_KEY) });
  return parseWorkingCalendar(row?.value);
}

/** The calendar plus the holidays from 61 days back to 61 days ahead of `at`: enough for every helper. */
export async function loadWorkingCalendar(ctx: Pick<DataContext, "db">, at: Date = new Date()): Promise<{ calendar: WorkingCalendar; holidays: Set<string> }> {
  const today = todayInBusinessTz(at);
  const [calendar, rows] = await Promise.all([
    readWorkingCalendar(ctx),
    ctx.db
      .select({ date: businessHolidays.date })
      .from(businessHolidays)
      .where(and(gte(businessHolidays.date, addDays(today, -61)), lte(businessHolidays.date, addDays(today, 61)))),
  ]);
  return { calendar, holidays: new Set(rows.map((r) => r.date)) };
}

/** What other apps read: days, hours and holidays from today on. Nothing private. */
export async function publicWorkingCalendar(ctx: Pick<DataContext, "db">, at: Date = new Date()) {
  const today = todayInBusinessTz(at);
  const [calendar, holidays] = await Promise.all([
    readWorkingCalendar(ctx),
    ctx.db
      .select({ date: businessHolidays.date, name: businessHolidays.name })
      .from(businessHolidays)
      .where(gte(businessHolidays.date, addDays(today, -7)))
      .orderBy(asc(businessHolidays.date))
      .limit(200),
  ]);
  return { ...calendar, holidays };
}

/** The tech team sets the working days and office hours (Admin > Task rules). */
export async function saveWorkingCalendar(ctx: DataContext, actor: Actor, input: { days: number[]; start: string; end: string }): Promise<void> {
  assertTech(actor);
  const days = [...new Set(input.days.map(Number))].sort((a, b) => a - b);
  const value = { days, start: input.start.trim(), end: input.end.trim() };
  const problem = workingCalendarProblem(value);
  if (problem) throw new InvalidInputError(problem);
  const next: WorkingCalendar = { ...value, timezone: "Asia/Kolkata" };
  const before = await readWorkingCalendar(ctx);
  const stamp = new Date().toISOString();
  await ctx.db.batch([
    ctx.db
      .insert(appSettings)
      .values({ key: WORKING_CALENDAR_KEY, value: next, description: DESCRIPTION, updated_at: stamp, updated_by: actor.id })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: next, updated_at: stamp, updated_by: actor.id } }),
    auditInsert(ctx, actor, "app_settings", WORKING_CALENDAR_KEY, "UPDATE", { value: before }, { value: next }),
  ]);
}
