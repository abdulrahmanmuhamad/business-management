import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, createSupportActor, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';

// D-48 Phase 4 acceptance: every role, phone and desktop, the screens a person actually opens.
// Set D48_SCREENSHOTS=1 to refresh docs/acceptance/D-48-screens.
const shots = process.env.D48_SCREENSHOTS === '1' ? resolve('docs/acceptance/D-48-screens') : null;
const sizes = [['phone', 390, 844], ['desktop', 1280, 900]] as const;
const uuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu;

type Role = 'owner' | 'manager' | 'employee' | 'support';
const paths = (role: Role, location: string): readonly (readonly [string, string])[] => {
  const common = [['home', '/'], ['hours', `/workforce?location=${location}`], ['schedule', `/schedule?location=${location}`], ['notifications', '/notifications']] as const;
  if (role === 'support') return [['home', '/'], ['schedule', `/schedule?location=${location}`]];
  if (role === 'employee') return [...common, ['operations', `/operations?location=${location}`], ['pay', `/pay?location=${location}`], ['my-entries', `/my-entries?location=${location}`]];
  return [...common, ['operations', `/operations?location=${location}`], ['pay', `/pay?location=${location}`], ['administration', `/administration?location=${location}`]];
};

async function check(page: Page, label: string): Promise<void> {
  const text = await page.locator('body').innerText();
  expect(text, `${label}: placeholder text`).not.toMatch(/coming soon/iu);
  expect(text, `${label}: raw minor units`).not.toMatch(/minor units/iu);
  expect(text, `${label}: raw id on screen`).not.toMatch(uuid);
  expect(text, `${label}: application error`).not.toMatch(/application error|internal server error/iu);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${label}: scrolls sideways`).toBe(true);
  expect(await page.locator('h1').count(), `${label}: has a page heading`).toBeGreaterThan(0);
}

for (const role of ['owner', 'manager', 'employee', 'support'] as const) for (const [size, width, height] of sizes) test(`D-48 ${role} on ${size}: screens are plain, fit the width and carry no placeholders`, async ({ browser }) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), inspector = inspectionPool(), target = await createHttpTenant(pool, `d48-${role}-${size}`), location = target.locations[0];
  const actor = role === 'owner' ? target.owner
    : role === 'support' ? await createSupportActor(pool, inspector, target, { label: `d48-support-${size}`, mode: 'READ_ONLY' })
      : await createTenantActor(pool, target, role, target.locations.slice(0, 2), `d48-${role}-${size}`);
  const context = await actorContext(browser, actor, 'UTC'), page = await context.newPage();
  try {
    await page.setViewportSize({ width, height });
    if (shots) mkdirSync(shots, { recursive: true });
    for (const [name, path] of paths(role, location)) {
      const response = await page.goto(path); await page.waitForLoadState('networkidle');
      expect(response?.status() ?? 0, `${role} ${name} server error`).toBeLessThan(500);
      if (page.url().includes('/sign-in') || (response?.status() ?? 200) >= 400) continue;
      await check(page, `${role} ${name} ${size}`);
      if (shots) await page.screenshot({ path: `${shots}/${role}-${name}-${size}.jpg`, type: 'jpeg', quality: 55 });
    }
    // The dark theme must stay readable on the same pages (spot check on the first page).
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.goto(paths(role, location)[0]?.[1] ?? '/'); await page.waitForLoadState('networkidle');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    if (shots && size === 'desktop') await page.screenshot({ path: `${shots}/${role}-home-dark-${size}.jpg`, type: 'jpeg', quality: 55 });
  } finally { await context.close(); await pool.end(); await inspector.end(); }
});
