import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";

/** What one person can use (owner, 22 Dec 2026, migration 281). Every rule is checked in the database. */
export const accessAreas = ["operations", "schedules", "pay", "cash", "reports", "team", "settings", "invite"] as const;
export type AccessArea = typeof accessAreas[number];
export const accessChoices = ["see", "add", "fix", "cancel", "approve", "download", "setup"] as const;
export type AccessChoice = typeof accessChoices[number];
export interface PersonAccessArea {
  readonly area: AccessArea;
  /** False when the role can never use it (a cashier and Pay, for example). */
  readonly available: boolean;
  readonly on: boolean;
  /** The actions that can be chosen; empty for a plain on/off area. */
  readonly choices: readonly AccessChoice[];
  readonly chosen: readonly AccessChoice[];
  /** What the role has when nobody changed anything. */
  readonly normal: readonly AccessChoice[];
}
export interface PersonAccess {
  readonly membership_id: string;
  readonly role: "primary_owner" | "partner" | "manager" | "employee";
  /** Null for a partner or the owner: their access is for every store. */
  readonly location_id: string | null;
  readonly can_edit: boolean;
  /** Send it back when saving, so nobody overwrites a change they have not seen. */
  readonly version: string;
  readonly areas: readonly PersonAccessArea[];
}
export interface PersonAccessChange { readonly area: AccessArea; readonly on: boolean; readonly chosen: readonly AccessChoice[] }
interface Person { readonly sessionId: string; readonly membershipId: string; readonly locationId: string | null }

async function call(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<PersonAccess> {
  return withApplicationTransaction(pool, async (client) => {
    const row = (await client.query<{ result: PersonAccess | null }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Access unavailable.");
    return row;
  });
}
export const readPersonAccess = (pool: DatabasePool, input: Person): Promise<PersonAccess> =>
  call(pool, "SELECT bm.person_access_read($1,$2,$3) AS result", [input.sessionId, input.membershipId, input.locationId]);
export const setPersonAccess = (pool: DatabasePool, input: Person & { readonly version: string; readonly changes: readonly PersonAccessChange[] }): Promise<PersonAccess> =>
  call(pool, "SELECT bm.person_access_set($1,$2,$3,$4::jsonb,$5) AS result",
    [input.sessionId, input.membershipId, input.locationId, JSON.stringify(input.changes), input.version]);

/** Which stores a partner has (owner, 24 Dec 2026, migration 283). Only the owner reads or changes this. */
export interface PartnerStores {
  readonly membership_id: string;
  readonly role: "primary_owner" | "partner" | "manager" | "employee";
  readonly all_stores: boolean;
  readonly location_ids: readonly string[];
  readonly version: string;
}
async function partnerStores(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<PartnerStores> {
  return withApplicationTransaction(pool, async (client) => {
    const row = (await client.query<{ result: PartnerStores | null }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Stores unavailable.");
    return row;
  });
}
export const readPartnerStores = (pool: DatabasePool, input: { readonly sessionId: string; readonly membershipId: string }): Promise<PartnerStores> =>
  partnerStores(pool, "SELECT bm.partner_stores_read($1,$2) AS result", [input.sessionId, input.membershipId]);
/** Makes the person a partner: for every store, or only for the ones listed. */
export const setPartnerStores = (pool: DatabasePool, input: { readonly sessionId: string; readonly membershipId: string; readonly allStores: boolean;
  readonly locationIds: readonly string[]; readonly version: string }): Promise<PartnerStores> =>
  partnerStores(pool, "SELECT bm.partner_stores_set($1,$2,$3,$4::uuid[],$5) AS result",
    [input.sessionId, input.membershipId, input.allStores, [...input.locationIds], input.version]);
