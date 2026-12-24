import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion, savePncSetup } from '../../packages/database/dist/index.js';
import { monday } from '../../apps/web/lib/employee-presentation';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';
import { pressedAt } from '../support/own-clock';
import { openEntry, openSafeDrop } from './transactions-helpers';
import { openRoleAndStores } from './owner-access-helpers';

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
    await savePncSetup(pool, { sessionId: target.owner.sessionId, locationId: location, expectedVersion: 0, siteName: `STATION${Date.now()}`, safeSerial: '', cashiers: [] });
    const page = await worker.newPage();
    await page.goto(`/operations?location=${location}&module=pnc`);
    // The two identical copies count as one shift: the employee may add the receipt and the upload goes ahead.
    await page.getByRole('button', { name: 'Add receipt photo' }).click();
    await page.getByLabel('PNC receipt photo', { exact: true }).setInputFiles({ name: 'pnc.jpg', mimeType: 'image/jpeg', buffer: jpeg });
    await page.getByRole('button', { name: 'Submit receipt' }).click();
    await expect(page.getByText(/Uploading the photo|Checking the photo|Reading the receipt|did not pass the check|taking longer|couldn.t read|Still reading/u).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/during your shift that sends the PNC report/u)).toHaveCount(0);

    const ownerPage = await owner.newPage();
    await ownerPage.goto(`/administration?location=${location}&view=people`);
    await openRoleAndStores(ownerPage, 'night-worker');
    const panel = ownerPage.getByRole('dialog', { name: 'Role & stores' });
    const duplicates = panel.getByRole('region', { name: 'Duplicate work records' });
    await expect(duplicates).toContainText('2 active work records');
    await duplicates.getByRole('listitem').filter({ hasText: 'Record from 2021-01-01' }).getByRole('button', { name: 'End this record' }).click();
    await expect(duplicates.getByRole('status').or(panel.getByText(/Extra record ended/u))).toContainText(
      // The PNC photo is now ready at once (migration 152), so the receipt may already be on one of the copies:
      // that copy is kept, which is the right answer; otherwise the copy is removed.
      /Extra record ended\. (1 duplicate shift removed\.|0 duplicate shifts removed\. 1 shift was kept because saved time or reports are on it\.)/u);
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
    // Owner, 18 Dec 2026: Team week is the calendar's Week · By person view.
    await page.goto(`/schedule?location=${location}`);
    await page.getByRole('button', { name: 'Week', exact: true }).click();
    await page.getByRole('button', { name: 'By person', exact: true }).click();
    const week = page.getByRole('region', { name: 'Weekly employee calendar' });
    const today = new Date().toISOString().slice(0, 10), shiftDay = new Date(Date.now() + 26 * 3600_000).toISOString().slice(0, 10);
    if (monday(shiftDay) !== monday(today)) await page.getByRole('button', { name: 'Next week', exact: true }).click();
    const shift = week.locator('details.sched-person-shift').first();
    await shift.locator('summary').click();
    await shift.getByRole('button', { name: 'Remove from this shift' }).click();
    const form = shift.getByRole('form', { name: 'Remove from this shift' });
    await form.getByLabel('Reason').fill('Added by mistake');
    await form.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(week.locator('details.sched-person-shift')).toHaveCount(0);
    expect((await inspect.query<{ state: string }>('SELECT state FROM bm.shift_assignments WHERE employee_location_assignment_id=$1', [employee.employeeLocationIds[0]])).rows.map(row => row.state)).toEqual(['revoked']);
  } finally {
    await owner.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});

test('The clock is kept on the server: another device sees it, the start can be changed, the manager sees who is in', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, 'Synthetic server clock'), location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [location], 'clock-worker');
  await liveShift(pool, target, location, employee.employeeLocationIds[0] ?? '', -2, 4);
  const phone = await actorContext(browser, employee, 'UTC'), laptop = await actorContext(browser, employee, 'UTC'), owner = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await phone.newPage();
    await page.goto(`/workforce?location=${location}`);
    const clock = page.getByRole('region', { name: 'Clock in / Clock out' });
    await clock.getByRole('button', { name: 'I started earlier' }).click();
    const earlier = new Date(Date.now() - 3600_000).toISOString().slice(0, 16);
    await clock.getByLabel('I started at').fill(earlier);
    // Owner, 23 Dec 2026: the earlier start is a request with a reason; the clock itself starts now.
    await clock.getByRole('button', { name: 'Clock in and send for approval' }).click();
    await expect(clock.getByRole('alert')).toHaveText('Say why you are asking for an earlier start.');
    await clock.getByLabel('Why?').fill('Served customers first');
    await clock.getByRole('button', { name: 'Clock in and send for approval' }).click();
    await expect(clock.getByText(/On shift ·/u)).toBeVisible();
    await expect(clock.getByText(/Waiting for approval: (59m|1h)/u)).toBeVisible();
    const stored = (await inspect.query<{ id: string; started_at: Date; pressed_at: Date }>('SELECT id,started_at,pressed_at FROM bm.work_clocks WHERE membership_id=$1', [employee.membershipId])).rows[0];
    expect(stored?.started_at).toEqual(stored?.pressed_at);
    expect(Date.now() - (stored?.pressed_at.getTime() ?? 0)).toBeLessThan(60_000);
    // For the later start below: as if Clock in had been pressed an hour ago.
    await pressedAt(inspect, stored?.id ?? '', new Date(Date.now() - 3600_000).toISOString());

    // Another device shows the same running clock.
    const other = await laptop.newPage();
    await other.goto(`/workforce?location=${location}`);
    const otherClock = other.getByRole('region', { name: 'Clock in / Clock out' });
    await expect(otherClock.getByText(/On shift ·/u)).toBeVisible();
    await otherClock.getByRole('button', { name: 'Change start time' }).click();
    const later = new Date(Date.now() - 1800_000).toISOString().slice(0, 16);
    await otherClock.getByRole('form', { name: 'Change start time' }).getByLabel('I started at').fill(later);
    await otherClock.getByRole('button', { name: 'Save start time' }).click();
    await expect(other.getByRole('status').filter({ hasText: 'Start time changed.' })).toBeVisible();

    // The owner sees who is clocked in.
    const ownerPage = await owner.newPage();
    await ownerPage.goto(`/workforce?location=${location}`);
    const now = ownerPage.getByRole('region', { name: 'Clocked in now' });
    await expect(now).toContainText('clock-worker employee');
    await expect(now).toContainText('clocked in');

    // Clock out on the phone (its copy is stale: it refreshes and still saves the time).
    await page.reload();
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/me/time-logs' && response.request().method() === 'POST');
    await clock.getByRole('button', { name: 'Clock out', exact: true }).click();
    expect((await saved).status()).toBe(201);
    await expect(page.getByRole('status').filter({ hasText: 'Clocked out. Your time is saved.' })).toBeVisible();
    await ownerPage.reload();
    await expect(ownerPage.getByRole('table')).toBeVisible();
    await expect(ownerPage.getByRole('region', { name: 'Clocked in now' })).toHaveCount(0);
  } finally {
    await Promise.all([phone.close(), laptop.close(), owner.close()]);
    await Promise.all([pool.end(), inspect.end()]);
  }
});

test('Own time outside the shift is explained on the form; Lottery stays hidden while it is off', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool();
  const target = await createHttpTenant(pool, 'Synthetic hours form'), location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [location], 'form-worker');
  await liveShift(pool, target, location, employee.employeeLocationIds[0] ?? '', -2, 4);
  const context = await actorContext(browser, employee, 'UTC');
  try {
    const page = await context.newPage();
    await page.goto(`/workforce?location=${location}`);
    await page.getByRole('button', { name: 'I forgot to clock in or out' }).click();
    const time = page.locator('form').filter({ has: page.getByRole('heading', { name: 'Enter your time', exact: true }) });
    const start = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 16), end = new Date(Date.now() - 1800_000).toISOString().slice(0, 16);
    await time.getByLabel('Start', { exact: true }).fill(start);
    await time.getByLabel('End', { exact: true }).fill(end);
    await time.getByRole('button', { name: 'Send for approval' }).click();
    await expect(time.locator('.field-error')).toContainText('Enter times inside it; use Ask for extra time for time outside it.');
    await expect(page.getByText('Access denied or revoked')).toHaveCount(0);

    // Lottery is off at this location: no tab, and no switch for an employee even by its own address.
    await page.goto(`/operations?location=${location}`);
    await expect(page.getByRole('navigation', { name: 'Daily modules' }).getByRole('link', { name: 'Lottery' })).toHaveCount(0);
    await page.goto(`/operations?location=${location}&module=lottery`);
    await expect(page.getByRole('button', { name: 'Enable Lottery' })).toHaveCount(0);
  } finally { await context.close(); await pool.end(); }
});

test('Employees open the day photos in the viewer; a large-cash notice opens its entry in one tap', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool();
  const target = await createHttpTenant(pool, 'Synthetic day photos'), location = target.locations[0];
  const author = await createTenantActor(pool, target, 'employee', [location], 'photo-author');
  const colleague = await createTenantActor(pool, target, 'employee', [location], 'photo-colleague');
  await liveShift(pool, target, location, author.employeeLocationIds[0] ?? '', -1, 3);
  // Employees reach the location's day only during their own shift.
  await liveShift(pool, target, location, colleague.employeeLocationIds[0] ?? '', -1, 3);
  const writer = await actorContext(browser, author), reader = await actorContext(browser, colleague), owner = await actorContext(browser, target.owner);
  try {
    const page = await writer.newPage();
    await page.goto(`/operations?location=${location}`);
    const cash = await openSafeDrop(page);
    await cash.getByLabel('Amount').fill('250.00');
    const photo = Buffer.from(await page.evaluate(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 400; canvas.height = 300;
      const context = canvas.getContext('2d'); if (context === null) throw new Error('No canvas');
      context.fillStyle = '#f4f1ea'; context.fillRect(0, 0, 400, 300); context.fillStyle = '#222'; context.font = '32px sans-serif'; context.fillText('DROP $250', 40, 150);
      const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.9); });
      if (blob === null) throw new Error('No JPEG');
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    }));
    await cash.locator('input[type=file]').last().setInputFiles({ name: 'slip.jpg', mimeType: 'image/jpeg', buffer: photo });
    await expect(cash.getByRole('status').filter({ hasText: 'Photo ready.' })).toBeVisible({ timeout: 60_000 });
    const saving = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/v1/locations/${location}/safe-drops`);
    await cash.getByRole('button', { name: 'Save Safe Drop' }).click();
    const saved = await saving; expect(saved.status()).toBe(201);
    const record = await saved.json() as { id: string };

    // A colleague sees the day's entry with its photo and opens it inside the app.
    const other = await reader.newPage();
    await other.goto(`/operations?location=${location}`);
    await other.getByRole('button', { name: 'Everyone today', exact: true }).click();
    const opened = await openEntry(other, '$250.00');
    await opened.getByRole('button', { name: 'Open photo 1' }).click();
    const viewer = other.getByRole('dialog', { name: /Photo viewer/u });
    await expect(viewer).toBeVisible();
    await expect.poll(async () => viewer.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await expect(viewer.getByRole('link', { name: 'Download' })).toHaveAttribute('href', /\/download$/u);
    const inline = await other.request.get(`${await viewer.locator('img').getAttribute('src')}`);
    expect(inline.headers()['content-disposition']).toMatch(/^inline;/u);
    await viewer.getByRole('button', { name: 'Close' }).click();
    await expect(viewer).toHaveCount(0);

    // The owner gets the large-cash notice; one tap opens that Safe Drop.
    const ownerPage = await owner.newPage();
    await ownerPage.goto('/notifications');
    await ownerPage.getByRole('button', { name: /A large cash entry was recorded/u }).first().click();
    await expect(ownerPage).toHaveURL(new RegExp(`open=safe_drop:${record.id}`, 'u'));
    await expect(ownerPage.getByRole('dialog')).toBeVisible();
    await expect(ownerPage.getByRole('dialog').getByRole('img', { name: 'Photo 1' })).toBeVisible();
  } finally {
    await Promise.all([writer.close(), reader.close(), owner.close()]);
    await pool.end();
  }
});

// Owner, 13 Nov 2026: shifts outside the calendar (retired template builder) blocked publishing while the calendar
// looked empty. The owner sees them on the Schedule page and removes them; a shift that has started is kept.
test('The owner sees shifts outside the calendar and removes them', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, 'Synthetic outside calendar'), location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [location], 'hidden-shift-worker');
  // One publish of the retired builder with a running and an upcoming shift (a later publish would replace the first).
  const now = Math.floor(Date.now() / 1000) * 1000, relation = employee.employeeLocationIds[0] ?? '';
  const at = (startHours: number, hours: number) => {
    const start = new Date(now + startHours * 3600_000).toISOString(), end = new Date(now + (startHours + hours) * 3600_000).toISOString();
    return { employeeLocationId: relation, localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19), resolvedStartAt: start, resolvedEndAt: end,
      startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false };
  };
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Synthetic retired builder', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [at(-1, 3), at(30, 4)] });
  const owner = await actorContext(browser, target.owner), worker = await actorContext(browser, employee);
  try {
    const page = await owner.newPage();
    // Owner, 18 Dec 2026: the list is on the schedule's Setup tab.
    await page.goto(`/schedule?location=${location}&tab=setup`);
    const panel = page.getByRole('region', { name: 'Shifts outside the calendar' });
    await expect(panel.getByRole('listitem')).toHaveCount(2);
    await expect(panel.getByRole('listitem').first()).toContainText('started, kept');
    await panel.getByRole('button', { name: 'Remove selected (1)' }).click();
    await expect(panel.getByRole('status')).toContainText('1 shift removed.');
    await expect(panel.getByRole('listitem')).toHaveCount(1);
    expect((await inspect.query<{ state: string }>('SELECT state FROM bm.shift_assignments WHERE employee_location_assignment_id=$1 ORDER BY resolved_start_at', [employee.employeeLocationIds[0]])).rows.map(row => row.state))
      .toEqual(['published', 'revoked']);
    // Employees never see the panel.
    const employeePage = await worker.newPage();
    await employeePage.goto(`/schedule?location=${location}&tab=setup`);
    await expect(employeePage.getByRole('region', { name: 'Shifts outside the calendar' })).toHaveCount(0);
  } finally {
    await owner.close(); await worker.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});
