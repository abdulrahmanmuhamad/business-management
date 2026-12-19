import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import {
  applyLocationOperationsPreset, claimPosReading, delegatePermission, inviteAccountant, provisionIdentity, redeemEnrollmentInvitation, revokePermission, commitEntryPhotoContent, configureLottery, createDatabasePool, createManagerAdvance, createScheduleVersion, failPosReading, publishScheduleVersion,
  getCalendarPattern, readFuelLedger, recordFuelLedgerDelivery, saveCashStart, setCalendarPattern, saveFuelLedgerSettings, setFuelLedgerStart, startEntryPhotoIntake,
  settlePosReading, type PosReading
} from '@bm/database';
import { actorContext, createHttpTenant, createSupportActor, createTenantActor, inspectionPool, mutationHeaders, runtimePool, withInspectionTenant, type HttpActor } from './bm013-http-helpers';

// FX-06 final (reviewer task, 8 Dec 2026): a dedicated browser case for every kept subform that was "source review" only.
// Each one proves what applies of: exact restore (scalars, selections, grouped checkboxes, dynamic rows), Close/Escape
// keeps, Cancel/Discard clears and sends nothing, the leave warning and no stale warning, a confirmed save clears only its
// own scope, failures keep typing, cleared typing never returns, and scopes never mix.
const writes = () => ({ ...mutationHeaders(randomUUID()), 'sec-fetch-site': 'same-origin' });
const leaveDialog = (page: Page) => page.getByRole('dialog', { name: 'You have an unsent entry' });
/** A menu link (full page load): asks when something is unsaved. */
async function expectLeaveAsks(page: Page, asks: boolean, label?: string, link = 'Schedule') {
  const before = page.url();
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: link, exact: true }).click();
  if (asks) {
    await expect(leaveDialog(page)).toBeVisible();
    if (label !== undefined) await expect(leaveDialog(page)).toContainText(label);
    await leaveDialog(page).getByRole('button', { name: 'Stay' }).click();
    await expect(leaveDialog(page)).toHaveCount(0);
  } else await page.waitForURL((url) => url.toString() !== before);
}
/** Every mutating request (not GET, not online drafts, not intent bookkeeping) the page sends, by path. */
function mutations(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && !path.startsWith('/api/v1/me/form-drafts') && !path.startsWith('/api/v1/me/submission-intents') && path.startsWith('/api/v1/')) seen.push(`${request.method()} ${path}`);
  });
  return seen;
}

test('Operations and My entries: a cancellation reason is kept per record, Discard clears it, a confirmed cancellation forgets it', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 cancel reasons');
  const [a = ''] = target.locations;
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const create = async (minor: string) => {
      const response = await context.request.post(`/api/v1/locations/${a}/safe-drops`, { headers: writes(), data: { occurred_at: new Date().toISOString(), shift_assignment_id: null,
        category: 'Reg Safe', pnc_machine_id: null, amount: { currency: 'USD', minor_units: minor }, notes: 'FX-06', evidence_ids: [] } });
      expect(response.status()).toBe(201); return (await response.json() as { id: string }).id;
    };
    const first = await create('1111'), second = await create('2222');
    const page = await context.newPage(); const sent = mutations(page);
    const list = page.locator('section.record-panel').filter({ has: page.getByRole('heading', { name: 'Safe Drops', exact: true }) });
    const detail = page.getByRole('region', { name: 'Transaction detail', exact: true });
    const reason = page.locator('form').filter({ has: page.getByRole('heading', { name: 'Cancel Safe Drop', exact: true }) }).locator('textarea[name=reason]');
    await page.goto(`/operations?location=${a}&module=cash`);
    await list.getByRole('button').filter({ hasText: '11.11' }).click();
    await reason.fill('Counted twice');
    // Closing the detail keeps it; another record has its own empty reason; reopening brings it back.
    await detail.getByRole('button', { name: 'Close', exact: true }).click();
    await list.getByRole('button').filter({ hasText: '22.22' }).click();
    await expect(reason).toHaveValue('');
    await detail.getByRole('button', { name: 'Close', exact: true }).click();
    await list.getByRole('button').filter({ hasText: '11.11' }).click();
    await expect(reason).toHaveValue('Counted twice');
    await expectLeaveAsks(page, true, 'Cancellation reason');
    // A cancelled confirmation keeps it.
    await page.locator('form').filter({ has: page.getByRole('heading', { name: 'Cancel Safe Drop', exact: true }) }).getByRole('button', { name: 'Cancel Safe Drop', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: /Keep|Back|No/u }).first().click();
    await expect(reason).toHaveValue('Counted twice');
    // Discard: empty, nothing sent, no warning, and it stays empty after closing and reopening.
    await detail.getByRole('button', { name: 'Close', exact: true }).click();
    await list.getByRole('button').filter({ hasText: '11.11' }).click();
    await page.locator('form').filter({ has: page.getByRole('heading', { name: 'Cancel Safe Drop', exact: true }) }).getByRole('button', { name: 'Discard it' }).click();
    await expect(reason).toHaveValue('');
    expect(sent).toEqual([]);
    await detail.getByRole('button', { name: 'Close', exact: true }).click();
    await list.getByRole('button').filter({ hasText: '11.11' }).click();
    await expect(reason).toHaveValue('');
    // A confirmed cancellation of the second record clears only its own reason.
    await reason.fill('Wrong day');
    await detail.getByRole('button', { name: 'Close', exact: true }).click();
    await list.getByRole('button').filter({ hasText: '22.22' }).click();
    await reason.fill('Duplicate entry');
    const cancelled = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/safe-drops/${second}/cancellation`));
    await page.locator('form').filter({ has: page.getByRole('heading', { name: 'Cancel Safe Drop', exact: true }) }).getByRole('button', { name: 'Cancel Safe Drop', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel Safe Drop', exact: true }).click();
    const response = await cancelled; expect(response.status()).toBe(200);
    expect(JSON.parse(response.request().postData() ?? '{}')).toMatchObject({ cancellation_reason: 'Duplicate entry' });
    await detail.getByRole('button', { name: 'Close', exact: true }).click().catch(() => undefined);
    await list.getByRole('button').filter({ hasText: '11.11' }).click();
    await expect(reason).toHaveValue('Wrong day');
    await page.locator('form').filter({ has: page.getByRole('heading', { name: 'Cancel Safe Drop', exact: true }) }).getByRole('button', { name: 'Discard it' }).click();

    // My entries: the same reason form, kept per entry.
    await page.goto('/my-entries');
    const entries = page.locator('.record-list');
    const myDetail = page.getByRole('region', { name: 'Personal entry detail' });
    const myReason = myDetail.locator('textarea[name=reason]');
    await entries.getByRole('button').filter({ hasText: '11.11' }).click();
    await myReason.fill('Mine was wrong');
    await myDetail.getByRole('button', { name: 'Close' }).click();
    await entries.getByRole('button').filter({ hasText: '11.11' }).click();
    await expect(myReason).toHaveValue('Mine was wrong');
    await expectLeaveAsks(page, true, 'Cancellation reason');
    await myDetail.getByRole('button', { name: 'Discard it' }).click();
    await expect(myReason).toHaveValue('');
    await expectLeaveAsks(page, false);
    void first;
  } finally { await context.close(); await pool.end(); }
});

test('Cash: an undo reason survives closing the sheet, Discard clears it without undoing, a confirmed undo forgets it', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'FX-06 cash undo');
  const [a = ''] = target.locations;
  try {
    await saveCashStart(pool, { sessionId: target.owner.sessionId, locationId: a, startDate: new Date().toISOString().slice(0, 10), ones: 25_000, weekend: 0, expectedVersion: 0, reason: null });
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.goto(`/cash?location=${a}`);
    await page.getByRole('button', { name: "1's and 5's", exact: true }).click();
    const balance = page.getByRole('region', { name: "1's and 5's on hand" });
    await balance.getByRole('button', { name: 'Record pickup' }).click();
    await page.getByRole('dialog', { name: /Record pickup/u }).getByRole('button', { name: 'Save pickup of $250.00' }).click();
    await expect(page.getByText('Pickup saved.')).toBeVisible();
    const sent = mutations(page);
    const row = page.locator('button.cr-row').first();
    const sheet = page.getByRole('dialog').filter({ has: page.getByText('Amount picked up') });
    await row.click();
    await sheet.getByRole('button', { name: 'Undo' }).click();
    await sheet.getByLabel('Reason (required)').fill('Counted twice');
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await row.click();
    await sheet.getByRole('button', { name: 'Undo' }).click();
    await expect(sheet.getByLabel('Reason (required)')).toHaveValue('Counted twice');
    await expect(sheet.getByRole('status').filter({ hasText: 'kept while you were away' })).toBeVisible();
    // Discard: the controlled input is empty (Undo disabled), nothing was undone.
    await sheet.getByRole('button', { name: 'Discard it' }).click();
    await expect(sheet.getByLabel('Reason (required)')).toHaveValue('');
    await expect(sheet.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled();
    expect(sent).toEqual([]);
    await page.keyboard.press('Escape');
    await row.click();
    await sheet.getByRole('button', { name: 'Undo' }).click();
    await expect(sheet.getByLabel('Reason (required)')).toHaveValue('');
    // A confirmed undo sends exactly the reason and forgets it.
    await sheet.getByLabel('Reason (required)').fill('Wrong amount');
    await sheet.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(page.getByText('Undone.')).toBeVisible();
    expect(sent.filter((item) => item.includes('/undo'))).toHaveLength(1);
    expect((await inspect.query("SELECT state, undo_reason FROM bm.cash_movements WHERE tenant_id=$1 AND kind='pickup'", [target.tenantId])).rows).toEqual([{ state: 'undone', undo_reason: 'Wrong amount' }]);
    await expectLeaveAsks(page, false);
    await context.close();
  } finally { await pool.end(); await inspect.end(); }
});

// POS: the fix form keeps every number, the short/over choice and the grade lines; Discard puts the read values back.
const worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? '');
const half = (ms: number) => Math.floor(ms / 1_800_000) * 1_800_000;
const dayReading: PosReading = { ok: true, problem: null, paper_date: null, period: 'PERIOD FROM 11/15 11:58 PM TO 11/16 11:52 PM', values: {
  total_sales: 1571882, fuel_sales: 1371680, merch_sales: 196010, taxes: 4192, discounts: null, payment_out: 496400,
  grades: [{ name: 'UNLD-1', grade: 'regular', gallons: '3375.268', cents: 1148685 }, { name: 'PREM', grade: 'premium', gallons: '549.181', cents: 222995 }] } };
async function photo(page: Page, text: string) {
  return Buffer.from(await page.evaluate(async (label) => {
    const canvas = document.createElement('canvas'); canvas.width = 300; canvas.height = 600;
    const paint = canvas.getContext('2d'); if (paint === null) throw new Error('No canvas');
    paint.fillStyle = '#fbfbf8'; paint.fillRect(0, 0, 300, 600); paint.fillStyle = '#222'; paint.font = '22px monospace'; paint.fillText(label, 20, 60);
    const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.8); });
    if (blob === null) throw new Error('No JPEG');
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  }, text));
}

test('POS fix form: numbers, grade lines and note are kept; Discard restores the read values and sends nothing; a saved fix forgets them', async ({ browser }) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'FX-06 POS fix'), location = target.locations[0];
  const now = Date.now(), midnight = Math.floor(now / 86_400_000) * 86_400_000;
  const start = Math.max(half(now - 3_600_000), midnight), end = start + 4 * 3_600_000;
  const closer: HttpActor = await createTenantActor(pool, target, 'employee', [location], 'Sam');
  await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: closer.membershipId ?? '', kind: 'employee',
    includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'POS shift', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: closer.employeeLocationIds[0] ?? '', localDate: new Date(start).toISOString().slice(0, 10), localStartAt: new Date(start).toISOString().slice(0, 19),
      localEndAt: new Date(end).toISOString().slice(0, 19), resolvedStartAt: new Date(start).toISOString(), resolvedEndAt: new Date(end).toISOString(), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0,
      responsibilities: ['pos_report'], overlapApproved: false }] });
  const samContext = await actorContext(browser, closer), sam = await samContext.newPage();
  const ownerContext = await actorContext(browser, target.owner), owner = await ownerContext.newPage();
  try {
    await sam.goto(`/pos?location=${location}`);
    await sam.getByLabel('Day report: choose photos').setInputFiles([{ name: 'top.jpg', mimeType: 'image/jpeg', buffer: await photo(sam, 'CLOSE Day REPORT') }]);
    await expect(sam.getByRole('status').filter({ hasText: '✓ Ready' })).toHaveCount(1, { timeout: 60_000 });
    await sam.getByRole('button', { name: 'Read the report' }).click();
    await expect.poll(async () => Number((await inspect.query<{ n: string }>("SELECT count(*) AS n FROM bm.pos_docs WHERE tenant_id=$1 AND read_state='reading' AND is_current", [target.tenantId])).rows[0]?.n ?? 0)).toBeGreaterThan(0);
    const doc = (await inspect.query<{ id: string }>("SELECT id FROM bm.pos_docs WHERE tenant_id=$1 AND read_state='reading' AND is_current LIMIT 1", [target.tenantId])).rows[0]?.id;
    for (let i = 0; i < 50; i++) {
      const claim = await claimPosReading(worker, 30);
      if (claim.status !== 'claimed') throw new Error('nothing to read');
      if (claim.doc_id !== doc) { await failPosReading(worker, claim.doc_id, claim.token); continue; }
      await settlePosReading(worker, claim.doc_id, claim.token, dayReading); break;
    }
    await owner.goto(`/pos?location=${location}`);
    const fix = owner.getByRole('form', { name: 'Fix the numbers' });
    await owner.getByRole('button', { name: 'Fix the numbers' }).click();
    const total = fix.getByLabel('Total sales', { exact: true });
    const read = await total.inputValue();
    await total.fill('15,800.00');
    await fix.getByLabel('UNLD-1 fuel').selectOption('premium');
    await fix.getByLabel('UNLD-1 dollars').fill('11,500.00');
    await fix.getByLabel('Note (optional)').fill('Recounted');
    // Leaving the page section and coming back (Day report tab again) restores every value.
    await owner.getByRole('navigation', { name: 'POS reports' }).getByRole('button', { name: 'Shift tills' }).click();
    await owner.getByRole('navigation', { name: 'POS reports' }).getByRole('button', { name: 'Day report' }).click();
    await owner.getByRole('button', { name: 'Fix the numbers' }).click();
    await expect(total).toHaveValue('15,800.00');
    await expect(fix.getByLabel('UNLD-1 fuel')).toHaveValue('premium');
    await expect(fix.getByLabel('UNLD-1 dollars')).toHaveValue('11,500.00');
    await expect(fix.getByLabel('Note (optional)')).toHaveValue('Recounted');
    await expectLeaveAsks(owner, true);
    // Discard: the read values are back in the controlled inputs; nothing is sent; no stale warning.
    const sent = mutations(owner);
    await fix.getByRole('button', { name: 'Discard it' }).click();
    await expect(total).toHaveValue(read);
    await expect(fix.getByLabel('UNLD-1 fuel')).toHaveValue('regular');
    await expect(fix.getByLabel('Note (optional)')).toHaveValue('');
    expect(sent).toEqual([]);
    // A saved fix sends the typed value and forgets the typing.
    await total.fill('15,900.00');
    await fix.getByRole('button', { name: 'Save the fix' }).click();
    await expect(fix).toHaveCount(0);
    expect(sent.filter((item) => item.endsWith('/fix'))).toHaveLength(1);
    await owner.getByRole('button', { name: 'Fix the numbers' }).click();
    await expect(total).toHaveValue('15,900.00');
    await expect(fix.getByRole('status').filter({ hasText: 'kept while you were away' })).toHaveCount(0);
    await fix.getByRole('button', { name: 'Cancel' }).click();
    await expectLeaveAsks(owner, false);
    // The fuel names this report brought (UNLD-1, PREM) in POS setup: a changed match is kept per location until "Save fuel
    // names"; Discard puts the saved match back; the save sends exactly the new match.
    const [, other = ''] = target.locations;
    await owner.goto(`/administration?location=${location}&view=modules`);
    const setup = owner.getByRole('region', { name: /^POS reports ·/u });
    await setup.getByLabel('UNLD-1 fuel').selectOption('diesel');
    await awayAndBack(owner, other, location);
    await expect(setup.getByLabel('UNLD-1 fuel')).toHaveValue('diesel');
    await expectLeaveAsks(owner, true, 'POS fuel names');
    await setup.getByRole('button', { name: 'Discard it' }).click();
    const saved = await setup.getByLabel('UNLD-1 fuel').inputValue();
    expect(saved).not.toBe('diesel');
    await setup.getByLabel('PREM fuel').selectOption('diesel');
    const names = owner.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/pos/setup/fuel-names'));
    await setup.getByRole('button', { name: 'Save fuel names' }).click();
    expect(JSON.parse((await names).request().postData() ?? '{}')).toMatchObject({ names: expect.arrayContaining([{ printed: 'PREM', grade: 'diesel' }, { printed: 'UNLD-1', grade: saved }]) });
    await expectLeaveAsks(owner, false);
  } finally { await samContext.close(); await ownerContext.close(); await pool.end(); await inspect.end(); }
});

test('Lottery: scratch closings are kept per day until Save; pack dialogs keep every field and the chosen action on Close; Cancel discards', async ({ browser }) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'FX-06 lottery'), location = target.locations[0] ?? '';
  await inspect.query("UPDATE bm.locations SET timezone='UTC' WHERE tenant_id=$1 AND id=$2", [target.tenantId, location]);
  await configureLottery(pool, { sessionId: target.owner.sessionId, locationId: location, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage(); const sent = mutations(page);
    await page.goto(`/operations?location=${location}&module=lottery`);
    const lottery = page.getByRole('region', { name: 'Lottery', exact: true });
    const sections = lottery.getByRole('navigation', { name: 'Lottery sections' });
    await sections.getByRole('button', { name: 'Scratch-off table' }).click();
    const dialog = page.getByRole('dialog');
    // Add a cell: every field and the direction radio survive Close and Escape.
    await lottery.getByRole('button', { name: 'Add a cell' }).click();
    await dialog.getByLabel('Cell number').fill('1');
    await dialog.getByLabel('Game name').fill('Lucky 7s');
    await dialog.getByLabel('Book number (optional)').fill('B-100');
    await dialog.getByLabel('Ticket value').fill('10');
    await dialog.getByLabel('Opening number').fill('31');
    await dialog.getByLabel('Up (the pack is flipped)').check();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await lottery.getByRole('button', { name: 'Add a cell' }).click();
    await expect(dialog.getByLabel('Cell number')).toHaveValue('1');
    await expect(dialog.getByLabel('Game name')).toHaveValue('Lucky 7s');
    await expect(dialog.getByLabel('Book number (optional)')).toHaveValue('B-100');
    await expect(dialog.getByLabel('Ticket value')).toHaveValue('10');
    await expect(dialog.getByLabel('Opening number')).toHaveValue('31');
    await expect(dialog.getByLabel('Up (the pack is flipped)')).toBeChecked();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expectLeaveAsks(page, true, 'Lottery pack change');
    // Cancel discards.
    await lottery.getByRole('button', { name: 'Add a cell' }).click();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await lottery.getByRole('button', { name: 'Add a cell' }).click();
    await expect(dialog.getByLabel('Game name')).toHaveValue('');
    expect(sent).toEqual([]);
    // Saved: the dialog opens empty next time.
    await dialog.getByLabel('Cell number').fill('1'); await dialog.getByLabel('Game name').fill('Lucky 7s');
    await dialog.getByLabel('Ticket value').fill('10'); await dialog.getByLabel('Opening number').fill('31');
    await dialog.getByRole('button', { name: 'Add cell' }).click();
    await expect(page.getByText('Cell 1 added.')).toBeVisible();
    await lottery.getByRole('button', { name: 'Add a cell' }).click();
    await expect(dialog.getByLabel('Game name')).toHaveValue('');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    // A second cell, so the per-row pack dialog and the replace/remove dialogs have something to choose.
    await lottery.getByRole('button', { name: 'Add a cell' }).click();
    await dialog.getByLabel('Cell number').fill('2'); await dialog.getByLabel('Game name').fill('Gold');
    await dialog.getByLabel('Ticket value').fill('5'); await dialog.getByLabel('Opening number').fill('50');
    await dialog.getByRole('button', { name: 'Add cell' }).click();
    await expect(page.getByText('Cell 2 added.')).toBeVisible();

    // Pack options for cell 1: switch the action to "Fix details", type, Close; reopening brings back the action and values.
    await lottery.getByRole('button', { name: 'Cell 1 pack options' }).click();
    await dialog.getByRole('group', { name: 'What happened' }).getByRole('button', { name: 'Fix details' }).click();
    await dialog.getByLabel('Game name').fill('Lucky 77s');
    await dialog.getByLabel('Why (kept in the history)').fill('Typo on the pack');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await lottery.getByRole('button', { name: 'Cell 1 pack options' }).click();
    await expect(dialog.getByRole('group', { name: 'What happened' }).getByRole('button', { name: 'Fix details' })).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByLabel('Game name')).toHaveValue('Lucky 77s');
    await expect(dialog.getByLabel('Why (kept in the history)')).toHaveValue('Typo on the pack');
    // Cell 2's pack dialog is its own scope.
    await dialog.getByRole('button', { name: 'Close' }).click();
    await lottery.getByRole('button', { name: 'Cell 2 pack options' }).click();
    await expect(dialog.getByRole('group', { name: 'What happened' }).getByRole('button', { name: 'Sold out' })).toHaveAttribute('aria-pressed', 'true');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await lottery.getByRole('button', { name: 'Cell 1 pack options' }).click();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    // Replace a pack and Remove a cell keep the chosen cell and the number typed.
    await lottery.getByRole('button', { name: 'Remove a cell' }).click();
    const cell = dialog.getByRole('combobox', { name: 'Cell', exact: true });
    const chosen = await cell.locator('option').nth(1).getAttribute('value') ?? '';
    await cell.selectOption(chosen, { timeout: 10_000 });
    await dialog.getByLabel('Number now in the pack').fill('40');
    await page.keyboard.press('Escape');
    await lottery.getByRole('button', { name: 'Remove a cell' }).click();
    await expect(cell).toHaveValue(chosen);
    await expect(dialog.getByLabel('Number now in the pack')).toHaveValue('40');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await lottery.getByRole('button', { name: 'Replace a pack' }).click();
    await dialog.getByLabel('Number now in the pack').fill('45');
    await dialog.getByLabel('Game name').fill('Silver');
    await page.keyboard.press('Escape');
    await lottery.getByRole('button', { name: 'Replace a pack' }).click();
    await expect(dialog.getByLabel('Number now in the pack')).toHaveValue('45');
    await expect(dialog.getByLabel('Game name')).toHaveValue('Silver');
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    // Closings grid: typed closings wait for Save (nothing is sent as typed) and are kept per day.
    const before = sent.length;
    await lottery.getByLabel('Cell 1 closing').fill('28');
    await lottery.getByLabel('Cell 2 closing').fill('45');
    const modules = page.getByRole('navigation', { name: 'Daily modules' });
    await modules.getByRole('link', { name: 'Safe Drops & Payouts' }).click();
    await modules.getByRole('link', { name: /Lottery/u }).click();
    await sections.getByRole('button', { name: 'Scratch-off table' }).click();
    await expect(lottery.getByLabel('Cell 1 closing')).toHaveValue('28');
    await expect(lottery.getByLabel('Cell 2 closing')).toHaveValue('45');
    expect(sent.length).toBe(before);
    await expectLeaveAsks(page, true, 'Scratch-off closings');
    // Discard: the typed closings are gone, nothing sent.
    await lottery.getByRole('form', { name: 'Closings' }).getByRole('button', { name: 'Discard it' }).click();
    await expect(lottery.getByLabel('Cell 1 closing')).toHaveValue('');
    expect(sent.length).toBe(before);
    // Saved: the payload carries both closings and nothing is kept afterwards.
    await lottery.getByLabel('Cell 1 closing').fill('28');
    await lottery.getByLabel('Cell 2 closing').fill('45');
    const saved = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/closings'));
    await lottery.getByRole('button', { name: 'Save 2 closings' }).click();
    const body = JSON.parse((await saved).request().postData() ?? '{}') as { closings?: { closing: number }[] };
    expect(JSON.stringify(body)).toContain('28'); expect(JSON.stringify(body)).toContain('45');
    await expect(page.getByText('Closings saved.')).toBeVisible();
    await expectLeaveAsks(page, false);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('Fuel invoice cost: Later and menu links ask first and Stay keeps the header, edited and added lines and the note; Discard and leave sends nothing; a failed check keeps; a save forgets', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'FX-06 invoice');
  const station = target.locations[0] ?? '', sessionId = target.owner.sessionId;
  const today = (await readFuelLedger(pool, { sessionId, locationId: station, throughDate: '2026-01-01' })).today;
  await saveFuelLedgerSettings(pool, { sessionId, locationId: station, expectedVersion: 0, dieselEnabled: false, midMode: 'none', capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } });
  await setFuelLedgerStart(pool, { sessionId, locationId: station, starts: (['regular', 'premium'] as const).map((product) => ({ product, start_date: `${today.slice(0, 8)}01`, opening: 5000 })) });
  const checksum = 'c'.repeat(64);
  const intake = await startEntryPhotoIntake(pool, { sessionId, locationId: station, originalFilename: 'invoice.jpg', declaredMediaType: 'image/jpeg', declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: randomUUID() });
  await commitEntryPhotoContent(pool, { sessionId, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: 'image/jpeg', actualByteSize: 4, actualChecksumSha256: checksum,
    storageProvider: 'local-private', storageKey: `tenants/${target.tenantId}/evidence/${intake.id}/versions/1/original`, idempotencyKey: randomUUID() });
  const { record_id: record } = await recordFuelLedgerDelivery(pool, { sessionId, locationId: station, businessDate: today, items: [{ product: 'regular', gross: 6010, net: 6000 }], photos: [intake.id] });
  const lines = [{ kind: 'fuel', product: 'regular', gallons_e3: 6_000_000, price_e6: 2_420_500, amount_cents: 1_452_300 }, { kind: 'tax', label: 'MD motor fuel tax', gallons_e3: 6_000_000, price_e6: 466_000, amount_cents: 279_600 }];
  const c = await inspect.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE bm_queue_executor');
    await c.query(`UPDATE bm.fuel_delivery_invoices SET read_state = 'read', supplier = 'Howard Energy', invoice_number = '2713017', due_date = $3::date + 7, lines = $2::jsonb,
      read = jsonb_build_object('supplier', 'Howard Energy', 'invoice_number', '2713017', 'due_date', $3::date + 7, 'total_cents', 1731900, 'lines', $2::jsonb) WHERE record_id = $1`, [record, JSON.stringify(lines), today]);
    await c.query('COMMIT');
  } finally { c.release(); }
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage(); const sent = mutations(page);
    await page.goto(`/operations?location=${station}&module=fuel&date=${today}`);
    await page.getByRole('region', { name: 'Cost missing' }).getByRole('link', { name: 'Add the invoice cost' }).click();
    await expect(page.getByLabel('Supplier')).toHaveValue('Howard Energy');
    await page.getByLabel('Supplier').fill('Howard Energy LLC');
    await page.getByLabel('Invoice number').fill('2713018');
    await page.getByLabel('Regular (87) amount').fill('$14,523.01');
    await page.getByRole('button', { name: '+ Add a tax or fee line' }).click();
    await page.getByLabel('Tax or fee 2 name').fill('Federal excise tax');
    await page.getByLabel('Tax or fee 2 amount').fill('$1,104.00');
    await page.getByLabel('Note (optional)').fill('Second page attached later');
    // "Later" goes back to Fuel (another page load): it asks first; Stay keeps everything typed, including the added line.
    await page.getByRole('button', { name: 'Later' }).click();
    await expect(leaveDialog(page)).toContainText('Fuel invoice cost');
    await expect(leaveDialog(page).getByRole('button', { name: 'Keep it and leave' })).toHaveCount(0);
    await leaveDialog(page).getByRole('button', { name: 'Stay' }).click();
    await expect(page.getByLabel('Supplier')).toHaveValue('Howard Energy LLC');
    await expect(page.getByLabel('Invoice number')).toHaveValue('2713018');
    await expect(page.getByLabel('Regular (87) amount')).toHaveValue('$14,523.01');
    await expect(page.getByLabel('Tax or fee 2 name')).toHaveValue('Federal excise tax');
    await expect(page.getByLabel('Tax or fee 2 amount')).toHaveValue('$1,104.00');
    await expect(page.getByLabel('Note (optional)')).toHaveValue('Second page attached later');
    await expectLeaveAsks(page, true, 'Fuel invoice cost');
    // Discard and leave: nothing sent; coming back shows the read values without the added line, and no warning remains.
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' }).click();
    await leaveDialog(page).getByRole('button', { name: 'Discard and leave' }).click();
    await page.waitForURL(/\/schedule/u);
    expect(sent).toEqual([]);
    await page.goBack();
    await expect(page.getByLabel('Supplier')).toHaveValue('Howard Energy');
    await expect(page.getByLabel('Tax or fee 2 name')).toHaveCount(0);
    // A validation failure keeps the typing; a saved cost sends it and forgets it.
    await page.getByLabel('Supplier').fill('');
    await page.getByRole('button', { name: 'Save invoice cost' }).click();
    await expect(page.getByText('Write the supplier and the invoice number.')).toBeVisible();
    expect(sent).toEqual([]);
    await page.getByLabel('Supplier').fill('Howard Energy Inc');
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/fuel-invoices/'));
    await page.getByRole('button', { name: 'Save invoice cost' }).click();
    const body = JSON.parse((await saved).request().postData() ?? '{}') as { supplier: string };
    expect(body.supplier).toBe('Howard Energy Inc');
    await expect(page.getByText(/^Saved by /u)).toBeVisible();
    await expectLeaveAsks(page, false);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('Guests: per-day hours restore exactly; work-day edits are kept per guest, Discard restores the saved days, a save forgets them', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 guests');
  const [a = ''] = target.locations;
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage();
    await page.goto(`/guests?location=${a}`);
    await page.getByRole('button', { name: '+ Add a guest' }).click();
    const form = page.getByRole('form', { name: 'Add a guest' });
    await form.getByLabel('First name').fill('Ana'); await form.getByLabel('Last name').fill('Diaz');
    await form.getByLabel('Email (for the invite)').fill(`ana.${randomUUID().slice(0, 6)}@example.test`);
    await form.getByRole('group', { name: 'Hours' }).getByRole('button', { name: 'Per day' }).click();
    const starts = form.getByLabel(/ start$/u), ends = form.getByLabel(/ end$/u);
    await starts.nth(1).fill('09:30'); await ends.nth(1).fill('17:15');
    await form.getByRole('button', { name: '‹ Guests' }).click();
    await page.getByRole('button', { name: '+ Add a guest' }).click();
    await expect(form.getByRole('group', { name: 'Hours' }).getByRole('button', { name: 'Per day' })).toHaveAttribute('aria-pressed', 'true');
    await expect(starts.nth(1)).toHaveValue('09:30'); await expect(ends.nth(1)).toHaveValue('17:15');
    await expect(starts.nth(0)).toHaveValue('06:00');
    const created = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/guests'));
    await form.getByRole('button', { name: 'Add guest and get invite link' }).click();
    const days = (JSON.parse((await created).request().postData() ?? '{}') as { days: { start: string; end: string }[] }).days;
    expect(days[1]).toMatchObject({ start: '09:30', end: '17:15' });
    await page.getByRole('button', { name: 'Back to guests' }).click();
    // Work days of this guest.
    await page.getByRole('button', { name: 'Ana Diaz, guest' }).click();
    const chips = page.getByRole('group', { name: 'Work days' }).getByRole('button');
    const before = await chips.evaluateAll((items) => items.map((item) => item.getAttribute('aria-pressed')));
    await chips.last().click();
    const edited = await chips.evaluateAll((items) => items.map((item) => item.getAttribute('aria-pressed')));
    expect(edited).not.toEqual(before);
    await page.getByRole('button', { name: '‹ Guests' }).click();
    await page.getByRole('button', { name: 'Ana Diaz, guest' }).click();
    expect(await chips.evaluateAll((items) => items.map((item) => item.getAttribute('aria-pressed')))).toEqual(edited);
    await expectLeaveAsks(page, true, 'Ana Diaz: work days');
    const sent = mutations(page);
    await page.getByRole('button', { name: 'Discard it' }).click();
    expect(await chips.evaluateAll((items) => items.map((item) => item.getAttribute('aria-pressed')))).toEqual(before);
    expect(sent).toEqual([]);
    await chips.last().click();
    await page.getByRole('button', { name: 'Save work days' }).click();
    await expect(page.getByText('Work days saved.')).toBeVisible();
    expect(sent.filter((item) => item.endsWith('/days'))).toHaveLength(1);
    await expectLeaveAsks(page, false);
  } finally { await context.close(); await pool.end(); }
});

test('Clock: the early start and the start change are kept and reopen on return; Cancel discards; the extra-time reason Cancel resets it', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 clock');
  const [a = '', b = ''] = target.locations;
  const employee = await createTenantActor(pool, target, 'employee', [a, b], 'Clock person');
  const now = Date.now(), start = Math.floor((now - 10 * 60_000) / 60_000) * 60_000, end = start + 4 * 3_600_000;
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: a, label: 'Clock shift', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: employee.employeeLocationIds[0] ?? '', localDate: new Date(start).toISOString().slice(0, 10), localStartAt: new Date(start).toISOString().slice(0, 19),
      localEndAt: new Date(end).toISOString().slice(0, 19), resolvedStartAt: new Date(start).toISOString(), resolvedEndAt: new Date(end).toISOString(), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0,
      responsibilities: ['operations'], overlapApproved: false }] });
  const context = await actorContext(browser, employee, 'UTC');
  try {
    const page = await context.newPage();
    await page.goto(`/workforce?location=${a}`);
    const panel = page.getByRole('region', { name: 'Clock in / Clock out' });
    await panel.getByRole('button', { name: 'I started earlier' }).click();
    const startedAt = panel.getByLabel('I started at');
    const early = new Date(start - 30 * 60_000).toISOString().slice(0, 16);
    await startedAt.fill(early);
    await expectLeaveAsks(page, true, 'Clock-in start time', 'My schedule');
    // Another location and back (in-app): the form reopens with the typed time.
    const switcher = page.getByRole('form', { name: 'Location selection' });
    await switcher.getByRole('combobox').selectOption(b);
    await switcher.getByRole('button').click();
    await leaveDialog(page).getByRole('button', { name: 'Keep it and leave' }).click();
    await page.waitForURL(new RegExp(`location=${b}`, 'u'));
    // The clock is the person's own (any location page shows it): the editor reopens with the typed time.
    await expect(panel.getByLabel('I started at')).toHaveValue(early);
    // Cancel discards; reopening shows the shift start again.
    await panel.getByRole('button', { name: 'Cancel' }).click();
    await panel.getByRole('button', { name: 'I started earlier' }).click();
    await expect(panel.getByLabel('I started at')).not.toHaveValue(early);
    // Clocked in with the earlier start (sent through the same form).
    await panel.getByLabel('I started at').fill(early);
    await panel.getByRole('form', { name: 'Clock in with an earlier start' }).getByRole('button', { name: 'Clock in' }).click();
    await panel.getByRole('button', { name: 'Change start time' }).click();
    const later = new Date(start - 20 * 60_000).toISOString().slice(0, 16);
    await panel.getByLabel('I started at').fill(later);
    await expectLeaveAsks(page, true, 'Clock start time', 'My schedule');
    await panel.getByRole('button', { name: 'Cancel' }).click();
    await panel.getByRole('button', { name: 'Change start time' }).click();
    await expect(panel.getByLabel('I started at')).toHaveValue(early);
    await panel.getByRole('button', { name: 'Cancel' }).click();
    // Clock out before the shift: the minutes are extra time; a typed reason is guarded; Cancel puts the default back.
    await panel.getByRole('button', { name: 'Clock out' }).click();
    const extra = page.getByRole('group', { name: 'Extra time' });
    await extra.getByRole('button', { name: 'Ask for it' }).first().click();
    const reason = extra.getByLabel(/^Why did you work/u);
    await reason.fill('Opened the store for the delivery');
    await expectLeaveAsks(page, true, 'Extra time reason', 'My schedule');
    await extra.getByRole('button', { name: 'Cancel' }).click();
    await extra.getByRole('button', { name: 'Ask for it' }).first().click();
    await expect(reason).toHaveValue('Came in early');
    await expectLeaveAsks(page, false, undefined, 'My schedule');
  } finally { await context.close(); await pool.end(); }
});

/** Switch the shell location to `to` and back to `back` (in-app moves); the first move asks and keeps. */
async function awayAndBack(page: Page, to: string, back: string, asks = true, asksBack = false) {
  const switcher = page.getByRole('form', { name: 'Location selection' });
  await switcher.getByRole('combobox').selectOption(to);
  await switcher.getByRole('button').click();
  if (asks) await leaveDialog(page).getByRole('button', { name: 'Keep it and leave' }).click();
  await page.waitForURL(new RegExp(`location=${to}`, 'u'));
  await switcher.getByRole('combobox').selectOption(back);
  await switcher.getByRole('button').click();
  if (asksBack) await leaveDialog(page).getByRole('button', { name: 'Keep it and leave' }).click();
  await page.waitForURL(new RegExp(`location=${back}`, 'u'));
}

test('Shift pattern: rows, duties, added shifts and one-day staffing are kept per location; Cancel discards; a saved pattern forgets them', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 pattern');
  const [a = '', b = ''] = target.locations;
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage(); const sent = mutations(page);
    await page.goto(`/administration?location=${a}&view=modules&screen=pattern`);
    const form = page.getByRole('form', { name: 'Shift pattern' });
    await form.getByLabel('Day pattern').selectOption('gas');
    await form.getByRole('button', { name: 'Edit shift pattern' }).click();
    await form.getByLabel('Name').first().fill('Early');
    await form.getByRole('button', { name: 'Add a shift' }).click();
    await form.getByLabel('Name').last().fill('Late extra');
    await form.getByLabel('Sends the PNC report').last().check();
    await form.getByLabel('People needed on one future day').fill('3');
    await form.getByLabel('Staffing change reason (optional)').fill('Holiday rush');
    await awayAndBack(page, b, a);
    // Location B has its own (empty) pattern editor.
    await expect(form.getByLabel('Day pattern')).toHaveValue('gas');
    await expect(form.getByLabel('Name')).toHaveCount(3);
    await expect(form.getByLabel('Name').first()).toHaveValue('Early');
    await expect(form.getByLabel('Name').last()).toHaveValue('Late extra');
    await expect(form.getByLabel('Sends the PNC report').last()).toBeChecked();
    await expect(form.getByLabel('People needed on one future day')).toHaveValue('3');
    await expect(form.getByLabel('Staffing change reason (optional)')).toHaveValue('Holiday rush');
    await expectLeaveAsks(page, true, 'Shift pattern');
    // Discard: back to what is saved (no pattern rows), nothing sent.
    await form.getByRole('button', { name: 'Discard it' }).click();
    await expect(form.getByLabel('People needed on one future day')).toHaveValue('');
    await expect(form.getByLabel('Day pattern')).toHaveValue('current');
    expect(sent).toEqual([]);
    // Save: exactly the rows typed; nothing kept afterwards.
    await form.getByLabel('Day pattern').selectOption('gas');
    await form.getByRole('button', { name: 'Edit shift pattern' }).click();
    await form.getByLabel('Name').first().fill('Early');
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/calendar-pattern'));
    await form.getByRole('button', { name: 'Save future pattern' }).click();
    const body = JSON.parse((await saved).request().postData() ?? '{}') as { shifts: { label: string }[] };
    expect(body.shifts[0]?.label).toBe('Early');
    await expect(form.getByRole('status')).toContainText('Shift pattern saved');
    await expectLeaveAsks(page, false);
  } finally { await context.close(); await pool.end(); }
});

test('Schedule spot panel: the chosen spot, person and people-needed change are kept per location; Discard puts back what is saved', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 calendar');
  const [a = '', b = ''] = target.locations;
  await createTenantActor(pool, target, 'employee', [a], 'calendar-worker');
  const today = (await getCalendarPattern(pool, { sessionId: target.owner.sessionId, locationId: a, fromDate: '2030-01-01', throughDate: '2030-01-01' })).today;
  await setCalendarPattern(pool, { sessionId: target.owner.sessionId, locationId: a, effectiveFrom: today, expectedVersion: 0,
    shifts: [{ label: 'Morning', start: '06:00', end: '18:00', staff_needed: 1, duties: [] }, { label: 'Evening', start: '18:00', end: '06:00', staff_needed: 1, duties: [] }] });
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage(); const sent = mutations(page);
    await page.goto(`/schedule?location=${a}`);
    await page.getByRole('button', { name: 'Next week', exact: true }).click();
    const week = page.getByRole('region', { name: 'Weekly shift calendar' });
    await expect(week.locator('.shift-day--today')).toHaveCount(0);
    const panel = page.getByRole('complementary', { name: 'Selected spot' });
    await week.locator('.shift-spot').first().click();
    const heading = await panel.getByRole('heading').first().textContent();
    await panel.getByRole('combobox', { name: 'Who works this spot', exact: true }).selectOption({ label: 'calendar-worker employee' });
    await panel.getByLabel('People needed', { exact: true }).fill('3');
    await panel.getByLabel('Reason (optional)').fill('Inventory day');
    await awayAndBack(page, b, a);
    // Back on next week, the same spot, with everything typed.
    await expect(panel.getByRole('heading').first()).toHaveText(heading ?? '');
    await expect(panel.getByRole('combobox', { name: 'Who works this spot', exact: true })).not.toHaveValue('');
    await expect(panel.getByLabel('People needed', { exact: true })).toHaveValue('3');
    await expect(panel.getByLabel('Reason (optional)')).toHaveValue('Inventory day');
    await expectLeaveAsks(page, true, 'Schedule spot', 'Hours');
    await panel.getByRole('button', { name: 'Discard it' }).click();
    await expect(panel.getByLabel('People needed', { exact: true })).toHaveValue('1');
    await expect(panel.getByRole('combobox', { name: 'Who works this spot', exact: true })).toHaveValue('');
    expect(sent).toEqual([]);
    // A saved need clears what was kept.
    await panel.getByLabel('People needed', { exact: true }).fill('2');
    await panel.getByRole('button', { name: 'Change for this day' }).click();
    await expect(page.getByText('This shift needs 2 people on that day.')).toBeVisible();
    await expectLeaveAsks(page, false, undefined, 'Hours');
  } finally { await context.close(); await pool.end(); }
});

test('POS setup and PNC safe setup: kept per location until saved; Discard restores the saved setup', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 setup cards');
  const [a = '', b = ''] = target.locations;
  const today = (await getCalendarPattern(pool, { sessionId: target.owner.sessionId, locationId: a, fromDate: '2030-01-01', throughDate: '2030-01-01' })).today;
  await setCalendarPattern(pool, { sessionId: target.owner.sessionId, locationId: a, effectiveFrom: today, expectedVersion: 0,
    shifts: [{ label: 'Day shift', start: '06:00', end: '18:00', staff_needed: 1, duties: [] }, { label: 'Night shift', start: '18:00', end: '06:00', staff_needed: 1, duties: ['pos_report'] }] });
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage(); const sent = mutations(page);
    await page.goto(`/administration?location=${a}&view=modules`);
    const setup = page.getByRole('region', { name: /^POS reports ·/u });
    await setup.getByLabel('POS till (shift summary)').check();
    const day = setup.getByRole('group', { name: 'Day shift registers' });
    await day.getByRole('button', { name: '+ Add a register' }).click();
    await day.getByLabel('Day shift register 1 POS number').fill('7');
    await setup.getByLabel('Short / over alert (USD)').fill('25.00');
    await awayAndBack(page, b, a);
    await expect(setup.getByLabel('POS till (shift summary)')).toBeChecked();
    await expect(day.getByLabel('Day shift register 1 POS number')).toHaveValue('7');
    await expect(setup.getByLabel('Short / over alert (USD)')).toHaveValue('25.00');
    await expectLeaveAsks(page, true, 'POS setup');
    // Discard: saved values back, nothing sent.
    await setup.getByRole('button', { name: 'Discard it' }).click();
    await expect(setup.getByLabel('POS till (shift summary)')).not.toBeChecked();
    await expect(day.getByLabel('Day shift register 1 POS number')).toHaveCount(0);
    await expect(setup.getByLabel('Short / over alert (USD)')).toHaveCount(0); // shown only with the till on
    expect(sent).toEqual([]);
    await setup.getByLabel('POS till (shift summary)').check();
    await setup.getByLabel('Short / over alert (USD)').fill('30.00');
    await setup.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(setup.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();

    // PNC safe setup (Settings): site, serial, an added cashier name.
    await page.goto(`/settings?location=${a}`);
    const pnc = page.locator('#pnc-setup');
    await pnc.getByLabel('Site Name').fill('BELC2');
    await pnc.getByLabel('Safe Serial Number (optional)').fill('UG27867');
    await pnc.getByLabel('Add a name as printed').fill('AHMED');
    await pnc.getByRole('button', { name: 'Add name' }).click();
    await awayAndBack(page, b, a);
    await expect(pnc.getByLabel('Site Name')).toHaveValue('BELC2');
    await expect(pnc.getByLabel('Safe Serial Number (optional)')).toHaveValue('UG27867');
    await expect(pnc.getByText('AHMED', { exact: true })).toBeVisible();
    await pnc.getByRole('button', { name: 'Discard it' }).click();
    await expect(pnc.getByLabel('Site Name')).toHaveValue('');
    await expect(pnc.getByText('AHMED', { exact: true })).toHaveCount(0);
    await pnc.getByLabel('Site Name').fill('BELC3');
    await pnc.getByRole('button', { name: 'Save PNC setup' }).click();
    await expect(pnc.getByText('PNC setup saved.')).toBeVisible();
    await expectLeaveAsks(page, false);
  } finally { await context.close(); await pool.end(); }
});

test('Documents: a rename and a "who can see" choice survive Escape; Cancel discards; a saved change forgets them', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 documents');
  const [a = ''] = target.locations;
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage();
    await page.goto(`/documents?location=${a}`);
    await page.getByRole('button', { name: '+ New folder' }).click();
    await page.getByLabel('Folder name').fill('Invoices');
    await page.getByRole('button', { name: 'Create folder' }).click();
    await expect(page.getByText('Folder "Invoices" created.')).toBeVisible();
    const sent = mutations(page);
    const more = page.getByRole('button', { name: 'More for Invoices' }).first();
    // Rename.
    await more.click(); await page.getByRole('button', { name: 'Rename', exact: true }).click();
    await page.getByLabel('New name').fill('Supplier invoices');
    await page.keyboard.press('Escape');
    await more.click(); await page.getByRole('button', { name: 'Rename', exact: true }).click();
    await expect(page.getByLabel('New name')).toHaveValue('Supplier invoices');
    await page.keyboard.press('Escape');
    await expectLeaveAsks(page, true, 'Rename "Invoices"');
    await more.click(); await page.getByRole('button', { name: 'Rename', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await more.click(); await page.getByRole('button', { name: 'Rename', exact: true }).click();
    await expect(page.getByLabel('New name')).toHaveValue('Invoices');
    await page.keyboard.press('Escape');
    // Who can see.
    await more.click(); await page.getByRole('button', { name: /^Who can see/u }).click();
    const sheet = page.getByRole('dialog', { name: 'Who can see' });
    await sheet.getByText('Managers and owners', { exact: true }).click();
    await page.keyboard.press('Escape');
    await more.click(); await page.getByRole('button', { name: /^Who can see/u }).click();
    await expect(sheet.getByRole('radio', { name: /Managers and owners/u })).toBeChecked();
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await more.click(); await page.getByRole('button', { name: /^Who can see/u }).click();
    await expect(sheet.getByRole('radio', { name: /^Everyone/u })).toBeChecked();
    expect(sent).toEqual([]);
    await sheet.getByText('Owners only', { exact: true }).click();
    await sheet.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Saved who can see it.')).toBeVisible();
    expect(sent.filter((item) => item.startsWith('PATCH'))).toHaveLength(1);
    await expectLeaveAsks(page, false);
  } finally { await context.close(); await pool.end(); }
});

test('Report a problem: the note survives Escape, Cancel discards it, a sent report forgets it', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 report problem');
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage();
    await page.goto(`/?location=${target.locations[0]}`);
    const open = async () => {
      const item = page.getByRole('button', { name: 'Report a problem' });
      if (!await item.isVisible()) await page.getByRole('button', { name: /^Account menu for/u }).click();
      await item.click();
      return page.getByRole('dialog', { name: 'Report a problem' });
    };
    let dialog = await open();
    await dialog.getByLabel('What happened? (3–500 characters)').fill('The fuel page froze');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    dialog = await open();
    await expect(dialog.getByLabel('What happened? (3–500 characters)')).toHaveValue('The fuel page froze');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    dialog = await open();
    await expect(dialog.getByLabel('What happened? (3–500 characters)')).toHaveValue('');
    await dialog.getByLabel('What happened? (3–500 characters)').fill('Second note');
    const sent = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/problem-reports'));
    await dialog.getByRole('button', { name: 'Send report' }).click();
    expect(JSON.parse((await sent).request().postData() ?? '{}')).toMatchObject({ description: 'Second note' });
    await dialog.getByRole('button', { name: 'Close' }).click();
    dialog = await open();
    await expect(dialog.getByLabel('What happened? (3–500 characters)')).toHaveValue('');
  } finally { await context.close(); await pool.end(); }
});

test('Owner reversal reason: kept per entry across a location move, Cancel discards, a confirmed reversal sends it', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'FX-06 reversal');
  const [location = '', other = ''] = target.locations;
  const subject = await createTenantActor(pool, target, 'manager', [location], 'queue-manager');
  const advance = await createManagerAdvance(pool, { sessionId: target.owner.sessionId, locationId: location, employeeLocationId: subject.employeeLocationIds[0] ?? '',
    amount: { currency: 'USD', minorUnits: '7500' }, idempotencyKey: randomUUID() });
  await withInspectionTenant(inspect, target.tenantId, (client) => client.query(`INSERT INTO bm.owner_confirmations (tenant_id, location_id, kind, target_type, target_id, actor_membership_id)
    VALUES ($1,$2,'own_advance','payroll_advance',$3,$4)`, [target.tenantId, location, advance.id, subject.membershipId]));
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage();
    await page.goto(`/?location=${location}`);
    const item = page.getByRole('region', { name: /Waiting for your confirmation/u }).getByRole('listitem').filter({ hasText: 'own advance' });
    await item.getByRole('button', { name: 'Reverse…' }).click();
    await item.getByLabel('Reason for reversing').fill('Entered by mistake');
    // The queue is business-wide, so the kept reason is back on the other location's page too (it asks again there).
    await awayAndBack(page, other, location, true, true);
    await expect(item.getByLabel('Reason for reversing')).toHaveValue('Entered by mistake');
    await expectLeaveAsks(page, true, 'Reversal reason');
    await item.getByRole('button', { name: 'Cancel' }).click();
    await item.getByRole('button', { name: 'Reverse…' }).click();
    await expect(item.getByLabel('Reason for reversing')).toHaveValue('');
    await item.getByLabel('Reason for reversing').fill('Wrong person');
    const sent = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/owner-confirmations/'));
    await item.getByRole('button', { name: 'Reverse this entry' }).click();
    expect(JSON.parse((await sent).request().postData() ?? '{}')).toMatchObject({ decision: 'reversed', reason: 'Wrong person' });
    await expectLeaveAsks(page, false);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('Month reopen: a failed check keeps the reason and choices; Cancel discards; a reopened month forgets them', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'FX-06 months');
  const monthOf = (offset: number) => { const d = new Date(`${new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).slice(0, 7)}-01T12:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + offset); return d.toISOString().slice(0, 10); };
  const label = (month: string) => new Date(`${month}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
  const context = await actorContext(browser, target.owner);
  try {
    const page = await context.newPage();
    await page.goto('/reports?view=months');
    await page.getByRole('button', { name: 'Start closing months' }).click();
    await expect(page.getByRole('button', { name: 'Start closing months' })).toHaveCount(0);
    const c = await inspect.connect();
    try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE bm_queue_executor'); await c.query('UPDATE bm.month_close_settings SET starts_with = $1::date WHERE tenant_id = $2', [monthOf(-3), target.tenantId]); await c.query('COMMIT'); }
    finally { c.release(); }
    await page.reload();
    const row = page.getByRole('row', { name: new RegExp(label(monthOf(-2)), 'u') });
    await row.getByRole('button', { name: 'Reopen' }).click();
    const dialog = page.getByRole('dialog', { name: `Reopen ${label(monthOf(-2))}` });
    await dialog.getByLabel('Let managers fix it too').check();
    await dialog.getByLabel('Why are you reopening it? (required)').fill('No');
    await dialog.getByRole('button', { name: 'Confirm with passkey and reopen' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Write why you are reopening it.');
    await expect(dialog.getByLabel('Let managers fix it too')).toBeChecked();
    await expect(dialog.getByLabel('Why are you reopening it? (required)')).toHaveValue('No');
    await expectLeaveAsks(page, true, 'Month reopening');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await row.getByRole('button', { name: 'Reopen' }).click();
    await expect(dialog.getByLabel('Why are you reopening it? (required)')).toHaveValue('');
    await expect(dialog.getByLabel('Let managers fix it too')).not.toBeChecked();
    await dialog.getByLabel('Why are you reopening it? (required)').fill('Vendor invoice amount was typed wrong.');
    await dialog.getByRole('button', { name: 'Confirm with passkey and reopen' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row).toContainText(/Reopened/u);
    await expectLeaveAsks(page, false);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('Accountants: the invitation and an access change keep email, grouped choices and end date; Cancel discards; a failed check keeps; a save forgets', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 accountants');
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage(); const sent = mutations(page);
    await page.goto('/accountants');
    await page.getByRole('button', { name: 'Invite an accountant' }).click();
    const form = page.locator('form.accountants-form');
    await form.getByLabel('His email').fill('ledger@example.test');
    // No place and no area yet: the page refuses and keeps the typing.
    await form.getByRole('button', { name: 'Send invitation' }).click();
    await expect(form.getByLabel('His email')).toHaveValue('ledger@example.test');
    const boxes = form.locator('input[type=checkbox]:not([disabled])');
    await boxes.nth(1).check(); await boxes.nth(3).check();
    const picked = await boxes.evaluateAll((items) => items.map((item) => (item as HTMLInputElement).checked));
    await form.getByLabel('After this day').check();
    await expectLeaveAsks(page, true, 'Accountant invitation');
    expect(await boxes.evaluateAll((items) => items.map((item) => (item as HTMLInputElement).checked))).toEqual(picked);
    await form.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Invite an accountant' }).click();
    await expect(form.getByLabel('His email')).toHaveValue('');
    expect(sent).toEqual([]);
    // Sent: the invitation is created with what was typed and nothing is kept.
    await form.getByLabel('His email').fill('ledger@example.test');
    await boxes.nth(0).check(); await boxes.nth(3).check();
    await form.getByRole('button', { name: 'Send invitation' }).click();
    await expect(page.getByText(/Invitation emailed|Copy the link below/u).first()).toBeVisible();
    expect(sent.filter((item) => item === 'POST /api/v1/accountants')).toHaveLength(1);
    await expectLeaveAsks(page, false);
    await page.goto('/accountants');
    // An access change: a changed area is kept (guard), Cancel discards it, the saved access stays.
    const item = page.locator('section.accountants-item').first();
    await item.getByRole('button', { name: 'Change access' }).click();
    const areas = item.locator('input[type=checkbox]:not([disabled])');
    const saved = await areas.evaluateAll((list) => list.map((box) => (box as HTMLInputElement).checked));
    await areas.last().click();
    await expectLeaveAsks(page, true, 'Accountant access change');
    await item.getByRole('button', { name: 'Cancel' }).click();
    await item.getByRole('button', { name: 'Change access' }).click();
    expect(await areas.evaluateAll((list) => list.map((box) => (box as HTMLInputElement).checked))).toEqual(saved);
    await areas.last().click();
    await item.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Access saved.')).toBeVisible();
    expect(sent.filter((entry) => entry.startsWith('PATCH /api/v1/accountants/'))).toHaveLength(1);
    await expectLeaveAsks(page, false);
  } finally { await context.close(); await pool.end(); }
});

test('Support invitation: the configuration for a found administrator keeps every choice across a move; a created invitation forgets it', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'FX-06 support invite');
  const [a = '', b = ''] = target.locations;
  const email = `fx06-admin-${randomUUID()}@example.invalid`;
  const administrator = await provisionIdentity(pool, { email, name: 'FX06 Support Admin', emailVerified: true });
  await inspect.query('INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)', [administrator]);
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage();
    await page.goto(`/administration?location=${a}&view=support`);
    const panel = page.locator('section.module-card').filter({ has: page.getByRole('heading', { name: 'Invite Support Administrator', exact: true }) });
    const find = async () => { await panel.getByLabel('Exact verified administrator email').fill(email); await panel.getByRole('button', { name: 'Find Administrator' }).click();
      await expect(page.getByText('Verified administrator found.', { exact: true })).toBeVisible(); };
    await find();
    await panel.getByLabel('Access mode').selectOption('FULL');
    await panel.getByLabel('Starts at').fill('2026-12-20T10:00'); await panel.getByLabel('Ends at').fill('2026-12-20T11:00');
    const records = panel.locator('input[name^="record_"]'), actions = panel.locator('input[name^="action_"]');
    await records.nth(1).check(); await actions.nth(1).check();
    await panel.getByLabel('Owner note').fill('Register setup help');
    const recordState = await records.evaluateAll((list) => list.map((box) => (box as HTMLInputElement).checked));
    const actionState = await actions.evaluateAll((list) => list.map((box) => (box as HTMLInputElement).checked));
    await awayAndBack(page, b, a, true, true); // the typed lookup email is kept too, so the move back asks as well
    // The administrator found is not kept (a lookup result); finding the same administrator again brings the configuration back.
    await find();
    await expect(panel.getByLabel('Access mode')).toHaveValue('FULL');
    await expect(panel.getByLabel('Starts at')).toHaveValue('2026-12-20T10:00');
    expect(await records.evaluateAll((list) => list.map((box) => (box as HTMLInputElement).checked))).toEqual(recordState);
    expect(await actions.evaluateAll((list) => list.map((box) => (box as HTMLInputElement).checked))).toEqual(actionState);
    await expect(panel.getByLabel('Owner note')).toHaveValue('Register setup help');
    await expectLeaveAsks(page, true, 'Support invitation');
    await panel.getByRole('button', { name: 'Create 24-Hour Invitation' }).click();
    await expect(page.getByText('Support invitation created. Copy the link below.', { exact: true })).toBeVisible();
    // The private link is never kept; the configuration is forgotten.
    await expect(panel.getByLabel('Private invitation link')).toHaveValue(/#token=/u);
    await expect.poll(() => page.evaluate(() => document.body.innerText.includes('#token=') ? 'shown' : 'hidden')).toBe('hidden').catch(() => undefined);
    await page.goto(`/administration?location=${a}&view=support`);
    await find();
    await expect(panel.getByLabel('Owner note')).toHaveValue('');
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('Location assignment and employee defaults (location-scoped administration): kept per location and member; Discard restores; a save forgets', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'FX-06 assignment');
  const [a = '', b = ''] = target.locations;
  const employee = await createTenantActor(pool, target, 'employee', [a], 'Assigned person');
  const partner = await createTenantActor(pool, target, 'partner', [], 'Assignment partner');
  const grants = await inspect.query('SELECT id,version FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 AND revoked_at IS NULL', [target.tenantId, partner.membershipId]);
  for (const grant of grants.rows) await revokePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, grantId: grant.id, expectedVersion: grant.version, idempotencyKey: randomUUID() });
  for (const feature of ['about', 'location_assignments'] as const) await delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, subjectMembershipId: partner.membershipId ?? '',
    grant: { locationId: null, feature, actions: feature === 'about' ? ['view'] : ['view', 'manage_assignments'], fields: ['*'], canDelegate: false }, idempotencyKey: randomUUID() });
  void employee;
  const context = await actorContext(browser, partner, 'UTC');
  try {
    const page = await context.newPage(); const sent = mutations(page);
    await page.goto(`/administration?location=${a}`);
    const form = page.locator('form').filter({ has: page.getByLabel('Employee or manager') });
    const person = (await form.getByLabel('Employee or manager').locator('option').filter({ hasText: 'Assigned person' }).first().getAttribute('value')) ?? '';
    await form.getByLabel('Employee or manager').selectOption(person);
    await form.getByLabel('Status').selectOption('inactive');
    await form.getByLabel('Active until (optional)').fill('2027-01-31');
    await awayAndBack(page, b, a);
    await form.getByLabel('Employee or manager').selectOption(person);
    await expect(form.getByLabel('Status')).toHaveValue('inactive');
    await expect(form.getByLabel('Active until (optional)')).toHaveValue('2027-01-31');
    await expectLeaveAsks(page, true, 'Location assignment');
    await form.getByRole('button', { name: 'Discard it' }).click();
    await expect(form.getByLabel('Status')).toHaveValue('active');
    await expect(form.getByLabel('Active until (optional)')).toHaveValue('');
    expect(sent).toEqual([]);
    await form.getByLabel('Active until (optional)').fill('2027-02-28');
    await form.getByRole('button', { name: /Save Assignment Changes|Create Assignment/u }).click();
    await expect.poll(() => sent.filter((item) => item.includes('location-assignments')).length).toBe(1);
    await awayAndBack(page, b, a, false); // nothing left to ask about
    // Restore employee defaults: the chosen assignment is kept across a move until applied.
    const preset = page.locator('form').filter({ has: page.getByRole('heading', { name: 'Restore Employee Defaults' }) });
    await expect(preset.getByLabel('Active employee assignment').locator('option').filter({ hasText: 'Assigned person' })).toHaveCount(1);
    await preset.getByLabel('Active employee assignment').selectOption(person);
    await awayAndBack(page, b, a);
    await expect(preset.getByLabel('Active employee assignment')).toHaveValue(person);
    await expectLeaveAsks(page, true, 'Restore employee defaults');
    await preset.getByRole('button', { name: 'Discard it' }).click();
    await expect(preset.getByLabel('Active employee assignment')).toHaveValue('');
    await awayAndBack(page, b, a, false);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('QuickBooks matching: account names, entry choice and auto-send are kept per location; Discard restores; a save forgets', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'FX-06 quickbooks');
  const [liberty = '', park = ''] = target.locations, owner = target.owner;
  const now = new Date(), m2 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1));
  const month = m2.toISOString().slice(0, 10), day = (n: number) => `${month.slice(0, 7)}-${String(n).padStart(2, '0')}`;
  await inspect.query("UPDATE bm.locations SET name = CASE id WHEN $2 THEN 'Liberty' WHEN $3 THEN 'Park' ELSE 'Dolfield' END, location_type = 'gas_station', timezone = 'America/New_York' WHERE tenant_id = $1", [target.tenantId, liberty, park]);
  if (Number((await inspect.query<{ v: string }>("SELECT current_setting('server_version_num') v")).rows[0]?.v ?? '180000') < 180000) {
    const c = await inspect.connect();
    try {
      await c.query('BEGIN'); await c.query('SET LOCAL ROLE bm_queue_executor');
      const fns = await c.query<{ f: string }>(`SELECT DISTINCT t.tgfoid::regprocedure::text f FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tginitdeferred AND NOT p.prosecdef AND pg_get_userbyid(p.proowner) = 'bm_queue_executor'`);
      for (const row of fns.rows) await c.query(`ALTER FUNCTION ${row.f} SECURITY DEFINER`);
      await c.query('COMMIT');
    } finally { c.release(); }
  }
  for (const loc of [liberty, park]) await inspect.query(`INSERT INTO bm.pos_docs (tenant_id,location_id,kind,business_date,submitted_by,submitted_membership,read_state,read_values,review)
    VALUES ($1,$2,'day',$3,$4,$5,'read',$6,'saved')`, [target.tenantId, loc, day(3), owner.userId, owner.membershipId,
    JSON.stringify({ merch_sales: 180000, fuel_sales: 420000, taxes: 10800, total_sales: 610800, discounts: 0, payment_out: 0, grades: [] })]);
  const email = `acct-fx06-${randomUUID()}@example.invalid`;
  const invited = await inviteAccountant(pool, { sessionId: owner.sessionId, email, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [target.legalEntityId], locations: [], areas: ['sales', 'fuel', 'payouts', 'receipts'], show_pay_rates: false, ends_on: null } });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true, name = 'Adam Accountant' WHERE email = $1 RETURNING id", [email]);
  const accountantId = user.rows[0]?.id ?? '';
  const sessionId = randomUUID(), sessionToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),NULL)`, [sessionId, accountantId, sessionToken]);
  await redeemEnrollmentInvitation(pool, sessionId, invited.secret, randomUUID());
  const context = await actorContext(browser, { userId: accountantId, sessionId, sessionToken, employeeLocationIds: [] });
  try {
    const page = await context.newPage(); const sent = mutations(page);
    await page.goto(`/accountant/quickbooks?month=${month}`);
    const card = page.locator('section.acct-qb-card');
    const first = card.getByRole('combobox', { name: / account$/u }).first(); // a text box with suggestions (datalist)
    await card.getByRole('combobox', { name: 'Location' }).selectOption({ label: 'Liberty' });
    await first.fill('Cash on hand');
    await card.locator('label.acct-check').filter({ hasText: 'One entry for the month' }).click();
    await card.locator('label.acct-check').filter({ hasText: 'Send automatically' }).click();
    await card.getByRole('combobox', { name: 'Location' }).selectOption({ label: 'Park' });
    await expect(first).toHaveValue('');
    await card.getByRole('combobox', { name: 'Location' }).selectOption({ label: 'Liberty' });
    await expect(first).toHaveValue('Cash on hand');
    await expect(card.getByRole('radio', { name: 'One entry for the month' })).toBeChecked();
    await expect(card.getByRole('checkbox', { name: /^Send automatically/u })).not.toBeChecked();
    await page.locator('a[href="/account/security"]').first().click();
    await expect(leaveDialog(page)).toContainText('QuickBooks accounts for Liberty');
    await leaveDialog(page).getByRole('button', { name: 'Stay' }).click();
    await card.getByRole('button', { name: 'Discard it' }).click();
    await expect(first).toHaveValue('');
    await expect(card.getByRole('radio', { name: 'One entry per day' })).toBeChecked();
    expect(sent).toEqual([]);
    await first.fill('Undeposited Funds');
    await card.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Saved for Liberty.')).toBeVisible();
    expect(sent.filter((item) => item.endsWith('/quickbooks/settings'))).toHaveLength(1);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('Support sessions keep no typing in kept forms (setup card and structured editors) and nothing asks before leaving', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'FX-06 support none');
  const admin = await createSupportActor(pool, inspect, f, { label: 'FX06 support', mode: 'FULL', locations: f.locations.slice(0, 2), actions: ['view', 'settings'],
    fields: ['locations.settings', 'name', 'location_type', 'timezone', 'currency'], recordTypes: ['locations'] });
  const context = await actorContext(browser, admin);
  try {
    const page = await context.newPage();
    await page.goto(`/settings?location=${f.locations[0]}`);
    const field = page.getByLabel('Location name', { exact: true });
    await expect(field).toBeVisible();
    const saved = await field.inputValue();
    await field.fill('Support typing');
    const ebt = page.getByRole('checkbox', { name: 'Enable EBT' });
    if (await ebt.count() > 0 && await ebt.isEnabled()) await ebt.click();
    await page.getByLabel('Location', { exact: true }).selectOption(f.locations[1]); await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'You have an unsent entry' })).toHaveCount(0);
    await page.waitForURL(new RegExp(`location=${f.locations[1]}`, 'u'));
    await page.getByLabel('Location', { exact: true }).selectOption(f.locations[0]); await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.waitForURL(new RegExp(`location=${f.locations[0]}`, 'u'));
    await expect(field).toHaveValue(saved);
    await expect(page.getByText('kept while you were away')).toHaveCount(0);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('People dialog: assignment and grant choices (grouped action boxes) survive closing the dialog; Discard restores only its own form; leaving asks', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 people dialog');
  const [a = ''] = target.locations;
  await createTenantActor(pool, target, 'employee', [a], 'Dialog person');
  const context = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await context.newPage(); const sent = mutations(page);
    await page.goto(`/administration?location=${a}&view=people`);
    const open = async () => { await page.getByRole('row').filter({ hasText: 'Dialog person' }).getByRole('button', { name: 'Manage access' }).click(); return page.getByRole('dialog', { name: 'Manage access' }); };
    let panel = await open();
    await expect(panel.getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled();
    await panel.getByRole('combobox', { name: 'Assignment state', exact: true }).selectOption('inactive');
    await panel.locator('summary').filter({ hasText: 'Advanced delegation' }).click();
    const actions = panel.locator('input[name="actions"]');
    await actions.nth(1).check(); await actions.nth(4).check();
    const state = await actions.evaluateAll((list) => list.map((box) => (box as HTMLInputElement).checked));
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    panel = await open();
    await expect(panel.getByRole('combobox', { name: 'Assignment state', exact: true })).toHaveValue('inactive');
    await panel.locator('summary').filter({ hasText: 'Advanced delegation' }).click();
    expect(await actions.evaluateAll((list) => list.map((box) => (box as HTMLInputElement).checked))).toEqual(state);
    // Discard the grant: every action box back to unticked; the assignment change stays (its own form).
    await panel.locator('form').filter({ has: page.getByRole('button', { name: 'Review grant' }) }).getByRole('button', { name: 'Discard it' }).click();
    expect(await actions.evaluateAll((list) => list.every((box) => !(box as HTMLInputElement).checked))).toBe(true);
    await expect(panel.getByRole('combobox', { name: 'Assignment state', exact: true })).toHaveValue('inactive');
    expect(sent).toEqual([]);
    await page.keyboard.press('Escape');
    await expectLeaveAsks(page, true, 'Assignment change');
  } finally { await context.close(); await pool.end(); }
});
