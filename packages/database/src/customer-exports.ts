import type { QueryConfig } from "pg";
import type { DatabasePool, TenantClient } from "./pool.js";
import { databaseErrorCode, withApplicationTransaction, withWorkerTransaction } from "./pool.js";

export type CustomerExportState = "queued" | "preparing" | "ready" | "failed" | "authorization_lost";
export interface CustomerExportRecord {
  readonly id: string;
  readonly request_key: string;
  readonly state: CustomerExportState;
  readonly format_version: 1;
  readonly attempts: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly error_code: CustomerExportFailure | null;
  readonly byte_size: string | null;
  readonly sha256: string | null;
  readonly download_path: string | null;
}
/** Public current availability. The database record retains the original
 * completed receipt; HTTP only advertises ready after physical verification. */
export interface CustomerExportReceipt extends Omit<CustomerExportRecord,"state"|"error_code"> {
  readonly state: CustomerExportState | "prepared" | "unavailable";
  readonly error_code: CustomerExportFailure | "ARTIFACT_UNAVAILABLE" | null;
}
export interface CustomerExportClaim {
  readonly tenant_id: string;
  readonly id: string;
  readonly token: string;
  readonly attempt: number;
}
export interface CustomerExportCoverage {
  readonly relation: string;
  readonly scope: "tenant" | "tenant_header" | "member_profiles" | "global_reference" | "own_user" | "own_membership" | "excluded";
  readonly reason: string;
  readonly excluded_fields: readonly string[];
  readonly row_count: string;
  readonly columns: readonly { readonly name: string; readonly type: string }[];
}
export interface CustomerExportSnapshot {
  readonly tenant_id: string;
  readonly export_id: string;
  readonly snapshot_at: string;
  readonly snapshot_id: string;
  readonly schema_head: string;
  readonly coverage: readonly CustomerExportCoverage[];
  readonly rows_count: string;
  readonly bytes_count: string;
  readonly maximum_bytes: string;
  readonly files_count: string;
  readonly files_bytes: string;
  readonly migrations: readonly { readonly name: string; readonly sha256: string }[];
}
export interface CustomerExportFile {
  readonly kind: "evidence" | "document";
  readonly object_id: string;
  readonly object_version: number;
  readonly storage_provider: string;
  readonly storage_key: string;
  readonly provider_object_version: string | null;
  readonly byte_size: string;
  readonly sha256: string;
}

async function json<T>(client: TenantClient, sql: string, values: readonly unknown[] = []): Promise<T> {
  const result = (await client.query<{ result: T }>(sql, [...values])).rows[0]?.result;
  if (result === undefined) throw new Error("Customer export command returned no result.");
  return result;
}
export function requestCustomerExport(pool: DatabasePool, input: { readonly sessionId: string; readonly tenantId: string; readonly idempotencyKey: string; readonly formatVersion: 1 }): Promise<CustomerExportRecord> {
  return withApplicationTransaction(pool, client => json(client, "SELECT bm.customer_export_request($1,$2,$3,$4) AS result", [input.sessionId, input.tenantId, input.idempotencyKey, input.formatVersion]));
}
export function listCustomerExports(pool: DatabasePool, sessionId: string, tenantId: string): Promise<{ readonly items: readonly CustomerExportRecord[] }> {
  return withApplicationTransaction(pool, client => json(client, "SELECT bm.customer_export_read($1,$2,NULL,'status') AS result", [sessionId, tenantId]));
}
export function readCustomerExport(pool: DatabasePool, sessionId: string, tenantId: string, exportId: string): Promise<CustomerExportRecord> {
  return withApplicationTransaction(pool, client => json(client, "SELECT bm.customer_export_read($1,$2,$3,'status') AS result", [sessionId, tenantId, exportId]));
}
/** Server-only storage identity; never return the artifact token in an HTTP JSON response. */
export function authorizeCustomerExportDownload(pool: DatabasePool, sessionId: string, tenantId: string, exportId: string): Promise<CustomerExportRecord & { readonly tenant_id: string; readonly artifact_token: string }> {
  return withApplicationTransaction(pool, client => json(client, "SELECT bm.customer_export_read($1,$2,$3,'download') AS result", [sessionId, tenantId, exportId]));
}
/** Server-only physical availability identity; checking status is not a download audit. */
export function inspectCustomerExportArtifact(pool: DatabasePool, sessionId: string, tenantId: string, exportId: string): Promise<CustomerExportRecord & { readonly tenant_id: string; readonly artifact_token: string }> {
  return withApplicationTransaction(pool, client => json(client, "SELECT bm.customer_export_read($1,$2,$3,'artifact_check') AS result", [sessionId, tenantId, exportId]));
}
export function claimCustomerExport(pool: DatabasePool): Promise<{ readonly status: "idle" } | ({ readonly status: "claimed" } & CustomerExportClaim)> {
  return withWorkerTransaction(pool, client => json(client, "SELECT bm.customer_export_claim() AS result"));
}
export function heartbeatCustomerExport(pool: DatabasePool, claim: CustomerExportClaim): Promise<boolean> {
  return withWorkerTransaction(pool, client => json(client, "SELECT bm.customer_export_heartbeat($1,$2) AS result", [claim.id, claim.token]));
}

/** One bounded capture transaction freezes data and immutable file references.
 * Principal rows stay locked for this database-only operation. File streaming
 * happens later, with fresh authorization checks in independent transactions.
 */
export async function captureCustomerExportSnapshot(pool: DatabasePool, claim: CustomerExportClaim,maximumBytes=2_147_483_648n): Promise<CustomerExportSnapshot> {
  if(maximumBytes<1n||maximumBytes>1_099_511_627_776n)throw new RangeError("Customer export capture limit is invalid.");
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ; SET LOCAL ROLE bm_worker; SET LOCAL statement_timeout='120s'");
    const response = await client.query<{ result: CustomerExportSnapshot }>({
      text: "SELECT bm.customer_export_snapshot($1,$2,$3::bigint) AS result", values: [claim.id, claim.token,maximumBytes.toString()], query_timeout: 120_500
    } as QueryConfig & { readonly query_timeout: number });
    const result = response.rows[0]?.result;
    if (result === undefined) throw new Error("Customer export snapshot returned no result.");
    await client.query("COMMIT");
    return result;
  } catch (error) {
    discard = databaseErrorCode(error) === "57014" || error instanceof Error && error.message === "Query read timeout";
    if (!discard) await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally { client.release(discard); }
}
export function readCustomerExportChunk(pool: DatabasePool, claim: CustomerExportClaim, relation: string, ordinal = "1", offset = "0") {
  return withWorkerTransaction(pool, async client => {
    const result = (await client.query<{ bytes: Buffer | null; next_ordinal: string; next_offset: string; done: boolean }>(
      "SELECT * FROM bm.customer_export_chunk($1,$2,$3,$4::bigint,$5::bigint)", [claim.id, claim.token, relation, ordinal, offset])).rows[0];
    if (result === undefined) throw new Error("Customer export chunk returned no result.");
    return result;
  });
}
export function readCustomerExportFiles(pool: DatabasePool, claim: CustomerExportClaim, after?: CustomerExportFile): Promise<{ readonly items: readonly CustomerExportFile[] }> {
  return withWorkerTransaction(pool, client => json(client, "SELECT bm.customer_export_file_page($1,$2,$3,$4,$5) AS result",
    [claim.id, claim.token, after?.kind ?? null, after?.object_id ?? null, after?.object_version ?? null]));
}
export function finishCustomerExport(pool: DatabasePool, claim: CustomerExportClaim, input: { readonly byteSize: bigint; readonly sha256: string; readonly manifest: Readonly<Record<string, unknown>> }): Promise<CustomerExportRecord> {
  return withWorkerTransaction(pool, client => json(client, "SELECT bm.customer_export_finish($1,$2,$3::bigint,$4,$5::jsonb) AS result",
    [claim.id, claim.token, input.byteSize.toString(), input.sha256, JSON.stringify(input.manifest)]));
}
export type CustomerExportFailure = "AUTHORIZATION_LOST" | "INTEGRITY_FAILURE" | "PROVIDER_UNAVAILABLE" | "SCHEMA_COVERAGE" | "EXPORT_FAILED" | "SNAPSHOT_FAILED" | "CAPACITY_UNAVAILABLE";
export function failCustomerExport(pool: DatabasePool, claim: CustomerExportClaim, code: CustomerExportFailure): Promise<CustomerExportState> {
  return withWorkerTransaction(pool, client => json(client, "SELECT bm.customer_export_fail($1,$2,$3) AS result", [claim.id, claim.token, code]));
}
