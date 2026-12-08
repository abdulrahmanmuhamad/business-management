import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page, type Request } from '@playwright/test';
import { actorContext, createHttpTenant, mutationHeaders, runtimePool } from './bm013-http-helpers';

// FX-06 closure (reviewer task, 7 Dec 2026): the fuel editors belong to location + fuel type + month, Discard really
// discards controlled values, a save only clears the form it came from, and late replies never wipe newer typing.
const headers = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
const shortDate = (date: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(new Date(`${date}T00:00:00Z`));
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Every POST the page sends to `path`, with its JSON body, in order. */
function sent(page: Page, path: string): { readonly bodies: unknown[] } {
  const record = { bodies: [] as unknown[] };
  page.on('request', (request: Request) => { if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith(path)) record.bodies.push(request.postDataJSON()); });
  return record;
}

/** A gas-station tenant with Regular and Premium tanks started 40 days before this month; the owner's Fuel page open. */
async function fuelPage(browser: Browser, name: string) {
  const pool = runtimePool(), target = await createHttpTenant(pool, name);
  const [a = '', b = ''] = target.locations;
  const owner = await actorContext(browser, target.owner, 'UTC');
  const root = `/api/v1/locations/${a}/fuel-ledger`;
  const today = (await (await owner.request.get(`${root}?through=2026-01-01`, { headers })).json() as { today: string }).today;
  const lastMonth = addDays(`${today.slice(0, 7)}-01`, -10); // a day in the previous month
  expect((await owner.request.put(`${root}/settings`, { headers: { ...mutationHeaders(randomUUID()), ...headers },
    data: { expected_version: 0, diesel_enabled: false, mid_mode: 'split', capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } } })).status()).toBe(200);
  const start = addDays(`${today.slice(0, 7)}-01`, -40);
  expect((await owner.request.post(`${root}/start`, { headers: { ...mutationHeaders(randomUUID()), ...headers },
    data: { starts: [{ product: 'regular', start_date: start, opening: 5000 }, { product: 'premium', start_date: start, opening: 3000 }] } })).status()).toBe(200);
  const page = await owner.newPage(); await page.setViewportSize({ width: 1280, height: 900 });
  const tablePosts = sent(page, '/fuel-ledger/table'), explanationPosts = sent(page, '/fuel-ledger/explanation');
  await page.goto(`/operations?location=${a}&module=fuel`);
  const rec = page.getByRole('region', { name: 'Monthly inventory reconciliation' });
  return {
    pool, owner, page, a, b, root, today, lastMonth, rec, tablePosts, explanationPosts,
    tab: (label: string) => rec.getByRole('tab', { name: label, exact: true }),
    water: (date: string) => rec.getByLabel(`${shortDate(date)} water`, { exact: true }),
    editButton: rec.getByRole('button', { name: 'Edit table' }),
    explanation: page.getByRole('form', { name: 'Month explanation' }).getByRole('textbox'),
    modules: page.getByRole('navigation', { name: 'Daily modules' })
  };
}

test('A/B: fuel table and explanation drafts are scoped to fuel type and month, and survive module and location moves', async ({ browser }) => {
  test.setTimeout(180_000);
  const f = await fuelPage(browser, 'FX-06 fuel scope');
  const { page, rec, tab, water, editButton, explanation, modules, today, lastMonth, a, b } = f;
  try {
    // A. Regular, this month: edit mode with a typed water value.
    await editButton.click();
    await water(today).fill('11');
    // Premium has its own editor: not editing, nothing of Regular's typing.
    await tab('Premium').click();
    await expect(tab('Premium')).toHaveAttribute('aria-selected', 'true');
    await expect(editButton).toBeVisible();
    await expect(rec.getByRole('textbox', { name: `${shortDate(today)} water` })).toHaveCount(0);
    await editButton.click();
    await expect(water(today)).toHaveValue('');
    await water(today).fill('22');
    // Back to Regular: its edit mode and value come back; then the previous month starts clean.
    await tab('Regular').click();
    await expect(water(today)).toHaveValue('11');
    await rec.getByRole('button', { name: 'Previous month' }).click();
    await expect(editButton).toBeVisible();
    await editButton.click();
    await water(lastMonth).fill('33');
    // Combined: next month (Regular, this month) → 11; Premium → 22; previous month of Premium → not editing.
    await rec.getByRole('button', { name: 'Next month' }).click();
    await expect(water(today)).toHaveValue('11');
    await tab('Premium').click();
    await expect(water(today)).toHaveValue('22');
    await rec.getByRole('button', { name: 'Previous month' }).click();
    await expect(editButton).toBeVisible();
    await rec.getByRole('button', { name: 'Next month' }).click();
    // The explanation for Premium this month is its own draft too.
    await explanation.fill('Premium note');
    await tab('Regular').click();
    await expect(explanation).toHaveValue('');

    // B. Another module and back, and another location and back: the right drafts per product and month.
    await modules.getByRole('link', { name: 'POS reports' }).click();
    await expect(rec).toHaveCount(0);
    await modules.getByRole('link', { name: /Fuel/u }).click();
    await expect(water(today)).toHaveValue('11');
    await tab('Premium').click();
    await expect(water(today)).toHaveValue('22');
    await expect(explanation).toHaveValue('Premium note');
    const switcher = page.getByRole('form', { name: 'Location selection' });
    await switcher.getByRole('combobox').selectOption(b);
    await switcher.getByRole('button').click();
    await page.getByRole('dialog', { name: 'You have an unsent entry' }).getByRole('button', { name: 'Keep it and leave' }).click();
    await page.waitForURL(new RegExp(`location=${b}`, 'u'));
    await switcher.getByRole('combobox').selectOption(a);
    await switcher.getByRole('button').click();
    await page.waitForURL(new RegExp(`location=${a}`, 'u'));
    await expect(water(today)).toHaveValue('11');
    await rec.getByRole('button', { name: 'Previous month' }).click();
    await expect(water(lastMonth)).toHaveValue('33');
    expect(f.tablePosts.bodies).toHaveLength(0);
  } finally { await f.owner.close(); await f.pool.end(); }
});

test('C/D: Save sends only its product and date and keeps the other drafts; Discard restores, sends nothing and stays discarded', async ({ browser }) => {
  test.setTimeout(180_000);
  const f = await fuelPage(browser, 'FX-06 fuel save');
  const { page, rec, tab, water, editButton, explanation, modules, today, lastMonth, root, owner } = f;
  try {
    await editButton.click(); await water(today).fill('11');
    await tab('Premium').click(); await editButton.click(); await water(today).fill('22');
    await explanation.fill('Premium note');
    await tab('Regular').click(); await rec.getByRole('button', { name: 'Previous month' }).click();
    await editButton.click(); await water(lastMonth).fill('33');
    await rec.getByRole('button', { name: 'Next month' }).click();

    // C. Save Regular this month: exactly that product and date go out; the other drafts stay.
    await expect(water(today)).toHaveValue('11');
    await rec.getByRole('button', { name: 'Save table changes' }).click();
    await expect(page.getByText('Table saved. Later days were recalculated.')).toBeVisible();
    expect(f.tablePosts.bodies).toEqual([{ product: 'regular', changes: [{ business_date: today, field: 'water', value: 11 }] }]);
    const after = await (await owner.request.get(`${root}?through=${today}`, { headers })).json() as { days: { business_date: string; product: string; water: number | null }[] };
    expect(after.days.filter((day) => day.water !== null).map((day) => [day.product, day.business_date, day.water])).toEqual([['regular', today, 11]]);
    await expect(editButton).toBeVisible();
    await tab('Premium').click();
    await expect(water(today)).toHaveValue('22');
    await expect(explanation).toHaveValue('Premium note');

    // D. Discard Premium's table: saved values back, edit mode off, no request, and it stays discarded.
    await rec.getByRole('status').filter({ hasText: 'kept while you were away' }).first().getByRole('button', { name: 'Discard it' }).click();
    await expect(editButton).toBeVisible();
    await expect(rec.getByRole('textbox', { name: `${shortDate(today)} water` })).toHaveCount(0);
    // The explanation Discard puts back the saved text ('') and sends nothing.
    await page.getByRole('form', { name: 'Month explanation' }).getByRole('button', { name: 'Discard it' }).click();
    await expect(explanation).toHaveValue('');
    expect(f.tablePosts.bodies).toHaveLength(1);
    expect(f.explanationPosts.bodies).toHaveLength(0);
    await modules.getByRole('link', { name: 'POS reports' }).click();
    await modules.getByRole('link', { name: /Fuel/u }).click();
    await tab('Premium').click();
    await expect(editButton).toBeVisible();
    await expect(explanation).toHaveValue('');
    // Regular's previous month is still unsent; Cancel discards it too, and then leaving does not ask.
    await tab('Regular').click();
    await rec.getByRole('button', { name: 'Previous month' }).click();
    await expect(water(lastMonth)).toHaveValue('33');
    await rec.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' }).click();
    await page.waitForURL(/\/schedule/u);
    expect(f.tablePosts.bodies).toHaveLength(1);
  } finally { await owner.close(); await f.pool.end(); }
});

test('a save clears only its own form, and newer typing during a slow save stays kept after the reply', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 late reply');
  const [a = ''] = target.locations;
  const owner = await actorContext(browser, target.owner, 'UTC');
  try {
    const root = `/api/v1/locations/${a}/fuel-ledger`;
    const today = (await (await owner.request.get(`${root}?through=2026-01-01`, { headers })).json() as { today: string }).today;
    expect((await owner.request.put(`${root}/settings`, { headers: { ...mutationHeaders(randomUUID()), ...headers },
      data: { expected_version: 0, diesel_enabled: false, mid_mode: 'split', capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } } })).status()).toBe(200);
    expect((await owner.request.post(`${root}/start`, { headers: { ...mutationHeaders(randomUUID()), ...headers },
      data: { starts: [{ product: 'regular', start_date: addDays(today, -5), opening: 5000 }, { product: 'premium', start_date: addDays(today, -5), opening: 3000 }] } })).status()).toBe(200);
    const page = await owner.newPage(); await page.setViewportSize({ width: 1280, height: 900 });
    // G. The explanation reply is held until more is typed: the save must not forget the newer text.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let seen: unknown = null;
    await page.route('**/fuel-ledger/explanation', async (route) => { seen = route.request().postDataJSON(); await held; await route.continue(); });
    await page.goto(`/operations?location=${a}&module=fuel`);
    // F. An unsent start-date change (a different form) is typed first; the explanation save must not clear it.
    const startCard = page.getByRole('region', { name: 'Start of the table' });
    await startCard.getByRole('button', { name: 'Change start date' }).click();
    await startCard.getByLabel('Regular opening (gal)').fill('6000 gal?');
    await startCard.getByRole('button', { name: 'Save new start' }).click(); // invalid: rejected on the page, nothing sent
    await expect(startCard.getByRole('alert')).toContainText('Enter the new start date and the gallons');
    const form = page.getByRole('form', { name: 'Month explanation' }), text = form.getByRole('textbox');
    await text.fill('First');
    const reply = page.waitForResponse((response) => response.url().endsWith('/fuel-ledger/explanation'));
    await form.getByRole('button', { name: 'Save explanation' }).click();
    await expect.poll(() => seen).toEqual({ month: today.slice(0, 7), product: 'regular', explanation: 'First' });
    await text.fill('First, and more');
    release();
    expect((await reply).ok()).toBe(true);
    await expect(page.getByText('Explanation saved.')).toBeVisible();
    await expect(text).toHaveValue('First, and more');
    const modules = page.getByRole('navigation', { name: 'Daily modules' });
    await modules.getByRole('link', { name: 'POS reports' }).click();
    await modules.getByRole('link', { name: /Fuel/u }).click();
    await expect(text).toHaveValue('First, and more');
    await expect(startCard.getByLabel('Regular opening (gal)')).toHaveValue('6000 gal?');
    // Nothing of the start change was sent.
    const ledger = await (await owner.request.get(`${root}?through=${today}`, { headers })).json() as { starts: { product: string; opening: number }[] };
    expect(ledger.starts.find((item) => item.product === 'regular')?.opening).toBe(5000);
  } finally { await owner.close(); await pool.end(); }
});

test('newly protected forms keep scalar and structured values on close, discard on Cancel, and clear on a confirmed save', async ({ browser }) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 forms');
  const [a = '', b = ''] = target.locations;
  const owner = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await owner.newPage(); await page.setViewportSize({ width: 1280, height: 900 });

    // H/I. Vendors: Escape keeps the name and the chosen locations; reopening brings them back; Save sends them and clears.
    const vendorPosts = sent(page, '/api/v1/vendor-directory');
    await page.goto('/vendors');
    await page.getByRole('button', { name: 'Add vendor' }).click();
    let dialog = page.getByRole('dialog', { name: 'Add vendor' });
    await dialog.getByLabel('Vendor name').fill('Acme Ice');
    const boxes = dialog.locator('fieldset.vendors-locations input[type="checkbox"]:not([disabled])');
    const count = await boxes.count();
    await boxes.nth(count - 1).uncheck();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await page.getByRole('button', { name: 'Add vendor' }).click();
    dialog = page.getByRole('dialog', { name: 'Add vendor' });
    await expect(dialog.getByLabel('Vendor name')).toHaveValue('Acme Ice');
    await expect(boxes.nth(count - 1)).not.toBeChecked();
    await expect(dialog.getByRole('status').filter({ hasText: 'kept while you were away' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Add vendor' }).click();
    await expect(dialog).toHaveCount(0);
    expect(vendorPosts.bodies).toHaveLength(1);
    expect((vendorPosts.bodies[0] as { name: string; location_ids: string[] }).name).toBe('Acme Ice');
    expect((vendorPosts.bodies[0] as { location_ids: string[] }).location_ids).toHaveLength(target.locations.length - 1);
    await page.getByRole('button', { name: 'Add vendor' }).click();
    await expect(page.getByRole('dialog', { name: 'Add vendor' }).getByLabel('Vendor name')).toHaveValue('');
    await page.keyboard.press('Escape');

    // Documents: Escape keeps a new folder name; Cancel discards it.
    await page.goto(`/documents?location=${a}`);
    await page.getByRole('button', { name: '+ New folder' }).click();
    await page.getByLabel('Folder name').fill('Invoices 2026');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '+ New folder' }).click();
    await expect(page.getByLabel('Folder name')).toHaveValue('Invoices 2026');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: '+ New folder' }).click();
    await expect(page.getByLabel('Folder name')).toHaveValue('');
    await page.keyboard.press('Escape');

    // Guests: identity, period, chosen days and rate survive Back to the list; Discard clears them.
    await page.goto(`/guests?location=${a}`);
    await page.getByRole('button', { name: '+ Add a guest' }).click();
    const guest = page.getByRole('form', { name: 'Add a guest' });
    await guest.getByLabel('First name').fill('Sam');
    await guest.getByLabel('Last name').fill('Lee');
    await guest.getByLabel('Email (for the invite)').fill('sam.lee@example.test');
    await guest.getByLabel('Hourly rate ($)').fill('15.50');
    const chips = guest.getByRole('group', { name: 'Days they work' }).getByRole('button');
    await chips.first().click();
    const pressed = await chips.evaluateAll((items) => items.map((item) => item.getAttribute('aria-pressed')));
    await guest.getByRole('button', { name: '‹ Guests' }).click();
    await page.getByRole('button', { name: '+ Add a guest' }).click();
    await expect(guest.getByLabel('First name')).toHaveValue('Sam');
    await expect(guest.getByLabel('Last name')).toHaveValue('Lee');
    await expect(guest.getByLabel('Email (for the invite)')).toHaveValue('sam.lee@example.test');
    await expect(guest.getByLabel('Hourly rate ($)')).toHaveValue('15.50');
    expect(await chips.evaluateAll((items) => items.map((item) => item.getAttribute('aria-pressed')))).toEqual(pressed);
    await guest.getByRole('status').getByRole('button', { name: 'Discard it' }).click();
    await expect(guest.getByLabel('First name')).toHaveValue('');
    await expect(guest.getByLabel('Hourly rate ($)')).toHaveValue('');

    // Settings: an EBT checkbox proposal awaiting Save is kept per location (not saved by itself).
    const ebtPosts: unknown[] = [];
    page.on('request', (request) => { if (['PUT', 'POST'].includes(request.method()) && request.url().includes('/ebt/settings')) ebtPosts.push(request.postDataJSON()); });
    await page.goto(`/settings?location=${a}`);
    const ebt = page.getByRole('checkbox', { name: 'Enable EBT' });
    const before = await ebt.isChecked();
    await ebt.click();
    const switcher = page.getByRole('form', { name: 'Location selection' });
    await switcher.getByRole('combobox').selectOption(b);
    await switcher.getByRole('button').click();
    await page.getByRole('dialog', { name: 'You have an unsent entry' }).getByRole('button', { name: 'Keep it and leave' }).click();
    await page.waitForURL(new RegExp(`location=${b}`, 'u'));
    await expect(page.getByRole('checkbox', { name: 'Enable EBT' })).toBeChecked({ checked: before });
    await switcher.getByRole('combobox').selectOption(a);
    await switcher.getByRole('button').click();
    await page.waitForURL(new RegExp(`location=${a}`, 'u'));
    await expect(page.getByRole('checkbox', { name: 'Enable EBT' })).toBeChecked({ checked: !before });
    expect(ebtPosts).toHaveLength(0);
    await page.getByRole('button', { name: 'Save EBT module' }).click();
    await expect(page.getByText('Configuration saved. Existing history is retained.')).toBeVisible();
    expect(ebtPosts).toHaveLength(1);
    expect((ebtPosts[0] as { enabled: boolean }).enabled).toBe(!before);
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' }).click();
    await page.waitForURL(/\/schedule/u);

    // Administration: an unsaved category rename reopens with its typing; Cancel discards; a save sends the new name.
    await page.goto(`/administration?location=${a}&view=modules`);
    await page.getByLabel('New category label').fill('Hot food');
    await page.getByRole('button', { name: 'Create Category' }).click();
    const row = page.locator('.record-row').filter({ hasText: 'Hot food' });
    await row.getByRole('button', { name: 'Rename' }).click();
    await page.getByLabel('Category name').fill('Hot meals');
    await switcher.getByRole('combobox').selectOption(b);
    await switcher.getByRole('button').click();
    await page.getByRole('dialog', { name: 'You have an unsent entry' }).getByRole('button', { name: 'Keep it and leave' }).click();
    await page.waitForURL(new RegExp(`location=${b}`, 'u'));
    await expect(page.getByLabel('Category name')).toHaveCount(0);
    await switcher.getByRole('combobox').selectOption(a);
    await switcher.getByRole('button').click();
    await page.waitForURL(new RegExp(`location=${a}`, 'u'));
    await expect(page.getByLabel('Category name')).toHaveValue('Hot meals');
    await page.getByRole('button', { name: 'Save name' }).click();
    await expect(page.locator('.record-row').filter({ hasText: 'Hot meals' })).toBeVisible();
    await expect(page.getByLabel('Category name')).toHaveCount(0);
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' }).click();
    await page.waitForURL(/\/schedule/u);
  } finally { await owner.close(); await pool.end(); }
});

test('an unsaved display name asks before a full page move, and Discard and leave forgets it', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 owner only');
  const owner = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await owner.newPage();
    await page.goto('/account/security');
    const name = page.getByLabel('Display name');
    const original = await name.inputValue();
    await name.fill(`${original} X`);
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' }).click();
    await expect(page.getByRole('dialog', { name: 'You have an unsent entry' })).toContainText('Display name');
    await page.getByRole('dialog', { name: 'You have an unsent entry' }).getByRole('button', { name: 'Discard and leave' }).click();
    await page.waitForURL(/\/schedule/u);
  } finally { await owner.close(); await pool.end(); }
});
