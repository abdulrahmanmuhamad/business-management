import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from "./pool.js";

/** QuickBooks Online (owner, 21 Nov 2026; migration 172). Tokens and the app secret are encrypted by the caller. */

export type QbEnvironmentName = "sandbox" | "production";
export interface QbConnectionView {
  readonly id?: string; readonly status: "active" | "reconnect"; readonly company_name: string | null; readonly environment: QbEnvironmentName;
  readonly connected_at: string; readonly connected_by: string | null; readonly last_error: string | null;
}
export interface QbChangeView { readonly date: string; readonly effect: string | null; readonly changed_at: string }
export interface QbSendView {
  readonly id: string; readonly month: string; readonly kind: "month" | "change"; readonly status: "sending" | "sent" | "failed";
  readonly started_at: string; readonly finished_at: string | null; readonly counts: Record<string, number | string[] | undefined>;
  readonly error: string | null; readonly automatic: boolean; readonly changed_after: readonly QbChangeView[] | null;
}
export interface QbLocationView {
  readonly id: string; readonly name: string;
  readonly settings: { readonly entry_per: "day" | "month"; readonly auto_send: boolean; readonly send_from: string | null;
    readonly accounts: Record<string, { readonly name: string; readonly id: string | null }>; readonly updated_at: string } | null;
  readonly connection: QbConnectionView | null;
  readonly month: { readonly month: string; readonly over: boolean; readonly closed: boolean; readonly closes_at: string };
  readonly approval: QbApprovalView; readonly waiting: QbWaitingView | null;
  readonly sends: readonly QbSendView[];
  readonly export: { readonly downloaded_at: string; readonly kind: string; readonly changed_after: readonly QbChangeView[] } | null;
}
export interface QbAccountantPage {
  readonly month: string; readonly areas: readonly string[]; readonly app: { readonly environment: QbEnvironmentName } | null;
  /** Sending and change-only files are paused until sending is rebuilt (migration 173). */
  readonly sending_paused: boolean; readonly change_files_paused: boolean;
  readonly locations: readonly QbLocationView[];
}
export interface QbKeys {
  readonly connection_id: string; readonly location_id: string; readonly environment: QbEnvironmentName; readonly realm_id: string; readonly status: string;
  readonly access_enc: string; readonly refresh_enc: string; readonly access_expires_at: string | null; readonly client_id: string; readonly client_secret_enc: string;
}
export interface QbRevoke { readonly refresh_enc: string | null; readonly environment: QbEnvironmentName; readonly client_id: string; readonly client_secret_enc: string }
export interface QbOwnerPage {
  readonly app: { readonly environment: QbEnvironmentName; readonly client_id_hint: string; readonly updated_at: string; readonly updated_by: string | null } | null;
  readonly locations: readonly { readonly id: string; readonly name: string; readonly connection: QbConnectionView | null;
    readonly approval: { readonly approved: boolean; readonly connected_realm: string | null; readonly approved_realm: string | null; readonly approved_company: string | null; readonly approved_at: string | null };
    readonly last_sent: { readonly month: string; readonly finished_at: string } | null }[];
}
export interface QbSendStart { readonly send_id: string; readonly connection_id?: string; readonly entries: Record<string, { readonly qb_id: string; readonly sync_token: string; readonly hash: string; readonly doc?: string | null }> }
/** The corrections a send would make, waiting for the accountant (migration 176). */
export interface QbPlanView { readonly hash?: string; readonly create: readonly string[]; readonly update: readonly string[]; readonly remove: readonly string[]; readonly unchanged: number }
export interface QbApprovalView { readonly approved: boolean; readonly approved_company: string | null; readonly approved_at: string | null }
export interface QbWaitingView { readonly send_id: string; readonly plan_hash: string; readonly plan: QbPlanView | null; readonly at: string; readonly automatic: boolean }
export interface QbTokenSave { readonly access_enc: string | null; readonly refresh_enc: string | null; readonly access_expires: Date | null; readonly refresh_expires: Date | null; readonly broken: string | null }

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => (await client.query<{ value: T }>(sql, [...values])).rows[0]?.value as T);
}
async function work<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withWorkerTransaction(pool, async (client) => (await client.query<{ value: T }>(sql, [...values])).rows[0]?.value as T);
}

// The accountant.
export const readQuickbooksPage = (pool: DatabasePool, sessionId: string, month: string) =>
  call<QbAccountantPage>(pool, "SELECT bm.accountant_qb($1::uuid,$2::date) AS value", [sessionId, month]);
export const readQuickbooksSource = (pool: DatabasePool, sessionId: string, locationId: string, from: string, through: string) =>
  call<Record<string, unknown>>(pool, "SELECT bm.accountant_qb_source($1::uuid,$2::uuid,$3::date,$4::date) AS value", [sessionId, locationId, from, through]);
export const saveQuickbooksSettings = (pool: DatabasePool, i: { readonly sessionId: string; readonly locationId: string;
  readonly accounts: Record<string, { readonly name: string; readonly id?: string | null }>; readonly entryPer: "day" | "month"; readonly autoSend: boolean }) =>
  call<QbLocationView>(pool, "SELECT bm.accountant_qb_save($1::uuid,$2::uuid,$3::jsonb,$4::text,$5::boolean) AS value",
    [i.sessionId, i.locationId, JSON.stringify(i.accounts), i.entryPer, i.autoSend]);
export const readQuickbooksApp = (pool: DatabasePool, sessionId: string) =>
  call<{ readonly environment: QbEnvironmentName; readonly client_id: string; readonly client_secret_enc: string } | null>(pool, "SELECT bm.accountant_qb_app($1::uuid) AS value", [sessionId]);
export const startQuickbooksConnect = (pool: DatabasePool, sessionId: string, locationId: string, stateHash: string) =>
  call<{ readonly environment: QbEnvironmentName; readonly client_id: string }>(pool, "SELECT bm.accountant_qb_connect_start($1::uuid,$2::uuid,$3::text) AS value", [sessionId, locationId, stateHash]);
export const finishQuickbooksConnect = (pool: DatabasePool, sessionId: string, stateHash: string) =>
  call<{ readonly location_id: string; readonly environment: QbEnvironmentName; readonly client_id: string; readonly client_secret_enc: string }>(
    pool, "SELECT bm.accountant_qb_connect_finish($1::uuid,$2::text) AS value", [sessionId, stateHash]);
export const saveQuickbooksConnection = (pool: DatabasePool, i: { readonly sessionId: string; readonly locationId: string; readonly environment: QbEnvironmentName;
  readonly realmId: string; readonly company: string | null; readonly accessEnc: string; readonly refreshEnc: string; readonly accessExpires: Date; readonly refreshExpires: Date | null }) =>
  call<QbLocationView>(pool, "SELECT bm.accountant_qb_connected($1::uuid,$2::uuid,$3::text,$4::text,$5::text,$6::text,$7::text,$8::timestamptz,$9::timestamptz) AS value",
    [i.sessionId, i.locationId, i.environment, i.realmId, i.company, i.accessEnc, i.refreshEnc, i.accessExpires.toISOString(), i.refreshExpires?.toISOString() ?? null]);
export const readQuickbooksKeys = (pool: DatabasePool, sessionId: string, locationId: string) =>
  call<QbKeys | null>(pool, "SELECT bm.accountant_qb_keys($1::uuid,$2::uuid) AS value", [sessionId, locationId]);
export async function saveQuickbooksTokens(pool: DatabasePool, sessionId: string, connectionId: string, t: QbTokenSave): Promise<void> {
  await call(pool, "SELECT bm.accountant_qb_tokens($1::uuid,$2::uuid,$3::text,$4::text,$5::timestamptz,$6::timestamptz,$7::text) AS value",
    [sessionId, connectionId, t.access_enc, t.refresh_enc, t.access_expires?.toISOString() ?? null, t.refresh_expires?.toISOString() ?? null, t.broken]);
}
export const disconnectQuickbooks = (pool: DatabasePool, sessionId: string, locationId: string) =>
  call<Partial<QbRevoke>>(pool, "SELECT bm.accountant_qb_disconnect($1::uuid,$2::uuid) AS value", [sessionId, locationId]);
export const beginQuickbooksSend = (pool: DatabasePool, sessionId: string, locationId: string, month: string, kind: "month" | "change") =>
  call<QbSendStart & { readonly connection_id: string; readonly source: Record<string, unknown> }>(pool, "SELECT bm.accountant_qb_send_begin($1::uuid,$2::uuid,$3::date,$4::text) AS value", [sessionId, locationId, month, kind]);
export async function saveQuickbooksEntry(pool: DatabasePool, i: { readonly sessionId: string; readonly locationId: string; readonly connectionId: string; readonly month: string;
  readonly key: string; readonly qbId: string | null; readonly sync: string; readonly hash: string; readonly doc: string | null }): Promise<void> {
  await call(pool, "SELECT bm.accountant_qb_entry_saved($1::uuid,$2::uuid,$3::uuid,$4::date,$5::text,$6::text,$7::text,$8::text,$9::text) AS value",
    [i.sessionId, i.locationId, i.connectionId, i.month, i.key, i.qbId, i.sync, i.hash, i.doc]);
}
/** Notes that the running send's list of corrections was shown (waiting) or approved by the accountant who sent it. */
export async function noteQuickbooksPlan(pool: DatabasePool, sessionId: string, locationId: string, sendId: string, planHash: string, waiting: boolean): Promise<void> {
  await call(pool, "SELECT bm.accountant_qb_send_plan($1::uuid,$2::uuid,$3::uuid,$4::text,$5::boolean) AS value", [sessionId, locationId, sendId, planHash, waiting]);
}
/** True when this accountant was shown exactly this list in the last hour. */
export const quickbooksPlanShown = (pool: DatabasePool, sessionId: string, locationId: string, month: string, planHash: string) =>
  call<boolean>(pool, "SELECT bm.accountant_qb_plan_shown($1::uuid,$2::uuid,$3::date,$4::text) AS value", [sessionId, locationId, month, planHash]);
export async function endQuickbooksSend(pool: DatabasePool, sessionId: string, locationId: string, sendId: string, ok: boolean, counts: object, error: string | null): Promise<void> {
  await call(pool, "SELECT bm.accountant_qb_send_end($1::uuid,$2::uuid,$3::uuid,$4::boolean,$5::jsonb,$6::text) AS value",
    [sessionId, locationId, sendId, ok, JSON.stringify(counts), error]);
}
export const readQuickbooksExport = (pool: DatabasePool, sessionId: string, locationId: string, month: string) =>
  call<{ readonly entries: Record<string, unknown>; readonly downloaded_at: string } | null>(pool, "SELECT bm.accountant_qb_export($1::uuid,$2::uuid,$3::date) AS value", [sessionId, locationId, month]);
export async function noteQuickbooksExport(pool: DatabasePool, sessionId: string, locationId: string, month: string, kind: "month" | "change", entries: object): Promise<void> {
  await call(pool, "SELECT bm.accountant_qb_exported($1::uuid,$2::uuid,$3::date,$4::text,$5::jsonb) AS value", [sessionId, locationId, month, kind, JSON.stringify(entries)]);
}

// The owner.
export const readQuickbooksOwner = (pool: DatabasePool, sessionId: string) =>
  call<QbOwnerPage>(pool, "SELECT bm.qb_owner_read($1::uuid) AS value", [sessionId]);
export const saveQuickbooksApp = (pool: DatabasePool, i: { readonly sessionId: string; readonly environment: QbEnvironmentName; readonly clientId: string | null; readonly secretEnc: string | null }) =>
  call<{ readonly revoke: readonly QbRevoke[]; readonly page: QbOwnerPage }>(pool, "SELECT bm.qb_owner_save($1::uuid,$2::text,$3::text,$4::text) AS value",
    [i.sessionId, i.environment, i.clientId === "" ? null : i.clientId, i.secretEnc]);
export const approveQuickbooksCompany = (pool: DatabasePool, sessionId: string, locationId: string, realmId: string) =>
  call<QbOwnerPage>(pool, "SELECT bm.qb_owner_approve($1::uuid,$2::uuid,$3::text) AS value", [sessionId, locationId, realmId]);
export const withdrawQuickbooksApproval = (pool: DatabasePool, sessionId: string, locationId: string) =>
  call<QbOwnerPage>(pool, "SELECT bm.qb_owner_unapprove($1::uuid,$2::uuid) AS value", [sessionId, locationId]);
export const ownerDisconnectQuickbooks = (pool: DatabasePool, sessionId: string, locationId: string) =>
  call<{ readonly revoke: QbRevoke | null; readonly page: QbOwnerPage }>(pool, "SELECT bm.qb_owner_disconnect($1::uuid,$2::uuid) AS value", [sessionId, locationId]);

// The worker.
export interface QbDue { readonly tenant_id: string; readonly connection_id: string; readonly location_id: string; readonly month: string; readonly areas: readonly string[] }
export const readQuickbooksDue = (pool: DatabasePool) => work<QbDue[]>(pool, "SELECT bm.qb_worker_due() AS value", []);
export const beginQuickbooksWorkerSend = (pool: DatabasePool, tenantId: string, connectionId: string, month: string) =>
  work<(QbSendStart & { readonly keys: QbKeys; readonly source: Record<string, unknown> }) | null>(pool, "SELECT bm.qb_worker_month($1::uuid,$2::uuid,$3::date) AS value",
    [tenantId, connectionId, month]);
export async function saveQuickbooksWorkerEntry(pool: DatabasePool, i: { readonly tenantId: string; readonly connectionId: string; readonly month: string;
  readonly key: string; readonly qbId: string | null; readonly sync: string; readonly hash: string; readonly doc: string | null }): Promise<void> {
  await work(pool, "SELECT bm.qb_entry_saved($1::uuid,$2::uuid,$3::date,$4::text,$5::text,$6::text,$7::text,$8::text) AS value",
    [i.tenantId, i.connectionId, i.month, i.key, i.qbId, i.sync, i.hash, i.doc]);
}
/** The worker stopped on corrections only the accountant may approve. */
export async function noteQuickbooksWorkerPlan(pool: DatabasePool, tenantId: string, sendId: string, planHash: string): Promise<void> {
  await work(pool, "SELECT bm.qb_worker_send_plan($1::uuid,$2::uuid,$3::text) AS value", [tenantId, sendId, planHash]);
}
export async function endQuickbooksWorkerSend(pool: DatabasePool, tenantId: string, sendId: string, ok: boolean, counts: object, error: string | null): Promise<void> {
  await work(pool, "SELECT bm.qb_send_end($1::uuid,$2::uuid,$3::boolean,$4::jsonb,$5::text) AS value", [tenantId, sendId, ok, JSON.stringify(counts), error]);
}
export async function saveQuickbooksWorkerTokens(pool: DatabasePool, tenantId: string, connectionId: string, t: QbTokenSave): Promise<void> {
  await work(pool, "SELECT bm.qb_tokens_saved($1::uuid,$2::uuid,$3::text,$4::text,$5::timestamptz,$6::timestamptz,$7::text) AS value",
    [tenantId, connectionId, t.access_enc, t.refresh_enc, t.access_expires?.toISOString() ?? null, t.refresh_expires?.toISOString() ?? null, t.broken]);
}
