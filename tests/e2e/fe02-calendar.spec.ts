import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type Locator } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion } from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, runtimePool } from './bm013-http-helpers';
import { monday, moveDate } from '../../apps/web/lib/employee-presentation';

const label = 'Independent QA long location label River Road Fuel and Convenience';
async function fixture(matrix: boolean) {
  const pool = runtimePool(), target = await createHttpTenant(pool, label);
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'fe02-r1-worker');
  const date = matrix ? new Date().toISOString().slice(0, 10) : '2026-10-28', tomorrow = moveDate(date, 1);
  for (const [i, locationId] of target.locations.slice(0, 2).entries()) {
    const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'FE02 R1 calendar regression', idempotencyKey: randomUUID() });
    const intervals = i === 0 ? [
      [`${date}T08:00:00`, `${date}T09:00:00`], [`${date}T09:00:00`, `${date}T10:00:00`],
      ...(matrix ? [[`${date}T12:00:00`, `${date}T12:00:00.000001`], [`${date}T12:00:00.000001`, `${date}T12:00:00.001`], [`${date}T15:00:00`, `${date}T16:00:00`]] : [])
    ] : [[`${date}T22:00:00`, `${tomorrow}T02:00:00`], ...(matrix ? [[`${date}T10:00:00`, `${date}T11:00:00`]] : [])];
    const saved = await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, assignments: intervals.map(([start, end]) => {
      if (!start || !end) throw Error('Missing interval');
      return { employeeLocationId: employee.employeeLocationIds[i] ?? '', localDate: date, localStartAt: start, localEndAt: end, resolvedStartAt: `${start}Z`, resolvedEndAt: `${end}Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false };
    }), idempotencyKey: randomUUID() });
    expect(saved).toBeTruthy();
  }
  return { pool, target, employee, date };
}
async function openWeek(page: Page, location: string, date: string) {
  await page.goto(`/schedule?location=${location}`);
  await expect(page.getByText('Loading published schedule…')).toHaveCount(0);
  const weeks = Math.round((Date.parse(`${monday(date)}T12:00:00Z`) - Date.parse(`${monday(new Date().toISOString().slice(0, 10))}T12:00:00Z`)) / 604800000);
  for (let i = 0; i < Math.abs(weeks); i++) await page.getByRole('button', { name: weeks < 0 ? 'Previous week' : 'Next week', exact: true }).click();
}
async function reachable(page: Page, button: Locator) {
  await button.scrollIntoViewIfNeeded();
  const hit = await button.evaluate(el => { const r = el.getBoundingClientRect(), target = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { reachable: el.contains(target), button: el.outerHTML, target: target?.outerHTML.slice(0, 300), x: r.x, y: r.y }; });
  expect(hit, JSON.stringify(hit)).toMatchObject({ reachable: true });
  const card = button.locator('..'), location = await card.locator('.employee-calendar-shift__location').innerText(), time = await card.locator('.employee-calendar-shift__time').innerText();
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'Published shift details' });
  await expect(dialog).toBeVisible(); await expect(dialog.getByRole('heading')).toHaveText(location); await expect(dialog.locator('p').first()).toHaveText(time);
  await expect(dialog.getByText('Timezone', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Close details', exact: true })).toBeFocused();
  await page.keyboard.press('Escape'); await expect(dialog).not.toBeVisible(); await expect(button).toBeFocused();
}
async function geometry(page: Page) {
  const cards = page.locator('.employee-calendar-shift');
  const rectangles = await cards.evaluateAll(elements => elements.map(el => {
    const r = el.getBoundingClientRect(), time = el.querySelector('.employee-calendar-shift__time'), button = el.querySelector('button');
    if (!time || !button) throw Error('Missing shift time or Details control');
    const t = time.getBoundingClientRect(), b = button.getBoundingClientRect();
    return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, contentFits: t.x >= r.x && t.right <= r.right + .5 && t.y >= r.y && t.bottom <= r.bottom && b.bottom <= r.bottom, textFits: time.scrollHeight <= time.clientHeight && time.scrollWidth <= time.clientWidth };
  }));
  for (const [i, r] of rectangles.entries()) {
    expect(r.contentFits).toBe(true); expect(r.textFits).toBe(true);
    for (const other of rectangles.slice(i + 1)) expect(Math.min(r.right, other.right) - Math.max(r.x, other.x) > .5 && Math.min(r.bottom, other.bottom) - Math.max(r.y, other.y) > .5).toBe(false);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  return rectangles;
}

test('FE02 R1 exact adjacent one-hour QA reproduction retains unobstructed details', async ({ browser }, info) => {
  const f = await fixture(false), context = await actorContext(browser, f.employee, 'UTC'), page = await context.newPage();
  try {
    await page.setViewportSize({ width: 1412, height: 746 }); await openWeek(page, f.target.locations[0], f.date);
    const cards = page.locator('.employee-calendar-shift'); await expect(cards).toHaveCount(4); await info.attach('calendar-geometry', { body: JSON.stringify(await geometry(page)), contentType: 'application/json' });
    const a = await cards.nth(0).boundingBox(), b = await cards.nth(1).boundingBox();
    expect(a && b && a.x === b.x && a.y + a.height <= b.y).toBe(true);
    await expect(cards.nth(0).locator('.employee-calendar-shift__time')).toHaveText('8:00 AM UTC – 9:00 AM UTC');
    for (const button of await cards.getByRole('button', { name: /^Details:/u }).all()) await reachable(page, button);
    await cards.first().scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath('exact-adjacent.png') });
  } finally { await context.close(); await f.pool.end(); }
});

for (const [width, height, enlarged] of [[1440, 900, false], [768, 900, false], [390, 900, false], [1440, 900, true], [713, 373, false]] as const) test(`FE02 R1 calendar intervals, keyboard and agenda at ${width}x${height}px enlarged=${enlarged}`, async ({ browser }, info) => {
  const f = await fixture(true), context = await actorContext(browser, f.employee, 'UTC'), page = await context.newPage();
  try {
    await page.setViewportSize({ width, height }); await openWeek(page, f.target.locations[0], f.date);
    if (enlarged) await page.addStyleTag({ content: 'html { font-size: 200%; }' });
    await page.getByRole('button', { name: 'Week', exact: true }).click();
    const calendar = page.getByRole('region', { name: 'Scrollable weekly calendar' }), cards = page.locator('.employee-calendar-shift');
    // Endpoints are persisted by unchanged scheduling commands, including the
    // smallest positive database/override interval (one microsecond).
    const expectedCount = moveDate(f.date, 1) <= moveDate(monday(f.date), 6) ? 8 : 7;
    await expect(cards).toHaveCount(expectedCount); await expect(cards.filter({ hasText: '12:00:00.000001 PM' })).toHaveCount(2);
    await info.attach('calendar-geometry', { body: JSON.stringify(await geometry(page)), contentType: 'application/json' });
    const starts = await cards.evaluateAll(els => els.map(el => ({ row: (el as HTMLElement).style.gridRow, lane: (el as HTMLElement).style.gridColumn, time: el.querySelector('.employee-calendar-shift__time')?.textContent })));
    // Owner decision D-49: one person is never booked twice at the same time, so back-to-back shifts at two locations share one lane.
    expect(new Set(starts.filter(s => s.time?.includes('8:00 AM') || s.time?.includes('10:00 AM')).map(s => s.lane)).size).toBe(1);
    await calendar.focus();
    for (const button of await cards.getByRole('button', { name: /^Details:/u }).all()) {
      await page.keyboard.press('Tab'); await expect(button).toBeFocused();
      await page.keyboard.press('Enter'); await expect(page.getByRole('dialog', { name: 'Published shift details' })).toBeVisible();
      await page.keyboard.press('Escape'); await expect(button).toBeFocused();
      await reachable(page, button);
    }
    await page.screenshot({ path: info.outputPath('calendar.png') });
    await page.getByRole('button', { name: 'Agenda', exact: true }).click();
    const agenda = page.locator('.employee-calendar-agenda'); await expect(agenda).toBeVisible();
    for (const summary of await agenda.locator('summary').all()) {
      await summary.scrollIntoViewIfNeeded(); await summary.click();
      await expect(summary.locator('..')).toHaveAttribute('open', '');
      await expect(summary.locator('..').getByText('Timezone', { exact: true })).toBeVisible();
      await summary.focus(); await page.keyboard.press('Enter'); await expect(summary.locator('..')).not.toHaveAttribute('open', '');
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('agenda.png'), fullPage: true });
  } finally { await context.close(); await f.pool.end(); }
});
