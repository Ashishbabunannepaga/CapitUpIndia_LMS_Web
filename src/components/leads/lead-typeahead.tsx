"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Loader2, Search } from "lucide-react";

import { Input } from "@/components/ui/input";

export type TypeaheadChoice = {
  id: number;
  client_name: string;
  business_type?: string;
  product?: string;
  group_name?: string | null;
};

/**
 * A client search that suggests matches as you type (names starting with
 * the typed letters first). Arrow keys move through the list, Enter picks,
 * Escape closes. `search` runs on the server and only returns leads the
 * caller can see.
 */
export function LeadTypeahead({
  search,
  onPick,
  exclude,
  disabled,
  placeholder = "Start typing a name",
  label = "Search clients",
}: {
  search: (query: string) => Promise<TypeaheadChoice[]>;
  onPick: (choice: TypeaheadChoice) => void;
  /** Leads not to offer (already in the group, say). */
  exclude?: Set<number>;
  disabled?: boolean;
  placeholder?: string;
  label?: string;
}) {
  const listId = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<TypeaheadChoice[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  const box = useRef<HTMLDivElement>(null);

  // Ask the server a moment after the last key press; ignore stale answers.
  useEffect(() => {
    const term = query.trim();
    if (!term) return;
    const ticket = ++latest.current;
    const timer = setTimeout(async () => {
      try {
        const found = await search(term);
        if (ticket !== latest.current) return;
        setResults(found.filter((f) => !exclude?.has(f.id)));
        setActive(0);
      } catch {
        if (ticket === latest.current) setResults([]);
      } finally {
        if (ticket === latest.current) setLoading(false);
      }
    }, 180);
    return () => clearTimeout(timer);
    // `exclude` changes identity every render; the list is filtered again below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, search]);

  // Close when clicking elsewhere.
  useEffect(() => {
    function onDown(e: MouseEvent) {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  const term = query.trim();
  const shown = !term ? [] : exclude ? results.filter((r) => !exclude.has(r.id)) : results;

  function pick(choice: TypeaheadChoice) {
    onPick(choice);
    setQuery("");
    setResults([]);
    setOpen(false);
  }

  return (
    <div ref={box} className="relative">
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        role="combobox"
        aria-label={label}
        aria-expanded={open && term.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && shown[active] ? `${listId}-${shown[active].id}` : undefined}
        autoComplete="off"
        className="pl-8"
        value={query}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => {
          const next = e.target.value;
          setQuery(next);
          setOpen(true);
          if (next.trim()) setLoading(true);
          else {
            latest.current++;
            setResults([]);
            setLoading(false);
          }
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setActive((i) => Math.min(i + 1, Math.max(shown.length - 1, 0)));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === "Enter") {
            e.preventDefault();
            if (open && shown[active]) pick(shown[active]);
          } else if (e.key === "Escape") {
            setOpen(false);
          }
        }}
      />
      {loading && term ? <Loader2 className="absolute top-1/2 right-2.5 size-4 -translate-y-1/2 animate-spin text-muted-foreground" /> : null}
      {open && term ? (
        <ul
          id={listId}
          role="listbox"
          className="motion-menu absolute z-30 mt-1 origin-top max-h-72 w-full overflow-auto overscroll-contain rounded-md border bg-popover p-1 text-sm shadow-lg"
        >
          {shown.length === 0 ? (
            <li className="px-2 py-2 text-xs text-muted-foreground">{loading ? "Searching…" : "No other clients you handle match that name."}</li>
          ) : (
            shown.map((r, i) => (
              <li
                key={r.id}
                id={`${listId}-${r.id}`}
                role="option"
                aria-selected={i === active}
                className={`flex cursor-pointer items-center justify-between gap-3 rounded px-2 py-1.5 ${i === active ? "bg-accent text-accent-foreground" : ""}`}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => {
                  // Keep focus in the box so the pick isn't lost to a blur.
                  e.preventDefault();
                  pick(r);
                }}
              >
                <span className="min-w-0 truncate font-medium">
                  <Highlight text={r.client_name} term={term} />
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {[r.business_type, r.product, r.group_name ? `in ${r.group_name}` : null].filter(Boolean).join(" · ")}
                </span>
              </li>
            ))
          )}
        </ul>
      ) : null}
    </div>
  );
}

/** Bolds the typed letters inside the name. */
function Highlight({ text, term }: { text: string; term: string }) {
  const at = text.toLowerCase().indexOf(term.toLowerCase());
  if (at < 0 || !term) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-sm bg-primary/15 px-0.5 text-inherit">{text.slice(at, at + term.length)}</mark>
      {text.slice(at + term.length)}
    </>
  );
}
