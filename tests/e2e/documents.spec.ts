import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';
import { applyLocationOperationsPreset } from '../../packages/database/dist/index.js';
import { randomUUID } from 'node:crypto';

// Owner, 16 Nov 2026: the Documents page from the approved canvas. Owners and managers upload and manage; employees
// upload and move, but a locked folder only looks faded to them.
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj ' +
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

test('Documents: folders, upload, who can see, lock, move, archive, viewer, Company', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Documents'), location = target.locations[0] ?? '';
  await inspect.query("UPDATE bm.locations SET timezone='UTC' WHERE tenant_id=$1 AND id=$2", [target.tenantId, location]);
  const manager = await createTenantActor(pool, target, 'manager', [location], 'Docs manager');
  await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: manager.membershipId ?? '', kind: 'manager',
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const employee = await createTenantActor(pool, target, 'employee', [location], 'Docs employee');
  const managerContext = await actorContext(browser, manager, 'UTC'), page = await managerContext.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/documents?location=${location}`);
  await expect(page.getByRole('heading', { name: 'Documents', level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: /Operations/u })).toBeVisible();

  // New folder, then upload two files into it.
  for (const name of ['Licenses & permits', 'Training']) {
    await page.getByRole('button', { name: '+ New folder' }).click();
    const sheet = page.getByRole('dialog', { name: /New folder/u });
    await sheet.getByLabel('Folder name').fill(name);
    await sheet.getByRole('button', { name: 'Create folder' }).click();
    await expect(page.getByText(`Folder "${name}" created.`)).toBeVisible();
  }
  await page.getByRole('button', { name: /^Licenses & permits/u }).click();
  await expect(page.getByRole('navigation', { name: 'Folder path' })).toContainText('Licenses & permits');
  await page.getByRole('button', { name: '+ Upload' }).click();
  const upload = page.getByRole('dialog', { name: 'Upload' });
  await upload.getByLabel('Choose files').setInputFiles([{ name: 'Fuel permit 2026.pdf', mimeType: 'application/pdf', buffer: pdfBytes },
    { name: 'Notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Inspection on Monday.') }]);
  await expect(upload.getByRole('list', { name: 'Files to upload' })).toContainText('✓ Ready');
  // Owner, 18 Nov 2026: a manager does not see the Owners only choice at all.
  await expect(upload.getByRole('radiogroup', { name: 'Who can see' }).getByRole('radio')).toHaveCount(2);
  await expect(upload.getByRole('radiogroup', { name: 'Who can see' }).getByRole('radio', { name: /Owners only/u })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('upload-sheet.png') });
  await upload.getByRole('button', { name: 'Upload 2 files' }).click();
  await expect(page.getByText('2 files uploaded.')).toBeVisible({ timeout: 30_000 });
  const files = page.getByRole('region', { name: 'Files and folders' });
  await expect(files).toContainText('Fuel permit 2026.pdf');
  await expect(files).toContainText('Everyone');

  // Open the text file in the viewer.
  await page.getByRole('button', { name: /^Notes\.txt/u }).click();
  const viewer = page.getByRole('dialog', { name: 'Notes.txt' });
  await expect(viewer).toContainText('Inspection on Monday.');
  await viewer.getByRole('button', { name: '‹ Licenses & permits' }).click();

  // Lock the folder (managers and owners).
  await page.getByRole('button', { name: 'Documents', exact: true }).click();
  await page.getByRole('button', { name: 'More for Licenses & permits' }).click();
  await page.getByRole('dialog', { name: 'Licenses & permits' }).getByRole('switch').click();
  await expect(page.getByText('Folder locked.')).toBeVisible();
  await expect(files).toContainText('Locked');
  await page.screenshot({ path: info.outputPath('manager-list.png'), fullPage: true });
  await page.getByRole('button', { name: '▦ Cards' }).click();
  await expect(page.locator('.dc-grid .dc-tile')).toHaveCount(3);
  await page.screenshot({ path: info.outputPath('manager-cards.png'), fullPage: true });
  expect(await noSideScroll(page)).toBe(true);
  await page.getByRole('button', { name: '☰ List' }).click();

  // The employee: no labels, the locked folder looks faded, can't be picked when moving.
  const employeeContext = await actorContext(browser, employee, 'UTC'), staff = await employeeContext.newPage();
  await staff.setViewportSize({ width: 390, height: 844 });
  await staff.goto(`/documents?location=${location}`);
  const staffFiles = staff.getByRole('region', { name: 'Files and folders' });
  await expect(staffFiles).toContainText('Licenses & permits');
  await expect(staffFiles).not.toContainText('Locked');
  await expect(staffFiles).not.toContainText('Everyone');
  await expect(staffFiles.locator('li.dc-frozen')).toHaveCount(1);
  await expect(staff.getByRole('button', { name: 'Archived' })).toHaveCount(0);
  await staff.getByRole('button', { name: '+ Upload' }).click();
  const staffUpload = staff.getByRole('dialog', { name: 'Upload' });
  await expect(staffUpload.getByRole('radiogroup', { name: 'Who can see' })).toHaveCount(0);
  await staffUpload.getByLabel('Choose files').setInputFiles([{ name: 'Receipt.txt', mimeType: 'text/plain', buffer: Buffer.from('receipt') }]);
  await staffUpload.getByRole('button', { name: 'Upload 1 file' }).click();
  await expect(staff.getByText('File uploaded.')).toBeVisible({ timeout: 30_000 });
  await staff.getByRole('button', { name: 'More for Receipt.txt' }).click();
  await staff.getByRole('dialog', { name: 'Receipt.txt' }).getByRole('button', { name: 'Move to…' }).click();
  const move = staff.getByRole('dialog', { name: 'Move Receipt.txt' });
  await expect(move.getByRole('button', { name: 'Licenses & permits' })).toBeDisabled();
  await move.getByRole('button', { name: 'Training' }).click();
  await staff.screenshot({ path: info.outputPath('employee-move.png') });
  await move.getByRole('button', { name: 'Move here' }).click();
  await expect(staff.getByText('Moved.')).toBeVisible();
  await expect(staff.getByRole('button', { name: 'More for Receipt.txt' })).toHaveCount(0);
  await staff.screenshot({ path: info.outputPath('employee-list.png'), fullPage: true });
  expect(await noSideScroll(staff)).toBe(true);

  // Archive and unarchive (manager).
  await page.reload();
  await page.getByRole('button', { name: /^Training/u }).click();
  await page.getByRole('button', { name: 'More for Receipt.txt' }).click();
  await page.getByRole('dialog', { name: 'Receipt.txt' }).getByRole('button', { name: 'Archive' }).click();
  await expect(page.getByText('Archived.')).toBeVisible();
  await page.getByRole('button', { name: 'Archived' }).click();
  await expect(page.getByRole('heading', { name: 'Archived', level: 1 })).toBeVisible();
  await expect(files).toContainText('from Training');
  await page.getByLabel('Pick Receipt.txt').check();
  await page.screenshot({ path: info.outputPath('archived.png'), fullPage: true });
  await page.getByRole('button', { name: 'Unarchive selected (1)' }).click();
  await expect(page.getByText('Put back where it was.')).toBeVisible();

  // The owner: Company area and Owners only.
  const ownerContext = await actorContext(browser, target.owner, 'UTC'), owner = await ownerContext.newPage();
  await owner.setViewportSize({ width: 390, height: 844 });
  await owner.goto(`/documents?location=${location}`);
  await owner.getByRole('button', { name: 'Company' }).click();
  await expect(owner.getByRole('heading', { name: 'Company documents', level: 1 })).toBeVisible();
  await owner.getByRole('button', { name: '+ Upload' }).click();
  const ownerUpload = owner.getByRole('dialog', { name: 'Upload' });
  await ownerUpload.getByLabel('Choose files').setInputFiles([{ name: 'LLC.pdf', mimeType: 'application/pdf', buffer: pdfBytes }]);
  await ownerUpload.getByText('Owners only', { exact: true }).click();
  await expect(ownerUpload.getByRole('radio', { name: /Owners only/u })).toBeChecked();
  await ownerUpload.getByRole('button', { name: 'Upload 1 file' }).click();
  await expect(owner.getByText('File uploaded.')).toBeVisible({ timeout: 30_000 });
  await expect(owner.getByRole('region', { name: 'Files and folders' })).toContainText('Owners only');
  await owner.screenshot({ path: info.outputPath('owner-company.png'), fullPage: true });
  await staff.getByRole('button', { name: 'Company' }).click();
  await expect(staff.getByRole('heading', { name: 'Company documents', level: 1 })).toBeVisible();
  await expect(staff.getByText('Nothing here yet.')).toBeVisible();
  await expect(staff.getByRole('button', { name: '+ Upload' })).toHaveCount(0);

  // Owner opens the PDF in the viewer and deletes a file.
  await owner.getByRole('button', { name: /^LLC\.pdf/u }).click();
  await expect(owner.getByRole('dialog', { name: 'LLC.pdf' }).locator('canvas')).toHaveCount(1, { timeout: 20_000 });
  await owner.screenshot({ path: info.outputPath('viewer-pdf.png') });
  await owner.getByRole('dialog', { name: 'LLC.pdf' }).getByRole('button', { name: /‹/u }).click();
  await owner.getByRole('button', { name: 'More for LLC.pdf' }).click();
  await owner.getByRole('dialog', { name: 'LLC.pdf' }).getByRole('button', { name: 'Delete' }).click();
  await owner.getByRole('dialog').getByRole('button', { name: 'Delete' }).last().click();
  await expect(owner.getByText('Deleted "LLC.pdf".')).toBeVisible();
  await Promise.all([managerContext.close(), employeeContext.close(), ownerContext.close()]);
});

// Post-#240 audit CP07: an upload already filed is answered "done" only while the uploader can still open the filed
// item. After the owner makes it owners-only, the manager's retried finish is not told about it.
test('a retried finish answers done only while the uploader can still see the filed file', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Documents finish'), location = target.locations[0] ?? '';
  const manager = await createTenantActor(pool, target, 'manager', [location], 'Finish manager');
  await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: manager.membershipId ?? '', kind: 'manager',
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const same = { origin: 'http://localhost:3100' };
  const managerContext = await actorContext(browser, manager, 'UTC'), ownerContext = await actorContext(browser, target.owner, 'UTC');
  try {
    const api = managerContext.request, owner = ownerContext.request;
    const started = await api.post('/api/v1/documents/uploads', { headers: same, data: { scope: location, parent_id: null, name: 'Lease.pdf',
      media_type: 'application/pdf', byte_size: pdfBytes.length, visibility: 'everyone' } });
    expect(started.status()).toBe(201);
    const upload = { id: ((await started.json()) as { upload_id: string }).upload_id };
    expect((await api.put(`/api/v1/documents/uploads/${upload.id}/parts/0`, { headers: { ...same, 'content-type': 'application/octet-stream' }, data: pdfBytes })).status()).toBe(200);
    const finished = await api.post(`/api/v1/documents/uploads/${upload.id}/finish`, { headers: same });
    expect(finished.status()).toBe(201);
    const item = (await finished.json()) as { id: string };
    // A retry while the manager can see the file: done.
    const retry = await api.post(`/api/v1/documents/uploads/${upload.id}/finish`, { headers: same });
    expect(retry.status()).toBe(200);
    expect(await retry.json()).toMatchObject({ id: item.id, status: 'done' });
    // The owner makes it owners-only: the manager's retry is no longer told about it.
    const hidden = await owner.patch(`/api/v1/documents/items/${item.id}`, { headers: same, data: { action: 'visibility', visibility: 'owners' } });
    expect(hidden.status()).toBe(200);
    expect((await api.post(`/api/v1/documents/uploads/${upload.id}/finish`, { headers: same })).status()).toBe(404);
  } finally {
    await managerContext.close(); await ownerContext.close();
  }
});
