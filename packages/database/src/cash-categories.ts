import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/**
 * Categories for payouts and safe drops (owner, 31 Dec 2026, migration 293). Standard ones keep their stored value ("Vendor",
 * "PNC Safe" ...); one a store added is "cat:<id>". Entries keep the category, never its name.
 */
export type CategoryKind = "safe_drop" | "payout";
export interface CategoryChange { readonly action: "added" | "renamed" | "removed" | "restored"; readonly was: string | null; readonly now: string | null; readonly by: string; readonly at: string }
export interface CashCategory {
  readonly key: string; readonly kind: CategoryKind; readonly standard: boolean; readonly name: string; readonly removed_at: string | null; readonly removed_by: string | null;
  /** Newest first. */ readonly changes: readonly CategoryChange[];
}
export interface CashCategories {
  readonly can_change: boolean;
  /** The stores where this person may add a category, the one asked about first. */ readonly stores: readonly { readonly id: string; readonly name: string }[];
  readonly items: readonly CashCategory[];
}
export interface CategoryManager { readonly can_edit: boolean; readonly allowed: boolean }
export interface CategoryTotals {
  readonly from: string; readonly through: string; readonly today: string; readonly can_change: boolean;
  /** Cents; null for employee payments this person may not see (they are in no total). */
  readonly items: readonly { readonly key: string; readonly kind: CategoryKind; readonly standard: boolean; readonly name: string; readonly removed: boolean; readonly entries: number; readonly cents: number | null }[];
  readonly safe_drops_cents: number; /** EBT included, as on Daily transactions. */ readonly payouts_cents: number; /** Null where EBT is off. */ readonly ebt_cents: number | null;
}
export interface CategoryEntries {
  readonly key: string; readonly kind: CategoryKind; readonly name: string; readonly removed: boolean; readonly from: string; readonly through: string;
  /** Employee payments this person may not see. */ readonly hidden: boolean; readonly entries: number; readonly cents: number;
  readonly items: readonly { readonly id: string; readonly date: string; readonly occurred_at: string; readonly cents: number; readonly method: "Cash" | "Check" | null; readonly payee: string | null;
    readonly by: string; readonly for_person: string | null; readonly photos: number }[];
}
interface At { readonly sessionId: string; readonly locationId: string }
interface Period { readonly from: string | null; readonly through: string | null }

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const row = (await client.query<{ result: T | null }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Categories unavailable.");
    return row;
  });
}
export const readCashCategories = (pool: DatabasePool, i: At) => call<CashCategories>(pool, "SELECT bm.categories_read($1,$2) AS result", [i.sessionId, i.locationId]);
export const addCashCategory = (pool: DatabasePool, i: { readonly sessionId: string; readonly locationIds: readonly string[]; readonly kind: CategoryKind; readonly name: string }) =>
  call<{ readonly added: readonly { readonly location_id: string; readonly key: string }[] }>(pool, "SELECT bm.categories_add($1,$2::uuid[],$3,$4) AS result", [i.sessionId, [...i.locationIds], i.kind, i.name]);
/** `was`: the name this person saw; a newer name someone else gave is refused, not written over. */
export const renameCashCategory = (pool: DatabasePool, i: At & { readonly key: string; readonly was: string; readonly name: string }) =>
  call<{ readonly key: string; readonly name: string }>(pool, "SELECT bm.categories_rename($1,$2,$3,$4,$5) AS result", [i.sessionId, i.locationId, i.key, i.was, i.name]);
export const removeCashCategory = (pool: DatabasePool, i: At & { readonly key: string; readonly back: boolean }) =>
  call<{ readonly key: string; readonly name: string }>(pool, "SELECT bm.categories_remove($1,$2,$3,$4) AS result", [i.sessionId, i.locationId, i.key, i.back]);
export const readCategoryManager = (pool: DatabasePool, i: At & { readonly membershipId: string }) =>
  call<CategoryManager>(pool, "SELECT bm.category_manager_read($1,$2,$3) AS result", [i.sessionId, i.locationId, i.membershipId]);
export const setCategoryManager = (pool: DatabasePool, i: At & { readonly membershipId: string; readonly allowed: boolean }) =>
  call<CategoryManager>(pool, "SELECT bm.category_manager_set($1,$2,$3,$4) AS result", [i.sessionId, i.locationId, i.membershipId, i.allowed]);
/** Without a period: today, as the store counts days. */
export const readCategoryTotals = (pool: DatabasePool, i: At & Period) =>
  call<CategoryTotals>(pool, "SELECT bm.category_totals($1,$2,$3::date,$4::date) AS result", [i.sessionId, i.locationId, i.from, i.through]);
/** 100 at a time, newest first. */
export const readCategoryEntries = (pool: DatabasePool, i: At & Period & { readonly key: string; readonly skip: number }) =>
  call<CategoryEntries>(pool, "SELECT bm.category_entries($1,$2,$3,$4::date,$5::date,$6) AS result", [i.sessionId, i.locationId, i.key, i.from, i.through, i.skip]);
