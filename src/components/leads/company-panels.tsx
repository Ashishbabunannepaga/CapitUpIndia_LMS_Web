"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Crown, Layers, Link2, Loader2, Pencil, Search, Trash2, UserMinus, Users } from "lucide-react";

import {
  deleteCompanyGroup,
  findLeadsToGroup,
  linkAsPolicyCard,
  moveLeadToGroup,
  renameCompanyGroup,
  setCompanyGroup,
  setCompanyGroupKind,
  setCompanyGroupMain,
} from "@/app/(app)/leads/actions";
import { LeadLink } from "@/components/leads/lead-link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { formatDate } from "@/lib/dates";
import { safeAction } from "@/lib/safe-action";

type GroupKind = "company" | "family";

/** What the group is called in the UI. */
export function groupKindLabel(kind: GroupKind): string {
  return kind === "family" ? "Family" : "Group of companies";
}

/**
 * "Same company, another policy": turns a lead that was entered separately
 * (one per product, the old way) into a policy card of this lead's company.
 */
export function LinkPolicyCardButton({ leadId, otherId }: { leadId: number; otherId: number }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="inline-flex flex-col">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-7 bg-white text-xs dark:bg-transparent"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            const result = await safeAction(() => linkAsPolicyCard(leadId, otherId));
            if (!result.ok) setError(result.error);
            else router.refresh();
          })
        }
      >
        {pending ? <Loader2 className="animate-spin" /> : <Link2 />}
        Same company, another policy: link as a card
      </Button>
      {error ? <span className="text-xs text-destructive">{error}</span> : null}
    </span>
  );
}

/** Puts the lead's company into a group of sister companies, or changes or removes it. */
export function CompanyGroupEditor({
  leadId,
  groups,
  currentGroupId,
  isMain,
  defaultKind = "company",
}: {
  leadId: number;
  groups: { id: number; name: string; kind: GroupKind; companies: number }[];
  currentGroupId: number | null;
  isMain: boolean;
  /** The kind a new group starts as: a family for retail clients. */
  defaultKind?: GroupKind;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState(currentGroupId ? String(currentGroupId) : "");
  const [name, setName] = useState("");
  const [kind, setKind] = useState<GroupKind>(defaultKind);
  const [main, setMain] = useState(isMain);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Layers />
        {currentGroupId ? "Move to another group" : "Add to a family or group"}
      </Button>
    );
  }

  function save() {
    setError(null);
    if (choice === "new" && !name.trim()) {
      setError("Enter the group's name.");
      return;
    }
    startTransition(async () => {
      const result = await safeAction(() =>
        setCompanyGroup(leadId, choice === "new" ? { newName: name.trim(), newKind: kind, main } : { groupId: choice ? Number(choice) : null, main }),
      );
      if (!result.ok) setError(result.error);
      else {
        setOpen(false);
        router.refresh();
      }
    });
  }

  return (
    <div className="w-full space-y-3 rounded-lg border bg-muted/30 p-3">
      <NativeSelect aria-label="Family or group" value={choice} onChange={(e) => setChoice(e.target.value)}>
        <option value="">Not in a family or group</option>
        {groups.map((g) => (
          <option key={g.id} value={String(g.id)}>
            {g.name} ({g.kind === "family" ? "family" : "group"}, {g.companies})
          </option>
        ))}
        <option value="new">+ New family or group…</option>
      </NativeSelect>
      {choice === "new" ? (
        <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
          <Input
            aria-label="New family or group's name"
            maxLength={200}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={kind === "family" ? "e.g. Reddygari family" : "e.g. Navanavami Consulting"}
          />
          <NativeSelect aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value as GroupKind)}>
            <option value="family">Family</option>
            <option value="company">Group of companies</option>
          </NativeSelect>
        </div>
      ) : null}
      {choice ? (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="size-4 accent-primary" checked={main} onChange={(e) => setMain(e.target.checked)} />
          {choice === "new" ? (kind === "family" ? "This is the head of the family" : "This is the main (parent) company") : "This is the main member"}
        </label>
      ) : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <div className="flex gap-2">
        <Button type="button" size="sm" disabled={pending} onClick={save}>
          {pending ? <Loader2 className="animate-spin" /> : null}
          Save
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export type GroupMemberView = {
  lead_id: number;
  company_key: number;
  client_name: string;
  policy_product: string;
  sub_product_name: string;
  status: string;
  renewal_date: string | null;
  assigned_agent_name: string;
  visible: boolean;
};

export type GroupView = {
  id: number;
  name: string;
  kind: GroupKind;
  main_lead_id: number | null;
  can_manage: boolean;
  members: GroupMemberView[];
};

function useGroupAction() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  function act(fn: () => Promise<{ ok: true } | { ok: false; error: string }>, then?: () => void) {
    setError(null);
    startTransition(async () => {
      const result = await safeAction(fn);
      if (!result.ok) setError(result.error);
      else {
        then?.();
        router.refresh();
      }
    });
  }
  return { pending, error, act };
}

/**
 * Everything about the lead's family or group on one panel: every member
 * (this client included) with its policies, the main member, and the edit
 * options: rename, family or company group, make main, remove a member, add
 * an existing client, delete the group. The server checks every action.
 */
export function GroupManager({
  group,
  currentCardIds,
  isAdmin,
}: {
  group: GroupView;
  /** This lead's own policy cards: the "this client" row. */
  currentCardIds: number[];
  isAdmin: boolean;
}) {
  const { pending, error, act } = useGroupAction();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(group.name);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ id: number; client_name: string }[] | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const current = new Set(currentCardIds);
  const memberWord = group.kind === "family" ? "member" : "company";

  // One row per client or company: its policy cards together.
  const companies = new Map<number, GroupMemberView[]>();
  for (const m of group.members) companies.set(m.company_key, [...(companies.get(m.company_key) ?? []), m]);
  const rows = [...companies.values()].sort((a, b) => {
    const main = (ms: GroupMemberView[]) => (ms.some((m) => m.lead_id === group.main_lead_id) ? 0 : 1);
    return main(a) - main(b) || a[0].client_name.localeCompare(b[0].client_name);
  });
  const inGroup = new Set(group.members.map((m) => m.lead_id));

  async function search() {
    const term = query.trim();
    if (!term) return;
    const found = await findLeadsToGroup(term);
    setResults(found.filter((f) => !inGroup.has(f.id)));
  }

  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <Badge variant="secondary" className="gap-1">
          {group.kind === "family" ? <Users className="size-3" /> : <Layers className="size-3" />}
          {groupKindLabel(group.kind)}
        </Badge>
        <span>
          {rows.length} {memberWord === "member" ? (rows.length === 1 ? "member" : "members") : rows.length === 1 ? "company" : "companies"} ·{" "}
          {group.members.length} {group.members.length === 1 ? "policy" : "policies"}
        </span>
      </div>

      <ul className="divide-y rounded-lg border">
        {rows.map((members) => {
          const first = members[0];
          const isCurrent = members.some((m) => current.has(m.lead_id));
          const isMain = members.some((m) => m.lead_id === group.main_lead_id);
          return (
            <li key={first.company_key} className={`space-y-1.5 px-3 py-2 ${isCurrent ? "bg-primary/5" : ""}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  {group.kind === "family" ? <Users className="size-4 shrink-0 text-muted-foreground" /> : <Layers className="size-4 shrink-0 text-muted-foreground" />}
                  {first.visible && !isCurrent ? (
                    <LeadLink href={`/leads/${first.lead_id}`} className="truncate font-medium hover:text-primary hover:underline">
                      {first.client_name}
                    </LeadLink>
                  ) : (
                    <span className="truncate font-medium">{first.client_name}</span>
                  )}
                  {isMain ? (
                    <Badge variant="secondary" className="gap-1">
                      <Crown className="size-3" />
                      {group.kind === "family" ? "Head" : "Main"}
                    </Badge>
                  ) : null}
                  {isCurrent ? <Badge variant="outline">This client</Badge> : null}
                </span>
                <span className="flex flex-wrap items-center gap-1">
                  {!isMain && (first.visible || group.can_manage) ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs"
                      disabled={pending}
                      onClick={() => act(() => setCompanyGroupMain(group.id, first.lead_id))}
                    >
                      <Crown />
                      {group.kind === "family" ? "Make head" : "Make main"}
                    </Button>
                  ) : null}
                  {first.visible ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs text-destructive hover:text-destructive"
                      disabled={pending}
                      onClick={() => act(() => moveLeadToGroup(first.lead_id, null))}
                    >
                      <UserMinus />
                      Remove
                    </Button>
                  ) : null}
                </span>
              </div>
              <ul className="flex flex-wrap gap-1.5 pl-6">
                {members.map((m) => (
                  <li key={m.lead_id} className="rounded-md border bg-background px-2 py-0.5 text-xs text-muted-foreground">
                    {m.visible ? (
                      <LeadLink href={`/leads/${m.lead_id}`} className="hover:text-primary hover:underline">
                        {m.sub_product_name || m.policy_product}
                      </LeadLink>
                    ) : (
                      m.sub_product_name || m.policy_product
                    )}
                    {m.visible && m.status ? ` · ${m.status}` : ""}
                    {m.visible && m.renewal_date ? ` · renews ${formatDate(m.renewal_date)}` : ""}
                  </li>
                ))}
                <li className="px-1 py-0.5 text-xs text-muted-foreground">{first.assigned_agent_name}</li>
              </ul>
            </li>
          );
        })}
      </ul>

      <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
        <p className="text-xs font-medium text-muted-foreground">Add an existing client to this {group.kind === "family" ? "family" : "group"}</p>
        <div className="flex gap-2">
          <Input
            aria-label="Search clients to add"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void search();
              }
            }}
            placeholder="Type a name"
          />
          <Button type="button" size="sm" variant="outline" onClick={() => void search()}>
            <Search />
            Find
          </Button>
        </div>
        {results ? (
          results.length === 0 ? (
            <p className="text-xs text-muted-foreground">No other clients you handle match that name.</p>
          ) : (
            <ul className="divide-y rounded-md border bg-background">
              {results.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-2 px-2 py-1.5">
                  <span className="truncate">{r.client_name}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={pending}
                    onClick={() =>
                      act(
                        () => moveLeadToGroup(r.id, group.id),
                        () => setResults((rs) => rs?.filter((x) => x.id !== r.id) ?? null),
                      )
                    }
                  >
                    Add
                  </Button>
                </li>
              ))}
            </ul>
          )
        ) : null}
      </div>

      {group.can_manage ? (
        <div className="flex flex-wrap items-center gap-2">
          {renaming ? (
            <span className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <Input aria-label="Group name" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} className="sm:w-64" />
              <Button type="button" size="sm" disabled={pending || !name.trim()} onClick={() => act(() => renameCompanyGroup(group.id, name.trim()), () => setRenaming(false))}>
                Save name
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setRenaming(false)}>
                Cancel
              </Button>
            </span>
          ) : (
            <Button type="button" size="sm" variant="outline" onClick={() => setRenaming(true)}>
              <Pencil />
              Rename
            </Button>
          )}
          <NativeSelect
            aria-label="Family or group of companies"
            className="h-8 w-auto text-xs"
            value={group.kind}
            disabled={pending}
            onChange={(e) => act(() => setCompanyGroupKind(group.id, e.target.value))}
          >
            <option value="family">Family</option>
            <option value="company">Group of companies</option>
          </NativeSelect>
          {group.main_lead_id ? (
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => act(() => setCompanyGroupMain(group.id, null))}>
              Clear {group.kind === "family" ? "head" : "main"}
            </Button>
          ) : null}
          {isAdmin ? (
            confirmDelete ? (
              <span className="flex items-center gap-2 text-xs">
                Delete the {group.kind === "family" ? "family" : "group"}? Its clients stay, ungrouped.
                <Button type="button" size="sm" variant="destructive" disabled={pending} onClick={() => act(() => deleteCompanyGroup(group.id))}>
                  Delete
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                  Keep
                </Button>
              </span>
            ) : (
              <Button type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setConfirmDelete(true)}>
                <Trash2 />
                Delete group
              </Button>
            )
          ) : null}
        </div>
      ) : null}
      {pending ? <Loader2 className="size-4 animate-spin text-muted-foreground" /> : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
