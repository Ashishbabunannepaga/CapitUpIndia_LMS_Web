import { getSession } from "@/lib/auth";
import { todayInBusinessTz } from "@/lib/dates";
import { dailyRegisterXlsx } from "@/lib/reports/daily-register";
import { registerRows } from "@/server/data/daily-updates";
import { recordExport } from "@/server/data/data-safety";
import { AccessDeniedError, InvalidInputError } from "@/server/data/errors";

// The daily updates as the old Excel Daily Register. Route handlers are not
// covered by the admin layout, so this checks the session itself, and
// registerRows() allows reviewers only.
export async function GET(request: Request) {
  const headers = { "cache-control": "no-store" };
  const session = await getSession();
  if (!session) return new Response("Sign in again.", { status: 401, headers });
  const params = new URL(request.url).searchParams;
  const today = todayInBusinessTz();
  const to = params.get("to") || today;
  const from = params.get("from") || `${to.slice(0, 7)}-01`;
  try {
    const rows = await registerRows(session.ctx, session.actor, from, to);
    const body = dailyRegisterXlsx(rows);
    await recordExport(session.ctx, session.actor, { report: "daily_register", rows: rows.length, filters: { from, to } });
    return new Response(body as Uint8Array<ArrayBuffer>, {
      headers: {
        ...headers,
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="capitup-daily-register-${from}-to-${to}.xlsx"`,
      },
    });
  } catch (error) {
    if (error instanceof AccessDeniedError) return new Response(error.message, { status: 403, headers });
    if (error instanceof InvalidInputError) return new Response(error.message, { status: 400, headers });
    throw error;
  }
}
