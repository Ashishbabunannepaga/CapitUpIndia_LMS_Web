import type { Metadata } from "next";
import Link from "next/link";

import { PageHeader } from "@/components/app-shell/page-header";
import { DailyDesk } from "@/components/daily/daily-desk";
import { Button } from "@/components/ui/button";
import { requireSession } from "@/lib/auth";
import { DAILY_ADMIN_PATH } from "@/lib/daily-updates";
import { canReviewDaily, myDesk } from "@/server/data/daily-updates";

export const metadata: Metadata = { title: "Daily update" };

// The Daily update desk: each person's own update of the day, replacing the
// Excel Daily Register. Private to the person and the reviewers.
export default async function DailyPage() {
  const { ctx, actor } = await requireSession();
  const [desk, reviewer] = await Promise.all([myDesk(ctx, actor), canReviewDaily(ctx, actor)]);
  const firstName = actor.full_name.split(" ")[0] || actor.full_name;
  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="Daily update"
        description={
          desk.expected
            ? "Your day in a minute: keep the lines the LMS filled in, add the rest, and send before midnight."
            : "Admins don't have to send one, but you can keep your own log here."
        }
        actions={
          reviewer ? (
            <Button asChild variant="outline">
              <Link href={DAILY_ADMIN_PATH}>Team updates</Link>
            </Button>
          ) : null
        }
      />
      <DailyDesk desk={desk} firstName={firstName} />
    </div>
  );
}
