"use client";

import { useEffect, useSyncExternalStore } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";

import {
  keepableQuery,
  REMEMBERED_FILTERS_EVENT,
  REMEMBERED_SCREENS,
  rememberedCookieName,
  rememberedQuery,
  type RememberedScreen,
} from "@/lib/remembered-filters";

/**
 * Keeps the screen's current query string (filters, view, page, month) in a
 * session cookie, so links back to the screen return to it until sign-out.
 * Clearing every filter clears the cookie too.
 */
export function RememberFilters({ screen }: { screen: RememberedScreen }) {
  const query = useSearchParams().toString();
  useEffect(() => {
    const name = rememberedCookieName(screen);
    const kept = keepableQuery(query);
    const secure = window.location.protocol === "https:" ? "; Secure" : "";
    document.cookie = kept
      ? `${name}=${encodeURIComponent(kept)}; Path=/; SameSite=Lax${secure}`
      : `${name}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
    window.dispatchEvent(new Event(REMEMBERED_FILTERS_EVENT));
  }, [screen, query]);
  return null;
}

function subscribe(onChange: () => void) {
  window.addEventListener(REMEMBERED_FILTERS_EVENT, onChange);
  return () => window.removeEventListener(REMEMBERED_FILTERS_EVENT, onChange);
}

const SCREEN_BY_PATH = new Map(
  (Object.entries(REMEMBERED_SCREENS) as [RememberedScreen, string][]).map(([screen, path]) => [path, screen]),
);

/**
 * A sidebar link's target with its remembered filters: "/leads" becomes
 * "/leads?agent=unassigned" after the person last left Leads filtered that way.
 * Links to other pages, and links that already carry a query, are unchanged.
 */
export function useRememberedHref(href: string): string {
  const screen = SCREEN_BY_PATH.get(href);
  const query = useSyncExternalStore(
    subscribe,
    () => (screen ? rememberedQuery(document.cookie, screen) : ""),
    () => "",
  );
  return query ? `${href}?${query}` : href;
}

/** A link to Leads or Calendar that returns to the person's last filters there. */
export function RememberedLink({ href, ...props }: Omit<React.ComponentProps<typeof Link>, "href"> & { href: string }) {
  return <Link href={useRememberedHref(href)} {...props} />;
}
