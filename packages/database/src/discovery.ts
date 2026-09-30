import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export const locationDiscoveryKinds = [
  "pnc_machine", "pos_report", "sales_category", "person",
  "schedule_person", "calculation_policy", "workweek_policy", "pay_period", "payment_event"
] as const;
export type LocationDiscoveryKind = typeof locationDiscoveryKinds[number];

export const administrationDiscoveryKinds = [
  "membership", "invitable_user", "assignment", "permission_grant", "support_grant", "administrator"
] as const;
export type AdministrationDiscoveryKind = typeof administrationDiscoveryKinds[number];

export interface DiscoveryPage {
  readonly items: readonly Readonly<Record<string, unknown>>[];
  readonly nextKey: string | null;
}

export interface LocationAccessSetupProjection {
  readonly location_id: string;
  readonly can_manage_assignments: boolean;
  readonly members: readonly Readonly<Record<string, unknown>>[];
  readonly assignments: readonly Readonly<Record<string, unknown>>[];
  readonly grants: readonly Readonly<Record<string, unknown>>[];
}

export type LocationAccessSetupCollection = "members" | "assignments" | "grants";

export interface LocationAccessSetupPage {
  readonly locationId: string;
  readonly collection: LocationAccessSetupCollection;
  readonly canManageAssignments: boolean;
  readonly items: readonly Readonly<Record<string, unknown>>[];
  readonly hasMore: boolean;
}

function id(value: string, label: string) {
  if (!UUID.test(value)) throw new TypeError(`${label} must be a UUID.`);
}
function args(input: { readonly query?: string; readonly afterId?: string; readonly limit?: number }) {
  const query = input.query?.trim() ?? "";
  if (query.length > 100) throw new TypeError("query must be at most 100 characters.");
  if (input.afterId !== undefined) id(input.afterId, "afterId");
  const limit = input.limit ?? 25;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new TypeError("limit must be 1 through 50.");
  return { query, afterId: input.afterId ?? null, limit };
}
async function selectPage(client: TenantClient, statement: string, parameters: readonly unknown[]): Promise<DiscoveryPage | null> {
  const result = await client.query<{ result: { items: DiscoveryPage["items"]; next_key: string | null } | null }>(statement, [...parameters]);
  const value = result.rows[0]?.result;
  return value === null || value === undefined ? null : { items: value.items, nextKey: value.next_key };
}

export function discoverLocationOptions(pool: DatabasePool, input: {
  readonly sessionId: string;
  readonly supportGrantId?: string;
  readonly locationId: string;
  readonly kind: LocationDiscoveryKind;
  readonly query?: string;
  readonly afterId?: string;
  readonly limit?: number;
}): Promise<DiscoveryPage | null> {
  id(input.sessionId, "sessionId"); id(input.locationId, "locationId");
  if (input.supportGrantId !== undefined) id(input.supportGrantId, "supportGrantId");
  if (!locationDiscoveryKinds.includes(input.kind)) throw new TypeError("kind is invalid.");
  const page = args(input);
  return withApplicationTransaction(pool, (client) => input.kind==="sales_category"
    ? selectPage(client,"SELECT bm.discover_sales_categories($1,$2,$3,$4,$5,$6) AS result",
      [input.sessionId,input.supportGrantId??null,input.locationId,page.query,page.afterId,page.limit])
    : input.kind==="schedule_person"
    ? selectPage(client,"SELECT bm.discover_schedule_people($1,$2,$3,$4,$5,$6) AS result",
      [input.sessionId,input.supportGrantId??null,input.locationId,page.query,page.afterId,page.limit])
    : selectPage(client,"SELECT bm.discover_location_options($1,$2,$3,$4,$5,$6,$7) AS result",
      [input.sessionId,input.supportGrantId ?? null,input.locationId,input.kind,page.query,page.afterId,page.limit]));
}

export function discoverAdministrationOptions(pool: DatabasePool, input: {
  readonly sessionId: string;
  readonly kind: AdministrationDiscoveryKind;
  readonly query?: string;
  readonly afterId?: string;
  readonly limit?: number;
}): Promise<DiscoveryPage | null> {
  id(input.sessionId, "sessionId");
  if (!administrationDiscoveryKinds.includes(input.kind)) throw new TypeError("kind is invalid.");
  const page = args(input);
  return withApplicationTransaction(pool, (client) => selectPage(client,
    "SELECT bm.discover_administration_options($1,$2,$3,$4,$5) AS result",
    [input.sessionId,input.kind,page.query,page.afterId,page.limit]
  ));
}

export function projectLocationAccessSetup(pool: DatabasePool, input: {
  readonly sessionId: string;
  readonly locationId: string;
}): Promise<LocationAccessSetupProjection | null> {
  id(input.sessionId, "sessionId");
  id(input.locationId, "locationId");
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: LocationAccessSetupProjection | null }>(
      "SELECT bm.project_location_access_setup($1,$2) AS result",
      [input.sessionId, input.locationId]
    );
    return result.rows[0]?.result ?? null;
  });
}

export function pageLocationAccessSetup(pool: DatabasePool, input: {
  readonly sessionId: string;
  readonly locationId: string;
  readonly collection: LocationAccessSetupCollection;
  readonly afterId?: string;
  readonly limit?: number;
}): Promise<LocationAccessSetupPage> {
  id(input.sessionId, "sessionId");
  id(input.locationId, "locationId");
  if (input.afterId !== undefined) id(input.afterId, "afterId");
  if (!["members", "assignments", "grants"].includes(input.collection)) {
    throw new TypeError("collection is invalid.");
  }
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("limit must be 1 through 100.");
  }
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: LocationAccessSetupPage }>(
      "SELECT bm.page_location_access_setup($1,$2,$3,$4,$5) AS result",
      [input.sessionId, input.locationId, input.collection, input.afterId ?? null, limit]
    );
    const page = result.rows[0]?.result;
    if (page === undefined) throw new Error("Location access setup page returned no result.");
    return page;
  });
}
