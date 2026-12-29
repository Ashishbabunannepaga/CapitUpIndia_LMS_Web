"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, Columns3, Download, LayoutGrid, Loader2, Search, SlidersHorizontal, Snowflake, Table2, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { BUSINESS_TYPES, LEAD_STATUSES, LEAD_TAGS, LEAD_TYPES, POLICY_PRODUCTS } from "@/lib/domain";
import {
  LEAD_SORTS,
  leadsHref,
  OUTCOME_FILTERS,
  RENEWAL_WINDOWS,
  type LeadFilters,
  type LeadView,
} from "@/lib/lead-filters";
import { cn } from "@/lib/utils";
import { PillGlide } from "@/components/motion/pill-glide";

const VIEWS: { view: LeadView; label: string; icon: typeof Table2 }[] = [
  { view: "table", label: "Table", icon: Table2 },
  { view: "cards", label: "Cards", icon: LayoutGrid },
  { view: "kanban", label: "Kanban", icon: Columns3 },
];

export function LeadFiltersBar({
  filters,
  agents,
  showAgentFilter,
  canExport = false,
  children,
}: {
  filters: LeadFilters;
  agents: { id: string; full_name: string }[];
  showAgentFilter: boolean;
  /** Admins: download every lead matching these filters as Excel. */
  canExport?: boolean;
  /** Shown under the filters, and folded away with them on a phone (the renewals report). */
  children?: React.ReactNode;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [q, setQ] = useState(filters.q);
  const skipSearch = useRef(false);
  // On a phone the filters fold behind one button, so the leads start on the first screen.
  const [phoneFiltersOpen, setPhoneFiltersOpen] = useState(false);
  // The view tab the person just clicked, so the pill glides there at once
  // while the new view loads. Cleared when the page catches up.
  const [clickedView, setClickedView] = useState<{ from: string; to: string } | null>(null);
  const shownView = clickedView && clickedView.from === filters.view ? clickedView.to : filters.view;

  const apply = (patch: Partial<LeadFilters>) => {
    startTransition(() => {
      router.replace(leadsHref({ ...filters, page: 1, ...patch }), { scroll: false });
    });
  };

  // Debounced search.
  useEffect(() => {
    if (skipSearch.current) {
      skipSearch.current = false;
      return;
    }
    if (q === filters.q) return;
    const timer = setTimeout(() => apply({ q }), 300);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const active =
    filters.q ||
    filters.status ||
    filters.product ||
    filters.type ||
    filters.business ||
    filters.agent ||
    filters.renewal ||
    filters.duplicates ||
    filters.stale ||
    filters.tag ||
    filters.outcome ||
    filters.startFrom ||
    filters.startTo;
  const activeCount = [
    filters.status || filters.outcome,
    filters.product,
    filters.type,
    filters.business,
    filters.agent,
    filters.renewal,
    filters.duplicates,
    filters.stale,
    filters.tag,
    filters.startFrom || filters.startTo,
  ].filter(Boolean).length;
  // The export takes the same filters as the list (view, sort and page aside).
  const exportHref = `/leads/export?${new URLSearchParams(
    leadsHref({ ...filters, view: "table", page: 1 }).split("?")[1] ?? "",
  ).toString()}`;

  return (
    <div className="mb-4 space-y-3">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
        <div className="flex flex-1 gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={q}
              onChange={(event) => setQ(event.target.value)}
              placeholder="Search company, POC, phone, email, product or notes"
              aria-label="Search leads"
              className="bg-card pl-9"
            />
            {pending ? (
              <Loader2 className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-muted-foreground" />
            ) : null}
          </div>
          <Button
            type="button"
            variant={activeCount > 0 ? "default" : "outline"}
            aria-expanded={phoneFiltersOpen}
            aria-controls="lead-filters"
            onClick={() => setPhoneFiltersOpen((open) => !open)}
            className={cn("shrink-0 sm:hidden", activeCount === 0 && "bg-card")}
          >
            <SlidersHorizontal />
            Filters{activeCount > 0 ? ` (${activeCount})` : ""}
          </Button>
        </div>
        <div className="flex items-center gap-1 rounded-lg border bg-card p-1" role="tablist" aria-label="View">
          <PillGlide className="bg-accent" />
          {VIEWS.map(({ view, label, icon: Icon }) => (
            <Link
              key={view}
              role="tab"
              aria-selected={shownView === view}
              href={leadsHref({ ...filters, view, page: 1 })}
              scroll={false}
              onClick={() => setClickedView({ from: filters.view, to: view })}
              className={cn(
                "flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground",
                shownView === view && "bg-accent text-accent-foreground",
              )}
            >
              <Icon className="size-4" />
              {label}
            </Link>
          ))}
        </div>
      </div>

      <div
        id="lead-filters"
        className={cn(
          "grid-cols-2 gap-2 sm:grid sm:grid-cols-3 lg:flex lg:flex-wrap lg:items-center",
          phoneFiltersOpen ? "grid" : "hidden",
        )}
      >
        {/* One Status filter: a single status, or a closed outcome ("outcome:won").
            The board already shows every status as a column, so it only offers outcomes. */}
        <NativeSelect
          size="sm"
          aria-label="Status"
          className="lg:w-44"
          value={filters.outcome ? `outcome:${filters.outcome}` : filters.view === "kanban" ? "" : (filters.status ?? "")}
          onChange={(e) => {
            const value = e.target.value;
            if (value.startsWith("outcome:")) {
              apply({ status: null, outcome: value.slice("outcome:".length) as LeadFilters["outcome"] });
            } else {
              apply({ status: (value || null) as LeadFilters["status"], outcome: null });
            }
          }}
        >
          <option value="">All statuses</option>
          {filters.view !== "kanban" ? (
            <optgroup label="Status">
              {LEAD_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </optgroup>
          ) : null}
          <optgroup label="Closed">
            {Object.entries(OUTCOME_FILTERS).map(([value, label]) => (
              <option key={value} value={`outcome:${value}`}>
                {label}
              </option>
            ))}
          </optgroup>
        </NativeSelect>
        <NativeSelect
          size="sm"
          aria-label="Product"
          className="lg:w-40"
          value={filters.product ?? ""}
          onChange={(e) => apply({ product: (e.target.value || null) as LeadFilters["product"] })}
        >
          <option value="">All products</option>
          {POLICY_PRODUCTS.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          size="sm"
          aria-label="New or renewal"
          className="lg:w-40"
          value={filters.type ?? ""}
          onChange={(e) => apply({ type: (e.target.value || null) as LeadFilters["type"] })}
        >
          <option value="">New &amp; renewal</option>
          {LEAD_TYPES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          size="sm"
          aria-label="Renewal date"
          className="lg:w-44"
          value={filters.renewal ?? ""}
          onChange={(e) => apply({ renewal: (e.target.value || null) as LeadFilters["renewal"] })}
        >
          <option value="">Any renewal date</option>
          {Object.entries(RENEWAL_WINDOWS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </NativeSelect>
        {showAgentFilter ? (
          <NativeSelect
            size="sm"
            aria-label="Assigned agent"
            className="lg:w-44"
            value={filters.agent ?? ""}
            onChange={(e) => apply({ agent: e.target.value || null })}
          >
            <option value="">All agents</option>
            <option value="unassigned">Unassigned</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.full_name}
              </option>
            ))}
          </NativeSelect>
        ) : null}
        <NativeSelect
          size="sm"
          aria-label="Tag"
          className="lg:w-36"
          value={filters.tag ?? ""}
          onChange={(e) => apply({ tag: (e.target.value || null) as LeadFilters["tag"] })}
        >
          <option value="">Any tag</option>
          {LEAD_TAGS.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          size="sm"
          aria-label="Corporate or retail"
          className="lg:w-44"
          value={filters.business ?? ""}
          onChange={(e) => apply({ business: (e.target.value || null) as LeadFilters["business"] })}
        >
          <option value="">Corporate &amp; retail</option>
          {BUSINESS_TYPES.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </NativeSelect>
        <div
          role="group"
          aria-label="Policy start date"
          className="col-span-2 flex items-center gap-1.5 rounded-md border bg-card px-2 py-1 text-xs text-muted-foreground sm:col-span-3 lg:col-span-1"
        >
          <span className="shrink-0">Policy start</span>
          <input
            type="date"
            aria-label="Policy start from"
            value={filters.startFrom ?? ""}
            max={filters.startTo ?? undefined}
            onChange={(e) => apply({ startFrom: e.target.value || null })}
            className="h-6 min-w-0 flex-1 rounded bg-transparent text-foreground outline-none"
          />
          <span aria-hidden="true">to</span>
          <input
            type="date"
            aria-label="Policy start to"
            value={filters.startTo ?? ""}
            min={filters.startFrom ?? undefined}
            onChange={(e) => apply({ startTo: e.target.value || null })}
            className="h-6 min-w-0 flex-1 rounded bg-transparent text-foreground outline-none"
          />
        </div>
        <NativeSelect
          size="sm"
          aria-label="Sort"
          className="lg:w-48"
          value={filters.sort}
          onChange={(e) => apply({ sort: e.target.value as LeadFilters["sort"] })}
        >
          {Object.entries(LEAD_SORTS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </NativeSelect>
        <Button
          type="button"
          size="sm"
          variant={filters.duplicates ? "default" : "outline"}
          aria-pressed={filters.duplicates}
          onClick={() => apply({ duplicates: !filters.duplicates })}
          className={cn(!filters.duplicates && "bg-card")}
        >
          <AlertTriangle />
          Duplicates only
        </Button>
        <Button
          type="button"
          size="sm"
          variant={filters.stale ? "default" : "outline"}
          aria-pressed={filters.stale}
          onClick={() => apply({ stale: !filters.stale })}
          className={cn(!filters.stale && "bg-card")}
        >
          <Snowflake />
          Stale only
        </Button>
        {canExport ? (
          <Button asChild size="sm" variant="outline" className="bg-card">
            {/* A file download, not a page: a plain link so the router does not try to render it. */}
            <a href={exportHref} download title="Every lead matching these filters, as an Excel file">
              <Download />
              Export
            </a>
          </Button>
        ) : null}
        {active ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              skipSearch.current = q !== "";
              setQ("");
              startTransition(() => router.replace(leadsHref({ view: filters.view, sort: filters.sort }), { scroll: false }));
            }}
          >
            <X />
            Clear filters
          </Button>
        ) : null}
      </div>
      {children ? <div className={cn(!phoneFiltersOpen && "hidden sm:block")}>{children}</div> : null}
    </div>
  );
}
