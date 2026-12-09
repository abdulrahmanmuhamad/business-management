import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ context: vi.fn(), pool: vi.fn(), list: vi.fn(), get: vi.fn(), save: vi.fn(), document: vi.fn(), serve: vi.fn(), rate: vi.fn() }));
vi.mock('../../apps/web/lib/server-context.js', () => ({ authenticatedContext: calls.context, policyPool: calls.pool }));
vi.mock('../../apps/web/lib/document-routes.js', () => ({ serveDocument: calls.serve }));
vi.mock('../../apps/web/lib/business-rate-limit.js', () => ({ consumeBusinessMutationRateLimit: calls.rate }));
vi.mock('@bm/database', async (original) => ({
  ...await original<object>(), listLicenses: calls.list, getLicense: calls.get, saveLicense: calls.save, readLicenseDocument: calls.document,
  databaseErrorCode: (error: unknown) => error !== null && typeof error === 'object' && 'code' in error ? error.code : 'UNKNOWN'
}));
import { licenseDocumentGET, licenseGET, licensesGET, licenseSave } from '../../apps/web/lib/license-routes.js';

const actorId = '10000000-0000-4000-8000-000000000001', tenantId = '10000000-0000-4000-8000-000000000002';
const sessionId = '10000000-0000-4000-8000-000000000003', locationId = '10000000-0000-4000-8000-000000000004';
const licenseId = '10000000-0000-4000-8000-000000000005', documentId = '10000000-0000-4000-8000-000000000006';
const membershipId = '10000000-0000-4000-8000-000000000007';
const pool = { synthetic: true }, origin = 'https://business.example.invalid';
const params = (extra: { licenseId?: string; documentId?: string; locationId?: string } = {}) => ({ params: Promise.resolve({ locationId, ...extra }) });
const auth = (policy: object = {}) => ({ session: { user: { id: actorId }, session: { id: sessionId } }, policy: { tenantId, ...policy } });
function body() {
  return { expected_version: null, document_id: documentId, fields: { name: 'Food Permit', number: '000012-A', issuer: 'Synthetic County',
    issue_date: '2026-01-01', effective_date: '2026-01-02', expiry_date: '2027-01-01', no_expiration: false,
    licensed_business: 'Synthetic Business', address: '123 Synthetic Street', notes: null,
    renewal_approach: 'Bring current permit to the office, or renew using the website.', renewal_method: 'online',
    renewal_url: 'https://renewals.example.invalid/permit', renewal_address: '456 Synthetic Office Road' },
    reminders: [{ days_before: 30, time: '09:00' }, { days_before: 15, time: '09:00' }, { days_before: 7, time: '09:00' }],
    recipients: [{ membership_id: membershipId, email: true, app: true }], confirm: true, renewal: false };
}
function request(method = 'GET', value: unknown = body(), extraHeaders: Record<string, string> = {}, query = '') {
  return new Request(`${origin}/api/v1/locations/${locationId}/licenses${query}`, { method,
    headers: { origin, 'sec-fetch-site': 'same-origin', ...(method === 'GET' ? {} : { 'content-type': 'application/json', 'idempotency-key': 'license-synthetic-once' }), ...extraHeaders },
    ...(method === 'GET' ? {} : { body: JSON.stringify(value) }) });
}
function untouched() {
  expect(calls.pool).not.toHaveBeenCalled(); expect(calls.save).not.toHaveBeenCalled(); expect(calls.list).not.toHaveBeenCalled();
  expect(calls.get).not.toHaveBeenCalled(); expect(calls.document).not.toHaveBeenCalled(); expect(calls.serve).not.toHaveBeenCalled();
}

describe('license HTTP authorization and validation boundary', () => {
  beforeEach(() => {
    Object.values(calls).forEach(mock => mock.mockReset());
    vi.stubEnv('BETTER_AUTH_URL', origin);
    calls.context.mockResolvedValue(auth()); calls.pool.mockReturnValue(pool); calls.rate.mockReturnValue({ allowed: true });
    calls.list.mockResolvedValue({ items: [], recipients: [], timezone: 'America/New_York' });
    calls.get.mockResolvedValue({ id: licenseId, version: 2 }); calls.save.mockResolvedValue({ id: licenseId, version: 1 });
    calls.document.mockResolvedValue({ name: 'Synthetic Permit.pdf', object_id: documentId }); calls.serve.mockResolvedValue(new Response('synthetic private bytes'));
  });
  afterEach(() => vi.unstubAllEnvs());

  it('passes only the authenticated session and route scope into reads, with private response headers', async () => {
    const list = await licensesGET(request(), params());
    expect(list.status).toBe(200); expect(list.headers.get('cache-control')).toBe('no-store, private');
    expect(calls.list).toHaveBeenCalledWith(pool, { sessionId, locationId });
    const detail = await licenseGET(request(), params({ licenseId }));
    expect(detail.status).toBe(200); expect(calls.get).toHaveBeenCalledWith(pool, { sessionId, locationId, licenseId });
  });
  it('preserves the license number, user-entered renewal approach and per-recipient channels on create', async () => {
    const value = body(); const result = await licenseSave(request('POST', value), params());
    expect(result.status).toBe(201);
    expect(calls.save).toHaveBeenCalledWith(pool, { sessionId, locationId, licenseId: null, expectedVersion: null, documentId,
      fields: value.fields, reminders: value.reminders, recipients: value.recipients, confirm: true, renewal: false, key: 'license-synthetic-once' });
    expect(calls.rate).toHaveBeenCalledWith({ actorUserId: actorId, tenantId, operation: 'documents.write' });
  });
  it('requires an explicit saved version on update and preserves renewal intent', async () => {
    const value = { ...body(), expected_version: 4, renewal: true, confirm: false };
    expect((await licenseSave(request('PATCH', value), params({ licenseId }))).status).toBe(200);
    expect(calls.save).toHaveBeenCalledWith(pool, expect.objectContaining({ licenseId, expectedVersion: 4, renewal: true, confirm: false }));
  });
  it('rejects cross-origin or cross-site mutation before authentication or database access', async () => {
    for (const headers of [{ origin: 'https://other.example.invalid' }, { 'sec-fetch-site': 'cross-site' }]) {
      expect((await licenseSave(request('POST', body(), headers), params())).status).toBe(403);
    }
    expect(calls.context).not.toHaveBeenCalled(); untouched();
  });
  it('requires login and fails closed when the session service is unavailable', async () => {
    calls.context.mockResolvedValueOnce(null);
    expect((await licensesGET(request(), params())).status).toBe(401);
    calls.context.mockRejectedValueOnce(new Error('private authentication diagnostic'));
    const failed = await licenseSave(request('POST'), params());
    expect(failed.status).toBe(503); expect(await failed.text()).not.toContain('private authentication diagnostic'); untouched();
  });
  it('does not grant platform support or an unselected tenant access to location licenses', async () => {
    calls.context.mockResolvedValueOnce(auth({ supportGrantId: '10000000-0000-4000-8000-000000000099' }));
    expect((await licensesGET(request(), params())).status).toBe(404);
    calls.context.mockResolvedValueOnce(auth({ tenantId: undefined }));
    expect((await licenseSave(request('POST'), params())).status).toBe(404); untouched();
  });
  it('stops a rate-limited mutation before database access', async () => {
    calls.rate.mockReturnValue({ allowed: false });
    expect((await licenseSave(request('POST'), params())).status).toBe(429); untouched();
  });
  it.each(['2026-02-30', '2025-02-29', '2026-04-31', '2026-13-01', '01/02/2026', '2026-1-1'])('rejects impossible or noncanonical date %s', async date => {
    const value = body(); value.fields.expiry_date = date;
    expect((await licenseSave(request('POST', value), params())).status).toBe(422); untouched();
  });
  it('accepts a real leap day and nullable dates without inventing replacements', async () => {
    const value = body(); value.fields.expiry_date = '2028-02-29';
    expect((await licenseSave(request('POST', value), params())).status).toBe(201);
    expect(calls.save).toHaveBeenCalledWith(pool, expect.objectContaining({ fields: expect.objectContaining({ expiry_date: '2028-02-29' }) }));
  });
  it.each(['javascript:alert(1)', 'data:text/html,renew', 'http://renewals.example.invalid', '/renew', 'https://user:password@renewals.example.invalid'])('rejects unsafe renewal URL %s', async url => {
    const value = body(); value.fields.renewal_url = url;
    expect((await licenseSave(request('POST', value), params())).status).toBe(422); untouched();
  });
  it.each([
    [{ days_before: 30, time: '09:00' }, { days_before: 15, time: '09:00' }, { days_before: 7, time: '09:00' }, { days_before: 1, time: '09:00' }],
    [{ days_before: 15, time: '09:00' }, { days_before: 15, time: '10:00' }],
    [{ days_before: -1, time: '09:00' }], [{ days_before: 1.5, time: '09:00' }], [{ days_before: '15', time: '09:00' }],
    [{ days_before: 7, time: '24:00' }], [{ days_before: 7, time: '09:60' }], [{ days_before: 7, time: '9:00' }],
    [{ days_before: 7, time: '09:00', phone: true }]
  ].map(reminders => [reminders]))('rejects invalid reminder schedule %# without calling the database', async reminders => {
    expect((await licenseSave(request('POST', { ...body(), reminders }), params())).status).toBe(422); untouched();
  });
  it.each([
    [{ membership_id: membershipId, email: false, app: false }], [{ membership_id: 'not-a-user', email: true, app: true }],
    [{ membership_id: membershipId, email: 'true', app: true }], [{ membership_id: membershipId, email: true }],
    [{ membership_id: membershipId, email: true, app: true, tenant_id: tenantId }],
    [{ membership_id: membershipId, email: true, app: true }, { membership_id: membershipId, email: false, app: true }]
  ].map(recipients => [recipients]))('rejects invalid or duplicate recipient shape %#', async recipients => {
    expect((await licenseSave(request('POST', { ...body(), recipients }), params())).status).toBe(422); untouched();
  });
  it('rejects missing fields, inherited-name fields and injected tenant/actor authority', async () => {
    const value = body();
    for (const changed of [{ ...value, tenant_id: tenantId }, { ...value, actor_id: actorId },
      { ...value, fields: { ...value.fields, name: undefined } }, { ...value, fields: { ...value.fields, toString: 'not a license field' } },
      { ...value, fields: { ...value.fields, renewal_approach: 'x'.repeat(4001) } }]) {
      expect((await licenseSave(request('POST', changed), params())).status).toBe(422);
    }
    untouched();
  });
  it('requires transport controls, valid route UUIDs and exact create/update preconditions', async () => {
    expect((await licenseSave(request('POST', body(), { 'idempotency-key': '' }), params())).status).toBe(400);
    expect((await licenseSave(request('POST', body(), { 'content-type': 'text/plain' }), params())).status).toBe(400);
    expect((await licenseSave(request('POST', body(), {}, '?tenant=foreign'), params())).status).toBe(400);
    expect((await licenseSave(request('POST'), params({ locationId: 'bad' }))).status).toBe(400);
    expect((await licenseSave(request('PATCH'), params({ licenseId: 'bad' }))).status).toBe(400);
    expect((await licenseSave(request('POST', { ...body(), expected_version: 1 }), params())).status).toBe(422);
    expect((await licenseSave(request('PATCH'), params({ licenseId }))).status).toBe(422);
    expect((await licenseSave(request('PATCH', { ...body(), expected_version: 0 }), params({ licenseId }))).status).toBe(422);
    expect((await licenseSave(request('POST', { ...body(), document_id: 'bad' }), params())).status).toBe(422); untouched();
  });
  it('rejects malformed JSON and query-supplied scope instead of substituting another location', async () => {
    const malformed = new Request(`${origin}/api/v1/locations/${locationId}/licenses`, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'idempotency-key': 'synthetic-license' }, body: '{' });
    expect((await licenseSave(malformed, params())).status).toBe(422);
    expect((await licensesGET(request('GET', undefined, {}, '?location=foreign'), params())).status).toBe(400);
    expect((await licenseGET(request(), params({ licenseId: 'bad' }))).status).toBe(400); untouched();
  });
  it('returns a safe conflict for a stale version and a generic missing response for lost authority', async () => {
    calls.save.mockRejectedValueOnce(Object.assign(new Error('private SQL details'), { code: 'BM409' }));
    const conflict = await licenseSave(request('PATCH', { ...body(), expected_version: 1 }), params({ licenseId }));
    expect(conflict.status).toBe(409); expect(await conflict.json()).toMatchObject({ code: 'STATE_CONFLICT' });
    calls.get.mockRejectedValueOnce(Object.assign(new Error('private license existed'), { code: 'BM404' }));
    const missing = await licenseGET(request(), params({ licenseId }));
    expect(missing.status).toBe(404); expect(await missing.text()).not.toContain('private license existed');
  });
  it('passes a fresh authorization callback to document streaming and reuses the route scope', async () => {
    calls.serve.mockImplementation(async (_request, _document, recheck: () => Promise<unknown>) => { await recheck(); return new Response('synthetic private bytes'); });
    const req = request('GET', undefined, {}, '?view=1');
    expect((await licenseDocumentGET(req, params({ licenseId, documentId }))).status).toBe(200);
    expect(calls.document).toHaveBeenCalledTimes(2);
    expect(calls.document).toHaveBeenNthCalledWith(1, pool, { sessionId, locationId, licenseId, documentId });
    expect(calls.document).toHaveBeenNthCalledWith(2, pool, { sessionId, locationId, licenseId, documentId });
    expect(calls.serve).toHaveBeenCalledWith(req, expect.objectContaining({ object_id: documentId }), expect.any(Function));
  });
  it('does not stream a denied document and fails closed if access is lost at streaming recheck', async () => {
    calls.document.mockRejectedValueOnce(Object.assign(new Error('private storage key'), { code: 'BM404' }));
    expect((await licenseDocumentGET(request(), params({ licenseId, documentId }))).status).toBe(404);
    expect(calls.serve).not.toHaveBeenCalled();
    calls.document.mockResolvedValueOnce({ name: 'Synthetic.pdf' }).mockRejectedValueOnce(Object.assign(new Error('revoked'), { code: 'BM404' }));
    calls.serve.mockImplementation(async (_request, _document, recheck: () => Promise<unknown>) => { await recheck(); throw Error('must not stream'); });
    expect((await licenseDocumentGET(request(), params({ licenseId, documentId }))).status).toBe(404);
  });
  it('rejects document scope/query tampering before reading a private object', async () => {
    expect((await licenseDocumentGET(request(), params({ licenseId, documentId: 'bad' }))).status).toBe(400);
    expect((await licenseDocumentGET(request('GET', undefined, {}, '?storage_key=foreign'), params({ licenseId, documentId }))).status).toBe(400); untouched();
  });
});
