import { expect, test, type Page, type Route } from '@playwright/test';
import { actorContext, createHttpTenant, inspectionPool, runtimePool, withInspectionTenant } from './bm013-http-helpers';
import { closePanel, openPayout, openSafeDrop } from './transactions-helpers';

// FX-06/07 online-draft race (reviewer task, 8 Dec 2026): the first draft PUT is still pending (revision unknown) when the
// person discards the typing or the entry is saved. Two orderings: the PUT is held before it reaches the server, or the
// server has committed it and only the answer is held. Discarded or already-saved values must never come back as a server
// draft, an old answer must not mark newer typing as saved, and cleanup must not delete a newer draft.
const safeDrop = (page: Page) => page.locator('form#cash-entry');
const amount = (page: Page) => safeDrop(page).getByLabel('Amount', { exact: true });
type Ordering = 'held before the server' | 'committed, answer held';

/** Holds the next draft PUT according to `ordering`; `reached` resolves when it is held, `release()` lets it finish. */
async function holdNextDraftPut(page: Page, ordering: Ordering) {
  let release: () => void = () => undefined, reached: () => void = () => undefined, finished: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const seen = new Promise<void>((resolve) => { reached = resolve; });
  const done = new Promise<void>((resolve) => { finished = resolve; });
  let used = false;
  const handler = async (route: Route) => {
    if (route.request().method() !== 'PUT' || used) { await route.continue(); return; }
    used = true;
    if (ordering === 'held before the server') { reached(); await gate; await route.continue(); }
    else { const response = await route.fetch(); reached(); await gate; await route.fulfill({ response }); }
    finished();
  };
  await page.route('**/api/v1/me/form-drafts', handler);
  return { reached: seen, release: () => release(), done };
}

async function drafts(inspect: ReturnType<typeof inspectionPool>, tenantId: string) {
  return (await inspect.query("SELECT form_kind, scope_key, revision, data->>'amount' AS amount FROM bm.form_drafts WHERE tenant_id=$1 ORDER BY form_kind", [tenantId])).rows;
}

for (const ordering of ['held before the server', 'committed, answer held'] as const) {
  test(`Discard while the first draft PUT is pending (${ordering}): the discarded value never comes back; newer typing is drafted`, async ({ browser }) => {
    test.setTimeout(120_000);
    const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, `Draft race discard ${ordering}`);
    const [a = ''] = target.locations;
    const context = await actorContext(browser, target.owner, 'UTC');
    try {
      const page = await context.newPage(), url = `/operations?location=${a}&date=2026-12-03&module=cash`;
      const tab = (name: string) => page.getByRole('navigation', { name: 'Daily modules' }).getByRole('link', { name });
      await page.goto(url);
      // Another scope's draft (the payout) that must survive everything below.
      await openPayout(page); await page.locator('form#new-payout').getByLabel('Amount', { exact: true }).fill('7.00');
      await expect(page.locator('form#new-payout').getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible({ timeout: 10_000 });
      // Kept in memory, then restored (so "Discard it" is offered), then typed again: that is the first draft PUT.
      await closePanel(page.getByRole('dialog')); await openSafeDrop(page); await amount(page).fill('11.11');
      await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click(); await tab('POS').click();
      await tab('Transactions').click(); await openSafeDrop(page);
      await expect(amount(page)).toHaveValue('11.11');
      const held = await holdNextDraftPut(page, ordering);
      await amount(page).fill('22.22');
      await held.reached;
      await safeDrop(page).getByRole('button', { name: 'Discard it' }).click();
      await expect(amount(page)).toHaveValue('');
      held.release();
      await held.done;
      // The discarded value is not drafted online: not after leaving and coming back, not after a reload.
      await expect.poll(async () => (await drafts(inspect, target.tenantId)).filter((row) => row.form_kind === 'operations.safe-drop')).toEqual([]);
      await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click(); await tab('POS').click();
      await tab('Transactions').click(); await openSafeDrop(page);
      await expect(amount(page)).toHaveValue('');
      await page.reload(); await openSafeDrop(page);
      await expect(amount(page)).toHaveValue('');
      // Newer typing is drafted normally (no false "changed elsewhere" conflict) and survives a reload.
      await amount(page).fill('33.33');
      await expect(safeDrop(page).getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible({ timeout: 10_000 });
      await expect(safeDrop(page).getByRole('alert').filter({ hasText: 'changed in another tab' })).toHaveCount(0);
      await page.reload(); await openSafeDrop(page);
      await expect(amount(page)).toHaveValue('33.33');
      await closePanel(page.getByRole('dialog')); await openPayout(page); await expect(page.locator('form#new-payout').getByLabel('Amount', { exact: true })).toHaveValue('7.00');
      const rows = await drafts(inspect, target.tenantId);
      expect(rows.map((row) => [row.form_kind, row.amount])).toEqual([['operations.payout', '7.00'], ['operations.safe-drop', '33.33']]);
    } finally { await context.close(); await pool.end(); await inspect.end(); }
  });

  test(`A saved entry while its first draft PUT is pending (${ordering}): the saved value is not redrafted; newer typing is`, async ({ browser }) => {
    test.setTimeout(120_000);
    const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, `Draft race save ${ordering}`);
    const [a = ''] = target.locations;
    const context = await actorContext(browser, target.owner, 'UTC');
    try {
      const page = await context.newPage(), url = `/operations?location=${a}&date=2026-12-03&module=cash`;
      await page.goto(url); await openSafeDrop(page);
      const held = await holdNextDraftPut(page, ordering);
      await amount(page).fill('44.44');
      await held.reached;
      const saved = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/safe-drops') && response.ok());
      await safeDrop(page).getByRole('button', { name: 'Save Safe Drop' }).click();
      await saved; await expect(page.getByRole('dialog')).toHaveCount(0); await openSafeDrop(page);
      await expect(amount(page)).toHaveValue('');
      held.release();
      await held.done;
      await expect.poll(async () => (await drafts(inspect, target.tenantId))).toEqual([]);
      await page.reload(); await openSafeDrop(page);
      await expect(amount(page)).toHaveValue('');
      // Newer typing after the save is its own draft.
      await amount(page).fill('55.55');
      await expect(safeDrop(page).getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible({ timeout: 10_000 });
      await page.reload(); await openSafeDrop(page);
      await expect(amount(page)).toHaveValue('55.55');
      expect((await drafts(inspect, target.tenantId)).map((row) => [row.form_kind, row.amount])).toEqual([['operations.safe-drop', '55.55']]);
      const entries = await withInspectionTenant(inspect,target.tenantId,client=>client.query("SELECT r.current_version,r.current_state,s.amount_minor_units::text AS amount FROM bm.operation_records r JOIN bm.safe_drop_revisions s ON s.tenant_id=r.tenant_id AND s.operation_revision_id=r.current_revision_id WHERE r.tenant_id=$1 AND r.kind='safe_drop'",[target.tenantId]));
      expect(entries.rows).toEqual([{current_version:1,current_state:'active',amount:'4444'}]);
    } finally { await context.close(); await pool.end(); await inspect.end(); }
  });
}

test('an online draft typed, kept while away and typed again keeps its revision (no false conflict)', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Draft revision kept');
  const [a = ''] = target.locations;
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage();
    const tab = (name: string) => page.getByRole('navigation', { name: 'Daily modules' }).getByRole('link', { name });
    await page.goto(`/operations?location=${a}&date=2026-12-03&module=cash`); await openSafeDrop(page);
    await amount(page).fill('61.00');
    await expect(safeDrop(page).getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible({ timeout: 10_000 });
    await amount(page).fill('62.00'); // not yet acknowledged: still unsaved typing kept in memory
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click(); await tab('POS').click();
    await tab('Transactions').click(); await openSafeDrop(page);
    await expect(amount(page)).toHaveValue('62.00');
    await amount(page).fill('63.00');
    await expect(safeDrop(page).getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible({ timeout: 10_000 });
    await expect(safeDrop(page).getByRole('alert').filter({ hasText: 'changed in another tab' })).toHaveCount(0);
    expect((await drafts(inspect, target.tenantId)).map((row) => row.amount)).toEqual(['63.00']);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('typing that reaches a form before its listeners are attached is kept (slow start, simulated deterministically)', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Early typing');
  const [a = ''] = target.locations;
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage();
    // A slow device: the person types into the payout amount in the moment before the form's own listeners are attached
    // (simulated exactly there, once).
    await page.addInitScript(() => {
      const original = EventTarget.prototype.addEventListener;
      let done = false;
      EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
        if (!done && this instanceof HTMLFormElement && this.id === 'new-payout' && type === 'input') {
          done = true;
          const input = this.querySelector<HTMLInputElement>('input[name="amount"]');
          if (input !== null) {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '8.00');
            input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
        original.call(this, type, listener, options);
      } as typeof EventTarget.prototype.addEventListener;
    });
    const tab = (name: string) => page.getByRole('navigation', { name: 'Daily modules' }).getByRole('link', { name });
    await page.goto(`/operations?location=${a}&date=2026-12-03&module=cash`); await openPayout(page);
    await expect(page.locator('form#new-payout').getByLabel('Amount', { exact: true })).toHaveValue('8.00');
    await expect(page.locator('form#new-payout').getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible({ timeout: 10_000 });
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click(); await tab('POS').click();
    await tab('Transactions').click(); await openPayout(page);
    await expect(page.locator('form#new-payout').getByLabel('Amount', { exact: true })).toHaveValue('8.00');
  } finally { await context.close(); await pool.end(); }
});

test('a draft revision survives leaving the module (second field typed first, so the old baseline can draft too)', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Draft revision baseline');
  const [a = ''] = target.locations;
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage();
    const tab = (name: string) => page.getByRole('navigation', { name: 'Daily modules' }).getByRole('link', { name });
    await page.goto(`/operations?location=${a}&date=2026-12-03&module=cash`); await openSafeDrop(page);
    await amount(page).fill('71.00');
    await safeDrop(page).getByLabel('Note', { exact: true }).fill('first');
    await expect(safeDrop(page).getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible({ timeout: 10_000 });
    await safeDrop(page).getByLabel('Note', { exact: true }).fill('second');
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click(); await tab('POS').click();
    await tab('Transactions').click(); await openSafeDrop(page);
    await expect(safeDrop(page).getByLabel('Note', { exact: true })).toHaveValue('second');
    await safeDrop(page).getByLabel('Note', { exact: true }).fill('third');
    await expect(safeDrop(page).getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible({ timeout: 10_000 });
    await expect(safeDrop(page).getByRole('alert').filter({ hasText: 'changed in another tab' })).toHaveCount(0);
    expect((await inspect.query("SELECT data->>'notes' AS notes FROM bm.form_drafts WHERE tenant_id=$1", [target.tenantId])).rows).toEqual([{ notes: 'third' }]);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});
