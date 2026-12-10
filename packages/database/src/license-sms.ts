import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from './pool.js';
export interface LicenseSmsContact { readonly phone: string | null; readonly verified: boolean; readonly opted_in: boolean; readonly challenge_id: string | null }
export interface LicenseSmsSettings {
  readonly version: number; readonly revision: number;
  readonly recipients: readonly { readonly membership_id: string; readonly name: string; readonly available: boolean; readonly selected: boolean }[];
  readonly deliveries: readonly { readonly status: string; readonly error_code: string | null; readonly created_at: string }[];
}
async function app<T>(pool: DatabasePool, sql: string, args: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async c => { const row = (await c.query<{ result: T }>(sql, [...args])).rows[0]; if (!row) throw Error('Missing SMS result'); return row.result; });
}
async function worker<T>(pool: DatabasePool, sql: string, args: readonly unknown[] = []): Promise<T> {
  return withWorkerTransaction(pool, async c => { const row = (await c.query<{ result: T }>(sql, [...args])).rows[0]; if (!row) throw Error('Missing SMS result'); return row.result; });
}
export const licenseSmsContact = (pool: DatabasePool, sid: string) => app<LicenseSmsContact>(pool, 'SELECT bm.license_sms_contact($1) result', [sid]);
export const requestLicenseSmsPhone = (pool: DatabasePool, sid: string, phone: string, challenge: string, hash: string) => app<boolean>(pool, 'SELECT bm.license_sms_request($1,$2,$3,$4) result', [sid, phone, challenge, hash]);
export const confirmLicenseSmsPhone = (pool: DatabasePool, sid: string, challenge: string, hash: string) => app<boolean>(pool, 'SELECT bm.license_sms_confirm($1,$2,$3) result', [sid, challenge, hash]);
export const disableLicenseSmsPhone = (pool: DatabasePool, sid: string) => app<boolean>(pool, 'SELECT bm.license_sms_disable($1) result', [sid]);
export const licenseSmsSettings = (pool: DatabasePool, input: { sessionId: string; locationId: string; licenseId: string; version?: number; revision?: number; members?: readonly string[] }) =>
  app<LicenseSmsSettings>(pool, 'SELECT bm.license_sms_settings($1,$2,$3,$4,$5::jsonb,$6) result', [input.sessionId, input.locationId, input.licenseId, input.version ?? null, input.members === undefined ? null : JSON.stringify(input.members), input.revision ?? null]);
export const scheduleLicenseSms = (pool: DatabasePool) => worker<boolean>(pool, 'SELECT bm.license_sms_schedule() result');
export type LicenseSmsClaim = { readonly status: 'claimed'; readonly id: string; readonly token: string; readonly phone: string; readonly location_id: string; readonly license_id: string } | { readonly status: 'idle' | 'unknown' | 'suppressed' };
export const claimLicenseSms = (pool: DatabasePool) => worker<LicenseSmsClaim>(pool, 'SELECT bm.license_sms_claim() result');
export const authorizeLicenseSms = (pool: DatabasePool, id: string, token: string) => worker<LicenseSmsClaim>(pool, 'SELECT bm.license_sms_authorize($1,$2) result', [id, token]);
export const settleLicenseSms = (pool: DatabasePool, id: string, token: string, outcome: 'accepted' | 'unknown' | 'suppressed' | 'failed', messageId: string | null) =>
  worker<boolean>(pool, 'SELECT bm.license_sms_settle($1,$2,$3,$4) result', [id, token, outcome, messageId]);
export const receiveLicenseSmsEvent = (pool: DatabasePool, input: { eventId: string; kind: string; messageId: string; occurredAt: string; from: string; to: string; deliveryId: string | null; status: string | null; errorCode: string | null }) =>
  app<boolean>(pool, 'SELECT bm.license_sms_callback($1,$2,$3,$4,$5,$6,$7,$8,$9) result', [input.eventId, input.kind, input.messageId, input.occurredAt, input.from, input.to, input.deliveryId, input.status, input.errorCode]);

export const licenseSmsHealthy = (pool: DatabasePool) => worker<boolean>(pool, 'SELECT bm.license_sms_healthy() result');
