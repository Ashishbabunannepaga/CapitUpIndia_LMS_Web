import { getSession, isAdmin } from "@/lib/auth";
import { todayInBusinessTz } from "@/lib/dates";
import { statusReportXlsx } from "@/lib/reports/status-report";
import { parseStatusReportFilters } from "@/lib/reports/status-report-filters";
import { recordExport } from "@/server/data/data-safety";
import { statusReport } from "@/server/data/status-report";
import { listTeam } from "@/server/data/users";

// "Download report" on Calendar and Leads: renewals by status as Excel, for
// the chosen window (next or last 30/60/90 days, or all), status group,
// corporate/retail and (admins) agent. Agents get their own leads only.
export async function GET(request: Request) {
  const headers = { "cache-control": "no-store" };
  const session = await getSession();
  if (!session) return new Response("Sign in again.", { status: 401, headers });
  const { ctx, actor } = session;
  const params = new URL(request.url).searchParams;
  const filters = parseStatusReportFilters(params);
  const { rows, truncated } = await statusReport(ctx, actor, filters);
  let agentLabel = isAdmin(actor) ? "All agents" : actor.full_name;
  if (isAdmin(actor) && filters.agent) {
    agentLabel = filters.agent === "unassigned" ? "Unassigned" : ((await listTeam(ctx, actor)).find((m) => m.id === filters.agent)?.full_name ?? "One agent");
  }
  await recordExport(ctx, actor, { report: "status_report", rows: rows.length, filters: Object.fromEntries(params) });
  const name = [filters.business?.toLowerCase(), filters.status, filters.window].filter(Boolean).join("-");
  return new Response(statusReportXlsx(rows, filters, { generatedAt: new Date().toISOString(), agentLabel, truncated }) as Uint8Array<ArrayBuffer>, {
    headers: {
      ...headers,
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": `attachment; filename="capitup-renewals-${name ? `${name}-` : ""}${todayInBusinessTz()}.xlsx"`,
    },
  });
}
