import type { Metadata } from "next";
import Link from "next/link";
import { getCloudflareContext } from "@opennextjs/cloudflare";

import { PageHeader } from "@/components/app-shell/page-header";
import { DeskQr, DeskSetup, IdeaBox } from "@/components/requests/desk-tools";
import { DecisionBadge, RequestQueue } from "@/components/requests/request-queue";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { isAdmin, requireSession } from "@/lib/auth";
import { formatDateTime } from "@/lib/dates";
import { ASK_PATH } from "@/lib/requests";
import { deskCandidates, deskRole, deskView, getDesk } from "@/server/data/requests";

export const metadata: Metadata = { title: "Requests desk" };

// The desk: the ranked queue for its owner (the tech lead) and its approver
// (the boss), the QR code for the team, the approver's idea box, and the
// admin setup. Everyone else is sent to the request form.
export default async function RequestsPage() {
  const { ctx, actor } = await requireSession();
  const desk = await getDesk(ctx);
  const admin = isAdmin(actor);
  const role = deskRole(desk, actor);
  const people = admin ? await deskCandidates(ctx, actor) : [];
  const setup = admin ? (
    <Card>
      <CardHeader>
        <CardTitle>Who runs the desk</CardTitle>
        <CardDescription>Admins only. The approver&rsquo;s order beats the score; without one, requests are approved as they come in.</CardDescription>
      </CardHeader>
      <CardContent>
        <DeskSetup people={people} ownerId={desk?.owner.id ?? null} approverId={desk?.approver?.id ?? null} />
      </CardContent>
    </Card>
  ) : null;

  if (!desk || role === "member") {
    return (
      <div className="mx-auto max-w-3xl space-y-6">
        <PageHeader
          title="Requests desk"
          description={desk ? `Only ${desk.owner.full_name}${desk.approver ? ` and ${desk.approver.full_name}` : ""} see the queue.` : "Not set up yet."}
          actions={
            desk ? (
              <Button asChild>
                <Link href={ASK_PATH}>Send a request</Link>
              </Button>
            ) : null
          }
        />
        {setup}
      </div>
    );
  }

  const view = await deskView(ctx, actor);
  const { env } = await getCloudflareContext({ async: true });
  const base = (env.BETTER_AUTH_URL ?? "").replace(/\/$/, "");
  const qrUrl = `${base}${ASK_PATH}?from=qr`;
  const owner = view.role === "owner";

  return (
    <div className="space-y-6">
      <PageHeader
        title="Requests desk"
        description={
          view.decides
            ? `Approve, hold or decline what the team asks ${desk.owner.full_name} for, and set the order. Your order beats the score.`
            : `What the team asks you for, in the order to do it.${desk.approver ? ` ${desk.approver.full_name} approves and sets the order.` : ""}`
        }
        actions={
          <Button asChild variant="outline">
            <Link href={ASK_PATH}>{owner ? "Add your own" : "Send a request"}</Link>
          </Button>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
        <section className="min-w-0 space-y-4 print:hidden">
          <p className="text-sm text-muted-foreground">
            {view.queue.length} open · {view.counts.waiting} waiting for approval · {view.counts.approved} approved · {view.counts.on_hold} on hold
          </p>
          <RequestQueue items={view.queue} decides={view.decides} owner={owner} />

          {view.closed.length ? (
            <details className="rounded-xl border bg-card p-4">
              <summary className="cursor-pointer text-sm font-medium">Done or declined in the last 30 days ({view.closed.length})</summary>
              <ul className="mt-3 divide-y text-sm">
                {view.closed.map((c) => (
                  <li key={c.task_id} className="flex flex-wrap items-center gap-2 py-2">
                    <DecisionBadge decision={c.decision} />
                    <span className="min-w-0 flex-1 break-words">{c.title}</span>
                    <span className="text-xs text-muted-foreground">
                      {c.requester_name} · {formatDateTime(c.completed_at ?? c.decided_at ?? c.created_at)}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </section>

        <aside className="space-y-6">
          {view.decides && view.role === "approver" ? (
            <Card className="print:hidden">
              <CardHeader>
                <CardTitle>Send an idea</CardTitle>
                <CardDescription>Speak it, check the words, send. It goes straight into the queue, approved.</CardDescription>
              </CardHeader>
              <CardContent>
                <IdeaBox ownerName={desk.owner.full_name} />
              </CardContent>
            </Card>
          ) : null}
          <Card>
            <CardHeader className="print:hidden">
              <CardTitle>QR code for the team</CardTitle>
              <CardDescription>Stick it near the desks or share it on WhatsApp. It opens the request form after sign-in.</CardDescription>
            </CardHeader>
            <CardContent>
              <DeskQr url={qrUrl} ownerName={desk.owner.full_name} />
            </CardContent>
          </Card>
          <div className="print:hidden">{setup}</div>
        </aside>
      </div>
    </div>
  );
}
