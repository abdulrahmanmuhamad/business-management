import { test, expect } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, runtimePool } from './bm013-http-helpers';

const pages = (location: string) => [['home', '/'], ['hours', `/workforce?location=${location}`], ['operations', `/operations?location=${location}`], ['pay', `/pay?location=${location}`]] as const;

for (const scheme of ['light', 'dark'] as const) test(`V1 theme ${scheme}: pages are readable and the choice is kept`, async ({ browser }, info) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, `v1-theme-${scheme}`), location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), `v1-theme-${scheme}-worker`);
  try {
    for (const [role, actor] of [['owner', target.owner], ['employee', employee]] as const) {
      const context = await actorContext(browser, actor, 'UTC'), page = await context.newPage();
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.addInitScript((value) => { try { window.localStorage.setItem('bm.theme', value); } catch { /* ignore */ } }, scheme);
      try {
        for (const [name, path] of pages(location)) {
          await page.goto(path); await page.waitForLoadState('networkidle');
          await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
          const body = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
          const [r = 0, g = 0, b = 0] = (body.match(/\d+(\.\d+)?/gu) ?? []).map(Number);
          if (scheme === 'dark') expect(r + g + b).toBeLessThan(200); else expect(r + g + b).toBeGreaterThan(600);
          await page.screenshot({ path: info.outputPath(`${role}-${name}-${scheme}.png`), fullPage: true });
        }
      } finally { await context.close(); }
    }
  } finally { await pool.end(); }
});

for (const [role, width] of [['owner', 1280], ['owner', 390], ['employee', 390]] as const) test(`V1 theme toggle in the top bar works for ${role} at ${width}px and keeps the choice`, async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, `v1-theme-toggle-${role}-${width}`);
  const actor = role === 'owner' ? target.owner : await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), `v1-theme-toggle-${width}`);
  const context = await actorContext(browser, actor, 'UTC'), page = await context.newPage();
  try {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/');
    const toggle = page.getByRole('switch', { name: 'Dark mode' });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await toggle.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  } finally { await context.close(); await pool.end(); }
});

test('V1 owners reach Notifications from the phone menu', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'v1-phone-notifications');
  const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.getByRole('button', { name: 'Open navigation menu' }).click();
    const link = page.locator('#mobile-navigation-panel').getByRole('link', { name: 'Notifications' });
    await expect(link).toBeVisible();
    await link.click();
    await expect(page).toHaveURL(/\/notifications/u);
  } finally { await context.close(); await pool.end(); }
});
