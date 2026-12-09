import { getSession } from "@/lib/auth";
import { closedWonXlsx } from "@/lib/reports/closed-won-report";
import { closedWonInMonth, currentMonth } from "@/server/data/closed-won-report";
import { recordExport } from "@/server/data/data-safety";
import { AccessDeniedError, InvalidInputError } from "@/server/data/errors";

// Closed Won by month as Excel. Route handlers are not covered by the admin
// layout, so this checks the session itself and closedWonInMonth() allows
// admins only.
export async function GET(request: Request) {
  const headers = { "cache-control": "no-store" };
  const session = await getSession();
  if (!session) return new Response("Sign in again.", { status: 401, headers });
  const month = new URL(request.url).searchParams.get("month") || currentMonth();
  try {
    const report = await closedWonInMonth(session.ctx, session.actor, month);
    const body = closedWonXlsx(report);
    await recordExport(session.ctx, session.actor, { report: "closed_won_report", rows: report.rows.length, filters: { month } });
    return new Response(body as Uint8Array<ArrayBuffer>, {
      headers: {
        ...headers,
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="capitup-closed-won-${report.month}.xlsx"`,
      },
    });
  } catch (error) {
    if (error instanceof AccessDeniedError) return new Response(error.message, { status: 403, headers });
    if (error instanceof InvalidInputError) return new Response(error.message, { status: 400, headers });
    throw error;
  }
}
