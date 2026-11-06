import { createHmac, randomUUID } from 'node:crypto';
import * as database from '../../packages/database/dist/index.js';
import { test, expect } from '@playwright/test';
import { pncFixture, pncSyntheticFields, pncSyntheticRefs } from '../support/pnc-ingestion-fixture.js';
import { actorContext, mutationHeaders, withInspectionTenant } from './bm013-http-helpers.js';

const headers = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
function alter(token: string, change: (p: Record<string, unknown>) => void) {
  const parts = token.split('.');
  const index = parts.length === 1 ? 0 : 1;
  const p = JSON.parse(Buffer.from((parts[index] as string), 'base64url').toString('utf8')) as Record<string, unknown>;
  if (parts.length === 1) change(p);
  else {
    const state = JSON.parse(String(p.s)) as Record<string, unknown>;
    const merged = { ...state, afterId: p.k };
    change(merged);
    p.k = merged.afterId;
    delete (merged as Record<string, unknown>).afterId;
    p.s = JSON.stringify(merged);
  }
  parts[index] = Buffer.from(JSON.stringify(p)).toString('base64url');
  return parts.join('.');
}

test('R1 authenticated persisted pagination rejects altered position and snapshot', async ({ browser }) => {
  const runtime = database.createDatabasePool(process.env.TEST_DATABASE_URL ?? '');
  const inspector = database.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? '');
  const f = await pncFixture(runtime, inspector, database);
  const context = await actorContext(browser, { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] });
  try {
    const url = `/api/v1/locations/${f.location}/candidates`;
    for (let n = 0; n < 4; n++) {
      const receipt = await context.request.post(`/api/v1/locations/${f.location}/pnc-reports`, {
        headers: mutationHeaders(), data: { evidence_id: await f.evidence(), evidence_version: 1, shift_assignment_id: null, override_note: 'Synthetic R1 cursor regression' }
      });
      expect(receipt.status()).toBe(202);
    }
    const first = await context.request.get(`${url}?limit=2`, { headers });
    expect(first.status()).toBe(200);
    const page = await first.json() as { items: { id: string }[]; next_cursor: string };
    expect(page.items).toHaveLength(2);
    expect(page.next_cursor).toEqual(expect.any(String));
    const next = await context.request.get(`${url}?limit=2&cursor=${encodeURIComponent(page.next_cursor)}`, { headers });
    expect(next.status()).toBe(200);
    const later = await next.json() as { items: { id: string }[]; next_cursor: null };
    expect(later.items).toHaveLength(2);
    expect(later.next_cursor).toBeNull();
    expect(new Set([...page.items, ...later.items].map(x => x.id)).size).toBe(4);
    const counts = () => withInspectionTenant(inspector, f.tenant, async client => {
      const result: Record<string, string> = {};
      for (const table of ['pnc_candidates', 'pnc_candidate_revisions', 'pnc_reports', 'pnc_report_heads', 'audit_events', 'outbox_events', 'idempotency_records']) {
        result[table] = String((await client.query(`SELECT count(*) AS n FROM bm.${table} WHERE tenant_id=$1`, [f.tenant])).rows[0]?.n);
      }
      return result;
    });
    const before = await counts();
    const statuses: number[] = [];
    for (const change of [
      (p: Record<string, unknown>) => { p.afterId = null; },
      (p: Record<string, unknown>) => { p.asOf = new Date(Date.parse(String(p.asOf)) - 1000).toISOString(); }
    ]) {
      const response = await context.request.get(`${url}?limit=2&cursor=${encodeURIComponent(alter(page.next_cursor, change))}`, { headers });
      statuses.push(response.status());
    }
    // Both observed statuses remain visible on the unmodified starting implementation.
    expect(statuses).toEqual([400, 400]);
    for (const token of ['', '??', page.next_cursor.slice(0, -1), page.next_cursor + '=', page.next_cursor.replace('v1.', 'v9.'), Buffer.from('{}').toString('base64url')]) {
      expect((await context.request.get(`${url}?limit=2&cursor=${encodeURIComponent(token)}`, { headers })).status()).toBe(400);
    }
    for (const suffix of ['limit=3', 'limit=2&status=all', 'limit=2&sort=desc']) {
      expect((await context.request.get(`${url}?${suffix}&cursor=${encodeURIComponent(page.next_cursor)}`, { headers })).status()).toBe(400);
    }
    // Test-only signing proves expiry validation independently of MAC failure.
    const parts = page.next_cursor.split('.');
    const payload = JSON.parse(Buffer.from((parts[1] as string), 'base64url').toString()) as Record<string, unknown>;
    const snapshot = JSON.parse(String(payload.s)) as Record<string, unknown>;
    payload.s = JSON.stringify({ ...snapshot, asOf: new Date(Date.now() - 900001).toISOString() });
    const signed = `v1.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
    const key = createHmac('sha256', (process.env.BETTER_AUTH_SECRET ?? '')).update('bm:bounded-location-collection:v1').digest();
    const expired = `${signed}.${createHmac('sha256', key).update(signed).digest('base64url')}`;
    expect((await context.request.get(`${url}?limit=2&cursor=${encodeURIComponent(expired)}`, { headers })).status()).toBe(400);
    const authorityPayload = JSON.parse(Buffer.from((parts[1] as string), 'base64url').toString()) as Record<string, unknown>;
    authorityPayload.s = JSON.stringify({ ...snapshot, authority: '0'.repeat(64) });
    const authoritySigned = `v1.${Buffer.from(JSON.stringify(authorityPayload)).toString('base64url')}`;
    const wrongFence = `${authoritySigned}.${createHmac('sha256', key).update(authoritySigned).digest('base64url')}`;
    expect((await context.request.get(`${url}?limit=2&cursor=${encodeURIComponent(wrongFence)}`, { headers })).status()).toBe(409);
    expect(await counts()).toEqual(before);
    const foreign = await pncFixture(runtime, inspector, database);
    const foreignContext = await actorContext(browser, { userId: foreign.actor, sessionId: foreign.sessionId, sessionToken: foreign.sessionToken, employeeLocationIds: [] });
    try {
      expect((await foreignContext.request.get(`${url}?limit=2&cursor=${encodeURIComponent(page.next_cursor)}`, { headers })).status()).toBe(400);
      expect((await context.request.get(`/api/v1/locations/${foreign.location}/candidates?limit=2&cursor=${encodeURIComponent(page.next_cursor)}`, { headers })).status()).toBe(400);
    } finally { await foreignContext.close(); }
    // A later capture cannot enter the existing snapshot, even if its UUID sorts before the keyset.
    await database.capturePncOperation(runtime, { ...f.base, evidenceId: await f.evidence(), evidenceVersion: 1, shiftAssignmentId: null, overrideNote: 'Concurrent synthetic capture', idempotencyKey: randomUUID() });
    const changed = await database.resolveAndPostPncCandidate(runtime, { ...f.base, candidateId: String(later.items[0]?.id), expectedVersion: 1, fields: { ...pncSyntheticFields, machine_identifier: 'CONTRADICTORY' }, fieldEvidence: pncSyntheticRefs, idempotencyKey: randomUUID() });
    expect(changed.status).toBe('needs_attention');
    const replay = await context.request.get(`${url}?limit=2&cursor=${encodeURIComponent(page.next_cursor)}`, { headers });
    expect((await replay.json()).items).toEqual(later.items);
    const fresh = await context.request.get(`${url}?limit=100`, { headers });
    const freshItems = (await fresh.json()).items;
    expect(freshItems).toHaveLength(5);
    expect(freshItems.find((x: { id: string }) => x.id === changed.id).status).toBe('needs_attention');
    const manager = await database.provisionIdentity(runtime, { email: `r1-${randomUUID()}@example.invalid`, name: 'Synthetic R1 manager', emailVerified: true });
    const membership = await database.addTenantMembership(runtime, { tenantId: f.tenant, actorUserId: f.actor, subjectUserId: manager, role: 'manager', idempotencyKey: randomUUID() });
    await database.assignLocation(runtime, { tenantId: f.tenant, actorUserId: f.actor, membershipId: membership, locationId: f.location, role: 'manager', activeFrom: '2020-01-01', idempotencyKey: randomUUID() });
    const grantId = await database.delegatePermission(runtime, { tenantId: f.tenant, actorUserId: f.actor, subjectMembershipId: membership, grant: { locationId: f.location, feature: 'operations', actions: ['view'], fields: ['operations.*'], canDelegate: false }, idempotencyKey: randomUUID() });
    const sessionId = randomUUID(), sessionToken = randomUUID();
    await runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)", [sessionId, manager, sessionToken, f.tenant]);
    const managerContext = await actorContext(browser, { userId: manager, sessionId, sessionToken, employeeLocationIds: [] });
    try {
      expect((await managerContext.request.get(`${url}?limit=2&cursor=${encodeURIComponent(page.next_cursor)}`, { headers })).status()).toBe(400);
      const authorized = await managerContext.request.get(`${url}?limit=2`, { headers });
      expect(authorized.status()).toBe(200);
      const managerCursor = (await authorized.json()).next_cursor;
      expect(managerCursor).toEqual(expect.any(String));
      await database.revokePermission(runtime, { tenantId: f.tenant, actorUserId: f.actor, grantId, expectedVersion: 1, idempotencyKey: randomUUID() });
      const beforeDenied = await counts();
      expect((await managerContext.request.get(`${url}?limit=2&cursor=${encodeURIComponent(managerCursor)}`, { headers })).status()).toBe(404);
      expect(await counts()).toEqual(beforeDenied);
      await withInspectionTenant(inspector, f.tenant, client => client.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp(),version=version+1 WHERE id=$1 AND tenant_id=$2", [membership, f.tenant]));
      const noEffects = await counts();
      expect((await managerContext.request.get(`${url}?limit=2&cursor=${encodeURIComponent(managerCursor)}`, { headers })).status()).toBe(401);
      expect(await counts()).toEqual(noEffects);
    } finally { await managerContext.close(); }

  } finally { await context.close(); await Promise.all([runtime.end(), inspector.end()]); }
});

test('R1 candidate and report history preserve snapshot traversal and reject substitution', async ({ browser }) => {
  const runtime = database.createDatabasePool(process.env.TEST_DATABASE_URL ?? '');
  const inspector = database.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? '');
  const f = await pncFixture(runtime, inspector, database);
  const context = await actorContext(browser, { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] });
  try {
    const capture = async (reportId?: string, version?: number) => {
      await database.capturePncOperation(runtime, { ...f.base, evidenceId: await f.evidence(), evidenceVersion: 1, shiftAssignmentId: null, overrideNote: 'Synthetic R1 history', idempotencyKey: randomUUID(), ...(reportId ? { replacesReportId: reportId, expectedReplacedVersion: (version as number) } : {}) });
    };
    // Capture's durable job payload is not public API. Discover the new candidate by evidence instead.
    const createCandidate = async (reportId?: string, version?: number) => {
      const before = await database.discoverPnc(runtime, { ...f.base, collection: 'candidates' }) as database.PncPage;
      await capture(reportId, version);
      const after = await database.discoverPnc(runtime, { ...f.base, collection: 'candidates' }) as database.PncPage;
      const created = after.items.find(x => !before.items.some(y => y.id === x.id));
      if (!created) throw new Error('Synthetic candidate missing');
      return String(created.id);
    };
    const candidate = await createCandidate();
    const posted = await database.resolveAndPostPncCandidate(runtime, { ...f.base, candidateId: candidate, expectedVersion: 1, fields: pncSyntheticFields, fieldEvidence: pncSyntheticRefs, idempotencyKey: randomUUID() });
    const reportId = String(posted.matched_report_id);
    let head = reportId;
    for (let version = 1; version <= 2; version++) {
      const replacement = await createCandidate(head, version);
      const result = await database.resolveAndPostPncCandidate(runtime, { ...f.base, candidateId: replacement, expectedVersion: 1, fields: pncSyntheticFields, fieldEvidence: pncSyntheticRefs, idempotencyKey: randomUUID() });
      head = String(result.matched_report_id);
    }
    const root = `/api/v1/locations/${f.location}`;
    for (const [path, expected] of [[`candidates/${candidate}/history`, 3], [`pnc-reports/${reportId}/history`, 3]] as const) {
      const url = `${root}/${path}`;
      let token: string | null = null;
      const items: { id: string; version: number }[] = [];
      let originalSnapshot: string | undefined;
      do {
        const response = await context.request.get(`${url}?limit=1${token ? '&cursor=' + encodeURIComponent(token) : ''}`, { headers });
        expect(response.status()).toBe(200);
        const page = await response.json();
        expect(Object.keys(page).sort()).toEqual(['items', 'next_cursor']);
        items.push(...page.items);
        token = page.next_cursor;
        if (token) {
          const payload = JSON.parse(Buffer.from(token.split('.')[1] as string, 'base64url').toString()) as { s: string };
          const asOf = String(JSON.parse(payload.s).asOf);
          originalSnapshot ??= asOf;
          expect(asOf).toBe(originalSnapshot);
        }
        if (items.length === 1 && path.startsWith('pnc-reports')) {
          const replacement = await createCandidate(head, 3);
          const result = await database.resolveAndPostPncCandidate(runtime, { ...f.base, candidateId: replacement, expectedVersion: 1, fields: pncSyntheticFields, fieldEvidence: pncSyntheticRefs, idempotencyKey: randomUUID() });
          head = String(result.matched_report_id);
          const freshHistory = await context.request.get(`${url}?limit=100`, { headers });
          expect((await freshHistory.json()).items).toHaveLength(4);
        }
        if (token) {
          expect((await context.request.get(`${url}?limit=1&cursor=${encodeURIComponent(alter(token, p => { p.afterVersion = 1; p.afterId = randomUUID(); }))}`, { headers })).status()).toBe(400);
          expect((await context.request.get(`${root}/candidates?limit=1&cursor=${encodeURIComponent(token)}`, { headers })).status()).toBe(400);
          const opposite = path.startsWith('candidates') ? `pnc-reports/${reportId}/history` : `candidates/${candidate}/history`;
          expect((await context.request.get(`${root}/${opposite}?limit=1&cursor=${encodeURIComponent(token)}`, { headers })).status()).toBe(400);
        }
      } while (token);
      expect(items).toHaveLength(expected);
      expect(new Set(items.map(x => `${x.id}:${x.version}`)).size).toBe(expected);
    }
  } finally { await context.close(); await Promise.all([runtime.end(), inspector.end()]); }
});

test('R1 browser restarts rejected pagination without stale controls or appended pages', async ({ browser }) => {
  const runtime = database.createDatabasePool(process.env.TEST_DATABASE_URL ?? '');
  const inspector = database.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? '');
  const f = await pncFixture(runtime, inspector, database);
  const context = await actorContext(browser, { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] });
  try {
    for (let n = 0; n < 26; n++) await database.capturePncOperation(runtime, { ...f.base, evidenceId: await f.evidence(), evidenceVersion: 1, shiftAssignmentId: null, overrideNote: 'Synthetic R1 browser pagination', idempotencyKey: randomUUID() });
    const page = await context.newPage();
    await page.goto(`/operations?module=pnc&location=${f.location}`);
    const panel = page.getByRole('region', { name: 'PNC reports' });
    const candidates = panel.getByRole('button', { name: /^Candidate /u });
    await panel.getByRole('button', { name: 'Refresh PNC candidates' }).click();
    await expect(candidates).toHaveCount(25);
    await candidates.first().click();
    await expect(panel.getByRole('heading', { name: 'Where this report came from' })).toBeVisible();
    await page.route('**/candidates?*', async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has('cursor')) url.searchParams.set('cursor', 'unsigned-legacy-token');
      await route.continue({ url: url.toString() });
    });
    const rejected = page.waitForResponse(r => r.url().includes('cursor=') && r.status() === 400);
    await panel.getByRole('button', { name: 'Load more PNC candidates' }).click();
    await rejected;
    await expect(panel.getByRole('heading', { name: 'Where this report came from' })).toHaveCount(0);
    await expect(candidates).toHaveCount(25);
    await expect(panel.getByRole('button', { name: 'Load more PNC candidates' })).toBeEnabled();
    await page.unroute('**/candidates?*');
    await panel.getByRole('button', { name: 'Load more PNC candidates' }).click();
    await expect(candidates).toHaveCount(26);
    await expect(panel.getByRole('button', { name: 'Load more PNC candidates' })).toHaveCount(0);
  } finally { await context.close(); await Promise.all([runtime.end(), inspector.end()]); }
});
