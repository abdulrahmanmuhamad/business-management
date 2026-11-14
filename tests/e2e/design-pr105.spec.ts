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
      if (actor === manager) await expect(page.getByText('Recorded payouts')).toBeVisible();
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
    await expect(page.getByRole('heading', { name: 'Today’s POS report' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Upload & submit report' })).toBeVisible();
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

test('Design PR105: Team pay opens the one payout form with Employee payment selected', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Design pay'), location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [location], 'Paid');
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/pay?location=${location}`);
    // Team pay this week: the design's three figures and one row per employee.
    await expect(page.getByText('Estimated earned', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Team pay totals' }).getByText('Still due', { exact: true })).toBeVisible();
    const team = page.getByRole('region', { name: 'Team pay this week' });
    await expect(team.getByRole('rowheader', { name: /Paid/u })).toBeVisible();
    await expect(team.getByText('Needs pay setup')).toBeVisible();
    await page.getByRole('link', { name: 'Record employee payment' }).first().click();
    await expect(page).toHaveURL(/\/operations\?.*purpose=Payroll.*#new-payout/u);
    await expect(page.getByRole('heading', { name: 'New Payout' })).toBeVisible();
    await expect(page.locator('#new-payout select[name="purpose"]')).toHaveValue('Payroll');
    await expect(page.getByRole('navigation', { name: 'Page return navigation' }).getByRole('link', { name: 'Back to Pay' })).toBeVisible();
    await context.close();
    // The team figures are for people with Payroll view only.
    const staff = await actorContext(browser, employee, 'UTC'), mine = await staff.newPage();
    await mine.goto('/');
    expect(await mine.evaluate(async (url) => (await fetch(url)).status, `/api/v1/locations/${location}/team-pay`)).toBe(404);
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
    const card = page.getByRole('form', { name: /Cash alerts and names/u });
    await expect(card).toBeVisible();
    await expect(card.getByLabel('Alert when above (USD)')).toHaveValue('100.00');
    await expect(page.getByLabel('Category').first()).toContainText('Weekend Safe Drop');
    await card.getByLabel('Name for the second safe category').fill('Weekend drop');
    await card.getByLabel('Name for cash kept outside the safes').fill('Ones and fives');
    await card.getByLabel('Alert when above (USD)').fill('250');
    await card.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
    await expect(page.getByLabel('Category').first()).toContainText('Weekend drop');
    await expect(page.getByLabel('Category').first()).toContainText('Ones and fives');
    // Two categories cannot share a name.
    await card.getByLabel('Name for cash kept outside the safes').fill('weekend drop');
    await card.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'different name' })).toBeVisible();
    await owner.close();

    const staff = await actorContext(browser, employee, 'UTC'), mine = await staff.newPage();
    await mine.goto(`/operations?location=${location}&module=cash`);
    await expect(mine.getByLabel('Category').first()).toContainText('Weekend drop');
    await expect(mine.getByLabel('Category').first()).toContainText('Ones and fives');
    await expect(mine.getByRole('form', { name: /Cash alerts and names/u })).toHaveCount(0);
    const seen = await mine.evaluate(async (url) => (await fetch(url)).json(), `/api/v1/locations/${location}/cash-settings`) as Record<string, unknown>;
    expect(seen).toMatchObject({ can_edit: false, alert_over_minor_units: null });
    await staff.close();
  } finally { await pool.end(); }
});

test('Hours: the week at a glance cards and one Add manager record button that opens the entry form', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Hours cards'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/workforce?location=${location}`);
    const cards = page.getByRole('region', { name: 'Week at a glance' });
    await expect(cards).toBeVisible();
    await expect(cards.getByText('Planned', { exact: true })).toBeVisible();
    await expect(cards.getByText('Published shifts')).toBeVisible();
    await expect(cards.getByText('Recorded', { exact: true })).toBeVisible();
    await expect(cards.getByText('Actual time minus breaks')).toBeVisible();
    await expect(cards.getByText('Needs review', { exact: true })).toBeVisible();
    await expect(cards.getByText('Pending work stays separate')).toBeVisible();
    // The manager entry form is behind the one button.
    await expect(page.getByRole('heading', { name: 'Manager Time Entry' })).toHaveCount(0);
    const add = page.getByRole('button', { name: 'Add manager record' });
    await expect(add).toHaveAttribute('aria-expanded', 'false');
    await add.click();
    await expect(add).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('heading', { name: 'Manager Time Entry' })).toBeVisible();
    await add.click();
    await expect(page.getByRole('heading', { name: 'Manager Time Entry' })).toHaveCount(0);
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
    await expect(page.getByText('Settings are individually authorized')).toBeVisible();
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
    await expect(page).toHaveURL(/section=vendors/u);
    await expect(nav.getByRole('link', { name: 'Vendors', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(nav.getByRole('link', { name: 'Operations', exact: true })).not.toHaveAttribute('aria-current', 'page');
    await owner.close();
  } finally { await pool.end(); }
});

test('Owner overview: a single location shows the Recorded payouts figure beside the other numbers', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Owner overview payouts'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?location=${location}`);
    const card = page.locator('.owner-stats article').filter({ has: page.getByRole('heading', { name: 'Recorded payouts' }) });
    await expect(card).toBeVisible();
    await expect(card.locator('strong')).toHaveText(/USD \d/u);
    await expect(card.getByText('Includes authorized Payroll', { exact: false })).toBeVisible();
    await page.goto('/?location=all');
    await expect(page.getByRole('heading', { name: 'Recorded payouts' })).toHaveCount(0);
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
