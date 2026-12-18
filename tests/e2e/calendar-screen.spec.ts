import { expect, test, type Page } from '@playwright/test';
import { getCalendarPattern, setCalendarPattern } from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';

const overflows = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);

test('D-45 owner plans a shift on the calendar: need, draft, publish day, month view, phone layout', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, 'Synthetic calendar screen');
  const location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [location], 'calendar-worker');
  const relation = employee.employeeLocationIds[0] ?? '';
  const today = (await getCalendarPattern(pool, { sessionId: target.owner.sessionId, locationId: location, fromDate: '2030-01-01', throughDate: '2030-01-01' })).today;
  await setCalendarPattern(pool, {
    sessionId: target.owner.sessionId, locationId: location, effectiveFrom: today, expectedVersion: 0,
    shifts: [
      { label: 'Morning', start: '06:00', end: '18:00', staff_needed: 1, duties: [] },
      { label: 'Evening', start: '18:00', end: '06:00', staff_needed: 1, duties: ['pos_report', 'pnc_report'] }
    ]
  });
  const context = await actorContext(browser, target.owner);
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/schedule?location=${location}`);
    await expect(page.getByRole('heading', { name: 'Shift calendar', exact: true })).toBeAttached();
    await page.getByRole('button', { name: 'Next week', exact: true }).click();
    const week = page.getByRole('region', { name: 'Weekly shift calendar' });
    // wait until next week has loaded: it has no "today" and no past days (this week always has today)
    await expect(week.locator('.shift-day--today')).toHaveCount(0);
    await expect(week.locator('.shift-day--past')).toHaveCount(0);
    await expect(week.locator('.shift-badge--missing').first()).toBeVisible();
    const panel = page.getByRole('complementary', { name: 'Selected spot' });

    // choose the first spot, raise the people needed for that one day
    await week.locator('.shift-spot').first().click();
    await expect(panel.getByText('Report duties: none')).toBeVisible();
    await panel.getByLabel('People needed', { exact: true }).fill('2');
    await panel.getByRole('button', { name: 'Change for this day' }).click();
    await expect(page.getByText('This shift needs 2 people on that day.')).toBeVisible();
    await expect(panel.getByText('Changed from 1 for this day')).toBeVisible();

    // draft a person into spot 1 and see it as a draft that is not live yet
    await panel.getByRole('combobox', { name: 'Who works this spot', exact: true }).selectOption({ label: 'calendar-worker employee' });
    await panel.getByRole('button', { name: 'Save as draft' }).click();
    await expect(week.locator('.shift-spot--draft').first()).toContainText('calendar-worker employee');
    await expect(page.getByRole('button', { name: 'Publish 1 change' })).toBeEnabled();
    expect((await inspect.query('SELECT 1 FROM bm.shift_assignments WHERE employee_location_assignment_id=$1', [relation])).rowCount).toBe(0);

    // publish just that day
    await page.getByRole('button', { name: 'Publish day', exact: true }).click();
    await expect(page.getByText(/Published: 1 placed/)).toBeVisible();
    await expect(week.locator('.shift-spot').first()).toContainText('calendar-worker employee');
    await expect(week.locator('.shift-spot--draft')).toHaveCount(0);
    expect((await inspect.query("SELECT 1 FROM bm.shift_assignments WHERE employee_location_assignment_id=$1 AND state='published'", [relation])).rowCount).toBe(1);

    // the evening shift shows its report duties in its spot panel
    await week.getByRole('button', { name: /Evening, spot 1/u }).first().click();
    await expect(panel.getByText('Report duties: PNC report, POS report')).toBeVisible();
    await panel.getByRole('button', { name: 'Close' }).click();

    await page.getByRole('button', { name: 'Month', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Monthly shift calendar' })).toBeVisible();
    expect(await overflows(page)).toBe(false);
    await page.screenshot({ path: info.outputPath('calendar-month-desktop.png'), fullPage: true });

    // phone layout: no sideways scrolling in either view
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await overflows(page)).toBe(false);
    await page.getByRole('button', { name: 'Week', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Weekly shift calendar' })).toBeVisible();
    expect(await overflows(page)).toBe(false);
    await page.screenshot({ path: info.outputPath('calendar-week-phone.png'), fullPage: true });
  } finally {
    await context.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});
