import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createScheduleVersion, delegatePermission, publishScheduleVersion } from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, mutationHeaders, runtimePool } from './bm013-http-helpers.js';

function required<T>(value: T | undefined): T { if (value === undefined) throw new Error('Missing fixture value'); return value; }
const readHeaders = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
const headers = () => ({ ...mutationHeaders(randomUUID()), 'sec-fetch-site': 'same-origin' });
const correction = (page: Page) => page.locator('form').filter({ has: page.getByRole('heading', { name: 'Correct Record', exact: true }) });

test('FE03 R1 Operations and My Entries preserve sub-minute occurrence instants', async ({ browser }) => {
  const pool = runtimePool(), inspector = inspectionPool();
  const target = await createHttpTenant(pool, 'r1-occurrence');
  const locationId = target.locations[0];
  await inspector.query(`UPDATE bm.locations SET timezone='America/New_York' WHERE tenant_id=$1 AND id=$2`, [target.tenantId, locationId]);
  const employee = await createTenantActor(pool, target, 'employee', [locationId], 'r1-occurrence-employee');
  const employeeContext = await actorContext(browser, employee, 'America/Los_Angeles');
  const ownerContext = await actorContext(browser, target.owner, 'UTC');
  const instant = new Date(Date.now() - 3_600_000).toISOString().replace(/\.\d{3}Z$/u, '.123456Z');
  try {
    const response = await employeeContext.request.post(`/api/v1/locations/${locationId}/safe-drops`, { headers: headers(), data: {
      category: 'Reg Safe', shift_assignment_id: null, occurred_at: instant, amount: { currency: 'USD', minor_units: '777' }, notes: 'Precision source', evidence_ids: [], pnc_machine_id: null
    } });
    expect(response.status()).toBe(201);
    const record = await response.json() as { id: string };
    const persisted = async () => (await inspector.query(`SELECT to_char(revision.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US') AS instant,
      record.current_version AS version FROM bm.operation_records record JOIN bm.operation_record_revisions revision ON revision.tenant_id=record.tenant_id
      AND revision.id=record.current_revision_id WHERE record.tenant_id=$1 AND record.id=$2`, [target.tenantId, record.id])).rows[0];
    expect(await persisted()).toEqual({ instant: instant.slice(0, -1), version: 1 });
    const page = await ownerContext.newPage();
    await page.goto(`/operations?location=${locationId}`);
    await page.getByLabel('Business date').fill(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(instant)));
    await page.locator('button.record-row').filter({ hasText: 'USD 7.77' }).click();
    const form = page.locator('form').filter({ has: page.getByRole('heading', { name: 'Correct Safe Drop', exact: true }) });
    await form.getByRole('textbox', { name: 'Notes', exact: true }).fill('Owner notes only');
    const corrected = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/safe-drops/${record.id}/corrections`));
    await form.getByRole('button', { name: 'Save Correction' }).click();
    expect((await corrected).status()).toBe(200);
    expect(await persisted()).toEqual({ instant: instant.slice(0, -1), version: 2 });
    const ownPage = await employeeContext.newPage();
    await ownPage.goto('/my-entries');
    await ownPage.locator('button.record-row').filter({ hasText: 'USD 7.77' }).click();
    const ownForm = ownPage.locator('form').filter({ has: ownPage.getByRole('heading', { name: 'Correct entry', exact: true }) });
    await ownForm.getByRole('textbox', { name: 'Notes', exact: true }).fill('Employee notes only');
    const ownCorrected = ownPage.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/entries/${record.id}/corrections`));
    await ownForm.getByRole('button', { name: 'Save correction', exact: true }).click();
    expect((await ownCorrected).status()).toBe(200);
    expect(await persisted()).toEqual({ instant: instant.slice(0, -1), version: 3 });
  } finally { await employeeContext.close(); await ownerContext.close(); await pool.end(); await inspector.end(); }
});

for (const browserZone of ['UTC', 'America/Los_Angeles']) {
  test(`FE03 R1 authenticated work edits retain breaks and exact instants in ${browserZone}`, async ({ browser }, testInfo) => {
    const pool = runtimePool(), inspector = inspectionPool();
    const target = await createHttpTenant(pool, 'fe03-r1');
    const locationId = target.locations[0];
    await inspector.query(`UPDATE bm.locations SET timezone='America/New_York' WHERE tenant_id=$1 AND id=$2`, [target.tenantId, locationId]);
    const manager = await createTenantActor(pool, target, 'manager', [locationId], 'r1-manager');
    const employee = await createTenantActor(pool, target, 'employee', [locationId], 'r1-employee');
    await delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId,
      subjectMembershipId: required(manager.membershipId), grant: { locationId, feature: 'operations', actions: ['view', 'create', 'edit'], fields: ['operations.*'], canDelegate: false }, idempotencyKey: randomUUID() });
    const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'R1 coverage', idempotencyKey: randomUUID() });
    const published = await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version, assignments: [{ employeeLocationId: required(employee.employeeLocationIds[0]), localDate: '2026-10-06',
        localStartAt: '2026-10-06T04:00:00', localEndAt: '2026-10-07T04:00:00', resolvedStartAt: '2026-10-06T08:00:00Z',
        resolvedEndAt: '2026-10-07T08:00:00Z', startUtcOffsetSeconds: -14400, endUtcOffsetSeconds: -14400, responsibilities: [], overlapApproved: false }], idempotencyKey: randomUUID() });
    const managerContext = await actorContext(browser, manager, browserZone);
    const employeeContext = await actorContext(browser, employee, browserZone);
    const deniedActor = await createTenantActor(pool, target, 'manager', [locationId], 'r1-denied');
    const deniedContext = await actorContext(browser, deniedActor, browserZone);
    const path = `/api/v1/locations/${locationId}/time-logs`;
    const original = { employee_location_id: employee.employeeLocationIds[0], shift_assignment_id: published.assignmentIds[0],
      starts_at: '2026-10-06T10:15:00Z', ends_at: '2026-10-06T12:30:00Z',
      breaks: [{ starts_at: '2026-10-06T11:00:00Z', ends_at: '2026-10-06T11:15:00Z' }], notes: 'Original' };
    try {
      const created = await employeeContext.request.post('/api/v1/me/time-logs', { headers: headers(), data: original });
      expect(created.status()).toBe(201);
      const log = await created.json() as { id: string };
      const read = async () => {
        const response = await managerContext.request.get(path, { headers: readHeaders });
        expect(response.status()).toBe(200);
        const body = await response.json() as { items: Array<Record<string, unknown>> };
        return required(body.items.find(item => item.id === log.id));
      };
      const before = await read();
      expect(before.worked_seconds).toBe('7200.000000');
      const page = await managerContext.newPage();
      await page.setViewportSize({ width: browserZone === 'UTC' ? 1280 : 390, height: 900 });
      await page.goto(`/workforce?location=${locationId}`);
      const open = async () => { await page.getByRole('heading', { name: 'Location Time Logs', exact: true }).locator('..').getByRole('button').click(); };
      const save = async () => {
        const request = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith(`/time-logs/${log.id}/corrections`));
        const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/time-logs/${log.id}/corrections`));
        await correction(page).getByRole('button', { name: 'Save Correction' }).click();
        const submitted = (await request).postDataJSON() as Record<string, unknown>;
        expect((await response).status()).toBe(200);
        await expect(page.getByText('Correction saved with the original record retained.')).toBeVisible();
        return submitted;
      };
      await open();
      await expect(correction(page).getByLabel('Start', { exact: true })).toHaveValue('2026-10-06T06:15');
      await expect(correction(page).getByLabel('Break start', { exact: true })).toHaveValue('2026-10-06T07:00');
      const unchanged = await save();
      expect(unchanged).toMatchObject({ starts_at: before.starts_at, ends_at: before.ends_at, breaks: before.breaks });
      expect(await read()).toMatchObject({ worked_seconds: '7200.000000', breaks: before.breaks, starts_at: before.starts_at,
        ends_at: before.ends_at, original_author_id: before.original_author_id, created_at: before.created_at, editable_until: before.editable_until, version: 2 });
      await open();
      await correction(page).getByRole('textbox', { name: 'Notes', exact: true }).fill('Notes only');
      await save();
      expect(await read()).toMatchObject({ worked_seconds: '7200.000000', starts_at: before.starts_at, ends_at: before.ends_at, breaks: before.breaks, version: 3 });
      await open();
      await correction(page).getByRole('button', { name: 'Add break' }).click();
      await correction(page).getByLabel('Break start', { exact: true }).nth(1).fill('2026-10-06T08:00');
      await correction(page).getByLabel('Break end', { exact: true }).nth(1).fill('2026-10-06T08:05');
      await save();
      expect(await read()).toMatchObject({ worked_seconds: '6900.000000', version: 4 });
      const multipleBreaks = (await read()).breaks;
      await open();
      await correction(page).getByRole('textbox', { name: 'Notes', exact: true }).fill('Retain both breaks');
      await save();
      expect(await read()).toMatchObject({ worked_seconds: '6900.000000', starts_at: before.starts_at, ends_at: before.ends_at, breaks: multipleBreaks, version: 5 });
      await open();
      await expect(correction(page).getByLabel('Break start', { exact: true })).toHaveCount(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('two-breaks.png'), fullPage: true });
      await correction(page).getByLabel('Break end', { exact: true }).nth(1).fill('2026-10-06T08:10');
      await save();
      expect(await read()).toMatchObject({ worked_seconds: '6600.000000', version: 6 });
      await open();
      await correction(page).getByRole('button', { name: 'Remove break' }).nth(1).click();
      await save();
      expect(await read()).toMatchObject({ worked_seconds: '7200.000000', breaks: before.breaks, version: 7 });
      // Deliberate location-local changes cross midnight, with exact independent UTC expectations.
      await open();
      await correction(page).getByRole('button', { name: 'Remove break' }).click();
      await correction(page).getByLabel('Start', { exact: true }).fill('2026-10-06T23:30:12.123');
      await correction(page).getByLabel('End', { exact: true }).fill('2026-10-07T00:30:12.123');
      await save();
      expect(await read()).toMatchObject({ starts_at: '2026-10-07T03:30:12.123+00:00', ends_at: '2026-10-07T04:30:12.123+00:00', worked_seconds: '3600.000000', breaks: [], version: 8 });
      // Existing server microseconds survive the native input's millisecond presentation.
      expect((await managerContext.request.post(path + '/' + log.id + '/corrections', { headers: headers(), data: {
        expected_version: 8, starts_at: '2026-10-07T03:30:12.123456Z', ends_at: '2026-10-07T04:30:12.123456Z', breaks: [], notes: 'Precision fixture'
      } })).status()).toBe(200);
      const workerPage = await employeeContext.newPage();
      await workerPage.goto(`/workforce?location=${locationId}`);
      await workerPage.getByRole('heading', { name: 'Your time records', exact: true }).locator('..').getByRole('button').click();
      await expect(correction(workerPage).getByLabel('Start', { exact: true })).toHaveValue('2026-10-06T23:30:12.123');
      await correction(workerPage).getByRole('textbox', { name: 'Notes', exact: true }).fill('Employee shared correction');
      const ownResponse = workerPage.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/me/time-logs/${log.id}/corrections`));
      await correction(workerPage).getByRole('button', { name: 'Save Correction' }).click();
      expect((await ownResponse).status()).toBe(200);
      const final = await read();
      expect(final).toMatchObject({ starts_at: '2026-10-07T03:30:12.123456+00:00', ends_at: '2026-10-07T04:30:12.123456+00:00', worked_seconds: '3600.000000', version: 10, original_author_id: before.original_author_id, editable_until: before.editable_until });
      const effects = async () => (await inspector.query(`SELECT
        (SELECT count(*)::int FROM bm.time_log_revisions WHERE tenant_id=$1) revisions,
        (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) audit,
        (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) outbox`, [target.tenantId])).rows;
      const priorEffects = await effects();
      const body = { expected_version: 1, starts_at: original.starts_at, ends_at: original.ends_at, breaks: original.breaks, notes: 'stale' };
      expect((await managerContext.request.post(`${path}/${log.id}/corrections`, { headers: headers(), data: body })).status()).toBe(409);
      expect((await deniedContext.request.post(`${path}/${log.id}/corrections`, { headers: headers(), data: { ...body, expected_version: 10 } })).status()).toBe(403);
      expect(await effects()).toEqual(priorEffects);
      expect(await read()).toEqual(final);
      expect(priorEffects[0]?.revisions).toBe(10);
      await testInfo.attach('request-persistence.json', { body: Buffer.from(JSON.stringify({ browserZone, locationTimezone: 'America/New_York',
        before, unchangedRequest: unchanged, final, effectsBeforeAndAfterDeniedWrites: priorEffects }, null, 2)), contentType: 'application/json' });
    } finally { await managerContext.close(); await employeeContext.close(); await deniedContext.close(); await pool.end(); await inspector.end(); }
  });
}

for (const sample of [
  { date: '2026-03-08', start: '2026-03-08T06:30:00Z', end: '2026-03-08T07:30:00Z',
    invalid: '2026-03-08T02:30', error: 'nonexistent', changed: '2026-03-08T03:45', expectedEnd: '2026-03-08T07:45:00+00:00' },
  { date: '2025-11-02', start: '2025-11-02T05:30:00Z', end: '2025-11-02T06:30:00Z',
    invalid: '2025-11-02T01:45', error: 'ambiguous', changed: '2025-11-02T02:15', expectedEnd: '2025-11-02T07:15:00+00:00' }
]) {
  test(`FE03 R1 shared employee exception edits preserve DST ${sample.date} and re-review`, async ({ browser }) => {
    const pool = runtimePool(), inspector = inspectionPool();
    const target = await createHttpTenant(pool, 'r1-dst');
    const locationId = target.locations[0];
    await inspector.query(`UPDATE bm.locations SET timezone='America/New_York' WHERE tenant_id=$1 AND id=$2`, [target.tenantId, locationId]);
    const employee = await createTenantActor(pool, target, 'employee', [locationId], 'r1-dst-employee');
    const context = await actorContext(browser, employee, 'America/Los_Angeles');
    const owner = await actorContext(browser, target.owner);
    try {
      const created = await context.request.post('/api/v1/me/unscheduled-work', { headers: headers(), data: {
        employee_location_id: employee.employeeLocationIds[0], starts_at: sample.start, ends_at: sample.end,
        breaks: [], reason: 'DST actual work'
      } });
      expect(created.status()).toBe(201);
      const record = await created.json() as { id: string };
      const path = `/api/v1/me/unscheduled-work/${record.id}`;
      const read = async () => { const response = await context.request.get(path, { headers: readHeaders }); expect(response.status()).toBe(200); return await response.json() as Record<string, unknown>; };
      const before = await read();
      const page = await context.newPage();
      await page.goto(`/workforce?location=${locationId}`);
      await page.getByRole('button', { name: 'Ask for extra time' }).click();
      const creationForm = page.locator('form').filter({ has: page.getByRole('heading', { name: 'Record extra hours', exact: true, level: 2 }) });
      // the form needs the employee's work location (for its time zone); wait until it has loaded
      await expect(creationForm.locator('select[name=employee_location_id] option')).toHaveCount(1);
      await creationForm.getByLabel('Day you started', { exact: true }).fill(sample.date);
      await creationForm.getByLabel('From', { exact: true }).fill(sample.error === 'nonexistent' ? '01:30' : '00:30');
      await creationForm.getByLabel('To', { exact: true }).fill(sample.error === 'nonexistent' ? '03:30' : '02:30');
      await creationForm.getByLabel('Break from (optional)', { exact: true }).fill(sample.invalid.slice(11, 16));
      await creationForm.getByLabel('Break to (optional)', { exact: true }).fill(sample.error === 'nonexistent' ? '02:45' : '01:50');
      await creationForm.getByLabel('What did you work on?', { exact: true }).fill('Reject invalid break');
      let creations = 0;
      page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/me/unscheduled-work')) creations++; });
      await creationForm.getByRole('button', { name: 'Send for review' }).click();
      await expect(creationForm.getByLabel('Break from (optional)', { exact: true })).toHaveAttribute('aria-invalid', 'true');
      await expect(creationForm.locator('.field-error').first()).toContainText(sample.error === 'nonexistent' ? 'does not exist' : 'twice');
      expect(creations).toBe(0);
      await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
      const open = async () => { await page.getByRole('heading', { name: 'Your extra-hours requests', exact: true }).locator('..').getByRole('button', { name: /Unscheduled work/ }).click(); };
      await open();
      const save = async () => {
        const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/unscheduled-work/${record.id}/corrections`));
        await correction(page).getByRole('button', { name: 'Save Correction' }).click();
        expect((await response).status()).toBe(200);
        await expect(page.getByText('Correction saved with the original record retained.')).toBeVisible();
      };
      await save();
      expect(await read()).toMatchObject({ starts_at: before.starts_at, ends_at: before.ends_at, breaks: [], version: 2,
        created_at: before.created_at, editable_until: before.editable_until, original_author_id: before.original_author_id });
      const approvedResponse = await owner.request.post(`/api/v1/unscheduled-work/${record.id}/decision`, { headers: headers(), data: { expected_version: 2, decision: 'approve', notes: 'Verified DST work' } });
      expect(approvedResponse.status()).toBe(200);
      const approved = await approvedResponse.json() as { approved_time_log_id: string };
      expect(approved.approved_time_log_id).toBeTruthy();
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await expect(page.getByRole('button', { name: /Unscheduled work.*approved/i })).toBeVisible();
      await open();
      await correction(page).getByLabel('End', { exact: true }).fill(sample.invalid);
      let posts = 0;
      page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/corrections')) posts++; });
      await correction(page).getByRole('button', { name: 'Save Correction' }).click();
      await expect(page.locator('p[role=alert]')).toContainText(sample.error);
      expect(posts).toBe(0);
      expect(await read()).toMatchObject({ state: 'approved', version: 3, ends_at: before.ends_at });
      await correction(page).getByLabel('End', { exact: true }).fill(sample.changed);
      await save();
      expect(await read()).toMatchObject({ state: 'pending', version: 4, starts_at: before.starts_at, ends_at: sample.expectedEnd,
        breaks: [], editable_until: before.editable_until, grants_live_access: false });
      expect(posts).toBe(1);
      const reapproved = await owner.request.post(`/api/v1/unscheduled-work/${record.id}/decision`, { headers: headers(), data: { expected_version: 4, decision: 'approve', notes: 'Re-reviewed actual work' } });
      expect(reapproved.status()).toBe(200);
      expect(await reapproved.json()).toMatchObject({ state: 'approved', approved_time_log_id: approved.approved_time_log_id, grants_live_access: false });
      const logs = await context.request.get('/api/v1/me/time-logs', { headers: readHeaders });
      expect(logs.status()).toBe(200);
      const body = await logs.json() as { items: Array<Record<string, unknown>> };
      expect(body.items.find(item => item.id === approved.approved_time_log_id)).toMatchObject({ worked_seconds: sample.date === '2026-03-08' ? '4500.000000' : '6300.000000' });
    } finally { await context.close(); await owner.close(); await pool.end(); await inspector.end(); }
  });
}
