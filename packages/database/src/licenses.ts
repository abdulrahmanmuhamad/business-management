import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from './pool.js';
import type { StoredDocumentFile } from './documents.js';

export interface LicenseFields {
  readonly name: string; readonly number: string | null; readonly issuer: string | null;
  readonly issue_date: string | null; readonly effective_date: string | null; readonly expiry_date: string | null;
  readonly no_expiration: boolean; readonly licensed_business: string | null; readonly address: string | null; readonly notes: string | null;
  readonly renewal_approach: string | null; readonly renewal_method: 'online' | 'in_person' | 'other';
  readonly renewal_url: string | null; readonly renewal_address: string | null;
}
export interface LicenseReminder { readonly days_before: number; readonly time: string }
export interface LicenseRecipient { readonly membership_id: string; readonly email: boolean; readonly app: boolean }
export interface LicenseRecord {
  readonly id: string; readonly location_id: string; readonly version: number;
  readonly status: 'needs_review' | 'active' | 'expiring_soon' | 'expired' | 'no_expiration';
  readonly fields: LicenseFields; readonly document_id: string | null; readonly document: { readonly id: string; readonly name: string; readonly media_type: string } | null; readonly reminders: readonly LicenseReminder[];
  readonly recipients: readonly LicenseRecipient[]; readonly confirmed: boolean; readonly has_draft: boolean; readonly draft_renewal: boolean;
  readonly current: { readonly fields: LicenseFields; readonly document_id: string | null; readonly reminders: readonly LicenseReminder[];
    readonly recipients: readonly LicenseRecipient[]; readonly cycle: number; readonly confirmed_at: string } | null;
  readonly extraction: { readonly status: 'queued' | 'reading' | 'read' | 'failed' | 'stale'; readonly problem: string | null;
    readonly fields: Partial<LicenseFields> | null } | null;
  readonly history: readonly { readonly version: number; readonly action: string; readonly created_at: string; readonly created_by: string | null;
    readonly fields: LicenseFields; readonly document_id: string | null }[];
  readonly deliveries: readonly { readonly channel: 'email' | 'push'; readonly status: string; readonly scheduled_at: string;
    readonly days_before: number; readonly recipient_name: string }[];
}
export interface LicenseList {
  readonly items: readonly LicenseRecord[]; readonly timezone: string;
  readonly recipients: readonly { readonly membership_id: string; readonly name: string; readonly email_available: boolean }[];
}
async function application<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async client => {
    const value = (await client.query<{ result: T }>(sql, [...values])).rows[0]?.result;
    if (value == null) throw new Error('Licenses unavailable.');
    return value;
  });
}
async function worker<T>(pool: DatabasePool, sql: string, values: readonly unknown[] = []): Promise<T> {
  return withWorkerTransaction(pool, async client => {
    const value = (await client.query<{ result: T }>(sql, [...values])).rows[0]?.result;
    if (value == null) throw new Error('License processing unavailable.');
    return value;
  });
}
export const listLicenses = (pool: DatabasePool, input: { sessionId: string; locationId: string }) =>
  application<LicenseList>(pool, 'SELECT bm.license_list($1,$2) AS result', [input.sessionId, input.locationId]);
export const getLicense = (pool: DatabasePool, input: { sessionId: string; locationId: string; licenseId: string }) =>
  application<LicenseRecord>(pool, 'SELECT bm.license_get($1,$2,$3) AS result', [input.sessionId, input.locationId, input.licenseId]);
export function saveLicense(pool: DatabasePool, input: { sessionId: string; locationId: string; licenseId: string | null;
  expectedVersion: number | null; documentId: string | null; fields: LicenseFields; reminders: readonly LicenseReminder[];
  recipients: readonly LicenseRecipient[]; confirm: boolean; renewal: boolean; key: string }) {
  return application<LicenseRecord>(pool, 'SELECT bm.license_save($1,$2,$3,$4::jsonb,$5) AS result', [input.sessionId, input.locationId, input.licenseId,
    JSON.stringify({ expected_version: input.expectedVersion, document_id: input.documentId, fields: input.fields, reminders: input.reminders,
      recipients: input.recipients, confirm: input.confirm, renewal: input.renewal }), input.key]);
}
export const readLicenseDocument = (pool: DatabasePool, input: { sessionId: string; locationId: string; licenseId: string; documentId: string }) =>
  application<StoredDocumentFile>(pool, 'SELECT bm.license_document($1,$2,$3,$4) AS result', [input.sessionId, input.locationId, input.licenseId, input.documentId]);
export interface LicenseReadingClaim {
  readonly status: 'claimed'; readonly id: string; readonly license_id: string; readonly token: string; readonly tenant_id: string;
  readonly document: { readonly object_id: string; readonly storage_key: string; readonly provider_object_version: string | null;
    readonly byte_size: number; readonly sha256: string; readonly media_type: string; readonly name: string };
}
export interface LicenseReading {
  readonly ok: boolean; readonly problem: 'wrong_paper' | 'unreadable' | null;
  readonly fields: { readonly name: string | null; readonly number: string | null; readonly issuer: string | null;
    readonly issue_date: string | null; readonly effective_date: string | null; readonly expiry_date: string | null;
    readonly no_expiration: boolean | null; readonly licensed_business: string | null; readonly address: string | null; readonly notes: string | null } | null;
}
export const claimLicenseReading = (pool: DatabasePool) => worker<LicenseReadingClaim | { status: 'idle' }>(pool, 'SELECT bm.license_read_claim() AS result');
export const authorizeLicenseReading = (pool: DatabasePool, input: { id: string; token: string }) =>
  worker<LicenseReadingClaim | { status: 'suppressed' }>(pool, 'SELECT bm.license_read_authorize($1,$2) AS result', [input.id, input.token]);
export const settleLicenseReading = (pool: DatabasePool, input: { id: string; token: string; reading: LicenseReading }) =>
  worker<{ status: 'read' | 'failed' | 'stale' | 'retryable' }>(pool, 'SELECT bm.license_read_settle($1,$2,$3::jsonb) AS result', [input.id, input.token, JSON.stringify(input.reading)]);
export const scheduleDueLicenseReminders = (pool: DatabasePool) => worker<{ status: 'idle' | 'processed' }>(pool, 'SELECT bm.license_reminders_schedule() AS result');
export interface LicenseReminderDelivery {
  readonly status: 'claimed'; readonly id: string; readonly token: string; readonly channel: 'email' | 'push'; readonly email: string | null;
  readonly subscription: { readonly endpoint: string; readonly keys: { readonly p256dh: string; readonly auth: string } } | null;
  readonly license_id: string; readonly location_id: string; readonly location_name: string; readonly license_name: string;
  readonly expiry_date: string; readonly days_before: number;
}
export const claimLicenseReminderDelivery = (pool: DatabasePool) => worker<LicenseReminderDelivery | { status: 'idle' | 'unknown' | 'suppressed' }>(pool, 'SELECT bm.license_delivery_claim() AS result');
export const authorizeLicenseReminderDelivery = (pool: DatabasePool, input: { id: string; token: string }) =>
  worker<LicenseReminderDelivery | { status: 'suppressed' }>(pool, 'SELECT bm.license_delivery_authorize($1,$2) AS result', [input.id, input.token]);
export const settleLicenseReminderDelivery = (pool: DatabasePool, input: { id: string; token: string;
  outcome: 'accepted' | 'retryable' | 'invalid_endpoint' | 'unknown' | 'unconfigured' }) =>
  worker<boolean>(pool, 'SELECT bm.license_delivery_settle($1,$2,$3) AS result', [input.id, input.token, input.outcome]);

export const licenseReminderDeliveryHealthy = (pool: DatabasePool) => worker<boolean>(pool, 'SELECT bm.license_delivery_healthy() AS result');
