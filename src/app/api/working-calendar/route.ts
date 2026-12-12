import { getCloudflareContext } from "@opennextjs/cloudflare";
import { NextResponse } from "next/server";

import { databaseFor } from "@/server/data/context";
import { publicWorkingCalendar } from "@/server/data/working-calendar";

// Public and read-only: the office's working days, hours (India time) and
// holidays, so other CapitUp apps follow the same calendar as the LMS.
// Nothing private: no people, leads or settings beyond the calendar.
export const dynamic = "force-dynamic";

export async function GET() {
  const { env } = await getCloudflareContext({ async: true });
  const calendar = await publicWorkingCalendar({ db: databaseFor(env.DB) });
  return NextResponse.json(calendar, { headers: { "cache-control": "public, max-age=300" } });
}
