import { getSession, isAdmin } from "@/lib/auth";
import { todayInBusinessTz } from "@/lib/dates";
import { isMonth } from "@/lib/monthly-renewals";
import { monthlyRenewalsXlsx } from "@/lib/reports/monthly-renewals";
import { recordExport } from "@/server/data/data-safety";
import { InvalidInputError } from "@/server/data/errors";
import { renewalsInMonth } from "@/server/data/monthly-renewals";
import { listTeam } from "@/server/data/users";

// "Excel checklist" on Renewals this month. Agents get their own leads
// (renewalsInMonth scopes them); admins the team, or one agent.
export async function GET(request: Request) {
  const headers = { "cache-control": "no-store" };
  const session = await getSession();
  if (!session) return new Response("Sign in again.", { status: 401, headers });
  const { ctx, actor } = session;
  const params = new URL(request.url).searchParams;
  const today = todayInBusinessTz();
  const month = params.get("month") || today.slice(0, 7);
  if (!isMonth(month)) return new Response("Pick a month as YYYY-MM.", { status: 400, headers });
  const businessParam = params.get("business");
  const business = businessParam === "Retail" || businessParam === "Corporate" ? businessParam : null;
  const agentParam = params.get("agent");
  const agent = isAdmin(actor) && (agentParam === "unassigned" || /^[0-9a-f-]{36}$/i.test(agentParam ?? "")) ? agentParam : null;
  try {
    const report = await renewalsInMonth(ctx, actor, month, { business, agent }, today);
    let scope = isAdmin(actor) ? "the whole team" : actor.full_name;
    if (agent) scope = agent === "unassigned" ? "unassigned leads" : ((await listTeam(ctx, actor)).find((m) => m.id === agent)?.full_name ?? "one agent");
    if (business) scope += ` (${business})`;
    await recordExport(ctx, actor, { report: "monthly_renewals", rows: report.rows.length, filters: Object.fromEntries(params) });
    return new Response(monthlyRenewalsXlsx(report, scope) as Uint8Array<ArrayBuffer>, {
      headers: {
        ...headers,
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="capitup-renewals-${month}.xlsx"`,
      },
    });
  } catch (error) {
    if (error instanceof InvalidInputError) return new Response(error.message, { status: 400, headers });
    throw error;
  }
}
