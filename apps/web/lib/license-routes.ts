import { randomUUID } from 'node:crypto';
import { databaseErrorCode, getLicense, listLicenses, readLicenseDocument, saveLicense, type LicenseFields, type LicenseReminder, type LicenseRecipient } from '@bm/database';
import { authenticatedContext, policyPool } from './server-context';
import { idempotencyKey, requireSameOrigin, uuidString } from './api-security';
import { consumeBusinessMutationRateLimit } from './business-rate-limit';
import { posJsonRequest, readPosJson } from './pos-api';
import { serveDocument } from './document-routes';

const headers = { 'cache-control': 'no-store, private', pragma: 'no-cache' };
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message: string) => reply({ code, request_id: randomUUID(), message }, status);
const invalid = () => error('INVALID_FIELDS', 422, 'Check the license details, reminder dates and recipients.');
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
function failure(e: unknown) {
  const code = databaseErrorCode(e);
  if (['BM404', 'BM403', '42501', '23503'].includes(code)) return error('NOT_FOUND', 404, 'This license is unavailable.');
  if (['BM409', '23505', '40001', '40P01'].includes(code)) return error('STATE_CONFLICT', 409, 'This license changed. Reload it before saving again. Your typing is kept.');
  if (['BM422', '22P02', '23514', '22003', '22007', '22008'].includes(code)) return invalid();
  return error('UNAVAILABLE', 503, 'Licenses are unavailable right now. Please retry.');
}
type Context = { params: Promise<{ locationId: string; licenseId?: string; documentId?: string }> };
async function session(request: Request) {
  if (request.method !== 'GET' && !requireSameOrigin(request)) return error('FORBIDDEN', 403, 'Reload the page and try again.');
  const current = await authenticatedContext().catch(() => undefined);
  if (current === undefined) return error('UNAVAILABLE', 503, 'Licenses are unavailable right now.');
  if (current === null) return error('UNAUTHENTICATED', 401, 'Sign in to continue.');
  if (current.policy.supportGrantId !== undefined || current.policy.tenantId === undefined) return error('NOT_FOUND', 404, 'Licenses are unavailable here.');
  if (request.method !== 'GET' && !consumeBusinessMutationRateLimit({ actorUserId: current.session.user.id, tenantId: current.policy.tenantId, operation: 'documents.write' }).allowed)
    return error('RATE_LIMITED', 429, 'Wait a moment before trying again.');
  return { sessionId: current.session.session.id };
}
const FIELD_LIMITS: Record<string, number> = { name: 200, number: 200, issuer: 300, issue_date: 10, effective_date: 10, expiry_date: 10,
  licensed_business: 300, address: 1000, notes: 4000, renewal_approach: 4000, renewal_url: 2000, renewal_address: 1000 };
function fieldsValid(value: unknown): value is LicenseFields {
  if (!object(value) || Object.keys(value).some(key => !Object.hasOwn(FIELD_LIMITS, key) && !['no_expiration', 'renewal_method'].includes(key))) return false;
  if (typeof value.name !== 'string' || typeof value.no_expiration !== 'boolean' || !['online', 'in_person', 'other'].includes(String(value.renewal_method))) return false;
  for (const [key, max] of Object.entries(FIELD_LIMITS)) if (value[key] !== null && (typeof value[key] !== 'string' || value[key].length > max)) return false;
  for (const key of ['issue_date', 'effective_date', 'expiry_date']) {
    const date = value[key];
    if (date !== null && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date) || !Number.isFinite(Date.parse(`${date}T12:00:00Z`)) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date)) return false;
  }
  if (value.renewal_url !== null && value.renewal_url !== '') {
    try { const url = new URL(String(value.renewal_url)); if (url.protocol !== 'https:' || url.username || url.password) return false; } catch { return false; }
  }
  return true;
}
function remindersValid(value: unknown): value is LicenseReminder[] {
  return Array.isArray(value) && value.length <= 3 && value.every(item => object(item) && Object.keys(item).sort().join(',') === 'days_before,time'
    && Number.isSafeInteger(item.days_before) && Number(item.days_before) >= 0 && Number(item.days_before) <= 3650 && typeof item.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(item.time))
    && new Set(value.map(item => (item as LicenseReminder).days_before)).size === value.length;
}
function recipientsValid(value: unknown): value is LicenseRecipient[] {
  return Array.isArray(value) && value.length <= 100 && value.every(item => object(item) && Object.keys(item).sort().join(',') === 'app,email,membership_id'
    && uuidString(item.membership_id) !== null && typeof item.email === 'boolean' && typeof item.app === 'boolean' && (item.email || item.app))
    && new Set(value.map(item => (item as LicenseRecipient).membership_id)).size === value.length;
}
export async function licensesGET(request: Request, { params }: Context) {
  const ctx = await session(request); if (ctx instanceof Response) return ctx;
  const locationId = uuidString((await params).locationId);
  if (locationId === null || new URL(request.url).searchParams.size) return error('INVALID_REQUEST', 400, 'Invalid license request.');
  try { return reply(await listLicenses(policyPool(), { ...ctx, locationId })); } catch (e) { return failure(e); }
}
export async function licenseGET(request: Request, { params }: Context) {
  const ctx = await session(request); if (ctx instanceof Response) return ctx;
  const p = await params, locationId = uuidString(p.locationId), licenseId = uuidString(p.licenseId);
  if (locationId === null || licenseId === null || new URL(request.url).searchParams.size) return error('INVALID_REQUEST', 400, 'Invalid license request.');
  try { return reply(await getLicense(policyPool(), { ...ctx, locationId, licenseId })); } catch (e) { return failure(e); }
}
export async function licenseSave(request: Request, { params }: Context) {
  const ctx = await session(request); if (ctx instanceof Response) return ctx;
  const p = await params, locationId = uuidString(p.locationId), licenseId = p.licenseId === undefined ? null : uuidString(p.licenseId), key = idempotencyKey(request);
  if (locationId === null || (p.licenseId !== undefined && licenseId === null) || key === null || new URL(request.url).searchParams.size || !posJsonRequest(request)) return error('INVALID_REQUEST', 400, 'Invalid license request.');
  const b: unknown = await readPosJson(request).catch(() => null);
  if (!object(b) || Object.keys(b).sort().join(',') !== 'confirm,document_id,expected_version,fields,recipients,reminders,renewal'
    || !fieldsValid(b.fields) || !remindersValid(b.reminders) || !recipientsValid(b.recipients) || typeof b.confirm !== 'boolean' || typeof b.renewal !== 'boolean'
    || (b.document_id !== null && uuidString(b.document_id) === null)
    || (licenseId === null ? b.expected_version !== null : !Number.isSafeInteger(b.expected_version) || Number(b.expected_version) < 1)) return invalid();
  try { return reply(await saveLicense(policyPool(), { ...ctx, locationId, licenseId, expectedVersion: b.expected_version as number | null,
    documentId: b.document_id as string | null, fields: b.fields, reminders: b.reminders, recipients: b.recipients, confirm: b.confirm, renewal: b.renewal, key }), licenseId === null ? 201 : 200); }
  catch (e) { return failure(e); }
}
export async function licenseDocumentGET(request: Request, { params }: Context) {
  const ctx = await session(request); if (ctx instanceof Response) return ctx;
  const p = await params, locationId = uuidString(p.locationId), licenseId = uuidString(p.licenseId), documentId = uuidString(p.documentId);
  const query = new URL(request.url).searchParams;
  if (locationId === null || licenseId === null || documentId === null || [...query.keys()].some(key => !['view', 'thumb'].includes(key))) return error('INVALID_REQUEST', 400, 'Invalid license request.');
  const read = () => readLicenseDocument(policyPool(), { ...ctx, locationId, licenseId, documentId });
  try { return await serveDocument(request, await read(), read); } catch (e) { return failure(e); }
}
