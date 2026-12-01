import type { Metadata } from "next";
import Link from "next/link";
import { LeadLink } from "@/components/leads/lead-link";
import { notFound } from "next/navigation";
import { AlertTriangle, ArrowLeft, CalendarClock, CheckCircle2, Layers, Mail, MessageCircle, Pencil, Phone, Plus } from "lucide-react";

import { DuplicateBadge, RenewalDate } from "@/components/leads/lead-badges";
import {
  AddContactForm,
  AddNoteForm,
  AssignAgentSelect,
  DeleteLeadButton,
  MarkNotesReadOnView,
  ResolveDuplicateButton,
} from "@/components/leads/lead-detail-actions";
import { ContactLink } from "@/components/leads/contact-link";
import { CopySummaryButton, LeadTagsEditor, WhatsAppIconLink } from "@/components/leads/lead-extras";
import { LeadHistory } from "@/components/leads/lead-history";
import { RollRenewalButton } from "@/components/leads/lead-closing";
import { LeadNotesField, NoteEntry } from "@/components/leads/note-entry";
import { PolicyCloseButton } from "@/components/leads/policy-close";
import { PolicyHistory, type PolicyHistoryRow } from "@/components/leads/policy-history";
import { FollowUpWriter } from "@/components/leads/follow-up-writer";
import { AgentName } from "@/components/leads/lead-views";
import { StatusSelect } from "@/components/leads/status-select";
import { VisitingCardPanel } from "@/components/leads/visiting-card-panel";
import { TaskList, type TaskItem } from "@/components/my-day/my-day-widgets";
import { TaskForm } from "@/components/tasks/task-form";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { isAdmin, requireSession } from "@/lib/auth";
import { mailtoHref, telHref, whatsappHref } from "@/lib/contact-links";
import { businessDateOf, formatDate, formatDateTime, nowMs, todayInBusinessTz } from "@/lib/dates";
import { leadCode } from "@/lib/codes";
import { AWAITING_POLICY_STATUS, CONTACT_CHANNEL_LABELS, formatInr, formatNoteLine, isActiveClientStatus, isOneTimeProduct, LOST_STATUS } from "@/lib/domain";
import { closesCycle, nextRenewalDate } from "@/lib/renewal-rollover";
import { findSimilarLeads, getLeadPage } from "@/lib/leads";
import { cn } from "@/lib/utils";
import { leadHistory } from "@/server/data/history";
import { getCompanyGroup, listCompanyGroups } from "@/server/data/company-groups";
import { listPolicyCards } from "@/server/data/leads";
import { CompanyGroupEditor, LinkPolicyCardButton } from "@/components/leads/company-panels";
import { STATUS_STYLES } from "@/lib/domain";

export const metadata: Metadata = { title: "Lead" };

const SAVED_MESSAGES: Record<string, string> = {
  created: "Lead saved.",
  created_meeting: "Lead saved, and the meeting is on your calendar.",
  created_no_meeting: "Lead saved, but the meeting could not be added. Add it under Meetings and tasks below.",
  updated: "Changes saved.",
  merged: "Your contacts were added to this lead instead of creating a duplicate.",
  updated_cards: "Changes saved, and the new policy cards were added to this company.",
  updated_cards_failed: "Changes saved, but a new policy card could not be added. Add it again from Policies for this company.",
  created_cards_failed: "Lead saved, but a policy card could not be added. Add it again from Policies for this company.",
};

function Panel({
  title,
  actions,
  children,
  className,
}: {
  title: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("rounded-2xl border bg-card shadow-card", className)}>
      <header className="flex items-center justify-between gap-2 border-b px-5 py-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        {actions}
      </header>
      <div className="p-5">{children}</div>
    </section>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

function PocCard({
  leadId,
  label,
  name,
  designation,
  phone,
  email,
}: {
  leadId: number;
  label: string;
  name: string;
  designation: string;
  phone: string;
  email: string;
}) {
  const empty = !name && !phone && !email;
  const tel = telHref(phone);
  const wa = whatsappHref(phone);
  const mail = mailtoHref(email);
  return (
    <div className="rounded-lg border p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      {empty ? (
        <p className="mt-2 text-sm text-muted-foreground">Empty</p>
      ) : (
        <>
          <p className="mt-1.5 font-medium">
            {name || "Contact"}
            {designation ? <span className="font-normal text-muted-foreground"> · {designation}</span> : null}
          </p>
          {phone ? (
            <p className="flex items-center gap-1 text-sm text-muted-foreground">
              {phone}
              <WhatsAppIconLink leadId={leadId} phone={phone} />
            </p>
          ) : null}
          {email ? <p className="truncate text-sm text-muted-foreground">{email}</p> : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {tel ? (
              <Button asChild size="sm" variant="outline">
                <ContactLink leadId={leadId} channel="call" href={tel}>
                  <Phone />
                  Call
                </ContactLink>
              </Button>
            ) : null}
            {wa ? (
              <Button asChild size="sm" variant="outline">
                <ContactLink leadId={leadId} channel="whatsapp" href={wa} target="_blank" rel="noreferrer">
                  <MessageCircle />
                  WhatsApp
                </ContactLink>
              </Button>
            ) : null}
            {mail ? (
              <Button asChild size="sm" variant="outline">
                <ContactLink leadId={leadId} channel="email" href={mail}>
                  <Mail />
                  Email
                </ContactLink>
              </Button>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}

/** The plain-text snapshot "Copy summary" puts on the clipboard. */
function leadSummary(
  lead: {
    client_name: string;
    policy_product: string;
    sub_product_name: string;
    status: string;
    type: string;
    renewal_date: string | null;
    agent_name: string | null;
  } & Record<"poc_name" | "poc_designation" | "poc_contact_number" | "poc_email_id", string>,
  lastNote: { agent_name: string; created_at: string; content: string } | undefined,
): string {
  const poc = [
    lead.poc_name || null,
    lead.poc_designation && lead.poc_designation !== "poc" ? `(${lead.poc_designation})` : null,
    lead.poc_contact_number || null,
    lead.poc_email_id || null,
  ]
    .filter(Boolean)
    .join(" ");
  return [
    lead.client_name,
    `Product: ${lead.policy_product}${lead.sub_product_name ? ` (${lead.sub_product_name})` : ""} · ${lead.type}`,
    `Status: ${lead.status}`,
    `POC: ${poc || "not added yet"}`,
    `Renewal: ${lead.renewal_date ? formatDate(lead.renewal_date) : "no date yet"}`,
    `Agent: ${lead.agent_name ?? "Unassigned"}`,
    lastNote ? `Last note: ${formatNoteLine(lastNote.agent_name, lastNote.created_at, lastNote.content)}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

export default async function LeadPage({ params, searchParams }: PageProps<"/leads/[id]">) {
  const { ctx, actor: profile } = await requireSession();
  const admin = isAdmin(profile);
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) notFound();

  const query = await searchParams;
  const showHistory = query.tab === "history";
  const showPolicies = query.tab === "policies";
  const [data, history] = await Promise.all([getLeadPage(id), showHistory ? leadHistory(ctx, profile, id) : null]);
  if (!data) notFound();
  const { lead, notes, events, contacts } = data;
  const team = admin ? data.team : [];
  const [similar, cards, groupChoices, group] = await Promise.all([
    findSimilarLeads(lead.client_name, id),
    listPolicyCards(ctx, profile, id),
    listCompanyGroups(ctx, profile),
    lead.company_group_id ? getCompanyGroup(ctx, profile, lead.company_group_id) : null,
  ]);
  const cardIds = new Set(cards.map((c) => c.id));
  // Sister companies of the group, one entry per company (its cards together).
  const sisters = new Map<number, NonNullable<typeof group>["members"]>();
  for (const member of group?.members ?? []) {
    if (cardIds.has(member.lead_id)) continue;
    sisters.set(member.company_key, [...(sisters.get(member.company_key) ?? []), member]);
  }
  // Served by ./card/route.ts, which checks access again. The card's file name
  // in the URL makes a replaced card a new URL, so caching stays safe.
  const cardVersion = lead.visiting_card_path?.split("/").pop()?.split(".")[0];
  const cardUrl = cardVersion ? `/leads/${id}/card?v=${cardVersion}` : null;
  const unreadIds = new Set(data.unreadNoteIds);
  const saved = query.saved;
  const savedMessage = typeof saved === "string" ? SAVED_MESSAGES[saved] : undefined;

  // Other records for the same company. A newer record is flagged as a
  // duplicate; the original owner still sees who else holds the company.
  // The company's own policy cards are listed under Policies, not as other records.
  const sameCompany = similar.filter((match) => match.is_exact && !cardIds.has(match.lead_id));
  const canLink = (match: { assigned_agent_id: string | null }) => admin || match.assigned_agent_id === profile.id;
  // An agent whose duplicate only matches their own records has no one to clash
  // with, so they get the gentler same-company note instead of the warning.
  const ownDuplicate =
    !admin && lead.is_duplicate && sameCompany.length > 0 && sameCompany.every((m) => m.assigned_agent_id === profile.id);
  const now = nowMs();
  const visibleEvents = events.filter((e) => !e.is_background_reminder);
  const renewalEvents = visibleEvents.filter((e) => e.is_system_generated);
  const today = todayInBusinessTz();
  const names = new Map(team.map((m) => [m.id, m.full_name]));
  const plannedItems: TaskItem[] = visibleEvents
    .filter((e) => !e.is_system_generated)
    .map((e) => ({
      id: e.id,
      title: e.title,
      leadId: e.lead_id,
      leadName: lead.client_name,
      timestamp: e.event_timestamp,
      whenLabel: formatDate(businessDateOf(e.event_timestamp)),
      kind: e.kind,
      notes: e.notes,
      assigneeId: e.assigned_agent_id,
      assigneeName: admin && e.assigned_agent_id ? (names.get(e.assigned_agent_id) ?? null) : null,
      isCompleted: e.is_completed,
      isSystem: false,
      overdue: !e.is_completed && Date.parse(e.event_timestamp) < now,
    }));
  // A closed lead whose renewal is near or past can be moved on to next year.
  const rollTo = closesCycle(lead.status) ? nextRenewalDate(lead.renewal_date, today) : null;
  const isClient = isActiveClientStatus(lead.status);
  const oneTime = isOneTimeProduct(lead.policy_product);
  const pendingUpload = data.transactions.find((t) => t.verification === "pending") ?? null;
  const policyYears = data.transactions.filter((t) => t.verification !== "pending") as PolicyHistoryRow[];
  const autoOpenClose = query.close === "policy" && !pendingUpload && lead.status !== "Closed Won";
  const pendingReminders = events.filter(
    (e) => e.is_background_reminder && !e.reminder_sent_at && Date.parse(e.event_timestamp) > now,
  );

  return (
    <>
      <MarkNotesReadOnView leadId={id} unread={unreadIds.size} />
      <div className="mb-4">
        <Link href="/leads" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-4" />
          Leads
        </Link>
      </div>

      <div className="mb-6 flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="space-y-2">
          <p className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
            <span title="Lead code">{leadCode(lead.id)}</span>
            {lead.client_code ? (
              <span title="Client code (this policy year)" className="rounded border border-green-300 bg-green-50 px-1.5 py-0.5 font-semibold text-green-800">
                {lead.client_code}
              </span>
            ) : null}
          </p>
          <h1 className="text-[28px] leading-tight font-medium tracking-tight">{lead.client_name}</h1>
          <div className="flex flex-wrap items-center gap-2">
            <StatusSelect
              leadId={lead.id}
              status={lead.status}
              renewalDate={lead.renewal_date}
              lead={lead}
              clientName={lead.client_name}
              isAdmin={admin}
            />
            <Badge variant="secondary">{lead.type}</Badge>
            <Badge variant="secondary">{lead.business_type}</Badge>
            <Badge variant="secondary">{lead.policy_product}</Badge>
            {oneTime ? (
              <Badge variant="outline" className="border-sky-200 bg-sky-50 text-sky-800">
                One-time · No renewal
              </Badge>
            ) : null}
            {lead.is_duplicate ? <DuplicateBadge label={lead.duplicate_label} /> : null}
          </div>
          <LeadTagsEditor leadId={lead.id} tags={data.tags} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pendingUpload ? (
            <PolicyCloseButton
              leadId={lead.id}
              clientName={lead.client_name}
              isAdmin={admin}
              resumeCycleId={pendingUpload.id}
              label="Finish policy check"
              variant="default"
            />
          ) : lead.status === "Closed Lost" ? null : (
            <PolicyCloseButton
              leadId={lead.id}
              clientName={lead.client_name}
              isAdmin={admin}
              renewing={isClient}
              label={isClient ? "Upload renewed policy" : lead.status === AWAITING_POLICY_STATUS ? "Upload policy" : "Close with policy"}
              variant={lead.status === AWAITING_POLICY_STATUS ? "default" : "outline"}
              autoOpen={autoOpenClose}
            />
          )}
          <CopySummaryButton summary={leadSummary(lead, notes[0])} />
          <Button asChild variant="outline">
            <Link href={`/leads/${lead.id}/edit`}>
              <Pencil />
              Edit
            </Link>
          </Button>
          {admin ? <DeleteLeadButton leadId={lead.id} clientName={lead.client_name} redirectTo="/leads" /> : null}
        </div>
      </div>

      {savedMessage ? (
        <p
          role="status"
          className="mb-4 flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800"
        >
          <CheckCircle2 className="size-4" />
          {savedMessage}
        </p>
      ) : null}

      {lead.is_duplicate && !ownDuplicate ? (
        <div
          role="alert"
          className="mb-6 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <div className="space-y-1">
                <p className="font-semibold">Duplicate lead warning</p>
                <p>{lead.duplicate_label || "Another record exists for this company."}</p>
                {similar.length > 0 ? (
                  <ul className="mt-2 space-y-0.5">
                    {similar.map((match) => (
                      <li key={match.lead_id}>
                        {admin || match.assigned_agent_id === profile.id ? (
                          <LeadLink href={`/leads/${match.lead_id}`} className="font-medium underline">
                            {match.client_name}
                          </LeadLink>
                        ) : (
                          <span className="font-medium">{match.client_name}</span>
                        )}{" "}
                        <span className="text-red-800/80 dark:text-red-100/80">· {match.assigned_agent_name}</span>
                        {match.is_exact && !cardIds.has(match.lead_id) && canLink(match) ? (
                          <span className="ml-2 inline-block align-middle">
                            <LinkPolicyCardButton leadId={lead.id} otherId={match.lead_id} />
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {!admin ? (
                  <p className="text-red-800/80 dark:text-red-100/80">
                    Talk to your admin before contacting this company. Only an admin can clear this warning.
                  </p>
                ) : null}
              </div>
            </div>
            {admin ? <ResolveDuplicateButton leadId={lead.id} /> : null}
          </div>
        </div>
      ) : sameCompany.length > 0 ? (
        <div
          role="note"
          className="mb-6 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div>
            <p className="font-semibold">This company has another record</p>
            <ul className="mt-1 space-y-0.5">
              {sameCompany.map((match) => (
                <li key={match.lead_id}>
                  {admin || match.assigned_agent_id === profile.id ? (
                    <LeadLink href={`/leads/${match.lead_id}`} className="font-medium underline">
                      {match.client_name}
                    </LeadLink>
                  ) : (
                    <span className="font-medium">{match.client_name}</span>
                  )}{" "}
                  · {match.assigned_agent_name}
                  {canLink(match) ? (
                    <span className="ml-2 inline-block align-middle">
                      <LinkPolicyCardButton leadId={lead.id} otherId={match.lead_id} />
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="mt-1 text-amber-800/80 dark:text-amber-100/80">
              {ownDuplicate
                ? "All of these records are yours. If they are other policies of the same company, link them as cards."
                : "Coordinate before reaching out so the client hears from one person."}
            </p>
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        {/* On phones the card sits first, so it is one tap away at a client visit. */}
        {cardUrl ? (
          <VisitingCardPanel leadId={lead.id} clientName={lead.client_name} cardUrl={cardUrl} className="xl:hidden" />
        ) : null}
        <div className="min-w-0 space-y-6 xl:col-span-2">
          <nav aria-label="Lead sections" className="flex gap-1 border-b">
            {[
              { label: "Details", href: `/leads/${lead.id}`, active: !showHistory && !showPolicies },
              { label: `Policy history (${policyYears.length})`, href: `/leads/${lead.id}?tab=policies`, active: showPolicies },
              { label: "History", href: `/leads/${lead.id}?tab=history`, active: showHistory },
            ].map((tab) => (
              <Link
                key={tab.label}
                href={tab.href}
                scroll={false}
                aria-current={tab.active ? "page" : undefined}
                className={cn(
                  "-mb-px border-b-2 px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground",
                  tab.active ? "border-primary text-foreground" : "border-transparent",
                )}
              >
                {tab.label}
              </Link>
            ))}
          </nav>
          {showHistory ? (
            <Panel title="History">
              <p className="mb-4 text-sm text-muted-foreground">
                Status changes, edits field by field, tags, notes, tasks, assignments and contact presses (including AI follow-up
                drafts), newest first.
              </p>
              <LeadHistory items={history ?? []} />
            </Panel>
          ) : showPolicies ? (
            <Panel title="Policy history">
              <p className="mb-4 text-sm text-muted-foreground">
                One entry per policy year: the client code of that year, its dates, premium, insurer and policy copy, and how the
                policy was checked. Past years stay here after the renewal date moves on, and their due dates stay on the calendar.
              </p>
              <PolicyHistory leadId={lead.id} rows={policyYears} isAdmin={admin} />
            </Panel>
          ) : (
            <>
              <Panel
                title={`Policies for this company (${cards.length})`}
                actions={
                  <Button asChild size="sm" variant="outline">
                    <Link href={`/leads/${lead.id}/edit?card=new`}>
                      <Plus />
                      Add policy card
                    </Link>
                  </Button>
                }
              >
                <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {cards.map((c) => {
                    const body = (
                      <>
                        <span className="flex items-center justify-between gap-2">
                          <span className="font-medium">{c.sub_product_name || c.policy_product}</span>
                          {c.visible ? (
                            <span className={cn("rounded-full border px-2 py-0.5 text-xs", STATUS_STYLES[c.status].badge)}>{c.status}</span>
                          ) : null}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {c.policy_product}
                          {c.visible ? ` · ${c.renewal_date ? `Renews ${formatDate(c.renewal_date)}` : "No renewal date"}` : ` · ${c.assigned_agent_name}`}
                          {c.visible && c.premium_inr != null ? ` · ${formatInr(c.premium_inr)}` : ""}
                        </span>
                      </>
                    );
                    return (
                      <li key={c.id}>
                        {c.id === lead.id ? (
                          <div className="flex flex-col gap-1 rounded-lg border-2 border-primary/60 bg-primary/5 p-3" aria-current="true">
                            {body}
                          </div>
                        ) : c.visible ? (
                          <LeadLink href={`/leads/${c.id}`} className="flex flex-col gap-1 rounded-lg border p-3 transition-colors hover:border-primary">
                            {body}
                          </LeadLink>
                        ) : (
                          <div className="flex flex-col gap-1 rounded-lg border border-dashed p-3">{body}</div>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {cards.length === 1 ? (
                  <p className="mt-3 text-xs text-muted-foreground">
                    Does this company have another policy with us (GPA next to GMC, say)? Add it as a card instead of a new lead.
                  </p>
                ) : null}
              </Panel>

              <Panel
                title={group ? `Group: ${group.name}` : "Group of companies"}
                actions={
                  group ? (
                    <Button asChild size="sm" variant="outline">
                      <Link href={`/leads/new?mode=manual&group=${group.id}`}>
                        <Plus />
                        Add a sister company
                      </Link>
                    </Button>
                  ) : null
                }
              >
                {group ? (
                  <div className="space-y-3 text-sm">
                    <p className="text-muted-foreground">
                      {group.main_lead_id && cardIds.has(group.main_lead_id)
                        ? "This is the main (parent) company of the group."
                        : group.main_lead_id
                          ? `Main company: ${group.members.find((m) => m.lead_id === group.main_lead_id)?.client_name ?? "not in the CRM"}.`
                          : "No main company chosen yet."}
                    </p>
                    {sisters.size > 0 ? (
                      <ul className="divide-y rounded-lg border">
                        {[...sisters.values()].map((members) => {
                          const first = members[0];
                          return (
                            <li key={first.company_key} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                              <span className="flex items-center gap-2">
                                <Layers className="size-4 text-muted-foreground" />
                                {first.visible ? (
                                  <LeadLink href={`/leads/${first.lead_id}`} className="font-medium hover:text-primary hover:underline">
                                    {first.client_name}
                                  </LeadLink>
                                ) : (
                                  <span className="font-medium">{first.client_name}</span>
                                )}
                                {group.main_lead_id && members.some((m) => m.lead_id === group.main_lead_id) ? (
                                  <Badge variant="secondary">Main</Badge>
                                ) : null}
                              </span>
                              <span className="text-xs text-muted-foreground">
                                {members.map((m) => m.sub_product_name || m.policy_product).join(", ")} · {first.assigned_agent_name}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <p className="text-muted-foreground">No sister companies in this group yet.</p>
                    )}
                    <CompanyGroupEditor
                      leadId={lead.id}
                      groups={groupChoices}
                      currentGroupId={lead.company_group_id}
                      isMain={Boolean(group.main_lead_id && cardIds.has(group.main_lead_id))}
                    />
                  </div>
                ) : (
                  <div className="space-y-3 text-sm">
                    <p className="text-muted-foreground">
                      Part of a family of companies? Group sister companies under their parent so the team sees the whole account.
                    </p>
                    <CompanyGroupEditor leadId={lead.id} groups={groupChoices} currentGroupId={null} isMain={false} />
                  </div>
                )}
              </Panel>

              <Panel title="Policy">
                <dl className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
                  <Fact label={lead.status === "Auto Renewed" ? "Auto-renews on" : "Renewal date"}>
                    <span className="flex flex-col items-start gap-2">
                      {oneTime ? (
                        <span className="text-muted-foreground">No renewal (one-time policy)</span>
                      ) : (
                        <RenewalDate date={lead.renewal_date} status={lead.status} />
                      )}
                      {rollTo && lead.renewal_date ? (
                        <RollRenewalButton
                          leadId={lead.id}
                          status={lead.status}
                          currentDate={lead.renewal_date}
                          suggestedDate={rollTo}
                        />
                      ) : null}
                    </span>
                  </Fact>
                  {lead.client_code ? (
                    <Fact label="Client code">
                      <span className="font-mono">{lead.client_code}</span>
                    </Fact>
                  ) : null}
                  {lead.status === AWAITING_POLICY_STATUS && lead.status_changed_at ? (
                    <Fact label="Awaiting policy since">{formatDateTime(lead.status_changed_at)}</Fact>
                  ) : null}
                  <Fact label="Product">
                    {lead.policy_product}
                    {lead.sub_product_name ? <span className="text-muted-foreground"> · {lead.sub_product_name}</span> : null}
                  </Fact>
                  {lead.insurer_name ? <Fact label="Insurer">{lead.insurer_name}</Fact> : null}
                  {lead.policy_number ? <Fact label="Policy number">{lead.policy_number}</Fact> : null}
                  {lead.premium_inr != null ? <Fact label="Premium">{formatInr(lead.premium_inr)}</Fact> : null}
                  {lead.lead_source ? <Fact label="Lead source">{lead.lead_source}</Fact> : null}
                  {lead.status === LOST_STATUS && lead.lost_reason ? (
                    <Fact label="Lost reason">
                      {lead.lost_reason}
                      {lead.lost_reason_detail ? (
                        <span className="text-muted-foreground"> · {lead.lost_reason_detail}</span>
                      ) : null}
                    </Fact>
                  ) : null}
                  <Fact label="Assigned agent">
                    {admin ? (
                      <AssignAgentSelect
                        leadId={lead.id}
                        agentId={lead.assigned_agent_id}
                        agents={team.filter((m) => m.is_active || m.id === lead.assigned_agent_id)}
                      />
                    ) : (
                      <AgentName name={lead.agent_name} />
                    )}
                  </Fact>
                  {lead.relationship_manager ? (
                    <Fact label="RM (relationship manager)">
                      <span className="whitespace-pre-wrap">{lead.relationship_manager}</span>
                    </Fact>
                  ) : null}
                  {lead.address ? (
                    <Fact label="Address">
                      <span className="whitespace-pre-wrap">{lead.address}</span>
                    </Fact>
                  ) : null}
                  <Fact label="Added">{formatDateTime(lead.created_at)}</Fact>
                  <Fact label="Last updated">{formatDateTime(lead.updated_at)}</Fact>
                  {lead.assigned_at ? <Fact label="Assigned">{formatDateTime(lead.assigned_at)}</Fact> : null}
                </dl>
              </Panel>

              {policyYears.length > 0 ? (
                <Panel
                  title="Latest policy"
                  actions={
                    <Link href={`/leads/${lead.id}?tab=policies`} className="text-xs text-muted-foreground hover:text-foreground">
                      All years
                    </Link>
                  }
                >
                  <PolicyHistory leadId={lead.id} rows={policyYears.slice(0, 1)} isAdmin={admin} />
                </Panel>
              ) : null}

              <Panel title="Points of contact" actions={null}>
                <div className="grid gap-4 md:grid-cols-2">
                  <PocCard
                    leadId={lead.id}
                    label="Primary POC"
                    name={lead.poc_name}
                    designation={lead.poc_designation}
                    phone={lead.poc_contact_number}
                    email={lead.poc_email_id}
                  />
                  <PocCard
                    leadId={lead.id}
                    label="Secondary POC"
                    name={lead.poc2_name}
                    designation={lead.poc2_designation}
                    phone={lead.poc2_contact_number}
                    email={lead.poc2_email_id}
                  />
                </div>
                <div className="mt-4">
                  <AddContactForm leadId={lead.id} />
                </div>
              </Panel>

              <Panel title="AI follow-up">
                <FollowUpWriter
                  leadId={lead.id}
                  clientName={lead.client_name}
                  product={lead.policy_product}
                  phone={lead.poc_contact_number || lead.poc2_contact_number}
                  email={lead.poc_email_id || lead.poc2_email_id}
                />
              </Panel>

              <Panel title="Lead notes">
                <LeadNotesField leadId={lead.id} notes={lead.notes} updatedAt={lead.updated_at} />
              </Panel>
            </>
          )}
        </div>

        <div className="min-w-0 space-y-6">
          <VisitingCardPanel
            leadId={lead.id}
            clientName={lead.client_name}
            cardUrl={cardUrl}
            className={cardUrl ? "hidden xl:block" : undefined}
          />
          <Panel title={`Notes thread (${notes.length})`}>
            <AddNoteForm leadId={lead.id} />
            {notes.length > 0 ? (
              <ol className="mt-5 space-y-3">
                {notes.map((note) => (
                  <NoteEntry
                    key={note.id}
                    note={note}
                    unread={unreadIds.has(note.id)}
                    canEdit={admin || note.agent_id === profile.id}
                  />
                ))}
              </ol>
            ) : (
              <p className="mt-4 text-sm text-muted-foreground">No notes yet. Notes are timestamped and visible to admins.</p>
            )}
          </Panel>

          <Panel title="Contact history">
            {contacts.length > 0 ? (
              <ul className="space-y-2 text-sm">
                {contacts.map((c) => (
                  <li key={c.id} className="flex items-start gap-2">
                    {c.channel === "call" ? (
                      <Phone className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    ) : c.channel === "whatsapp" ? (
                      <MessageCircle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <Mail className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    )}
                    <div>
                      <p>
                        <span className="font-medium">{c.agent_name}</span> · {CONTACT_CHANNEL_LABELS[c.channel]}
                        {c.with_draft ? <span className="text-muted-foreground"> (AI follow-up)</span> : null}
                      </p>
                      <p className="text-xs text-muted-foreground">{formatDateTime(c.created_at)}</p>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">
                No calls, WhatsApps or emails yet. Each press of those buttons on this page is recorded here.
              </p>
            )}
          </Panel>

          <Panel title="Meetings and tasks">
            <TaskForm
              today={today}
              currentUserId={profile.id}
              assignees={
                admin
                  ? team.filter((m) => m.is_active).map(({ id: memberId, full_name }) => ({ id: memberId, full_name }))
                  : undefined
              }
              fixedLead={{ id: lead.id, client_name: lead.client_name }}
              defaultKind="meeting"
              compact
            />
            <div className="mt-4">
              <TaskList
                showLead={false}
                tasks={plannedItems}
                emptyText="No meetings or tasks yet. Plan one above; it also shows on the calendar."
                editing={{
                  today,
                  currentUserId: profile.id,
                  assignees: admin
                    ? team.filter((m) => m.is_active).map(({ id: memberId, full_name }) => ({ id: memberId, full_name }))
                    : undefined,
                }}
              />
            </div>
          </Panel>

          <Panel title="Renewal countdown">
            {renewalEvents.length === 0 && pendingReminders.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nothing scheduled. Set a renewal date to schedule the renewal countdown.
              </p>
            ) : (
              <ul className="space-y-2 text-sm">
                {renewalEvents.map((event) => (
                  <li key={event.id} className="flex items-start gap-2">
                    {event.is_completed ? (
                      <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                    ) : (
                      <CalendarClock className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    )}
                    <div>
                      <p className={cn(event.is_completed && "text-muted-foreground line-through")}>{event.title}</p>
                      <p className="text-xs text-muted-foreground">{formatDateTime(event.event_timestamp)}</p>
                    </div>
                  </li>
                ))}
                {pendingReminders.length > 0 ? (
                  <li className="pt-1 text-xs text-muted-foreground">
                    {pendingReminders.length} countdown reminder{pendingReminders.length === 1 ? "" : "s"} scheduled, next{" "}
                    {pendingReminders[0].milestone} on {formatDateTime(pendingReminders[0].event_timestamp)}.
                  </li>
                ) : null}
              </ul>
            )}
          </Panel>
        </div>
      </div>
    </>
  );
}
