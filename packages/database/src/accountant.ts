import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";
import { commandEnrollmentSecret, hashEnrollmentSecret } from "./enrollment.js";

/**
 * Accountant access (owner, 19 Nov 2026; migration 165). The accountant is not a business membership: he reads
 * only through the accountant functions, and every other page and function keeps refusing him.
 */
export const accountantAreas = ["sales", "fuel", "payouts", "receipts", "pay", "cash", "lottery_ebt"] as const;
export type AccountantArea = typeof accountantAreas[number];

export interface AccountantScope {
  readonly legal_entities: readonly string[];
  readonly locations: readonly string[];
  readonly areas: readonly AccountantArea[];
  readonly show_pay_rates: boolean;
  readonly ends_on: string | null;
}

export interface AccountantItem {
  readonly id: string;
  readonly version: number;
  readonly status: "invited" | "active";
  readonly email: string;
  readonly name: string | null;
  readonly areas: readonly AccountantArea[];
  readonly show_pay_rates: boolean;
  readonly ends_on: string | null;
  readonly created_at: string;
  readonly activated_at: string | null;
  readonly invitation: { readonly id: string; readonly version: number; readonly expires_at: string; readonly state: "pending" | "redeemed" | "expired" | "revoked" };
  readonly legal_entities: readonly string[];
  readonly locations: readonly string[];
  readonly sees: readonly string[];
  readonly expired: boolean;
}

export interface AccountantPicker {
  readonly id: string;
  readonly name: string;
  readonly locations: readonly { readonly id: string; readonly name: string }[];
}

export interface AccountantMe {
  readonly accountant: boolean;
  readonly access_id?: string;
  readonly business?: string;
  readonly areas?: readonly AccountantArea[];
  readonly show_pay_rates?: boolean;
  readonly ends_on?: string | null;
  readonly legal_entities?: readonly {
    readonly id: string; readonly name: string;
    readonly locations: readonly { readonly id: string; readonly name: string; readonly timezone: string }[];
  }[];
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const query = await client.query<{ value: T }>(sql, [...values]);
    return query.rows[0]?.value as T;
  });
}

export async function inviteAccountant(pool: DatabasePool, input: {
  readonly sessionId: string; readonly email: string; readonly expiresInHours: number;
  readonly idempotencyKey: string; readonly scope: AccountantScope;
}): Promise<{ readonly id: string; readonly version: number; readonly expires_at: string; readonly accountant_access_id: string; readonly secret: string }> {
  const secret = commandEnrollmentSecret({ sessionId: input.sessionId, email: input.email, role: "accountant",
    expiresInHours: input.expiresInHours, idempotencyKey: input.idempotencyKey });
  const value = await call<{ id: string; version: number; expires_at: string; accountant_access_id: string }>(pool,
    "SELECT bm.accountant_invite($1::uuid,$2::text,$3::integer,$4::text,$5::text,$6::jsonb) AS value",
    [input.sessionId, input.email, input.expiresInHours, hashEnrollmentSecret(secret), input.idempotencyKey, JSON.stringify(input.scope)]);
  if (value === undefined) throw new Error("Accountant invitation was not created.");
  return { ...value, secret };
}

export async function listAccountants(pool: DatabasePool, sessionId: string): Promise<{ readonly items: readonly AccountantItem[]; readonly legal_entities: readonly AccountantPicker[] }> {
  return call(pool, "SELECT bm.accountant_list($1::uuid) AS value", [sessionId]);
}

export async function updateAccountant(pool: DatabasePool, input: {
  readonly sessionId: string; readonly id: string; readonly version: number; readonly scope: AccountantScope;
}): Promise<{ readonly id: string; readonly version: number }> {
  return call(pool, "SELECT bm.accountant_update($1::uuid,$2::uuid,$3::integer,$4::jsonb) AS value",
    [input.sessionId, input.id, input.version, JSON.stringify(input.scope)]);
}

export async function removeAccountant(pool: DatabasePool, input: {
  readonly sessionId: string; readonly id: string; readonly version: number;
}): Promise<{ readonly id: string; readonly version: number }> {
  return call(pool, "SELECT bm.accountant_remove($1::uuid,$2::uuid,$3::integer) AS value", [input.sessionId, input.id, input.version]);
}

export async function readAccountantMe(pool: DatabasePool, sessionId: string): Promise<AccountantMe> {
  return (await call<AccountantMe | undefined>(pool, "SELECT bm.accountant_me($1::uuid) AS value", [sessionId])) ?? { accountant: false };
}

export async function recordAccountantActivity(pool: DatabasePool, sessionId: string, action: "view" | "download", subject: string): Promise<void> {
  await withApplicationTransaction(pool, async (client) => {
    await client.query("SELECT bm.accountant_record($1::uuid,$2::text,$3::text)", [sessionId, action, subject.slice(0, 200)]);
  });
}

export async function readAccountantActivity(pool: DatabasePool, sessionId: string, accessId: string, limit = 50): Promise<{
  readonly items: readonly { readonly action: "view" | "download"; readonly subject: string; readonly at: string }[];
}> {
  return call(pool, "SELECT bm.accountant_activity_read($1::uuid,$2::uuid,$3::integer) AS value", [sessionId, accessId, limit]);
}
