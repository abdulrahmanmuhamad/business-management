import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction, withWorkerTransaction } from "./pool.js";

/** Tank gauge connection (owner, 12 Dec 2026; migration 265). */

export type TankGaugeState = "on" | "paused" | "off";
export type TankGaugeMethod = "network" | "serial" | "tunnel" | "cloud";
export type TankProduct = "regular" | "mid" | "premium" | "diesel";
export interface TankGaugeDevice {
  readonly id: string; readonly name: string; readonly agent_version: string; readonly platform: string;
  readonly paired_at: string; readonly last_seen_at: string; readonly online: boolean;
  readonly last_status: Record<string, unknown> | null; readonly last_error: string | null; readonly removed_at: string | null;
}
export interface TankGaugeTank {
  readonly tank: number; readonly product_code: string; readonly product: TankProduct | null; readonly label: string | null;
  readonly read_at: string | null; readonly volume: number | null; readonly ullage: number | null; readonly height: number | null;
  readonly water: number | null; readonly temperature: number | null;
}
export interface TankGaugeConnection {
  readonly id: string; readonly gauge: string; readonly model: string; readonly method: TankGaugeMethod; readonly label: string; readonly state: TankGaugeState;
  readonly settings: Record<string, string | number>; readonly secret_names: readonly string[]; readonly version: number;
  readonly tunnel_address: string | null; readonly read_requested_at: string | null; readonly last_attempt_at: string | null;
  readonly last_read_at: string | null; readonly last_problem: string | null; readonly created_at: string; readonly updated_at: string;
  readonly pairing_code_expires_at: string | null; readonly devices: readonly TankGaugeDevice[]; readonly tanks: readonly TankGaugeTank[];
  readonly activity: readonly { readonly at: string; readonly kind: string; readonly detail: string | null; readonly by: string | null }[];
}
export interface TankGaugePage { readonly location_name: string; readonly connections: readonly TankGaugeConnection[]; readonly created_id?: string }
export interface TankGaugeDeviceContext {
  readonly device_id: string; readonly connection_id: string; readonly gauge: string; readonly model: string; readonly method: TankGaugeMethod;
  readonly state: TankGaugeState; readonly settings: Record<string, string | number>; readonly secrets_enc: string | null; readonly read_now: boolean;
  readonly location_name: string;
}
/** What the app saves from one reading (numbers already parsed). */
export interface TankGaugeStoredReading {
  readonly read_local: string | null;
  readonly tanks: readonly Record<string, unknown>[];
  readonly deliveries: readonly Record<string, unknown>[];
  readonly alarms: readonly { readonly tank: number; readonly code: number; readonly name: string; readonly serious: boolean }[] | null;
}
export interface TankGaugeStoreResult { readonly state: TankGaugeState; readonly tanks: number; readonly deliveries_added: number; readonly alarms_raised: number }
export interface TankGaugeLive {
  readonly connected: boolean; readonly can_manage: boolean; readonly state?: TankGaugeState; readonly method?: TankGaugeMethod; readonly label?: string;
  readonly last_read_at?: string | null; readonly last_problem?: string | null;
  readonly tanks?: readonly { readonly tank: number; readonly product: TankProduct | null; readonly label: string | null; readonly read_at: string | null;
    readonly volume: number | null; readonly tc_volume: number | null; readonly ullage: number | null; readonly height: number | null; readonly water: number | null;
    readonly temperature: number | null; readonly delivery_in_progress: boolean }[];
  readonly deliveries?: readonly { readonly id: string; readonly tank: number; readonly product: TankProduct | null; readonly started_at: string;
    readonly ended_at: string; readonly business_date: string; readonly gallons: number | null; readonly entered: number | null }[];
  readonly alarms?: readonly { readonly id: string; readonly tank: number; readonly product: TankProduct | null; readonly code: number; readonly name: string;
    readonly serious: boolean; readonly first_seen_at: string }[];
}
export type TankGaugeServerClaim =
  | { readonly status: "idle" }
  | { readonly status: "claimed"; readonly tenant_id: string; readonly connection_id: string; readonly token: string; readonly gauge: string; readonly model: string;
      readonly address: string; readonly settings: Record<string, string | number>; readonly secrets_enc: string | null };

async function one<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const row = (await client.query<{ result: T | null }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Tank gauge unavailable.");
    return row;
  });
}
async function worker<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withWorkerTransaction(pool, async (client) => {
    const row = (await client.query<{ result: T | null }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Tank gauge work unavailable.");
    return row;
  });
}

export const readTankGaugePage = (pool: DatabasePool, sessionId: string, locationId: string) =>
  one<TankGaugePage>(pool, "SELECT bm.tank_gauge_read($1::uuid,$2::uuid) AS result", [sessionId, locationId]);

export const createTankGaugeConnection = (pool: DatabasePool, input: { sessionId: string; locationId: string; gauge: string; model: string; method: TankGaugeMethod;
  label: string; settings: Record<string, string | number>; secretsEnc: string | null; secretNames: readonly string[] }) =>
  one<TankGaugePage>(pool, "SELECT bm.tank_gauge_create($1::uuid,$2::uuid,$3,$4,$5,$6,$7::jsonb,$8,$9::text[]) AS result",
    [input.sessionId, input.locationId, input.gauge, input.model, input.method, input.label, JSON.stringify(input.settings), input.secretsEnc, input.secretNames]);

export const saveTankGaugeConnection = (pool: DatabasePool, input: { sessionId: string; locationId: string; connectionId: string; expectedVersion: number;
  model: string; method: TankGaugeMethod; label: string; settings: Record<string, string | number>; secretsEnc: string | null; secretNames: readonly string[];
  state: TankGaugeState }) =>
  one<TankGaugePage>(pool, "SELECT bm.tank_gauge_save($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,$8::jsonb,$9,$10::text[],$11) AS result",
    [input.sessionId, input.locationId, input.connectionId, input.expectedVersion, input.model, input.method, input.label, JSON.stringify(input.settings),
      input.secretsEnc, input.secretNames, input.state]);

export const saveTankGaugeTanks = (pool: DatabasePool, sessionId: string, locationId: string, connectionId: string,
  mapping: readonly { tank: number; product: TankProduct | null; label: string | null }[]) =>
  one<TankGaugePage>(pool, "SELECT bm.tank_gauge_tanks_save($1::uuid,$2::uuid,$3::uuid,$4::jsonb) AS result", [sessionId, locationId, connectionId, JSON.stringify(mapping)]);

export const requestTankGaugeRead = (pool: DatabasePool, sessionId: string, locationId: string, connectionId: string) =>
  one<TankGaugePage>(pool, "SELECT bm.tank_gauge_read_now($1::uuid,$2::uuid,$3::uuid) AS result", [sessionId, locationId, connectionId]);

export const newTankGaugePairingCode = (pool: DatabasePool, sessionId: string, locationId: string, connectionId: string, codeHash: string) =>
  one<{ expires_at: string }>(pool, "SELECT bm.tank_gauge_pairing_code($1::uuid,$2::uuid,$3::uuid,$4) AS result", [sessionId, locationId, connectionId, codeHash]);

export const removeTankGaugeDevice = (pool: DatabasePool, sessionId: string, locationId: string, connectionId: string, deviceId: string) =>
  one<TankGaugePage>(pool, "SELECT bm.tank_gauge_remove_device($1::uuid,$2::uuid,$3::uuid,$4::uuid) AS result", [sessionId, locationId, connectionId, deviceId]);

export async function readTankGaugeSecretsEnc(pool: DatabasePool, sessionId: string, locationId: string, connectionId: string): Promise<string | null> {
  return withApplicationTransaction(pool, async (client) =>
    (await client.query<{ result: string | null }>("SELECT bm.tank_gauge_secrets_enc($1::uuid,$2::uuid,$3::uuid) AS result", [sessionId, locationId, connectionId])).rows[0]?.result ?? null);
}

export const readTankGaugeLive = (pool: DatabasePool, sessionId: string, locationId: string) =>
  one<TankGaugeLive>(pool, "SELECT bm.tank_gauge_live($1::uuid,$2::uuid) AS result", [sessionId, locationId]);

// --- The store computer -------------------------------------------------------------------------------------------

export const pairTankGaugeDevice = (pool: DatabasePool, input: { codeHash: string; tokenHash: string; name: string; agentVersion: string; platform: string }) =>
  one<{ device_id: string; connection_id: string; gauge: string; location_name: string }>(pool,
    "SELECT bm.tank_gauge_pair($1,$2,$3,$4,$5) AS result", [input.codeHash, input.tokenHash, input.name, input.agentVersion, input.platform]);

export const tankGaugeDeviceContext = (pool: DatabasePool, tokenHash: string) =>
  one<TankGaugeDeviceContext>(pool, "SELECT bm.tank_gauge_device($1) AS result", [tokenHash]);

export const tankGaugeHeartbeat = (pool: DatabasePool, input: { tokenHash: string; agentVersion: string; status: Record<string, unknown>; problem: string | null }) =>
  one<{ state: TankGaugeState; read_now: boolean }>(pool, "SELECT bm.tank_gauge_heartbeat($1,$2,$3::jsonb,$4) AS result",
    [input.tokenHash, input.agentVersion, JSON.stringify(input.status), input.problem]);

export const receiveTankGaugeReading = (pool: DatabasePool, tokenHash: string, reading: TankGaugeStoredReading, problem: string | null) =>
  one<TankGaugeStoreResult>(pool, "SELECT bm.tank_gauge_receive($1,$2::jsonb,$3) AS result", [tokenHash, JSON.stringify(reading), problem]);

// --- The worker (secure tunnel) -------------------------------------------------------------------------------------

export const claimTankGaugeServerRead = (pool: DatabasePool, leaseSeconds = 60) =>
  worker<TankGaugeServerClaim>(pool, "SELECT bm.tank_gauge_server_claim($1) AS result", [leaseSeconds]);

export const settleTankGaugeServerRead = (pool: DatabasePool, input: { tenantId: string; connectionId: string; token: string; reading: TankGaugeStoredReading | null; problem: string | null }) =>
  worker<{ status: "settled" | "stale" } & Partial<TankGaugeStoreResult>>(pool, "SELECT bm.tank_gauge_server_settle($1::uuid,$2::uuid,$3::uuid,$4::jsonb,$5) AS result",
    [input.tenantId, input.connectionId, input.token, input.reading === null ? null : JSON.stringify(input.reading), input.problem]);
