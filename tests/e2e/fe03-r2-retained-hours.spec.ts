import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { expect, test, type APIResponse } from '@playwright/test';
import { changeLocationAssignment, changeMembership, createScheduleVersion, delegatePermission, publishScheduleVersion } from '@bm/database';
import { clockedWhole } from '../support/own-clock';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, mutationHeaders, runtimePool, withInspectionTenant } from './bm013-http-helpers';

const migration = '094_retained_personal_timekeeping.sql';
const reads = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
const headers = () => ({ ...mutationHeaders(randomUUID()), 'sec-fetch-site': 'same-origin' });
const tables = ['time_logs', 'time_log_revisions', 'time_log_breaks', 'unscheduled_work', 'unscheduled_work_revisions', 'unscheduled_work_breaks', 'idempotency_records', 'audit_events', 'outbox_events', 'timekeeping_list_fences'] as const;

test('FE03-R2-QA-01 record-bound personal Hours survives assignment loss without shared authority', async ({ browser }, info) => {
  // This single procedure includes the populated migration and authenticated HTTP/UI proof.
  test.setTimeout(120_000);
  const pool = runtimePool(), sql = inspectionPool();
  const target = await createHttpTenant(pool, 'qa01-retained');
  const [locationId, otherLocation] = target.locations;
  const manager = await createTenantActor(pool, target, 'manager', [locationId, otherLocation], 'qa01-manager');
  const coworker = await createTenantActor(pool, target, 'employee', [locationId], 'qa01-coworker');
  if (!manager.membershipId || !manager.employeeLocationIds[0] || !coworker.employeeLocationIds[0]) throw Error('Missing manager relationship');
  await delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId,
    subjectMembershipId: manager.membershipId, grant: { locationId, feature: 'operations', actions: ['view', 'create', 'edit'], fields: ['operations.*', 'payroll'], canDelegate: false }, idempotencyKey: randomUUID() });
  const ctx = await actorContext(browser, manager), worker = await actorContext(browser, coworker), owner = await actorContext(browser, target.owner);
  const receipts: Record<string, unknown> = {};
  const snapshot = () => withInspectionTenant(sql, target.tenantId, async client => {
    const result: Record<string, unknown> = {};
    for (const table of tables) result[table] = (await client.query(`SELECT to_jsonb(t) AS row FROM bm.${table} t WHERE tenant_id=$1 ORDER BY to_jsonb(t)::text`, [target.tenantId])).rows;
    return result;
  });
  const deny = async (request: () => Promise<APIResponse>, statuses = [403, 404]) => {
    const before = await snapshot(); const response = await request();
    expect(statuses).toContain(response.status());
    expect(await snapshot()).toEqual(before);
    return { status: response.status(), body: await response.json() };
  };
  const body = { employee_location_id: manager.employeeLocationIds[0], starts_at: '2026-10-06T10:00:00.123456Z', ends_at: '2026-10-06T12:00:00.123456Z',
    breaks: [{ starts_at: '2026-10-06T10:30:00.123456Z', ends_at: '2026-10-06T10:45:00.123456Z' }], reason: 'Own original' };
  try {
    const created = await ctx.request.post('/api/v1/me/unscheduled-work', { headers: headers(), data: body });
    expect(created.status()).toBe(201); const original = await created.json();
    const path = `/api/v1/me/unscheduled-work/${original.id}`;
    const edit = { expected_version: 1, starts_at: original.starts_at, ends_at: original.ends_at, breaks: original.breaks, reason: 'Before removal' };
    const first = await ctx.request.post(`${path}/corrections`, { headers: headers(), data: edit });
    expect(first.status()).toBe(200);
    expect((await ctx.request.get(path, { headers: reads })).status()).toBe(200);
    const other = await worker.request.post('/api/v1/me/unscheduled-work', { headers: headers(), data: { ...body, employee_location_id: coworker.employeeLocationIds[0] } });
    expect(other.status()).toBe(201); const otherRecord = await other.json();

    // A scheduled own log exercises the other replaced current-head guard.
    const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'Retained own coverage', idempotencyKey: randomUUID() });
    const published = await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
      assignments: [{ employeeLocationId: coworker.employeeLocationIds[0], localDate: '2026-10-06', localStartAt: '2026-10-06T08:00:00', localEndAt: '2026-10-06T16:00:00',
        resolvedStartAt: '2026-10-06T08:00:00Z', resolvedEndAt: '2026-10-06T16:00:00Z', startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: [], overlapApproved: false }], idempotencyKey: randomUUID() });
    await clockedWhole(sql, published.assignmentIds[0] ?? '');
    const logCreate = await worker.request.post('/api/v1/me/time-logs', { headers: headers(), data: { ...body, employee_location_id: coworker.employeeLocationIds[0], reason: undefined, notes: 'Own scheduled', shift_assignment_id: published.assignmentIds[0] } });
    expect(logCreate.status()).toBe(201); const log = await logCreate.json();
    const logPath = `/api/v1/me/time-logs/${log.id}/corrections`;

    const approvedCreate = await ctx.request.post('/api/v1/me/unscheduled-work', { headers: headers(), data: { ...body, starts_at: '2026-10-06T13:00:00.123456Z', ends_at: '2026-10-06T15:00:00.123456Z',
      breaks: [{ starts_at: '2026-10-06T13:30:00.123456Z', ends_at: '2026-10-06T13:45:00.123456Z' }], reason: 'Before-loss approved exception' } });
    // Its own hours: once approved it is a time record, and another request may not cover the same time (migration 268).
    expect(approvedCreate.status()).toBe(201); const approvedOriginal = await approvedCreate.json();
    const approval = await owner.request.post(`/api/v1/unscheduled-work/${approvedOriginal.id}/decision`, { headers: headers(), data: { expected_version: 1, decision: 'approve', notes: 'Explicit work review' } });
    expect(approval.status()).toBe(200); const approved = await approval.json();
    await changeLocationAssignment(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, assignmentId: manager.employeeLocationIds[0], role: 'manager', status: 'inactive', activeFrom: '2020-01-01', expectedVersion: 1, idempotencyKey: randomUUID() });
    await changeLocationAssignment(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, assignmentId: coworker.employeeLocationIds[0], role: 'employee', status: 'inactive', activeFrom: '2020-01-01', expectedVersion: 1, idempotencyKey: randomUUID() });
    const afterLossEdit = { ...edit, expected_version: 2, reason: 'Retained personal correction' };
    const applied = await sql.query('SELECT name FROM bm_migrations.applied WHERE name=$1', [migration]);
    if (applied.rowCount === 0) {
      receipts.baselineCorrection = await deny(() => ctx.request.post(`${path}/corrections`, { headers: headers(), data: afterLossEdit }));
      const beforeDetail = await ctx.request.get(path, { headers: reads });
      expect(beforeDetail.status()).toBe(404); receipts.baselineDetail = await beforeDetail.json();
      const populated = await snapshot();
      const catalog = () => sql.query(`SELECT proname,pg_get_functiondef(oid) AS definition,proacl::text,proowner::regrole::text FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname IN ('get_unscheduled_work_detail','correct_unscheduled_work','correct_time_log','assert_personal_timekeeping','timekeeping_assert_employee_location') ORDER BY proname`);
      const beforeCatalog = (await catalog()).rows;
      const source = readFileSync(`packages/database/migrations/${migration}`, 'utf8');
      const client = await sql.connect();
      try {
        await client.query('BEGIN');
        await client.query(source);
        await client.query('INSERT INTO bm_migrations.applied(name,checksum) VALUES ($1,$2)', [migration, createHash('sha256').update(source).digest('hex')]);
        await expect(client.query('SELECT 1/0')).rejects.toMatchObject({ code: '22012' });
        await client.query('ROLLBACK');
      } finally { await client.query('ROLLBACK'); client.release(); }
      expect((await catalog()).rows).toEqual(beforeCatalog);
      expect((await sql.query("SELECT to_regprocedure('bm.retained_personal_timekeeping_subject(uuid,text,uuid,timestamptz)') AS helper")).rows[0].helper).toBeNull();
      expect((await sql.query('SELECT name FROM bm_migrations.applied WHERE name=$1', [migration])).rowCount).toBe(0);
      expect(await snapshot()).toEqual(populated);
      for (const label of ['apply', 'replay']) {
        const result = spawnSync(process.execPath, ['packages/database/scripts/migrate.mjs'], { env: { ...process.env, MIGRATION_DATABASE_URL: process.env.TEST_MIGRATION_DATABASE_URL }, encoding: 'utf8', windowsHide: true });
        receipts[label] = { status: result.status, stdout: result.stdout, stderr: result.stderr };
        expect(result.status, result.stderr).toBe(0);
        expect(await snapshot()).toEqual(populated);
      }
      const afterCatalog = (await catalog()).rows;
      for (const prior of beforeCatalog) {
        const current = afterCatalog.find(row => row.proname === prior.proname);
        expect(current?.proacl).toEqual(prior.proacl); expect(current?.proowner).toEqual(prior.proowner);
        if (['assert_personal_timekeeping', 'timekeeping_assert_employee_location'].includes(prior.proname)) expect(current).toEqual(prior);
      }
      receipts.migration = { sha256: createHash('sha256').update(source).digest('hex'), faultRollback: true, populatedPreserved: true };
    }
    const privileges = (await sql.query(`SELECT p.proowner::regrole::text AS owner,p.prosecdef,p.proconfig,
      has_function_privilege('bm_app',p.oid,'EXECUTE') AS app,has_function_privilege('bm_worker',p.oid,'EXECUTE') AS worker
      FROM pg_proc p WHERE p.oid='bm.retained_personal_timekeeping_subject(uuid,text,uuid,timestamptz)'::regprocedure`)).rows[0];
    expect(privileges).toEqual({ owner: 'bm_queue_executor', prosecdef: true, proconfig: ['search_path=pg_catalog'], app: false, worker: false });
    receipts.privileges = privileges;
    const discovery = await ctx.request.get('/api/v1/me/unscheduled-work?limit=25', { headers: reads });
    expect(discovery.status()).toBe(200); expect((await discovery.json()).items.some((item: { id: string }) => item.id === original.id)).toBe(true);
    const detail = await ctx.request.get(path, { headers: reads }); expect(detail.status()).toBe(200);
    expect(await detail.json()).toMatchObject({ id: original.id, version: 2, starts_at: original.starts_at, ends_at: original.ends_at, breaks: original.breaks });
    const editHeaders = headers();
    const corrected = await ctx.request.post(`${path}/corrections`, { headers: editHeaders, data: afterLossEdit });
    expect(corrected.status()).toBe(200); const saved = await corrected.json();
    expect(saved).toMatchObject({ version: 3, starts_at: original.starts_at, ends_at: original.ends_at, breaks: original.breaks, created_at: original.created_at, editable_until: original.editable_until, grants_live_access: false });
    const replay = await ctx.request.post(`${path}/corrections`, { headers: editHeaders, data: afterLossEdit }); expect(replay.status()).toBe(200); expect(await replay.json()).toEqual(saved);
    receipts.stale = await deny(() => ctx.request.post(`${path}/corrections`, { headers: headers(), data: afterLossEdit }), [409]);
    receipts.coworker = await deny(() => ctx.request.post(`/api/v1/me/unscheduled-work/${otherRecord.id}/corrections`, { headers: headers(), data: { ...edit, reason: 'Denied coworker' } }));
    expect((await ctx.request.get(`/api/v1/me/unscheduled-work/${otherRecord.id}`, { headers: reads })).status()).toBe(404);
    receipts.shared = await deny(() => ctx.request.get(`/api/v1/locations/${locationId}/time-logs?limit=25`, { headers: reads }));
    receipts.sharedOwnDetail = await deny(() => ctx.request.get(`/api/v1/unscheduled-work/${original.id}`, { headers: reads }));
    receipts.sharedCorrection = await deny(() => ctx.request.post(`/api/v1/unscheduled-work/${otherRecord.id}/corrections`, { headers: headers(), data: edit }));
    receipts.creation = await deny(() => ctx.request.post('/api/v1/me/unscheduled-work', { headers: headers(), data: body }));
    const logEdit = { expected_version: 1, starts_at: original.starts_at, ends_at: original.ends_at, breaks: original.breaks, notes: 'Retained own log' };
    const logSave = await worker.request.post(logPath, { headers: headers(), data: logEdit }); expect(logSave.status()).toBe(200);
    receipts.coverage = await deny(() => worker.request.post(logPath, { headers: headers(), data: { ...logEdit, expected_version: 2, ends_at: '2026-10-06T17:00:00Z' } }));
    receipts.logStale = await deny(() => worker.request.post(logPath, { headers: headers(), data: logEdit }), [409]);
    const logs = await worker.request.get('/api/v1/me/time-logs?limit=25', { headers: reads }); expect(logs.status()).toBe(200);
    expect((await logs.json()).items.find((item: { id: string }) => item.id === log.id)).toMatchObject({ version: 2, starts_at: original.starts_at, ends_at: original.ends_at, breaks: original.breaks });

    // Actual My Hours action still uses the personal endpoint after removal.
    const page = await ctx.newPage(); await page.goto('/workspace?view=hours');
    const list = page.locator('section.record-panel').filter({ has: page.getByRole('heading', { name: 'Your extra-hours requests', exact: true }) });
    await list.getByRole('button').filter({ hasText: 'pending' }).click();
    const form = page.locator('form').filter({ has: page.getByRole('heading', { name: 'Correct Record', exact: true }) });
    await form.locator('textarea[name=reason]').fill('Retained UI reason');
    const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`${path}/corrections`));
    await form.getByRole('button', { name: 'Save Correction', exact: true }).click();
    const uiResponse = await response; expect(uiResponse.status()).toBe(200);
    expect(uiResponse.request().postDataJSON()).toMatchObject({ starts_at: original.starts_at, ends_at: original.ends_at, breaks: original.breaks });
    await expect(page.getByRole('heading', { name: 'Review Queue', exact: true })).toHaveCount(0);
    // A location query cannot turn My Hours into a team feed.
    await page.goto(`/workspace?view=hours&location=${otherLocation}`);
    await expect(page.getByRole('heading', { name: 'My hours', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Review Queue', exact: true })).toHaveCount(0);
    expect([403, 404]).toContain((await ctx.request.get(`/api/v1/locations/${locationId}/time-logs?limit=25`, { headers: reads })).status());

    const history = await withInspectionTenant(sql, target.tenantId, async client => (await client.query(`SELECT version,bm.operations_utc_text(starts_at) AS starts_at,bm.operations_utc_text(ends_at) AS ends_at FROM bm.unscheduled_work_revisions WHERE tenant_id=$1 AND unscheduled_work_id=$2 ORDER BY version`, [target.tenantId, original.id])).rows);
    expect(history).toHaveLength(4); for (const revision of history) expect(revision).toMatchObject({ starts_at: original.starts_at, ends_at: original.ends_at });
    const breaks = await withInspectionTenant(sql, target.tenantId, async client => (await client.query(`SELECT count(*)::int AS count FROM bm.unscheduled_work_breaks b JOIN bm.unscheduled_work_revisions r ON r.tenant_id=b.tenant_id AND r.id=b.unscheduled_work_revision_id WHERE r.tenant_id=$1 AND r.unscheduled_work_id=$2`, [target.tenantId, original.id])).rows);
    expect(breaks).toEqual([{ count: 4 }]);
    receipts.history = history;
    const approvedPath = `/api/v1/me/time-logs/${approved.approved_time_log_id}/corrections`;
    const approvedHeaders = headers();
    const approvedEdit = { ...logEdit, notes: 'Retained approved log correction' };
    const changedApproval = await ctx.request.post(approvedPath, { headers: approvedHeaders, data: approvedEdit });
    expect(changedApproval.status()).toBe(200); const changedApprovedLog = await changedApproval.json();
    const approvalReplay = await ctx.request.post(approvedPath, { headers: approvedHeaders, data: approvedEdit });
    expect(approvalReplay.status()).toBe(200); expect(await approvalReplay.json()).toEqual(changedApprovedLog);
    const rereview = await ctx.request.get(`/api/v1/me/unscheduled-work/${approvedOriginal.id}`, { headers: reads });
    expect(rereview.status()).toBe(200); expect(await rereview.json()).toMatchObject({ version: 3, state: 'pending', approved_time_log_id: approved.approved_time_log_id, breaks: original.breaks, starts_at: original.starts_at, ends_at: original.ends_at });
    receipts.rereview = changedApprovedLog;
    // Privileged INSERT-only expired fixture: immutable production heads/triggers stay intact.
    const expiredId = randomUUID(), expiredRevision = randomUUID();
    await withInspectionTenant(sql, target.tenantId, async client => {
      await client.query(`INSERT INTO bm.unscheduled_work SELECT (jsonb_populate_record(NULL::bm.unscheduled_work,
        to_jsonb(h)||jsonb_build_object('id',$3::text,'current_revision_id',$4::text,'current_version',1,
          'created_at',statement_timestamp()-interval '37 hours','editable_until',statement_timestamp()-interval '1 hour'))).*
        FROM bm.unscheduled_work h WHERE tenant_id=$1 AND id=$2`, [target.tenantId, original.id, expiredId, expiredRevision]);
      await client.query(`INSERT INTO bm.unscheduled_work_revisions SELECT (jsonb_populate_record(NULL::bm.unscheduled_work_revisions,
        to_jsonb(r)||jsonb_build_object('id',$3::text,'unscheduled_work_id',$4::text,'version',1,'predecessor_revision_id',NULL))).*
        FROM bm.unscheduled_work_revisions r WHERE tenant_id=$1 AND unscheduled_work_id=$2 AND version=1`, [target.tenantId, original.id, expiredRevision, expiredId]);
    });
    receipts.expired = await deny(() => ctx.request.post(`/api/v1/me/unscheduled-work/${expiredId}/corrections`, { headers: headers(), data: { ...afterLossEdit, expected_version: 1 } }));
    expect((await ctx.request.get(path, { headers: reads })).status()).toBe(200);
    await changeMembership(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, membershipId: manager.membershipId, role: 'manager', status: 'revoked', expectedVersion: 1, idempotencyKey: randomUUID() });
    receipts.revoked = await deny(() => ctx.request.get(path, { headers: reads }), [401, 403, 404]);
    receipts.revokedCorrection = await deny(() => ctx.request.post(`${path}/corrections`, { headers: headers(), data: { ...afterLossEdit, expected_version: 4 } }), [401, 403, 404]);
    expect([401, 403, 404]).toContain((await ctx.request.get('/api/v1/me/time-logs?limit=25', { headers: reads })).status());
    receipts.original = original; receipts.saved = saved;
  } finally {
    await info.attach('retained-hours-proof.json', { body: JSON.stringify(receipts, null, 2), contentType: 'application/json' });
    await Promise.all([ctx.close(), worker.close(), owner.close()]); await pool.end(); await sql.end();
  }
});
