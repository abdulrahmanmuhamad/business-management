import { expect, test, type Route } from '@playwright/test';
import { fuelPage, headers } from './fx06-helpers';

// FX-06 final (reviewer task, 8 Dec 2026). Fuel table: cells typed while a save or its refresh is pending stay visible,
// kept, guarded, and are the only changes the next save sends.
test('fuel table: typing during a pending save and during its refresh survives; the next save sends only the rest', async ({ browser }) => {
  test.setTimeout(180_000);
  const f = await fuelPage(browser, 'FX-06 fuel pending save');
  const { page, rec, tab, water, editButton, modules, today, root, owner } = f;
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  try {
    // Premium has its own unsent draft that must survive Regular's saves.
    await tab('Premium').click(); await editButton.click(); await water(today).fill('5');
    await tab('Regular').click(); await editButton.click();
    await water(today).fill('11');
    // 1. The save is held before the server: type newer values, then let it through.
    let release: () => void = () => undefined, reached: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; }), seen = new Promise<void>((resolve) => { reached = resolve; });
    let once = false;
    await page.route('**/fuel-ledger/table', async (route: Route) => { if (once) { await route.continue(); return; } once = true; reached(); await gate; await route.continue(); });
    await rec.getByRole('button', { name: 'Save table changes' }).click();
    await seen;
    await water(today).fill('12');
    if (yesterday.slice(0, 7) === today.slice(0, 7)) await water(yesterday).fill('3');
    // 2. The refresh after the answer is held too: type during it.
    let releaseRead: () => void = () => undefined, readHeld: () => void = () => undefined;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; }), readSeen = new Promise<void>((resolve) => { readHeld = resolve; });
    let readOnce = false;
    await page.route((url) => url.pathname.endsWith('/fuel-ledger') && url.searchParams.has('through'), async (route) => {
      if (readOnce || route.request().method() !== 'GET') { await route.continue(); return; }
      readOnce = true; readHeld(); await readGate; await route.continue();
    });
    release();
    await readSeen;
    await water(today).fill('13');
    releaseRead();
    await expect(page.getByText('Table saved. Later days were recalculated.')).toBeVisible();
    // The first save sent 11 only; the editor stays open with the newer typing.
    expect(f.tablePosts.bodies).toEqual([{ product: 'regular', changes: [{ business_date: today, field: 'water', value: 11 }] }]);
    await expect(water(today)).toHaveValue('13');
    if (yesterday.slice(0, 7) === today.slice(0, 7)) await expect(water(yesterday)).toHaveValue('3');
    // Kept and guarded: another module and back restores it.
    await modules.getByRole('link', { name: 'POS reports' }).click();
    await modules.getByRole('link', { name: /Fuel/u }).click();
    await expect(water(today)).toHaveValue('13');
    // Saving again sends only the remaining changes.
    await rec.getByRole('button', { name: 'Save table changes' }).click();
    await expect(editButton).toBeVisible();
    const second = [{ business_date: today, field: 'water', value: 13 }, ...(yesterday.slice(0, 7) === today.slice(0, 7) ? [{ business_date: yesterday, field: 'water', value: 3 }] : [])];
    expect(f.tablePosts.bodies).toHaveLength(2);
    expect((f.tablePosts.bodies[1] as { product: string; changes: unknown[] }).product).toBe('regular');
    expect(new Set(((f.tablePosts.bodies[1] as { changes: unknown[] }).changes).map((c) => JSON.stringify(c)))).toEqual(new Set(second.map((c) => JSON.stringify(c))));
    const after = await (await owner.request.get(`${root}?through=${today}`, { headers })).json() as { days: { business_date: string; product: string; water: number | null }[] };
    expect(after.days.filter((day) => day.product === 'regular' && day.business_date === today).map((day) => day.water)).toEqual([13]);
    expect(after.days.filter((day) => day.product === 'premium' && day.water !== null)).toEqual([]);
    // Premium's draft was never touched.
    await tab('Premium').click();
    await expect(water(today)).toHaveValue('5');
  } finally { await owner.close(); await f.pool.end(); }
});
