import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";

/** Live register connection (owner, 6 Dec 2026; migration 243). */

export type RegisterState = "on" | "paused" | "off";
export interface RegisterDevice {
  readonly id: string; readonly name: string; readonly agent_version: string; readonly platform: string;
  readonly paired_at: string; readonly last_seen_at: string; readonly online: boolean;
  readonly last_status: Record<string, unknown> | null; readonly last_error: string | null; readonly removed_at: string | null;
}
export interface RegisterConnection {
  readonly id: string; readonly system: string; readonly collector: string; readonly label: string; readonly state: RegisterState;
  readonly settings: Record<string, string | number>; readonly secret_names: readonly string[]; readonly version: number;
  readonly created_at: string; readonly updated_at: string; readonly pairing_code_expires_at: string | null;
  readonly devices: readonly RegisterDevice[];
  readonly activity: readonly { readonly at: string; readonly kind: string; readonly detail: string | null; readonly by: string | null }[];
  readonly today_count: number; readonly last_received_at: string | null;
}
export interface RegisterPage { readonly location_name: string; readonly today: string; readonly connections: readonly RegisterConnection[]; readonly created_id?: string }
export interface RegisterDeviceContext {
  readonly device_id: string; readonly connection_id: string; readonly system: string; readonly collector: string; readonly state: RegisterState;
  readonly settings: Record<string, string | number>; readonly secrets_enc: string | null; readonly location_name: string;
}
export interface RegisterReceiveDoc {
  readonly key: string; readonly hash: string; readonly problem: string | null; readonly transactions: readonly unknown[];
  /** Internal server parser assertion; never accepted directly from a connector HTTP body. */
  readonly validation_profile?: "strict-v1";
}
export interface RegisterReceiveResult { readonly state: RegisterState; readonly accepted: readonly string[]; readonly added: number; readonly duplicates: number }
export interface RegisterDay {
  readonly date: string; readonly today: string; readonly timezone: string; readonly connected: boolean; readonly devices_online: number;
  readonly last_received_at: string | null;
  readonly totals: { readonly sales: number; readonly refunds: number; readonly voids: number; readonly no_sales: number; readonly net_minor: number;
    readonly tax_minor: number; readonly refunds_minor: number; readonly pay_out_minor: number; readonly pay_in_minor: number; readonly safe_drop_minor: number };
  readonly tenders: readonly { readonly type: string; readonly amount_minor: number }[];
  readonly fuel: readonly { readonly grade: string; readonly volume: string; readonly amount_minor: number }[];
  readonly departments: readonly { readonly department: string; readonly count: number; readonly amount_minor: number }[];
  readonly cashiers: readonly { readonly cashier_id: string; readonly sales: number; readonly net_minor: number; readonly refunds: number; readonly voids: number; readonly no_sales: number }[];
  readonly hours: readonly { readonly hour: number; readonly sales: number; readonly net_minor: number }[];
  readonly latest: readonly { readonly id: string; readonly at: string; readonly kind: string; readonly register_id: string | null; readonly cashier_id: string | null;
    readonly total_minor: number; readonly lines: readonly Record<string, unknown>[]; readonly tenders: readonly Record<string, unknown>[] }[];
}

async function one<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const row = (await client.query<{ result: T | null }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Register connection unavailable.");
    return row;
  });
}

export const readRegisterPage = (pool: DatabasePool, sessionId: string, locationId: string) =>
  one<RegisterPage>(pool, "SELECT bm.register_read($1::uuid,$2::uuid) AS result", [sessionId, locationId]);

export const createRegisterConnection = (pool: DatabasePool, input: { sessionId: string; locationId: string; system: string; collector: string; label: string;
  settings: Record<string, string | number>; secretsEnc: string | null; secretNames: readonly string[] }) =>
  one<RegisterPage>(pool, "SELECT bm.register_create($1::uuid,$2::uuid,$3,$4,$5,$6::jsonb,$7,$8::text[]) AS result",
    [input.sessionId, input.locationId, input.system, input.collector, input.label, JSON.stringify(input.settings), input.secretsEnc, input.secretNames]);

export const saveRegisterConnection = (pool: DatabasePool, input: { sessionId: string; locationId: string; connectionId: string; expectedVersion: number;
  label: string; collector: string; settings: Record<string, string | number>; secretsEnc: string | null; secretNames: readonly string[]; state: RegisterState }) =>
  one<RegisterPage>(pool, "SELECT bm.register_save($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7::jsonb,$8,$9::text[],$10) AS result",
    [input.sessionId, input.locationId, input.connectionId, input.expectedVersion, input.label, input.collector, JSON.stringify(input.settings),
      input.secretsEnc, input.secretNames, input.state]);

export const newRegisterPairingCode = (pool: DatabasePool, sessionId: string, locationId: string, connectionId: string, codeHash: string) =>
  one<{ expires_at: string }>(pool, "SELECT bm.register_pairing_code($1::uuid,$2::uuid,$3::uuid,$4) AS result", [sessionId, locationId, connectionId, codeHash]);

export const removeRegisterDevice = (pool: DatabasePool, sessionId: string, locationId: string, connectionId: string, deviceId: string) =>
  one<RegisterPage>(pool, "SELECT bm.register_remove_device($1::uuid,$2::uuid,$3::uuid,$4::uuid) AS result", [sessionId, locationId, connectionId, deviceId]);

export const readRegisterDay = (pool: DatabasePool, sessionId: string, locationId: string, date: string | null) =>
  one<RegisterDay>(pool, "SELECT bm.register_day($1::uuid,$2::uuid,$3::date) AS result", [sessionId, locationId, date]);

export async function readRegisterSecretsEnc(pool: DatabasePool, sessionId: string, locationId: string, connectionId: string): Promise<string | null> {
  return withApplicationTransaction(pool, async (client) =>
    (await client.query<{ result: string | null }>("SELECT bm.register_secrets_enc($1::uuid,$2::uuid,$3::uuid) AS result", [sessionId, locationId, connectionId])).rows[0]?.result ?? null);
}

// --- The store computer -------------------------------------------------------------------------------------------

export const pairRegisterDevice = (pool: DatabasePool, input: { codeHash: string; tokenHash: string; name: string; agentVersion: string; platform: string }) =>
  one<{ device_id: string; connection_id: string; system: string; location_name: string }>(pool,
    "SELECT bm.register_pair($1,$2,$3,$4,$5) AS result", [input.codeHash, input.tokenHash, input.name, input.agentVersion, input.platform]);

export const registerDeviceContext = (pool: DatabasePool, tokenHash: string) =>
  one<RegisterDeviceContext>(pool, "SELECT bm.register_device($1) AS result", [tokenHash]);

/** True means strict parsing is REQUIRED, including while killed/disabled. This is not admission permission.
 * The designation is retained, so a held raw file cannot be retried through a legacy parser after disable.
 * No tenant identifiers or activation controls are returned. Schema263 must precede this application build.
 */
export const readRegisterIntakePolicy = (pool: DatabasePool, tokenHash: string) =>
  one<boolean>(pool, "SELECT bm.register_intake_policy($1) AS result", [tokenHash]);

export const registerHeartbeat = (pool: DatabasePool, input: { tokenHash: string; agentVersion: string; status: Record<string, unknown>; problem: string | null }) =>
  one<{ state: RegisterState }>(pool, "SELECT bm.register_heartbeat($1,$2,$3::jsonb,$4) AS result",
    [input.tokenHash, input.agentVersion, JSON.stringify(input.status), input.problem]);

export const receiveRegisterDocuments = (pool: DatabasePool, tokenHash: string, docs: readonly RegisterReceiveDoc[]) =>
  one<RegisterReceiveResult>(pool, "SELECT bm.register_receive($1,$2::jsonb) AS result", [tokenHash, JSON.stringify(docs)]);
