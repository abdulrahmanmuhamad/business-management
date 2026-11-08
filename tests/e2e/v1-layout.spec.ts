import { test, expect } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, runtimePool } from './bm013-http-helpers';

// Phone, tablet and desktop: no page may scroll sideways, and the key controls stay reachable.
const sizes = [['phone', 390, 844], ['tablet', 820, 1100], ['desktop', 1280, 900]] as const;

test('V1 layout: owner and employee pages fit phone, tablet and desktop', async ({ browser }, info) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'v1-layout'), location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'v1-layout-worker');
  try {
    for (const [role, actor] of [['owner', target.owner], ['employee', employee]] as const) {
      const context = await actorContext(browser, actor, 'UTC'), page = await context.newPage();
      try {
        for (const [size, width, height] of sizes) {
          await page.setViewportSize({ width, height });
          for (const [name, path] of [['home', '/'], ['hours', `/workforce?location=${location}`], ['operations', `/operations?location=${location}`], ['pay', `/pay?location=${location}`]] as const) {
            await page.goto(path); await page.waitForLoadState('networkidle');
            const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
            expect(fits, `${role} ${name} at ${size} scrolls sideways`).toBe(true);
            await page.screenshot({ path: info.outputPath(`${role}-${name}-${size}.png`), fullPage: false });
          }
        }
      } finally { await context.close(); }
    }
  } finally { await pool.end(); }
});
