"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Layers, Link2, Loader2 } from "lucide-react";

import { linkAsPolicyCard, setCompanyGroup } from "@/app/(app)/leads/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { safeAction } from "@/lib/safe-action";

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
}: {
  leadId: number;
  groups: { id: number; name: string; companies: number }[];
  currentGroupId: number | null;
  isMain: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState(currentGroupId ? String(currentGroupId) : "");
  const [name, setName] = useState("");
  const [main, setMain] = useState(isMain);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Layers />
        {currentGroupId ? "Change group" : "Add to a group"}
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
        setCompanyGroup(leadId, choice === "new" ? { newName: name.trim(), main } : { groupId: choice ? Number(choice) : null, main }),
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
      <NativeSelect aria-label="Group of companies" value={choice} onChange={(e) => setChoice(e.target.value)}>
        <option value="">Not in a group</option>
        {groups.map((g) => (
          <option key={g.id} value={String(g.id)}>
            {g.name} ({g.companies})
          </option>
        ))}
        <option value="new">+ New group…</option>
      </NativeSelect>
      {choice === "new" ? (
        <Input aria-label="New group's name" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Navanavami Consulting" />
      ) : null}
      {choice ? (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="size-4 accent-primary" checked={main} onChange={(e) => setMain(e.target.checked)} />
          This is the main (parent) company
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
