import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { createScheduleVersion, getLocationShiftAccess, publishScheduleVersion, setLocationShiftAccess } from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, grantOperations, runtimePool } from './bm013-http-helpers';

const hour = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

test('D-44 shift-only entry: the switch locks Operations for an off-shift employee, shows the countdown and previous shift, and unlocks when off', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic shift-only entry');
  const location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [location], 'Rita');
  await grantOperations(pool, target, employee, location, ['view', 'create', 'edit', 'cancel']);
  const relation = employee.employeeLocationIds[0]; if (!relation) throw Error('Missing fixture employee location');
  // One shift that ended 3 hours ago and one that starts in 3 hours, each one hour long (UTC location).
  const now = Math.floor(Date.now() / 1000) * 1000;
  const shift = (start: number) => ({ employeeLocationId: relation, localDate: iso(start).slice(0, 10), localStartAt: iso(start).slice(0, 19),
    localEndAt: iso(start + hour).slice(0, 19), resolvedStartAt: iso(start), resolvedEndAt: iso(start + hour),
    startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false });
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Synthetic shift-only shifts', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    assignments: [shift(now - 4 * hour), shift(now + 3 * hour)], idempotencyKey: randomUUID() });

  const context = await actorContext(browser, employee, 'UTC'), page = await context.newPage();
  try {
    // Switch off (the default): the workspace is there, no lock.
    await page.goto('/operations?location=' + location);
    await expect(page.locator('main h1').first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Entry opens with your shift' })).toHaveCount(0);

    // Switch on: locked, with the countdown to one hour before the next shift and the previous shift.
    await setLocationShiftAccess(pool, { sessionId: target.owner.sessionId, locationId: location, shiftOnly: true, graceMinutes: 60, expectedVersion: 0 });
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Entry opens with your shift' })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Opens in' })).toContainText(/Opens in [0-9]+h [0-9]{2}m/u);
    await expect(page.getByLabel('Your previous shift')).toContainText('Safe Drops since');
    await expect(page.getByRole('region', { name: 'Entry opens with your shift' }).getByRole('link', { name: 'My entries' })).toBeVisible();
    // The API refuses the employee's attempt to change the switch.
    const put = await page.request.put(`/api/v1/locations/${location}/shift-access`, {
      headers: { 'content-type': 'application/json', origin: new URL(page.url()).origin, 'idempotency-key': randomUUID() },
      data: { shift_only: false, grace_minutes: 60, expected_version: 1 } });
    expect(put.status()).toBe(404);
    const status = await page.request.get(`/api/v1/locations/${location}/my-shift-status`, { headers: { origin: new URL(page.url()).origin } });
    expect(status.status()).toBe(200);
    expect(await status.json()).toMatchObject({ shift_only: true, locked: true, applies_to_me: true });

    // Switch off again: unlocked.
    await setLocationShiftAccess(pool, { sessionId: target.owner.sessionId, locationId: location, shiftOnly: false, graceMinutes: 60, expectedVersion: 1 });
    await page.reload();
    await expect(page.locator('main h1').first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Entry opens with your shift' })).toHaveCount(0);
  } finally { await context.close(); }
});

test('D-44 shift-only entry: the owner turns the switch on and sets the grace from Administration', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic shift-only settings');
  const location = target.locations[0];
  const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
  try {
    await page.goto(`/administration?location=${location}&view=locations`);
    const card = page.getByRole('form', { name: /^Shift-only entry/u });
    await expect(card).toBeVisible();
    await expect(card.getByLabel('Employees enter only during their shift')).not.toBeChecked();
    await expect(card.getByLabel('Grace before and after a shift (minutes)')).toHaveValue('60');
    await card.getByLabel('Employees enter only during their shift').check();
    await card.getByLabel('Grace before and after a shift (minutes)').fill('45');
    await card.getByRole('button', { name: 'Save shift access' }).click();
    await expect(card.getByRole('status')).toHaveText('Shift access saved.');
    await expect(getLocationShiftAccess(pool, { sessionId: target.owner.sessionId, locationId: location }))
      .resolves.toMatchObject({ shift_only: true, grace_minutes: 45, version: 1 });
  } finally { await context.close(); }
});
