import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import * as db from '@bm/database';
import { pncFixture } from '../support/pnc-ingestion-fixture';
import { configureEbt, getCalendarPattern, readEbtDay, setCalendarPattern } from '@bm/database';
import { actorContext, createHttpTenant, inspectionPool, withInspectionTenant, mutationHeaders, runtimePool } from './bm013-http-helpers';
import { openEntry } from './transactions-helpers';
import { keepInterception } from './fx06-helpers';

test.use({ actionTimeout: 15_000 });

const reads = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
const writes = () => ({ ...mutationHeaders(randomUUID()), ...reads });
const kept = (page: Page, kind: string) => page.locator(`form[data-kept-form^="${kind}:"]`);
async function leaveAsks(page: Page, label: string) {
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'You have an unsent entry' });
  await expect(dialog).toContainText(label);
  await dialog.getByRole('button', { name: 'Stay' }).click();
}
async function jpeg(page: Page, text: string): Promise<Buffer> {
  return Buffer.from(await page.evaluate(async (label) => {
    const canvas = document.createElement('canvas'); canvas.width = 300; canvas.height = 300;
    const paint = canvas.getContext('2d'); if (paint === null) throw new Error('No canvas');
    paint.fillStyle = '#fff'; paint.fillRect(0, 0, 300, 300); paint.fillStyle = '#222'; paint.fillText(label, 20, 60);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    if (blob === null) throw new Error('No JPEG'); return Array.from(new Uint8Array(await blob.arrayBuffer()));
  }, text));
}
function hold(page: Page, pattern: string) {
  let release: () => void = () => undefined, arrived: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; }), seen = new Promise<void>((resolve) => { arrived = resolve; });
  let once = false, finished: () => void = () => undefined;
  const done = new Promise<void>((resolve) => { finished = resolve; });
  const handler = async (route: Route) => { if (once) return route.continue(); once = true; arrived(); try { await gate; await route.continue(); } finally { finished(); } };
  return { install: async () => { await keepInterception(page); await page.route(pattern, handler); }, seen, release: () => release(), remove: async () => { await done; await page.unroute(pattern, handler); } };
}
async function refuse(page: Page, pattern: string, submit: () => Promise<unknown>, message: string) {
  const handler = (route: Route) => route.request().method() === 'GET' ? route.continue() : route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'STATE_CONFLICT', message }) });
  await keepInterception(page); await page.route(pattern, handler);
  const response = page.waitForResponse(r => r.request().method() !== 'GET' && r.status() === 409);
  await submit(); expect((await response).status()).toBe(409);
  await expect(page.getByRole('alert').filter({ hasText: message }).first()).toBeVisible();
  await page.unroute(pattern, handler);
}
async function pendingRefusal(page: Page, pattern: string, submit: () => Promise<unknown>, field: Locator, remount: () => Promise<unknown>) {
  const original = await field.inputValue(); let release: () => void = () => undefined, arrived: () => void = () => undefined, finished: () => void = () => undefined, reached = false;
  const gate = new Promise<void>(resolve => { release = resolve; }), seen = new Promise<void>(resolve => { arrived = resolve; }), done = new Promise<void>(resolve => { finished = resolve; });
  const handler = async (route: Route) => { if (route.request().method() === 'GET') return route.continue(); reached = true; arrived(); try { await gate; await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'STATE_CONFLICT', message: 'Synthetic pending refusal' }) }); } finally { finished(); } };
  await keepInterception(page); await page.route(pattern, handler);
  try {
    const response = page.waitForResponse(r => r.request().method() !== 'GET' && r.url().endsWith(pattern.replace(/^\*\*/u,'')) && r.status() === 409);
    await submit(); await seen; await expect(field).toHaveJSProperty('readOnly',true); await remount();
    await expect(field).toHaveJSProperty('readOnly',true); await expect(field).toHaveValue(original);
    const controls=field.locator('xpath=ancestor::form').locator('input:not([type=hidden]),textarea,select');
    for(const control of await controls.all()){const discrete=await control.evaluate(element=>element instanceof HTMLSelectElement||(element instanceof HTMLInputElement&&['checkbox','radio'].includes(element.type)));if(discrete)await expect(control).toBeDisabled();else await expect(control).toHaveJSProperty('readOnly',true);}
    release(); expect((await response).status()).toBe(409); await done;
    await expect(field).toHaveJSProperty('readOnly',false); await expect(field).toHaveValue(original);
    await expect(page.getByRole('alert').filter({hasText:'The previous save could not be confirmed.'}).first()).toBeVisible();
  } finally { release(); if (reached) await done; await page.unroute(pattern,handler); }
}
async function discard(form: Locator) { await form.getByRole('button', { name: 'Discard it', exact: true }).click(); }

test('FX-06 Operations corrections: values stay per record, failures keep them, Discard sends nothing, a save keeps newer typing and exact submitted effect', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX06 correction proof'), location = target.locations[0];
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const make = async (minor: string) => {
      const response = await context.request.post(`/api/v1/locations/${location}/safe-drops`, { headers: writes(), data: {
        occurred_at: new Date().toISOString(), shift_assignment_id: null, category: 'Reg Safe', pnc_machine_id: null,
        amount: { currency: 'USD', minor_units: minor }, notes: 'Original note', evidence_ids: [] } });
      expect(response.status()).toBe(201); return (await response.json() as { id: string }).id;
    };
    const a = await make('1111'), b = await make('2222'), page = await context.newPage();
    await page.goto(`/operations?location=${location}&module=cash`);
    const detail = page.getByRole('dialog'), form = page.getByRole('dialog', { name: 'Change entry', exact: true });
    const open = async (text: string) => { await (await openEntry(page, `$${text}`)).getByRole('button', { name: 'Change details', exact: true }).click(); await expect(form).toBeVisible(); };
    await open('11.11');
    await form.getByLabel('Amount', { exact: true }).fill('12.34'); await form.locator('textarea[name=notes]').fill('Correction A');
    await detail.getByRole('button', { name: 'Close', exact: true }).click();
    await open('22.22'); await expect(form.getByLabel('Amount', { exact: true })).toHaveValue('22.22');
    await form.locator('textarea[name=notes]').fill('Correction B');
    await detail.getByRole('button', { name: 'Close', exact: true }).click();
    await open('11.11'); await expect(form.getByLabel('Amount', { exact: true })).toHaveValue('12.34');
    await expect(form.locator('textarea[name=notes]')).toHaveValue('Correction A'); await detail.getByRole('button', { name: 'Close', exact: true }).click(); await leaveAsks(page, 'Correction'); await open('11.11');
    let submissions = 0; page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/corrections')) submissions++; });
    await discard(form); await expect(form.getByLabel('Amount', { exact: true })).toHaveValue('11.11'); expect(submissions).toBe(0);
    await form.getByLabel('Amount', { exact: true }).fill('12.34'); await form.locator('textarea[name=notes]').fill('Submitted correction');
    const pattern = `**/safe-drops/${a}/corrections`;
    await keepInterception(page); await page.route(pattern, route => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'CONFLICT', message: 'Synthetic recoverable conflict' }) }));
    await form.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(page.getByText(/Synthetic recoverable conflict/u)).toBeVisible();
    await expect(form.getByLabel('Amount', { exact: true })).toHaveValue('12.34');const refusedRecord=await context.request.get(`/api/v1/locations/${location}/safe-drops/${a}`,{headers:reads});expect((await refusedRecord.json() as {amount:{minor_units:string}}).amount.minor_units).toBe('1111');
    await page.unroute(pattern);
    const gate = hold(page, pattern); await gate.install();
    const saved = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/safe-drops/${a}/corrections`));
    const refreshedList=page.waitForResponse(async r=>r.request().method()==='GET'&&new URL(r.url()).pathname===`/api/v1/locations/${location}/transactions-day`&&r.status()===200&&(await r.json() as {entries:{id:string;amount:{minor_units:string}}[]}).entries.some(item=>item.id===a&&item.amount.minor_units==='1234'));
    const refreshedDetail=page.waitForResponse(async r=>r.request().method()==='GET'&&new URL(r.url()).pathname===`/api/v1/locations/${location}/safe-drops/${a}`&&r.status()===200&&(await r.json() as {version:number}).version===2);
    await form.getByRole('button', { name: 'Save changes', exact: true }).click(); await gate.seen;
    await form.getByLabel('Amount', { exact: true }).fill('45.67'); await form.locator('textarea[name=notes]').fill('Newer typing');
    gate.release(); expect((await saved).status()).toBe(200);expect((await saved).request().postDataJSON()).toMatchObject({expected_version:1,amount:{minor_units:'1234'},notes:'Submitted correction'});
    expect((await refreshedList).status()).toBe(200);expect(await(await refreshedDetail).json()).toMatchObject({id:a,version:2,amount:{minor_units:'1234'},notes:'Submitted correction',capabilities:{can_correct:true}});
    await expect(page.getByText('Changes saved.', { exact: true })).toBeVisible();
    await gate.remove();
    const actual = await context.request.get(`/api/v1/locations/${location}/safe-drops/${a}`, { headers: reads });
    expect((await actual.json() as { amount: unknown; notes: string })).toMatchObject({ amount: { minor_units: '1234' }, notes: 'Submitted correction' });
    await detail.getByRole('button', { name: 'Close', exact: true }).click();
    await open('12.34'); await expect(form.getByLabel('Amount', { exact: true })).toHaveValue('45.67');
    await expect(form.locator('textarea[name=notes]')).toHaveValue('Newer typing');
    await discard(form);await expect(form.getByLabel('Amount',{exact:true})).toHaveValue('12.34');await form.locator('textarea[name=notes]').fill('Confirmed final correction');const finalSave=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith(`/safe-drops/${a}/corrections`));await form.getByRole('button',{name:'Save changes',exact:true}).click();expect((await finalSave).status()).toBe(200);await expect(page.getByText('Changes saved.',{exact:true})).toBeVisible();await detail.getByRole('button',{name:'Close',exact:true}).click();await open('12.34');await expect(form.locator('textarea[name=notes]')).toHaveValue('Confirmed final correction');await expect(form.getByRole('button',{name:'Discard it',exact:true})).toHaveCount(0);
    await detail.getByRole('button', { name: 'Close', exact: true }).click(); await open('22.22');
    await expect(form.locator('textarea[name=notes]')).toHaveValue('Correction B');
    expect(b).not.toBe(a);
  } finally { await context.close(); await pool.end(); }
});

test('FX-06 EBT: Close and Escape restore amount/note per shift; Cancel drops them and excludes photos; failed and confirmed saves have exact effects', async ({ browser }) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX06 EBT proof'), location = target.locations[0];
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    await configureEbt(pool, { sessionId: target.owner.sessionId, locationId: location, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
    const today = (await getCalendarPattern(pool, { sessionId: target.owner.sessionId, locationId: location, fromDate: '2030-01-01', throughDate: '2030-01-01' })).today;
    await setCalendarPattern(pool, { sessionId: target.owner.sessionId, locationId: location, effectiveFrom: today, expectedVersion: 0,
      shifts: [{ label: 'Morning', start: '00:00', end: '12:00', staff_needed: 1, duties: [] }, { label: 'Evening', start: '12:00', end: '00:00', staff_needed: 1, duties: [] }] });
    const page = await context.newPage(); await page.goto(`/operations?location=${location}&module=ebt`);
    const ebtWrites:string[]=[];page.on('request',request=>{if(['POST','PATCH','DELETE'].includes(request.method())&&new URL(request.url()).pathname.includes('/ebt-entries'))ebtWrites.push(request.method());});
    const ebt = page.getByRole('region', { name: 'EBT', exact: true }), cards = ebt.getByRole('article');
    const dialog = page.getByRole('dialog', { name: 'Add EBT', exact: true });
    await expect(cards).toHaveCount(2); await cards.first().getByRole('button', { name: /Add EBT/u }).click();
    await dialog.getByLabel('EBT amount', { exact: true }).fill('12.34'); await dialog.getByLabel('Note (optional)').fill('Morning typed');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await cards.nth(1).getByRole('button', { name: /Add EBT/u }).click(); await expect(dialog.getByLabel('EBT amount', { exact: true })).toHaveValue('');
    await page.keyboard.press('Escape');
    await cards.first().getByRole('button', { name: /Add EBT/u }).click(); await expect(dialog.getByLabel('EBT amount', { exact: true })).toHaveValue('12.34');
    await expect(dialog.getByLabel('Note (optional)')).toHaveValue('Morning typed');
    await dialog.getByLabel('EBT slip: choose photos', { exact: true }).setInputFiles({ name: 'ebt.jpg', mimeType: 'image/jpeg', buffer: await jpeg(page, 'Synthetic EBT 12.34') });
    await expect(dialog.getByRole('status').filter({ hasText: '✓ Ready' })).toHaveCount(1, { timeout: 60_000 });
    await page.keyboard.press('Escape'); await cards.first().getByRole('button', { name: /Add EBT/u }).click();
    await expect(dialog.getByLabel('EBT amount', { exact: true })).toHaveValue('12.34');
    await expect(dialog.getByRole('button', { name: 'Save EBT', exact: true })).toBeDisabled();
    await expect(dialog.getByLabel('EBT slip: choose photos', { exact: true })).toHaveValue('');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(ebtWrites).toEqual([]);
    await cards.first().getByRole('button', { name: /Add EBT/u }).click(); await expect(dialog.getByLabel('EBT amount', { exact: true })).toHaveValue('');
    await expect(dialog.getByLabel('Note (optional)')).toHaveValue('');
    await dialog.getByLabel('EBT amount', { exact: true }).fill('12.34');
    await dialog.getByLabel('EBT slip: choose photos', { exact: true }).setInputFiles({ name: 'ebt.jpg', mimeType: 'image/jpeg', buffer: await jpeg(page, 'Synthetic EBT save') });
    await expect(dialog.getByRole('status').filter({ hasText: '✓ Ready' })).toHaveCount(1, { timeout: 60_000 });
    const pattern = `**/locations/${location}/ebt-entries`;
    await keepInterception(page); await page.route(pattern, route => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'CONFLICT', message: 'Synthetic EBT conflict' }) }));
    await dialog.getByRole('button', { name: 'Save EBT', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('Synthetic EBT conflict'); await expect(dialog.getByLabel('EBT amount', { exact: true })).toHaveValue('12.34');
    await page.unroute(pattern);expect((await readEbtDay(pool,{sessionId:target.owner.sessionId,locationId:location,businessDate:today})).shifts.flatMap(shift=>shift.entries)).toEqual([]);
    const saved = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/ebt-entries'));
    await dialog.getByRole('button', { name: 'Save EBT', exact: true }).click(); expect((await saved).status()).toBe(200);
    await expect(dialog).toHaveCount(0); await expect(cards.first()).toContainText('$12.34');
    const day = await readEbtDay(pool, { sessionId: target.owner.sessionId, locationId: location, businessDate: today });
    expect(day.shifts.flatMap(shift => shift.entries).map(entry => entry.amount_cents)).toEqual([1234]);
    await cards.first().getByRole('button', { name: /Add EBT/u }).click();
    await expect(dialog.getByLabel('EBT amount', { exact: true })).toHaveValue('');
    await expect(dialog.getByLabel('Note (optional)')).toHaveValue('');
    await expect(dialog.locator('form')).toHaveAttribute('data-kept-form',/^ebt\.entry:/u);
    await expect(dialog.locator('.kept-notice')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await cards.first().getByRole('button', { name: 'Change EBT $12.34', exact: true }).click();
    const change = page.getByRole('dialog', { name: 'Change EBT', exact: true });
    await expect(change.getByLabel('Note (optional)')).toHaveValue('');
    await change.getByLabel('EBT amount', { exact: true }).fill('23.45');
    const entry = day.shifts.flatMap(shift => shift.entries)[0]; if (!entry) throw new Error('Missing EBT');
    const gate = hold(page, `**/ebt-entries/${entry.id}`); await gate.install();
    const changed = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith(`/ebt-entries/${entry.id}`));
    await change.getByRole('button', { name: 'Save EBT', exact: true }).click(); await gate.seen;
    await change.getByLabel('EBT amount', { exact: true }).fill('34.56');
    // Finish the app's post-save refresh before disabling interception; the refresh must return the committed value.
    const refreshed = page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname.endsWith('/ebt-entries') && new URL(r.url()).searchParams.get('business_date') === today);
    gate.release(); const result = await changed; expect(result.status()).toBe(200);
    expect(result.request().postDataJSON()).toMatchObject({ amount_cents: 2345, expected_version: entry.version });
    const fresh = await refreshed; expect(fresh.status()).toBe(200);
    expect((await fresh.json() as { shifts: { entries: { id: string; amount_cents: number; can_change: boolean }[] }[] }).shifts.flatMap(shift => shift.entries)).toContainEqual(expect.objectContaining({ id: entry.id, amount_cents: 2345, can_change: true }));
    await expect(change).toHaveCount(0);
    await expect(cards.first()).toContainText('$23.45');
    await gate.remove();
    await cards.first().getByRole('button', { name: 'Change EBT $23.45', exact: true }).click();
    await expect(change.getByLabel('EBT amount', { exact: true })).toHaveValue('34.56');
    expect((await readEbtDay(pool, { sessionId: target.owner.sessionId, locationId: location, businessDate: today })).shifts.flatMap(shift => shift.entries).map(value => value.amount_cents)).toEqual([2345]);
    await change.getByRole('button', { name: 'Close', exact: true }).click();

    // Add and Change are distinct editor scopes. A second real entry also proves accepted newer Add typing.
    await cards.nth(1).getByRole('button', { name: /Add EBT/u }).click();
    await dialog.getByLabel('EBT amount', { exact: true }).fill('56.78');
    await dialog.getByLabel('Note (optional)').fill('Second shift submitted');
    await dialog.getByLabel('EBT slip: choose photos', { exact: true }).setInputFiles({ name: 'second-ebt.jpg', mimeType: 'image/jpeg', buffer: await jpeg(page, 'Synthetic second EBT') });
    await expect(dialog.getByRole('status').filter({ hasText: '✓ Ready' })).toHaveCount(1, { timeout: 60_000 });
    const addGate = hold(page, pattern); await addGate.install();
    const added = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/ebt-entries'));
    const addedRead = page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname.endsWith('/ebt-entries') && new URL(r.url()).searchParams.get('business_date') === today);
    await dialog.getByRole('button', { name: 'Save EBT', exact: true }).click(); await addGate.seen;
    await dialog.getByLabel('EBT amount', { exact: true }).fill('67.89');
    await dialog.getByLabel('Note (optional)').fill('Newer second shift typing');
    addGate.release(); expect((await added).status()).toBe(200);
    expect((await added).request().postDataJSON()).toMatchObject({ position: 2, amount_cents: 5678, note: 'Second shift submitted' });
    expect((await addedRead).status()).toBe(200); await expect(dialog).toHaveCount(0);
    await expect(cards.nth(1)).toContainText('$56.78'); await addGate.remove();
    const afterSecondSave=ebtWrites.length;
    await cards.nth(1).getByRole('button', { name: /Add EBT/u }).click();
    await expect(dialog.getByLabel('EBT amount', { exact: true })).toHaveValue('67.89');
    await expect(dialog.getByLabel('Note (optional)')).toHaveValue('Newer second shift typing');
    await expect(dialog.getByLabel('EBT slip: choose photos', { exact: true })).toHaveValue('');
    await expect(dialog.getByRole('button', { name: 'Save EBT', exact: true })).toBeDisabled();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await cards.nth(1).getByRole('button', { name: /Add EBT/u }).click();
    await expect(dialog.getByLabel('EBT amount', { exact: true })).toHaveValue('');
    await expect(dialog.getByLabel('Note (optional)')).toHaveValue('');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(ebtWrites).toHaveLength(afterSecondSave);

    await cards.nth(1).getByRole('button', { name: 'Change EBT $56.78', exact: true }).click();
    await expect(change.getByLabel('EBT amount', { exact: true })).toHaveValue('56.78');
    await expect(change.getByLabel('Note (optional)')).toHaveValue('Second shift submitted');
    await change.getByLabel('EBT amount', { exact: true }).fill('78.90');
    await change.getByLabel('Note (optional)').fill('Other entry draft'); await page.keyboard.press('Escape');
    await cards.first().getByRole('button', { name: 'Change EBT $23.45', exact: true }).click();
    await expect(change.getByLabel('EBT amount', { exact: true })).toHaveValue('34.56');
    await change.getByRole('button', { name: 'Cancel', exact: true }).click();
    await cards.first().getByRole('button', { name: 'Change EBT $23.45', exact: true }).click();
    await expect(change.getByLabel('EBT amount', { exact: true })).toHaveValue('23.45');
    await expect(change.getByLabel('Note (optional)')).toHaveValue('');
    await change.getByLabel('EBT amount', { exact: true }).fill('45.67');
    await change.getByLabel('Note (optional)').fill('Confirmed change');
    await refuse(page, `**/ebt-entries/${entry.id}`, () => change.getByRole('button', { name: 'Save EBT', exact: true }).click(), 'Synthetic Change EBT refusal');
    await expect(change.getByLabel('EBT amount', { exact: true })).toHaveValue('45.67');
    const unchanged = await readEbtDay(pool, { sessionId: target.owner.sessionId, locationId: location, businessDate: today });
    expect(unchanged.shifts.flatMap(shift => shift.entries).map(value => value.amount_cents)).toEqual([2345, 5678]);
    const finalChange = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith(`/ebt-entries/${entry.id}`));
    await change.getByRole('button', { name: 'Save EBT', exact: true }).click(); expect((await finalChange).status()).toBe(200);
    expect((await finalChange).request().postDataJSON()).toMatchObject({ expected_version: 2, amount_cents: 4567, note: 'Confirmed change' });
    await expect(change).toHaveCount(0); await expect(cards.first()).toContainText('$45.67');
    await cards.first().getByRole('button', { name: 'Change EBT $45.67', exact: true }).click();
    await expect(change.getByLabel('EBT amount', { exact: true })).toHaveValue('45.67');
    await expect(change.getByLabel('Note (optional)')).toHaveValue('Confirmed change');
    await expect(change.locator('form')).toHaveAttribute('data-kept-form',/^ebt\.entry:/u);
    await expect(change.locator('.kept-notice')).toHaveCount(0);
    await change.getByRole('button', { name: 'Close', exact: true }).click();
    await cards.nth(1).getByRole('button', { name: 'Change EBT $56.78', exact: true }).click();
    await expect(change.getByLabel('EBT amount', { exact: true })).toHaveValue('78.90');
    await expect(change.getByLabel('Note (optional)')).toHaveValue('Other entry draft');
    await change.getByRole('button', { name: 'Cancel', exact: true }).click();
    await cards.nth(1).getByRole('button', { name: 'Change EBT $56.78', exact: true }).click();
    await expect(change.getByLabel('EBT amount', { exact: true })).toHaveValue('56.78');
    await expect(change.getByLabel('Note (optional)')).toHaveValue('Second shift submitted');
    expect((await readEbtDay(pool, { sessionId: target.owner.sessionId, locationId: location, businessDate: today })).shifts.flatMap(shift => shift.entries).map(value => ({ id: value.id, amount: value.amount_cents, note: value.note }))).toEqual([
      { id: entry.id, amount: 4567, note: 'Confirmed change' },
      expect.objectContaining({ amount: 5678, note: 'Second shift submitted' })
    ]);
  } finally { await context.close(); await pool.end(); }
});

test('FX-06 PNC: typed totals stay per receipt through Close/Escape; Cancel, errors and confirmed save behave truthfully; difference reasons also restore', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool(), f = await pncFixture(pool, inspect, db, { timezone: 'UTC' });
  const context = await actorContext(browser, { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] }, 'UTC');
  try {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), ids: string[] = [];
    // Two unrelated unreadable receipts, with immutable original-evidence references and no synthetic OCR claim.
    for (let i = 0; i < 2; i++) {
      const evidence = await f.evidence(), id = randomUUID(); ids.push(id);
      await withInspectionTenant(inspect, f.tenant, async client => {
        await client.query(`INSERT INTO bm.pnc_candidates(tenant_id,id,location_id,source_version,evidence_id,evidence_version,checksum_sha256,submitted_by,override_note)
          VALUES($1,$2,$3,1,$4,1,$5,$6,'Synthetic unreadable fixture')`, [f.tenant,id,f.location,evidence,'a'.repeat(64),f.actor]);
        await client.query(`INSERT INTO bm.pnc_receipts(tenant_id,id,location_id,candidate_id,evidence_id,evidence_version,submitted_by,submitted_manager,state,problem,chosen_date,sent_at)
          VALUES($1,$2,$3,$2,$4,1,$5,true,'sent','unreadable',$6,clock_timestamp())`, [f.tenant,id,f.location,evidence,f.actor,yesterday]);
      });
    }
    const [a = '', b = ''] = ids, page = await context.newPage();
    await page.goto(`/operations?location=${f.location}&module=pnc`);
    const waiting = page.getByRole('region', { name: 'Receipts waiting for a total' });
    const dialog = page.getByRole('dialog', { name: 'Type the receipt total' });
    await waiting.getByRole('button', { name: 'Type the total' }).first().click();
    await expect(dialog.locator('form')).toHaveAttribute('data-kept-form',/pnc\.receipt:[0-9a-f-]{36}/u);
    const firstId = await dialog.locator('form').getAttribute('data-kept-form'); expect([a,b].some(id => firstId?.includes(id))).toBe(true);
    await dialog.getByLabel('Day Totals total').fill('123.45');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await waiting.getByRole('button', { name: 'Type the total' }).nth(1).click(); await expect(dialog.getByLabel('Day Totals total')).toHaveValue('');
    await page.keyboard.press('Escape');
    await waiting.getByRole('button', { name: 'Type the total' }).first().click(); await expect(dialog.getByLabel('Day Totals total')).toHaveValue('123.45');
    await page.keyboard.press('Escape'); await waiting.getByRole('button', { name: 'Type the total' }).first().click();
    await expect(dialog.getByLabel('Day Totals total')).toHaveValue('123.45');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await waiting.getByRole('button', { name: 'Type the total' }).first().click(); await expect(dialog.getByLabel('Day Totals total')).toHaveValue('');
    await expect(dialog.locator('form')).toHaveAttribute('data-kept-form',/pnc\.receipt:[0-9a-f-]{36}/u);
    const currentKind = await dialog.locator('form').getAttribute('data-kept-form'), id = ids.find(value => currentKind?.includes(value));
    if (!id) throw new Error('Missing PNC scope');
    await dialog.getByLabel('Day (the date printed as Period Ended)').fill(yesterday);
    await dialog.getByLabel('Day Totals total').fill('123.45');
    const pattern = `**/pnc-receipts/${id}/total`;
    await keepInterception(page); await page.route(pattern, route => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'CONFLICT', message: 'Synthetic PNC conflict' }) }));
    await dialog.getByRole('button', { name: 'Save total', exact: true }).click(); await expect(dialog.getByRole('alert')).toContainText('Synthetic PNC conflict');
    await expect(dialog.getByLabel('Day Totals total')).toHaveValue('123.45'); await page.unroute(pattern);
    await pendingRefusal(page,pattern,()=>dialog.getByRole('button',{name:'Save total',exact:true}).click(),dialog.getByLabel('Day Totals total'),async()=>{await page.keyboard.press('Escape');await waiting.getByRole('button',{name:'Type the total'}).first().click();});
    expect((await db.readPncReceipt(pool,{sessionId:f.sessionId,locationId:f.location,receiptId:id})).total_cents).toBeNull();
    const saved = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/pnc-receipts/${id}/total`));
    await dialog.getByRole('button', { name: 'Save total', exact: true }).click(); expect((await saved).status()).toBe(200);
    await expect(dialog).toHaveCount(0);
    const receipt = await db.readPncReceipt(pool, { sessionId: f.sessionId, locationId: f.location, receiptId: id });
    expect(receipt).toMatchObject({ state: 'saved', receipt_date: yesterday, total_cents: 12345 });
    // Newly found inventory gap: the reason is a separate form, kept per PNC day, never silently saved as typed.
    const dateName = new Date(`${yesterday}T12:00:00Z`).toLocaleDateString('en-US',{timeZone:'UTC',weekday:'long',month:'long',day:'numeric',year:'numeric'});
    // On the first of a month, yesterday is on last month's page.
    if (yesterday.slice(0, 7) !== new Date().toISOString().slice(0, 7)) await page.getByRole('button', { name: 'Previous month' }).click();
    await page.getByRole('button', { name: `${dateName}: details`, exact: true }).click();
    const detail = page.getByRole('dialog', { name: 'Write a reason', exact: true }), reason = detail.getByLabel('Reason for the difference');
    // Owner, 19 Dec 2026: a day with a difference opens on Fix PNC; the reason is its last step.
    await page.getByRole('dialog').getByRole('button', { name: 'Write a reason', exact: true }).click();
    await reason.fill('Receipt includes a missing manual drop'); await page.keyboard.press('Escape');
    await page.getByRole('button', { name: `${dateName}: details`, exact: true }).click(); await expect(reason).toHaveValue('Receipt includes a missing manual drop');
    await discard(kept(page, 'pnc.reason')); await expect(reason).toHaveValue('');
    await reason.fill('Manual drop was omitted');
    await refuse(page,`**/pnc-days/${yesterday}/reason`,()=>detail.getByRole('button',{name:'Save reason',exact:true}).click(),'Synthetic reason conflict');
    await expect(reason).toHaveValue('Manual drop was omitted');expect((await db.readPncDay(pool,{sessionId:f.sessionId,locationId:f.location,date:yesterday})).reason).toBeNull();
    const reasonGate=hold(page,`**/pnc-days/${yesterday}/reason`);await reasonGate.install();
    const reasonSaved = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(`/pnc-days/${yesterday}/reason`));
    await detail.getByRole('button', { name: 'Save reason', exact: true }).click();await reasonGate.seen;await reason.fill('Newer difference explanation');reasonGate.release();expect((await reasonSaved).status()).toBe(200);
    // Keep interception installed until the automatic month readback finishes and closes the dialog.
    // Removing it at the PUT response can strand that refresh before it is sent.
    await expect(detail).toHaveCount(0);
    await reasonGate.remove();
    const day = await db.readPncDay(pool, { sessionId: f.sessionId, locationId: f.location, date: yesterday }); expect(day.reason?.text).toBe('Manual drop was omitted');
    await page.getByRole('button', { name: `${dateName}: details`, exact: true }).click(); await expect(reason).toHaveValue('Newer difference explanation');await discard(kept(page,'pnc.reason'));await expect(reason).toHaveValue('Manual drop was omitted');await reason.fill('Final verified explanation');const finalReason=page.waitForResponse(r=>r.request().method()==='PUT'&&r.url().endsWith(`/pnc-days/${yesterday}/reason`));await detail.getByRole('button',{name:'Save reason',exact:true}).click();expect((await finalReason).status()).toBe(200);await expect(detail).toHaveCount(0);await page.getByRole('button',{name:`${dateName}: details`,exact:true}).click();await page.getByRole('dialog').getByRole('button',{name:'Change the reason',exact:true}).click();await expect(reason).toHaveValue('Final verified explanation');await expect(kept(page,'pnc.reason').getByRole('button',{name:'Discard it',exact:true})).toHaveCount(0);expect((await db.readPncDay(pool,{sessionId:f.sessionId,locationId:f.location,date:yesterday})).reason?.text).toBe('Final verified explanation');
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('FX-06 PNC reason scope: two actual day editors keep independent unsent reasons',async({browser})=>{
  const pool=runtimePool(),inspect=inspectionPool(),f=await pncFixture(pool,inspect,db,{timezone:'UTC'}),context=await actorContext(browser,{userId:f.actor,sessionId:f.sessionId,sessionToken:f.sessionToken,employeeLocationIds:[]},'UTC');
  try{
    const dates=[1,2].map(offset=>new Date(Date.now()-offset*86_400_000).toISOString().slice(0,10));
    for(const date of dates){
      const evidence=await f.evidence(),id=randomUUID();await withInspectionTenant(inspect,f.tenant,async client=>{
        await client.query("INSERT INTO bm.pnc_candidates(tenant_id,id,location_id,source_version,evidence_id,evidence_version,checksum_sha256,submitted_by,override_note) VALUES($1,$2,$3,1,$4,1,$5,$6,'Synthetic reason-scope fixture')",[f.tenant,id,f.location,evidence,'a'.repeat(64),f.actor]);
        await client.query("INSERT INTO bm.pnc_receipts(tenant_id,id,location_id,candidate_id,evidence_id,evidence_version,submitted_by,submitted_manager,state,problem,chosen_date,sent_at) VALUES($1,$2,$3,$2,$4,1,$5,true,'sent','unreadable',$6,clock_timestamp())",[f.tenant,id,f.location,evidence,f.actor,date]);
      });await db.typePncReceipt(pool,{sessionId:f.sessionId,locationId:f.location,receiptId:id,expectedVersion:1,date,cents:10000});
    }
    const page=await context.newPage();await page.goto(`/operations?location=${f.location}&module=pnc`);const reason=page.getByLabel('Reason for the difference');
    // Early in a month the two days are on last month's page, or on two different ones.
    let shown=new Date().toISOString().slice(0,7);
    const open=async(date:string)=>{
      if(date.slice(0,7)!==shown){await page.getByRole('button',{name:date.slice(0,7)<shown?'Previous month':'Next month'}).click();shown=date.slice(0,7);}
      await page.getByRole('button',{name:`${new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US',{timeZone:'UTC',weekday:'long',month:'long',day:'numeric',year:'numeric'})}: details`,exact:true}).click();
    };
    const write=()=>page.getByRole('dialog').getByRole('button',{name:'Write a reason',exact:true}).click();
    await open(dates[0]??'');await write();await reason.fill('First day unsent reason');await page.getByRole('dialog').getByRole('button',{name:'Close',exact:true}).click();
    await open(dates[1]??'');await write();await expect(reason).toHaveValue('');await reason.fill('Second day unsent reason');await page.keyboard.press('Escape');await open(dates[0]??'');await expect(reason).toHaveValue('First day unsent reason');await discard(kept(page,'pnc.reason'));await expect(reason).toHaveValue('');await page.keyboard.press('Escape');
    await open(dates[1]??'');await expect(reason).toHaveValue('Second day unsent reason');await discard(kept(page,'pnc.reason'));await expect(reason).toHaveValue('');for(const date of dates)expect((await db.readPncDay(pool,{sessionId:f.sessionId,locationId:f.location,date})).reason).toBeNull();
  }finally{await context.close();await pool.end();await inspect.end();}
});
