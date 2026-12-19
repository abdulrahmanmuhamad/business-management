import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { configureEbt, configureLottery, getCalendarPattern, saveCashStart, setCalendarPattern } from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, runtimePool } from './bm013-http-helpers';

// FX-06 sweep (reviewer task, 8 Dec 2026): every form that registers itself as kept (`data-kept-form`, set by the shared
// hook) on each owner page is filled field by field, the person moves to another location and back inside the app, and
// every named, non-sensitive value must come back exactly; then "Discard it" must put back what the page showed first and
// send nothing. Password fields, unnamed fields (bank account numbers) and files must never come back.
const skipTypes = new Set(['hidden', 'file', 'password', 'submit', 'button', 'reset', 'image', 'radio']);

async function expandAll(page: Page) {
  for (let i = 0; i < 20; i++) {
    const closed = page.locator('main details:not([open]) > summary');
    if (await closed.count() === 0) return;
    await closed.first().click({ timeout: 2000 }).catch(() => undefined);
  }
}
/** Named, keepable values of every visible kept form, by form kind. */
async function snapshot(page: Page): Promise<Record<string, Record<string, string | boolean>>> {
  return page.evaluate(() => {
    const out: Record<string, Record<string, string | boolean>> = {};
    for (const form of Array.from(document.querySelectorAll<HTMLFormElement>('form[data-kept-form]'))) {
      if (form.offsetParent === null) continue;
      const values: Record<string, string | boolean> = {};
      for (const element of Array.from(form.elements)) {
        if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) || element.name === '') continue;
        // Generated names (React useId, e.g. a radio group) change with every mount: such choices fall back to their default.
        if (/^(_r_|:r)/u.test(element.name)) continue;
        if (element instanceof HTMLInputElement && ['hidden', 'file', 'password', 'submit', 'button', 'reset', 'image'].includes(element.type)) continue;
        if (element instanceof HTMLInputElement && element.type === 'radio') { if (element.checked) values[element.name] = element.value; continue; }
        const key = element instanceof HTMLInputElement && element.type === 'checkbox' && element.value !== 'on' ? `${element.name}=${element.value}` : element.name;
        values[key] = element instanceof HTMLInputElement && element.type === 'checkbox' ? element.checked : element.value;
      }
      out[form.dataset.keptForm ?? '?'] = values;
    }
    return out;
  });
}
/** Type a distinct value into every editable named field of every visible kept form. Returns the fields touched. */
async function fillAll(page: Page): Promise<number> {
  const fields = await page.evaluate((skip) => {
    let n = 0; const list: { id: string; kind: string; type: string; options: string[] }[] = [];
    for (const form of Array.from(document.querySelectorAll<HTMLFormElement>('form[data-kept-form]'))) {
      if (form.offsetParent === null) continue;
      for (const element of Array.from(form.elements)) {
        if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) || element.name === '') continue;
        if (element.disabled || (element as HTMLInputElement).readOnly || (element as HTMLElement).offsetParent === null) continue;
        const type = element instanceof HTMLSelectElement ? 'select' : element instanceof HTMLTextAreaElement ? 'textarea' : element.type;
        if (skip.includes(type)) continue;
        const id = `fx06-${n++}`; element.setAttribute('data-fx06', id);
        list.push({ id, kind: form.dataset.keptForm ?? '', type, options: element instanceof HTMLSelectElement ? Array.from(element.options).filter((o) => !o.disabled).map((o) => o.value) : [] });
      }
    }
    return list;
  }, [...skipTypes]);
  let touched = 0;
  for (const field of fields) {
    const target = page.locator(`[data-fx06="${field.id}"]`);
    if (await target.count() === 0 || !await target.isVisible() || !await target.isEnabled()) continue;
    try {
      if (field.type === 'select') {
        const current = await target.inputValue();
        const other = field.options.find((value) => value !== current && value !== '');
        if (other === undefined) continue;
        await target.selectOption(other, { timeout: 2000 });
      } else if (field.type === 'checkbox') await target.click({ timeout: 2000 });
      else {
        const value = field.type === 'date' ? '2026-12-30' : field.type === 'datetime-local' ? '2026-12-30T10:30' : field.type === 'time' ? '10:30'
          : field.type === 'email' ? 'fx06@example.test' : field.type === 'number' ? '7' : field.type === 'month' ? '2026-11'
          : (await target.getAttribute('inputmode')) === 'decimal' || (await target.getAttribute('inputmode')) === 'numeric' ? '7' : `FX06 ${field.id}`;
        await target.fill(value, { timeout: 2000 });
      }
      touched++;
    } catch { /* a field that vanished after an earlier choice */ }
  }
  return touched;
}
function mutations(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && path.startsWith('/api/v1/') && !path.startsWith('/api/v1/me/form-drafts') && !path.startsWith('/api/v1/me/submission-intents')) seen.push(`${request.method()} ${path}`);
  });
  return seen;
}

/** Page, path, buttons that show its kept forms (clicked again after coming back), and whether a sheet must be closed
 * (Escape keeps its typing) before moving. */
const pages: readonly (readonly [string, string, readonly string[], boolean?])[] = [
  ['Hours (owner) · work requests', '/workforce?location=A', ['Work requests']],
  ['Operational setup', '/administration?location=A&view=modules', []],
  ['People', '/administration?location=A&view=people', []],
  ['Locations', '/administration?location=A&view=locations', []],
  ['Legal entities', '/administration?location=A&view=entities', []],
  ['Location settings', '/settings?location=A', []],
  ['Transfers', '/transfers?location=A', ['+ New transfer'], true],
  ['Operations · safe drop', '/operations?location=A&module=cash', ['Safe drop'], true],
  ['Operations · payout', '/operations?location=A&module=cash', ['Payout'], true],
  ['Operations · names and alerts', '/operations?location=A&module=cash', ['Names and alerts'], true],
  ['Operations · lottery', '/operations?location=A&module=lottery', []],
  ['Operations · fuel', '/operations?location=A&module=fuel', []]
];

for (const [name, path, opens, sheet] of pages) {
  test(`sweep: every kept form on ${name} restores every named value after a location move; Discard restores the first values and sends nothing`, async ({ browser }) => {
    test.setTimeout(120_000);
    const pool = runtimePool(), target = await createHttpTenant(pool, `FX-06 sweep ${name}`);
    const [a = '', b = ''] = target.locations;
    // Enough of a store that its forms show: a person, a shift pattern, EBT and Lottery on, cash started at A and B.
    const sessionId = target.owner.sessionId;
    await createTenantActor(pool, target, 'employee', [a, b], 'Sweep person');
    await configureLottery(pool, { sessionId, locationId: a, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
    await configureEbt(pool, { sessionId, locationId: a, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() }).catch(() => undefined);
    const today = (await getCalendarPattern(pool, { sessionId, locationId: a, fromDate: '2030-01-01', throughDate: '2030-01-01' })).today;
    if (!name.startsWith('Schedule')) await setCalendarPattern(pool, { sessionId, locationId: a, effectiveFrom: today, expectedVersion: 0,
      shifts: [{ label: 'Day', start: '06:00', end: '18:00', staff_needed: 1, duties: ['pos_report'] }, { label: 'Night', start: '18:00', end: '06:00', staff_needed: 1, duties: ['pnc_report'] }] });
    for (const place of [a, b]) await saveCashStart(pool, { sessionId, locationId: place, startDate: today, ones: 25_000, weekend: 0, expectedVersion: 0, reason: null });
    const context = await actorContext(browser, target.owner, 'UTC');
    try {
      const page = await context.newPage(); await page.setViewportSize({ width: 1280, height: 1000 });
      const sent = mutations(page);
      const open = async () => { for (const label of opens) await page.getByRole('button', { name: label, exact: true }).first().click(); await page.waitForLoadState('networkidle');
        // A sheet loads what it shows before its form appears.
        if (sheet === true) await expect(page.locator('form[data-kept-form]:visible').first()).toBeVisible(); };
      await page.goto(path.replace('A', a)); await page.waitForLoadState('networkidle');
      await open();
      await expandAll(page);
      const first = await snapshot(page);
      const touched = await fillAll(page);
      const typed = await snapshot(page);
      expect(touched, `no kept form with editable fields on ${name}`).toBeGreaterThan(0);
      test.info().annotations.push({ type: 'kept forms', description: `${Object.keys(typed).join(', ') || 'none'} · ${touched} fields typed` });
      console.log(`SWEEP ${name} typed: ${Object.keys(typed).join(', ') || 'none'} (${touched} fields)`);
      expect(sent).toEqual([]);
      if (sheet === true) await page.keyboard.press('Escape');
      // Another location and back (in-app moves).
      const switcher = page.getByRole('form', { name: 'Location selection' });
      await switcher.getByRole('combobox').selectOption(b); await switcher.getByRole('button').click();
      const ask = page.getByRole('dialog', { name: 'You have an unsent entry' });
      // Kept typing on screen makes the move ask (Keep); typing kept in a closed sheet is not on screen, so it does not.
      await Promise.race([ask.waitFor(), page.waitForURL(new RegExp(`location=${b}`, 'u'))]);
      if (await ask.isVisible()) await ask.getByRole('button', { name: 'Keep it and leave' }).click();
      await page.waitForURL(new RegExp(`location=${b}`, 'u'));
      await switcher.getByRole('combobox').selectOption(a); await switcher.getByRole('button').click();
      if (await ask.isVisible().catch(() => false)) await ask.getByRole('button', { name: 'Keep it and leave' }).click();
      await page.waitForURL(new RegExp(`location=${a}`, 'u')); await page.waitForLoadState('networkidle');
      await open();
      await expandAll(page);
      // Every kept form shown again has exactly the typed values (forms not shown at this moment are listed, not compared).
      const differs = (want: Record<string, Record<string, string | boolean>>, now: Record<string, Record<string, string | boolean>>) =>
        Object.keys(want).filter((kind) => now[kind] !== undefined && Object.keys(want[kind] ?? {}).some((field) => want[kind]?.[field] !== now[kind]?.[field]))
          .map((kind) => `${kind}: ${Object.keys(want[kind] ?? {}).filter((field) => want[kind]?.[field] !== now[kind]?.[field]).map((field) => `${field} want ${JSON.stringify(want[kind]?.[field])} got ${JSON.stringify(now[kind]?.[field])}`).join('; ')}`);
      // Every typed form must be back on the page (no silent skipping), with exactly its typed values.
      await expect.poll(async () => { const now = await snapshot(page); return Object.keys(typed).filter((kind) => !(kind in now)); }, { timeout: 15_000 }).toEqual([]);
      await expect.poll(async () => differs(typed, await snapshot(page))).toEqual([]);
      const back = await snapshot(page);
      test.info().annotations.push({ type: 'restored', description: Object.keys(typed).filter((kind) => back[kind] !== undefined).join(', ') || 'none' });
      console.log(`SWEEP ${name} compared after return: ${Object.keys(typed).filter((kind) => back[kind] !== undefined).join(', ') || 'none'}`);
      // Unnamed (bank account numbers) and password fields never come back.
      expect(await page.evaluate(() => Array.from(document.querySelectorAll<HTMLInputElement>('form[data-kept-form] input[type=password], form[data-kept-form] input:not([name])'))
        .filter((input) => input.type !== 'checkbox' && input.type !== 'radio' && input.type !== 'file').map((input) => input.value).filter((value) => value.startsWith('FX06')))).toEqual([]);
      // Discard every kept form that offers it (a form shown again from memory): the first values are back and nothing was
      // sent. A form that stayed on screen the whole time (never left) has nothing restored and offers no Discard.
      const discardable = await page.locator('form[data-kept-form]').evaluateAll((forms) => forms
        .filter((form) => Array.from(form.querySelectorAll('button')).some((button) => button.textContent === 'Discard it')).map((form) => form.getAttribute('data-kept-form') ?? ''));
      test.info().annotations.push({ type: 'discarded', description: discardable.join(', ') || 'none' });
      console.log(`SWEEP ${name} discarded: ${discardable.join(', ') || 'none'}`);
      for (let i = 0; i < 20; i++) {
        const button = page.locator('form[data-kept-form]').getByRole('button', { name: 'Discard it' });
        if (await button.count() === 0) break;
        await button.first().click({ timeout: 2000 }).catch(() => undefined);
      }
      const firstOfTyped = Object.fromEntries(Object.keys(typed).filter((kind) => first[kind] !== undefined && discardable.includes(kind)).map((kind) => [kind, first[kind] ?? {}]));
      await expect.poll(async () => differs(firstOfTyped, await snapshot(page))).toEqual([]);
      // No select is left with a duplicated choice (a stand-in option used to reach a vanished choice is removed).
      await expect.poll(() => page.evaluate(() => Array.from(document.querySelectorAll<HTMLSelectElement>('form[data-kept-form] select'))
        .filter((select) => new Set(Array.from(select.options).map((option) => option.value)).size !== select.options.length).map((select) => select.name))).toEqual([]);
      expect(sent).toEqual([]);
    } finally { await context.close(); await pool.end(); }
  });
}
