import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { applyLocationOperationsPreset, createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';

// Design study 03 (R2-R6): navigation, Back links, report uploads without a shift choice, one payout form.
async function shiftsNow(pool: ReturnType<typeof runtimePool>, target: HttpTenant, locationId: string, people: readonly (readonly [HttpActor, readonly string[]])[]) {
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'Design shift', idempotencyKey: randomUUID() });
  const now = Math.floor(Date.now() / 1000) * 1000, start = new Date(now - 3600_000).toISOString(), end = new Date(now + 3 * 3600_000).toISOString();
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    assignments: people.map(([actor, responsibilities]) => ({ employeeLocationId: actor.employeeLocationIds[0] ?? '', localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19),
      resolvedStartAt: start, resolvedEndAt: end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities, overlapApproved: false })),
    idempotencyKey: randomUUID() } as never);
}

test('Design PR105: management reaches PNC reports from the menu and Back returns to the page before', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Design nav'), location = target.locations[0];
  const manager = await createTenantActor(pool, target, 'manager', [location], 'Design');
  await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: manager.membershipId ?? '', kind: 'manager',
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  try {
    for (const actor of [manager, target.owner]) {
      const context = await actorContext(browser, actor, 'UTC'), page = await context.newPage();
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/?location=${location}`);
      const menu = page.getByRole('navigation', { name: 'Primary navigation' });
      const labels = await menu.getByRole('link').allInnerTexts();
      expect(labels[labels.indexOf('POS reports') + 1]).toBe('PNC reports');
      await expect(page.getByRole('navigation', { name: 'Page return navigation' })).toContainText('Workspace home');
      if (actor === manager) await expect(page.getByRole('heading', { name: 'People today' })).toBeVisible();
      await menu.getByRole('link', { name: 'PNC reports' }).click();
      await expect(page).toHaveURL(/module=pnc/u);
      await expect(page.getByRole('heading', { level: 2, name: 'PNC', exact: true })).toBeVisible();
      await expect(menu.getByRole('link', { name: 'PNC reports' })).toHaveAttribute('aria-current', 'page');
      await menu.getByRole('link', { name: 'Reports', exact: true }).click();
      await expect(page).toHaveURL(/\/reports/u);
      const back = page.getByRole('navigation', { name: 'Page return navigation' }).getByRole('link', { name: 'Back to PNC reports' });
      await expect(back).toBeVisible();
      await back.click();
      await expect(page).toHaveURL(/module=pnc/u);
      await expect(page.getByRole('navigation', { name: 'Page return navigation' }).getByRole('link', { name: 'Back to Overview' })).toBeVisible();
      await context.close();
    }
  } finally { await pool.end(); }
});

test('Design PR105: employees see report pages only with the duty, and never choose a shift', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Design duty'), location = target.locations[0];
  const onDuty = await createTenantActor(pool, target, 'employee', [location], 'Duty');
  const core = await createTenantActor(pool, target, 'employee', [location], 'Core');
  for (const actor of [onDuty, core]) await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: actor.membershipId ?? '', kind: 'employee',
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  await shiftsNow(pool, target, location, [[onDuty, ['operations', 'pos_report', 'pnc_report']], [core, ['operations']]]);
  try {
    const context = await actorContext(browser, onDuty, 'UTC'), page = await context.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?location=${location}`);
    await expect(page.getByRole('heading', { level: 1, name: 'My day' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'My pay' })).toBeVisible();
    const menu = page.getByRole('navigation', { name: 'Primary navigation' });
    await expect(menu.getByRole('link', { name: 'POS reports' })).toBeVisible();
    await expect(menu.getByRole('link', { name: 'PNC reports' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Upload POS/u })).toBeVisible();
    await page.getByRole('link', { name: /Upload PNC report/u }).click();
    await expect(page).toHaveURL(/module=pnc/u);
    await expect(page.getByRole('heading', { level: 2, name: 'PNC', exact: true })).toBeVisible();
    await expect(page.getByText(/PNC safe isn.t set up yet/u)).toBeVisible();
    await expect(page.getByLabel(/Responsible/u)).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Page return navigation' }).getByRole('link', { name: 'Back to My day' })).toBeVisible();
    await page.goto(`/pos?location=${location}`);
    await expect(page.getByRole('heading', { name: /^Day report · /u })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Read the report' })).toBeVisible();
    await expect(page.getByLabel(/Responsible/u)).toHaveCount(0);
    await expect(page.getByText(/ask your manager to add|permission|not authorized/iu)).toHaveCount(0);
    // The same entry points on a phone: the More menu.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/?location=${location}`);
    await page.getByRole('navigation', { name: 'Employee navigation' }).getByRole('button').click();
    await expect(page.getByRole('navigation', { name: 'Mobile primary navigation' }).getByRole('link', { name: 'PNC reports' })).toBeVisible();
    await context.close();

    const plain = await actorContext(browser, core, 'UTC'), other = await plain.newPage();
    await other.setViewportSize({ width: 1440, height: 900 });
    await other.goto(`/?location=${location}`);
    await expect(other.getByRole('heading', { level: 1, name: 'My day' })).toBeVisible();
    const reduced = other.getByRole('navigation', { name: 'Primary navigation' });
    await expect(reduced.getByRole('link', { name: 'Transactions' })).toBeVisible();
    await expect(reduced.getByRole('link', { name: 'POS reports' })).toHaveCount(0);
    await expect(reduced.getByRole('link', { name: 'PNC reports' })).toHaveCount(0);
    await expect(other.getByRole('link', { name: /Upload P/u })).toHaveCount(0);
    await other.goto(`/operations?location=${location}`);
    await expect(other.getByRole('navigation', { name: 'Daily modules' }).getByRole('link', { name: /POS|PNC/u })).toHaveCount(0);
    await plain.close();
  } finally { await pool.end(); }
});

test('Design PR105: Team pay lists every employee with the pay totals; employees cannot read team pay', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Design pay'), location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [location], 'Paid');
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/pay?location=${location}`);
    // Pay redesign (owner, 14 Nov 2026): totals and one row per employee; without a pay schedule the row says so.
    const totals = page.getByLabel('Pay totals');
    for (const label of ['Still due', 'Earned', 'Paid', 'Advances to take back']) await expect(totals.getByText(label, { exact: true })).toBeVisible();
    await page.getByLabel('Period').selectOption('current');
    const row = page.locator('.pay-table tbody tr').filter({ hasText: 'Paid employee' });
    await expect(row).toContainText('Needs pay schedule');
    await context.close();
    const staff = await actorContext(browser, employee, 'UTC'), mine = await staff.newPage();
    await mine.goto('/');
    expect(await mine.evaluate(async (url) => (await fetch(url)).status, `/api/v1/pay/team?mode=current&from=2026-11-12&through=2026-11-12`)).toBe(404);
    await staff.close();
  } finally { await pool.end(); }
});

test('Cash settings: owner renames the Safe Drop categories and sets the alert amount; employees see the names, not the card', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Cash settings'), location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [location], 'Cashier');
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/operations?location=${location}&module=cash`);
    // The standard names, and the settings card with alerts on at 100.00.
    await page.getByRole('button', { name: 'Names and alerts', exact: true }).click();
    const card = page.getByRole('form', { name: /Names and alerts/u });
    await expect(card).toBeVisible();
    await expect(card.getByLabel('Tell us when it is more than')).toHaveValue('100.00');
    await expect(page.getByRole('region', { name: 'Safe drops', exact: true })).toContainText('Weekend Safe Drop');
    await card.getByLabel('Tell us when it is more than').fill('250');
    await card.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
    // Each category is renamed by itself (owner, 31 Dec 2026).
    const rename = async (from: string, to: string) => { await page.getByRole('button', { name: `Rename ${from}`, exact: true }).click(); const box = page.getByRole('dialog', { name: `Rename ${from}`, exact: true }); await box.getByLabel('Name').fill(to); await box.getByRole('button', { name: 'Save', exact: true }).click(); return box; };
    await rename('Weekend Safe Drop', 'Weekend drop'); await expect(page.getByText('Weekend Safe Drop is now Weekend drop.')).toBeVisible();
    await rename("1's and 5's", 'Ones and fives'); await expect(page.getByText("1's and 5's is now Ones and fives.")).toBeVisible();
    await expect(page.getByRole('region', { name: 'Safe drops', exact: true })).toContainText('Weekend drop');
    await expect(page.getByRole('region', { name: 'Safe drops', exact: true })).toContainText('Ones and fives');
    // Two categories cannot share a name.
    await expect((await rename('Ones and fives', 'weekend drop')).getByRole('alert')).toContainText('already a category with that name');
    await owner.close();

    const staff = await actorContext(browser, employee, 'UTC'), mine = await staff.newPage();
    await mine.goto(`/operations?location=${location}&module=cash`);
    if (await mine.getByRole('dialog').count() === 0) await mine.getByRole('button', { name: 'Safe drop', exact: true }).click();
    await expect(mine.getByRole('dialog', { name: 'New safe drop', exact: true })).toContainText('Weekend drop');
    await expect(mine.getByRole('dialog', { name: 'New safe drop', exact: true })).toContainText('Ones and fives');
    await expect(mine.getByRole('form', { name: /Names and alerts/u })).toHaveCount(0);
    const seen = await mine.evaluate(async (url) => (await fetch(url)).json(), `/api/v1/locations/${location}/cash-settings`) as Record<string, unknown>;
    expect(seen).toMatchObject({ can_edit: false, alert_over_minor_units: null });
    await staff.close();
  } finally { await pool.end(); }
});

test('Hours: the team week totals and one Add a record button that opens the entry form in a pop-up', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Hours cards'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/workforce?location=${location}`);
    const cards = page.getByLabel('Week totals');
    await expect(cards).toBeVisible();
    for (const label of ['Paid so far', 'Late arrivals', 'Shifts with no time', 'Requests waiting']) await expect(cards.getByText(label, { exact: true })).toBeVisible();
    // The manager entry form is behind the one button, in a pop-up.
    await expect(page.getByRole('heading', { name: 'Manager Time Entry' })).toHaveCount(0);
    await page.getByRole('button', { name: '+ Add a record' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Manager Time Entry' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('heading', { name: 'Manager Time Entry' })).toHaveCount(0);
    // The exact comparison (to the second) is still one tab away, with its own Add manager record button.
    await page.getByRole('navigation', { name: 'Hours sections' }).getByRole('button', { name: 'Exact times' }).click();
    await expect(page.getByRole('region', { name: 'Week at a glance' })).toBeVisible();
    await owner.close();
  } finally { await pool.end(); }
});

test('Location settings: About card, Related configuration with Open links, Review & save and Cancel', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Settings page'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/settings?location=${location}`);
    await expect(page.getByRole('heading', { name: 'Location settings', level: 1 })).toBeVisible();
    await expect(page.getByText('Make it yours')).toBeVisible();
    const about = page.getByRole('region', { name: /^About / });
    for (const label of ['Location name', 'Business type', 'Time zone', 'Business day cutoff', 'PNC window cutoff', 'Currency']) {
      await expect(about.getByLabel(label, { exact: true })).toBeVisible();
    }
    await expect(about.getByLabel('Currency')).toHaveValue('USD · 2 decimal places');
    const related = page.getByRole('region', { name: 'Related configuration' });
    for (const title of ['Entry rules & modules', 'PNC safe', 'Shift pattern', 'Fuel setup']) {
      await expect(related.getByRole('link', { name: `Open ${title}` })).toBeVisible();
    }
    await expect(related.getByRole('link', { name: 'Open Entry rules & modules' })).toHaveAttribute('href', new RegExp(`view=modules`, 'u'));
    // Cancel only matters once something is edited, and puts the saved value back.
    const cancel = about.getByRole('button', { name: 'Cancel' }), name = about.getByLabel('Location name', { exact: true });
    const original = await name.inputValue();
    await expect(cancel).toBeDisabled();
    await name.fill('Edited name');
    await expect(cancel).toBeEnabled();
    await cancel.click();
    await expect(name).toHaveValue(original);
    await expect(about.getByRole('button', { name: 'Review & save settings' })).toBeVisible();
    await owner.close();
  } finally { await pool.end(); }
});

test('Operational setup: one Entry rules form, modules toggle, the PNC safe setup opens', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Setup page'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/administration?location=${location}&view=modules`);
    await expect(page.getByRole('heading', { name: 'Operational setup', level: 1 })).toBeVisible();
    await expect(page.getByText('Make it yours')).toBeVisible();
    const rules = page.getByRole('form', { name: /^Entry rules/u });
    await expect(rules).toBeVisible();
    await expect(rules.getByLabel('Employees enter only during their shift')).toBeVisible();
    await expect(rules.getByLabel('Large-amount limit ($)')).toBeVisible();
    await expect(rules.getByLabel('Require a photo with employee Safe Drops and Payouts')).toBeVisible();
    await expect(rules.getByRole('button', { name: 'Save entry rules' })).toHaveCount(1);
    await rules.getByRole('button', { name: 'Save entry rules' }).click();
    await expect(rules.getByRole('status')).toContainText(/Entry rules saved|No changes/u);
    await expect(page.getByRole('heading', { name: 'Available modules' })).toBeVisible();
    await expect(page.getByLabel('Enable EBT')).toBeVisible();
    await expect(page.getByText('Owners and managers share this page')).toBeVisible();
    await page.getByText('PNC safe: Site Name, serial and cashier names', { exact: true }).click();
    await expect(page.locator('#pnc-source-setup')).toHaveJSProperty('open', true);
    await expect(page.locator('#pnc-source-setup').getByRole('button', { name: 'Save PNC setup' })).toBeVisible();
    await owner.close();
  } finally { await pool.end(); }
});

test('Locations: header action, Location / Entity / Setup table with Open settings, create disclosure', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Locations page'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/administration?location=${location}&view=locations`);
    await expect(page.getByText('Business at a glance')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Locations', level: 1 })).toBeVisible();
    const table = page.getByRole('table');
    for (const head of ['Location', 'Entity', 'Setup']) await expect(table.getByRole('columnheader', { name: head })).toBeVisible();
    await expect(table.getByRole('link', { name: /^Open settings/u }).first()).toHaveAttribute('href', new RegExp(`/settings\\?location=`, 'u'));
    await expect(page.locator('#create-location')).not.toHaveJSProperty('open', true);
    await page.getByRole('button', { name: 'Create location', exact: true }).click();
    await expect(page.locator('#create-location')).toHaveJSProperty('open', true);
    await expect(page.getByText('Create a location', { exact: true })).toBeVisible();
    await owner.close();
  } finally { await pool.end(); }
});

test('Administration has no section tab bar; Vendors is highlighted on the vendors section', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'No tab bar'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const view of ['people', 'locations', 'modules']) {
      await page.goto(`/administration?location=${location}&view=${view}`);
      await expect(page.getByRole('navigation', { name: 'Administration sections' })).toHaveCount(0);
    }
    await page.goto(`/administration?location=${location}&view=locations`);
    await page.getByRole('link', { name: 'Open legal entities' }).click();
    await expect(page.getByRole('heading', { name: 'Legal entities', level: 1 })).toBeVisible();
    await page.goto(`/administration?location=${location}&view=people`);
    await page.getByRole('link', { name: 'Open support access' }).click();
    await expect(page.getByRole('heading', { name: 'Support access', level: 1 })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    await nav.getByRole('link', { name: 'Vendors', exact: true }).click();
    await expect(page).toHaveURL(/\/vendors/u);
    await expect(nav.getByRole('link', { name: 'Vendors', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(nav.getByRole('link', { name: 'Operations', exact: true })).not.toHaveAttribute('aria-current', 'page');
    await owner.close();
  } finally { await pool.end(); }
});

test('Landing: a single location shows the full breakdown; All locations shows one short card each', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Owner overview payouts'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?location=${location}`);
    await expect(page.getByRole('heading', { name: 'Money out' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Money out' })).toContainText('$0.00');
    await page.goto('/?location=all');
    await expect(page.getByRole('heading', { name: 'Money out' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Locations' }).getByRole('row')).toHaveCount(4);
    await owner.close();
  } finally { await pool.end(); }
});

test('Shift pattern: setup summary links to the Shift pattern screen with date, day pattern and one-day staffing', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Pattern page'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/administration?location=${location}&view=modules`);
    const summary = page.getByRole('region', { name: /^Shift pattern ·/u });
    await expect(summary.getByRole('link', { name: 'Edit future pattern' })).toBeVisible();
    await expect(summary.getByRole('button', { name: 'Save shift pattern' })).toHaveCount(0);
    await summary.getByRole('link', { name: 'Edit future pattern' }).click();
    await expect(page.getByRole('heading', { name: 'Shift pattern', level: 1 })).toBeVisible();
    await expect(page.getByText('Make it yours')).toBeVisible();
    const form = page.getByRole('form', { name: 'Shift pattern' });
    await expect(form.getByLabel('Pattern effective date')).toBeVisible();
    await expect(form.getByLabel('Day pattern')).toBeVisible();
    await form.getByLabel('Day pattern').selectOption('gas');
    await expect(form.getByRole('row', { name: /Morning.*6:00 AM.*6:00 PM/u })).toBeVisible();
    await expect(form.getByRole('row', { name: /Evening.*POS report and PNC report/u })).toBeVisible();
    await expect(form.getByLabel('People needed on one future day')).toBeVisible();
    await expect(form.getByLabel('One-day staffing date')).toBeVisible();
    await form.getByRole('button', { name: 'Edit shift pattern' }).click();
    await expect(form.getByRole('button', { name: 'Add a shift' })).toBeVisible();
    await form.getByRole('button', { name: 'Save future pattern' }).click();
    await expect(form.getByRole('status')).toContainText('Shift pattern saved from');
    await owner.close();
  } finally { await pool.end(); }
});

test('Reports: header Generate report button beside the title and the selection form', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Reports header'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/reports?location=${location}`);
    await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Generate report', exact: true })).toHaveCount(2);
    await expect(page.getByRole('region', { name: 'Report selection' }).getByRole('button', { name: 'Generate report', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Available revisions' })).toBeVisible();
    await owner.close();
  } finally { await pool.end(); }
});

test('Change one shift: its own screen with assignment, replacement, note and the current-version panel', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Change shift page'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/schedule?location=${location}`);
    await page.getByRole('button', { name: 'Change a shift', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Change one shift', level: 1 })).toBeVisible();
    const card = page.getByRole('region', { name: 'Change one published shift' });
    await expect(card.getByLabel('Published assignment')).toBeVisible();
    await expect(card.getByLabel('Replacement employee')).toBeVisible();
    await expect(card.getByLabel('Explanatory note')).toBeVisible();
    await expect(card.getByText('Review the current version')).toBeVisible();
    await expect(card.getByRole('button', { name: 'Review shift change' })).toBeDisabled();
    await card.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('heading', { name: 'Schedule', level: 1 })).toBeVisible();
    await owner.close();
  } finally { await pool.end(); }
});
