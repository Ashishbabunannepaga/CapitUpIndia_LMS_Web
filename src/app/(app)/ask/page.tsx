import type { Metadata } from "next";
import Link from "next/link";

import { PageHeader } from "@/components/app-shell/page-header";
import { RequestForm } from "@/components/requests/request-form";
import { MyRequests } from "@/components/requests/request-queue";
import { isAdmin, requireSession } from "@/lib/auth";
import { deskRole, getDesk, myRequests } from "@/server/data/requests";

export const metadata: Metadata = { title: "Ask for help" };

// The page the requests desk QR code opens (/ask?from=qr). Signing in sends
// people back here (src/proxy.ts keeps the address in ?next=).
export default async function AskPage({ searchParams }: PageProps<"/ask">) {
  const { ctx, actor } = await requireSession();
  const query = await searchParams;
  const source = query.from === "qr" ? "qr" : "app";
  const [desk, mine] = await Promise.all([getDesk(ctx), myRequests(ctx, actor)]);

  if (!desk) {
    return (
      <div className="mx-auto max-w-xl">
        <PageHeader title="Ask for help" description="The requests desk isn't set up yet." />
        <p className="text-sm text-muted-foreground">
          {isAdmin(actor) ? (
            <>
              Pick who works the requests on the <Link className="underline" href="/requests">Requests desk</Link>.
            </>
          ) : (
            "Ask an admin to set it up."
          )}
        </p>
      </div>
    );
  }

  const role = deskRole(desk, actor);
  return (
    <div className="mx-auto max-w-xl space-y-8">
      <PageHeader
        title={role === "owner" ? "Add to your queue" : `Ask ${desk.owner.full_name}`}
        description={
          role === "owner"
            ? "Something for your own queue. It's ranked with everyone else's."
            : "Say what you need. You'll get a bell as it moves, and you can see your place in the queue below."
        }
        actions={
          role !== "member" ? (
            <Link className="text-sm underline" href="/requests">
              Open the desk
            </Link>
          ) : null
        }
      />
      <RequestForm
        ownerName={role === "owner" ? "your queue" : desk.owner.full_name}
        approverName={desk.approver && desk.approver.id !== actor.id ? desk.approver.full_name : null}
        source={source}
        selfRequest={role === "owner"}
      />
      {mine.length ? (
        <section className="space-y-3">
          <h2 className="text-lg font-medium">Your requests</h2>
          <MyRequests items={mine} />
        </section>
      ) : null}
    </div>
  );
}
