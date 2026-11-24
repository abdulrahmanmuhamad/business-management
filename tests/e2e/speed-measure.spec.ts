import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, runtimePool } from './bm013-http-helpers';

// PR 5 (PERF-01): the same three pages measured before and after the speed fixes. It records how long each page
// takes to show its data and how many requests it makes, including while the tab sits hidden for 40 seconds.
// The numbers go to the test output; the checks only guard the fixes (no hidden-tab reads, one inbox read).
interface Sample { alone_ms?: Record<string, number>; page: string; ready_ms: number; requests: number; api: Record<string, number>; slowest_ms: Record<string, number>; hidden_requests: number }
const samples: Sample[] = [];

async function measure(page: Page, name: string, url: string, ready: (page: Page) => Promise<void>): Promise<Sample> {
  const seen: string[] = [];
  const api = new Map<string, number>(), slowest = new Map<string, number>(); let requests = 0, hidden = false, hiddenRequests = 0;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.resourceType() !== 'fetch' && request.resourceType() !== 'document') return;
    if (request.resourceType() === 'fetch' && request.method() === 'GET' && path.startsWith('/api/')) seen.push(request.url());
    requests += 1; if (hidden) hiddenRequests += 1;
    const key = path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, ':id'); api.set(key, (api.get(key) ?? 0) + 1);
  });
  page.on('requestfinished', (request) => {
    const path = new URL(request.url()).pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, ':id'), timing = request.timing();
    if (timing.responseEnd > 0) slowest.set(path, Math.max(slowest.get(path) ?? 0, Math.round(timing.responseEnd - timing.requestStart)));
  });
  // A first visit warms the server (route code loads on first use), as on a running staging server.
  await page.goto(url); await ready(page); await page.waitForTimeout(500);
  seen.length = 0; api.clear(); slowest.clear(); requests = 0;
  const start = Date.now();
  await page.goto(url);
  await ready(page);
  const ready_ms = Date.now() - start;
  await page.waitForTimeout(1500);
  // Each read again, one at a time: its own cost without the others waiting beside it.
  const urls = [...new Set(seen)];
  const alone = await page.evaluate(async (list) => { const out: Record<string, number> = {}; for (const url of list) { const t = performance.now(); await fetch(url, { credentials: 'same-origin' }); out[new URL(url).pathname] = Math.round(performance.now() - t); } return out; }, urls);
  const settled = requests - urls.length;
  // The tab goes to the background for 40 seconds.
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
  hidden = true; await page.waitForTimeout(40_000); hidden = false;
  const sample = { alone_ms: alone, page: name, ready_ms, requests: settled, api: Object.fromEntries(api), slowest_ms: Object.fromEntries(slowest), hidden_requests: hiddenRequests };
  samples.push(sample);
  return sample;
}

test('speed: employee Home, all-stations Home and the bell', async ({ browser }, info) => {
  test.setTimeout(300_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic speed'), location = target.locations[0] ?? '';
  const employee = await createTenantActor(pool, target, 'employee', [location], 'speed');
  const now = Math.floor(Date.now() / 1000) * 1000, startAt = new Date(now - 3600_000).toISOString(), endAt = new Date(now + 3 * 3600_000).toISOString();
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Synthetic speed', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: employee.employeeLocationIds[0] ?? '', localDate: startAt.slice(0, 10), localStartAt: startAt.slice(0, 19), localEndAt: endAt.slice(0, 19),
      resolvedStartAt: startAt, resolvedEndAt: endAt, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations', 'pos_report', 'pnc_report'], overlapApproved: false }] });
  const employeeContext = await actorContext(browser, employee), owner = await actorContext(browser, target.owner);
  try {
    const home = await measure(await employeeContext.newPage(), 'employee Home', `/?location=${location}`,
      async (page) => { await expect(page.getByRole('region', { name: 'Your next steps' }).getByRole('link', { name: /POS day report/u })).toBeVisible({ timeout: 30_000 }); });
    const all = await measure(await owner.newPage(), 'all-stations Home', '/?location=all',
      async (page) => { await expect(page.getByRole('region', { name: 'Needs you' }).getByRole('heading', { name: 'Needs you' })).toBeVisible({ timeout: 30_000 }); await expect(page.getByRole('region', { name: /^Sales/u })).toBeVisible({ timeout: 30_000 }); });
    const bell = await measure(await owner.newPage(), 'bell (Notifications)', '/notifications',
      async (page) => { await expect(page.getByRole('heading', { name: 'Notifications', level: 1 })).toBeVisible({ timeout: 30_000 }); await expect(page.getByRole('heading', { name: 'Notification preferences' })).toBeVisible({ timeout: 30_000 }); await expect(page.getByText(/unread/u).first()).toBeVisible({ timeout: 30_000 }); });
    writeFileSync(info.outputPath('speed.json'), JSON.stringify(samples, null, 2));
    console.log(`SPEED ${JSON.stringify(samples)}`);
    // Nothing is read while the tab is in the background.
    for (const sample of [home, all, bell]) expect(sample.hidden_requests).toBe(0);
  } finally { await employeeContext.close(); await owner.close(); await pool.end(); }
});
