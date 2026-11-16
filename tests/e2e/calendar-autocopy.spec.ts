import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';
import { setCalendarPattern } from '../../packages/database/dist/index.js';

// Owner, 16 Nov 2026: the automatic "copy last week" switch next to the schedule's bulk tools (on by default).
test('Calendar: automatic copy switch is on by default and can be turned off', async ({ browser }, info) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Autocopy');
  const [a = ''] = target.locations;
  await setCalendarPattern(pool, { sessionId: target.owner.sessionId, locationId: a, effectiveFrom: new Date().toISOString().slice(0, 10),
    shifts: [{ label: 'Morning', start: '08:00', end: '16:00', staff_needed: 1, duties: [] }], expectedVersion: 0 });
  const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/schedule?location=${a}`);
  const box = page.getByRole('checkbox', { name: 'Copy last week automatically' });
  await expect(box).toBeChecked();
  await expect(page.getByText('3 days before it starts')).toBeVisible();
  await box.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('autocopy.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await box.click();
  await expect(page.getByText('Automatic copy is off.')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('checkbox', { name: 'Copy last week automatically' })).not.toBeChecked();
  await context.close();
});
