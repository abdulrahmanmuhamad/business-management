/**
 * FX-10 / UX-06: what a page keeps when the person switches location. Per route, only safe, location-independent view
 * fields survive (a business date, a module or tab, a view): each is validated against an allowlist. Record and
 * document IDs, cursors, searches and anything unknown are dropped, because they belong to the old location.
 * A PNC reporting window is never turned into a business date: no route keeps a window field.
 */
type Rule = (value: string) => boolean;
const date: Rule = (value) => /^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`)) && new Date(`${value}T12:00:00Z`).toISOString().startsWith(value);
const oneOf = (...allowed: string[]): Rule => (value) => allowed.includes(value);

const policies: Readonly<Record<string, Readonly<Record<string, Rule>>>> = {
  "/operations": { date, module: oneOf("cash", "pos", "fuel", "ebt", "lottery", "pnc") },
  "/pos": { date, tab: oneOf("day", "tills") },
  "/schedule": { date, builder: oneOf("legacy") },
  "/workforce": { date },
  "/workspace": { date, view: oneOf("schedule", "hours", "pay") },
  "/administration": { view: oneOf("people", "locations", "entities", "modules", "support"), screen: oneOf("pattern") },
  "/setup": {}, "/settings": {}, "/cash": {}, "/guests": {}, "/documents": {}, "/pay": {}, "/vendors": {}, "/my-entries": {}, "/sales": {}, "/messages": {}
};

/** The query for `pathname` at `locationId`, keeping only the allowed, valid fields of the current query. */
export function locationSwitchQuery(pathname: string, current: URLSearchParams, locationId: string): URLSearchParams {
  const next = new URLSearchParams({ location: locationId });
  for (const [field, valid] of Object.entries(policies[pathname] ?? {})) {
    const value = current.get(field);
    if (value !== null && valid(value)) next.set(field, value);
  }
  return next;
}

/** Which fields a route keeps (for tests and documentation). */
export function retainedFields(pathname: string): readonly string[] { return Object.keys(policies[pathname] ?? {}); }
