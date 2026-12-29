// Screens whose filters are remembered until sign-out: the last query string
// of each lives in a session cookie, so the sidebar and "Back to leads" links
// return to the same filtered list after opening or editing a lead. The
// browser drops the cookies when it closes; signing out or in clears them.
// Only the query string is kept, and each screen re-parses it with its own
// filter parser, so a tampered cookie can never point anywhere else.

export const REMEMBERED_SCREENS = {
  leads: "/leads",
  calendar: "/calendar",
} as const;
export type RememberedScreen = keyof typeof REMEMBERED_SCREENS;

const PREFIX = "lms_f_";
/** Longer queries are not kept (a search is capped at 100 characters, so real ones are far shorter). */
const MAX_QUERY = 1000;

export function rememberedCookieName(screen: RememberedScreen): string {
  return `${PREFIX}${screen}`;
}

/** Every remembered-filter cookie name, for clearing them at sign-out and sign-in. */
export const REMEMBERED_COOKIE_NAMES: readonly string[] = (Object.keys(REMEMBERED_SCREENS) as RememberedScreen[]).map(
  rememberedCookieName,
);

/** A query string without its "?" that is short enough to keep, or "" for none. */
export function keepableQuery(search: string): string {
  const query = search.startsWith("?") ? search.slice(1) : search;
  return query.length <= MAX_QUERY ? query : "";
}

/** The remembered query string of a screen, read from a Cookie header or document.cookie. */
export function rememberedQuery(cookieHeader: string | null | undefined, screen: RememberedScreen): string {
  if (!cookieHeader) return "";
  const name = rememberedCookieName(screen);
  for (const part of cookieHeader.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key !== name) continue;
    try {
      return keepableQuery(decodeURIComponent(rest.join("=")));
    } catch {
      return "";
    }
  }
  return "";
}

/** The remembered query string parsed into page params, ready for the screen's own parser. */
export function rememberedParams(cookieHeader: string | null | undefined, screen: RememberedScreen): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(rememberedQuery(cookieHeader, screen)));
}

/** Set-Cookie headers that forget every screen's filters. */
export function forgetFilterHeaders(secure: boolean): string[] {
  return REMEMBERED_COOKIE_NAMES.map((name) => `${name}=; Path=/; Max-Age=0; SameSite=Lax${secure ? "; Secure" : ""}`);
}

/** Fired on window after a screen's remembered filters change, so the sidebar links follow. */
export const REMEMBERED_FILTERS_EVENT = "lms:remembered-filters";
