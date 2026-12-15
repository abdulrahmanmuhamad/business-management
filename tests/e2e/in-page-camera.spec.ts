import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, grantOperations, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';

// Owner, 15 Dec 2026 ("low memory" when taking a photo on the phone): Android closes Chrome while the phone's camera
// app is open. On phones "Take photo" now opens the camera inside the page, so the browser is never handed off.
test.use({ launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } });

const form = (page: Page, name: string) => page.locator('form').filter({ has: page.getByRole('heading', { name, exact: true }) });

async function onShiftNow(pool: ReturnType<typeof runtimePool>, target: HttpTenant, actor: HttpActor) {
  const locationId = target.locations[0] ?? '';
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'Synthetic in-page camera shift', idempotencyKey: randomUUID() });
  const now = Math.floor(Date.now() / 1000) * 1000, start = new Date(now - 3600_000).toISOString(), end = new Date(now + 3600_000).toISOString();
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, assignments: [{
    employeeLocationId: actor.employeeLocationIds[0] ?? '', localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19),
    resolvedStartAt: start, resolvedEndAt: end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false }], idempotencyKey: randomUUID() });
}

test('On a phone, Take photo opens the camera in the page and the Safe Drop saves with the photo', async ({ browser }) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'in-page-camera'), loc = target.locations[0] ?? '';
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 1), 'in-page-camera-worker');
  await onShiftNow(pool, target, employee);
  await grantOperations(pool, target, employee, loc, ['view', 'create', 'edit']);
  const context = await actorContext(browser, employee);
  try {
    await context.grantPermissions(['camera']);
    // A phone's touch screen: the page checks "(pointer: coarse)".
    await context.addInitScript(() => {
      const original = window.matchMedia.bind(window);
      window.matchMedia = (query: string) => query.includes('pointer: coarse') ? { ...original(query), matches: true, media: query } as MediaQueryList : original(query);
    });
    const page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/operations?location=${loc}`);
    const cash = form(page, 'New Safe Drop');
    await cash.getByLabel('Amount').fill('25.00');
    const chooser = page.waitForEvent('filechooser', { timeout: 3_000 }).then(() => true, () => false);
    await cash.getByText('Take photo', { exact: true }).click();
    const camera = page.getByRole('dialog', { name: /^Take photo/u });
    await expect(camera).toBeVisible();
    expect(await chooser).toBe(false); // the phone's camera app is not opened
    await camera.getByRole('button', { name: 'Take the photo' }).click({ timeout: 15_000 });
    await expect(camera.getByRole('img', { name: 'The photo you took' })).toBeVisible();
    const intake = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === `/api/v1/locations/${loc}/entry-photos`);
    await camera.getByRole('button', { name: 'Use photo' }).click();
    await expect(camera).toHaveCount(0);
    const declared = (await intake).postDataJSON() as { media_type: string; byte_size: number };
    expect(declared.media_type).toBe('image/jpeg');
    expect(declared.byte_size).toBeLessThan(2 * 1024 * 1024);
    await expect(cash.getByRole('status').filter({ hasText: 'Photo ready.' })).toBeVisible({ timeout: 60_000 });
    const saving = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/v1/locations/${loc}/safe-drops`);
    await cash.getByRole('button', { name: 'Save Safe Drop' }).click();
    const saved = await saving;
    expect(saved.status()).toBe(201);
    expect((saved.request().postDataJSON() as { evidence_ids: string[] }).evidence_ids).toHaveLength(1);

    // If the camera is refused, the box says so and offers the phone camera, which opens the camera input.
    await context.clearPermissions();
    await page.evaluate(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('refused', 'NotAllowedError')); });
    await cash.getByText('Take photo', { exact: true }).click();
    await expect(camera.getByText('Camera access is turned off for this site. You can use the phone camera instead.')).toBeVisible();
    const fallback = page.waitForEvent('filechooser');
    await camera.getByRole('button', { name: 'Use the phone camera' }).click();
    expect((await fallback).element()).toBeTruthy();
    await expect(camera).toHaveCount(0);
  } finally {
    await context.close(); await pool.end();
  }
});
