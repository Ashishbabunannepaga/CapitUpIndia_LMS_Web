import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { PageHeader } from "@/components/app-shell/page-header";
import { LeadForm } from "@/components/leads/lead-form";
import { isAdmin, requireSession } from "@/lib/auth";
import { getLead, getTeam } from "@/lib/leads";
import { listCompanyGroups } from "@/server/data/company-groups";
import { listPolicyCards } from "@/server/data/leads";

export const metadata: Metadata = { title: "Edit lead" };

// ?card=new opens the form with one new policy card for the company (the
// lead page's "Add policy card").
export default async function EditLeadPage({ params, searchParams }: PageProps<"/leads/[id]/edit">) {
  const { ctx, actor: profile } = await requireSession();
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) notFound();
  const lead = await getLead(id);
  if (!lead) notFound();
  const admin = isAdmin(profile);
  const [agents, groups, siblings] = await Promise.all([
    admin ? getTeam().then((team) => team.filter((member) => member.is_active)) : [],
    listCompanyGroups(ctx, profile),
    listPolicyCards(ctx, profile, id),
  ]);
  const query = await searchParams;

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title={`Edit ${lead.client_name}`} />
      <LeadForm
        mode="edit"
        lead={lead}
        agents={agents}
        currentUserId={profile.id}
        isAdmin={admin}
        groups={groups}
        siblings={siblings}
        startWithNewCard={query.card === "new"}
      />
    </div>
  );
}
