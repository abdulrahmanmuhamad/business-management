import { expect, test } from '@playwright/test';
import {
  claimPosReading, commitEntryPhotoContent, failPosReading, readPosDoc, reviewPosDoc, settlePosReading, startEntryPhotoIntake, submitPosDoc,
  createDatabasePool, type PosReading
} from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, runtimePool, type HttpTenant } from './bm013-http-helpers';

// Station fixes batch 2 (owner, 23 Nov 2026; canvas "PR 2", screen 5): a new scan of an accepted day report waits
// beside it; the owner compares them and chooses. The reader does not run in tests: its answer is settled here.
const worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? '');
const reading = (total: number, fuel: number): PosReading => ({ ok: true, problem: null, paper_date: null, period: 'PERIOD FROM 11/21 6:00 AM TO 11/22 5:56 AM', values: {
  total_sales: total, fuel_sales: fuel, merch_sales: 196010, taxes: 4192, discounts: null, payment_out: null,
  grades: [{ name: 'UNLD-1', grade: 'regular', gallons: '3375.268', cents: fuel }] } });

async function photo(pool: ReturnType<typeof runtimePool>, target: HttpTenant, location: string): Promise<string> {
  const checksum = crypto.randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64);
  const intake = await startEntryPhotoIntake(pool, { sessionId: target.owner.sessionId, locationId: location, originalFilename: 'report.jpg', declaredMediaType: 'image/jpeg',
    declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: crypto.randomUUID() });
  await commitEntryPhotoContent(pool, { sessionId: target.owner.sessionId, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: 'image/jpeg',
    actualByteSize: 4, actualChecksumSha256: checksum, storageProvider: 'local-private', storageKey: `tenants/${target.tenantId}/evidence/${intake.id}/versions/1/original`,
    idempotencyKey: crypto.randomUUID() });
  return intake.id;
}
async function readAs(docId: string, answer: PosReading) {
  for (let i = 0; i < 50; i++) {
    const claim = await claimPosReading(worker, 30);
    if (claim.status !== 'claimed') throw new Error('nothing to read');
    if (claim.doc_id !== docId) { await failPosReading(worker, claim.doc_id, claim.token); continue; }
    await settlePosReading(worker, claim.doc_id, claim.token, answer);
    return;
  }
  throw new Error('report never claimed');
}

test('A new scan of a saved day report waits for the owner, who compares and uses it', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'POS rescan'), location = target.locations[0];
  const date = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  const send = async () => submitPosDoc(pool, { sessionId: target.owner.sessionId, locationId: location, key: crypto.randomUUID(),
    command: { kind: 'day', business_date: date, shift_position: null, register_no: null, photos: [await photo(pool, target, location)], not_used: false } });
  const context = await actorContext(browser, target.owner), page = await context.newPage();
  try {
    const first = await send();
    await readAs(first.id, reading(1571882, 1371680));
    await reviewPosDoc(pool, { sessionId: target.owner.sessionId, locationId: location, docId: first.id, action: 'save', note: null,
      expectedVersion: (await readPosDoc(pool, { sessionId: target.owner.sessionId, locationId: location, docId: first.id })).version });
    const next = await send();
    await readAs(next.id, reading(1575157, 1374955));

    await page.goto(`/pos?location=${location}&date=${date}`);
    await expect(page.getByText('1 POS scan waiting for review.')).toBeVisible();
    const scan = page.getByRole('region', { name: 'Day report · new scan' });
    await expect(scan.getByText('Waiting for review')).toBeVisible();
    await expect(scan.getByText('Reports keep using the saved one until you choose.')).toBeVisible();
    const total = scan.getByRole('row', { name: /^Total sales/u });
    await expect(total.getByRole('cell')).toHaveText(['$15,718.82', '$15,751.57', '+$32.75']);
    await expect(scan.getByRole('row', { name: /^Non-fuel/u }).getByRole('cell').nth(2)).toHaveText('same');
    // The report in use still shows its numbers above.
    await expect(page.getByRole('region', { name: 'Day report numbers' }).getByText('$15,718.82')).toBeVisible();
    await page.screenshot({ path: info.outputPath('owner-review-new-scan.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.setViewportSize({ width: 1280, height: 900 });

    await scan.getByLabel('Note (optional)').fill('First scan was taken before the last sales.');
    await scan.getByRole('button', { name: 'Use the new scan' }).click();
    await expect(page.getByRole('region', { name: 'Day report · new scan' })).toHaveCount(0);
    await expect(page.getByText('1 POS scan waiting for review.')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Day report numbers' }).getByText('$15,751.57')).toBeVisible();
  } finally { await context.close(); await pool.end(); }
});

test.afterAll(async () => { await worker.end(); });
