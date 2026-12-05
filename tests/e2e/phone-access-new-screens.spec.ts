import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, createSupportActor, inspectionPool, runtimePool } from './bm013-http-helpers';

// FX-12 / UX-10: the screens added by this program fit 320/390/768 px without page-level side scrolling, keep touch
// targets around 44 px, and their dialogs take focus, close with Escape and give focus back.
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const tall = async (page: Page, selector: string) => Math.min(...await page.locator(selector).evaluateAll((items) => items.filter(item => (item as HTMLElement).offsetParent !== null).map((item) => item.getBoundingClientRect().height)));

test('new screens fit phones, keep touch targets and handle dialog focus', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Phone access');
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    for (const width of [320, 390, 768]) {
      await page.setViewportSize({ width, height: 800 });
      for (const path of [`/setup?location=${target.locations[0]}`, '/administration?location=all&view=locations', '/administration?location=all&view=modules', '/account/security', `/operations?location=${target.locations[0]}&module=cash`]) {
        await page.goto(path);
        await expect(page.locator('main').first()).toBeVisible();
        expect(await fits(page), `${path} at ${width}px`).toBe(true);
      }
    }
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(`/setup?location=${target.locations[0]}`);
    expect(await tall(page, '.setup-step a.module-button')).toBeGreaterThanOrEqual(43);
    await page.goto('/account/security');
    await expect(page.getByRole('heading', { name: 'Use it like an app on your phone' })).toBeVisible();
    await expect(page.getByText(/Add to Home Screen/u)).toBeVisible();
    // Report a problem: opens with focus inside, Escape closes, focus returns to the button that opened it.
    await page.getByRole('button', { name: /Account menu for/u }).click();
    const opener = page.getByRole('button', { name: 'Report a problem' }).filter({ visible: true });
    expect((await opener.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(43);
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Report a problem' });
    await expect(dialog).toBeVisible();
    expect(await page.evaluate(() => document.activeElement?.closest('dialog') !== null)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    await context.close();
    // The operator's technical page also fits a phone.
    const operator = await createSupportActor(pool, inspect, target, { label: 'Phone operator' });
    const operatorContext = await actorContext(browser, operator), technical = await operatorContext.newPage();
    await technical.setViewportSize({ width: 390, height: 800 });
    await technical.goto('/platform');
    await expect(technical.getByRole('heading', { name: /Service state:/u })).toBeVisible();
    expect(await fits(technical)).toBe(true);
    await operatorContext.close();
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
