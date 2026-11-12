import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { monday } from '../../apps/web/lib/employee-presentation';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';

// Owner report, 12 Nov 2026 (Crown Belair): an employee had two work records at one location and two copies of every
// night shift. Report uploads refused ("doesn't show one shift"), lists showed him twice, the copies could not be removed.

type Pool = ReturnType<typeof runtimePool>;
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');

async function liveShift(pool: Pool, target: HttpTenant, location: string, relation: string, startOffsetHours: number, hours: number) {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const start = new Date(now + startOffsetHours * 3600_000).toISOString(), end = new Date(now + (startOffsetHours + hours) * 3600_000).toISOString();
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Synthetic station fixes', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: relation, localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19), resolvedStartAt: start, resolvedEndAt: end,
      startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations', 'pos_report', 'pnc_report'], overlapApproved: false }] });
}

/** Recreates the data the station had: a second active record and a copy of each shift on it (triggers off). */
async function duplicate(inspect: Pool, target: HttpTenant, actor: HttpActor, location: string): Promise<string> {
  const client = await inspect.connect(), second = randomUUID();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE bm.employee_location_assignments DISABLE TRIGGER employee_location_single_active_record');
    await client.query('ALTER TABLE bm.shift_assignments DISABLE TRIGGER shift_assignment_no_overlap');
    await client.query(`INSERT INTO bm.employee_location_assignments (tenant_id,id,employee_membership_id,location_id,location_role,status,active_from)
                        VALUES ($1,$2,$3,$4,'employee','active','2021-01-01')`, [target.tenantId, second, actor.membershipId, location]);
    const originals = (await client.query<{ id: string }>('SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1', [actor.employeeLocationIds[0]])).rows;
    for (const row of originals) {
      const copy = randomUUID();
      await client.query(`INSERT INTO bm.shift_assignments SELECT (jsonb_populate_record(NULL::bm.shift_assignments,
        to_jsonb(a) || jsonb_build_object('id', $2::uuid, 'employee_location_assignment_id', $3::uuid, 'version', 1))).* FROM bm.shift_assignments a WHERE a.id=$1`, [row.id, copy, second]);
      await client.query(`INSERT INTO bm.shift_assignment_responsibilities SELECT (jsonb_populate_record(NULL::bm.shift_assignment_responsibilities,
        to_jsonb(r) || jsonb_build_object('shift_assignment_id', $2::uuid))).* FROM bm.shift_assignment_responsibilities r WHERE r.shift_assignment_id=$1`, [row.id, copy]);
    }
    await client.query('ALTER TABLE bm.shift_assignments ENABLE TRIGGER shift_assignment_no_overlap');
    await client.query('ALTER TABLE bm.employee_location_assignments ENABLE TRIGGER employee_location_single_active_record');
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  return second;
}

test('A duplicated shift no longer blocks the PNC upload; the owner ends the extra record', async ({ browser }) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, 'Synthetic station fixes'), location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [location], 'night-worker');
  await liveShift(pool, target, location, employee.employeeLocationIds[0] ?? '', -1, 3);
  const second = await duplicate(inspect, target, employee, location);
  const worker = await actorContext(browser, employee), owner = await actorContext(browser, target.owner);
  try {
    const page = await worker.newPage();
    const shiftsLoaded = page.waitForResponse(response => response.url().includes('/api/v1/me/schedule'));
    await page.goto(`/operations?location=${location}&module=pnc`);
    await shiftsLoaded;
    const card = page.locator('form').filter({ has: page.getByRole('button', { name: 'Upload & submit report' }) });
    await card.locator('input[type=file]').last().setInputFiles({ name: 'pnc.jpg', mimeType: 'image/jpeg', buffer: jpeg });
    await card.getByRole('button', { name: 'Upload & submit report' }).click();
    // The two identical copies count as one shift: the upload goes ahead.
    await expect(page.getByText(/Uploading the report|Checking the photo|Report received|did not pass the check|taking longer/u).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Your schedule (doesn’t show|has)/u)).toHaveCount(0);

    const ownerPage = await owner.newPage();
    await ownerPage.goto(`/administration?location=${location}&view=people`);
    await ownerPage.getByRole('row').filter({ hasText: 'night-worker' }).getByRole('button', { name: 'Manage access' }).click();
    const panel = ownerPage.getByRole('dialog', { name: 'Manage access' });
    const duplicates = panel.getByRole('region', { name: 'Duplicate work records' });
    await expect(duplicates).toContainText('2 active work records');
    await duplicates.getByRole('listitem').filter({ hasText: 'Record from 2021-01-01' }).getByRole('button', { name: 'End this record' }).click();
    await expect(duplicates.getByRole('status').or(panel.getByText(/Extra record ended/u))).toContainText(/Extra record ended\. 1 duplicate shift removed\./u);
    expect((await inspect.query<{ status: string }>('SELECT status FROM bm.employee_location_assignments WHERE id=$1', [second])).rows[0]?.status).toBe('inactive');
    await expect(panel.getByRole('region', { name: 'Duplicate work records' })).toHaveCount(0);
  } finally {
    await worker.close(); await owner.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});

test('The owner removes a person from one shift in Team week; overlapping shifts are refused', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, 'Synthetic shift removal'), location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [location, target.locations[1]], 'removable-worker');
  await liveShift(pool, target, location, employee.employeeLocationIds[0] ?? '', 26, 4);
  // The same person cannot be booked at the same time at another location.
  await expect(liveShift(pool, target, target.locations[1], employee.employeeLocationIds[1] ?? '', 27, 4)).rejects.toMatchObject({ code: 'BM422' });
  const owner = await actorContext(browser, target.owner);
  try {
    const page = await owner.newPage();
    await page.goto(`/schedule?location=${location}`);
    const week = page.getByRole('region', { name: 'Weekly employee calendar' });
    const today = new Date().toISOString().slice(0, 10), shiftDay = new Date(Date.now() + 26 * 3600_000).toISOString().slice(0, 10);
    if (monday(shiftDay) !== monday(today)) await page.getByRole('button', { name: 'Next week', exact: true }).click();
    const shift = week.locator('.team-calendar-shift').first();
    await shift.locator('summary').click();
    await shift.getByRole('button', { name: 'Remove from this shift' }).click();
    const form = shift.getByRole('form', { name: 'Remove from this shift' });
    await form.getByLabel('Reason').fill('Added by mistake');
    await form.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(week.locator('.team-calendar-shift')).toHaveCount(0);
    expect((await inspect.query<{ state: string }>('SELECT state FROM bm.shift_assignments WHERE employee_location_assignment_id=$1', [employee.employeeLocationIds[0]])).rows.map(row => row.state)).toEqual(['revoked']);
  } finally {
    await owner.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});
