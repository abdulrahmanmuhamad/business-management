import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';

// Owner, 18 Nov 2026 ("Unable to complete previous operation due to low memory" on phones): thumbnails keep a small
// copy of each photo, several photos picked together are prepared one at a time, and the sign-in code box opens at once.
test('Documents thumbnails are small copies and several photos upload together', async ({ browser }) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Photo memory'), location = target.locations[0] ?? '';
  const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/documents?location=${location}`);
    await expect(page.getByRole('heading', { name: 'Documents', level: 1 })).toBeVisible();
    // Three 2400 x 1800 camera-sized JPEGs made in the browser.
    const photos = await page.evaluate(async () => {
      const made: { name: string; data: number[] }[] = [];
      for (const [index, color] of ['#c33', '#3a3', '#36c'].entries()) {
        const canvas = document.createElement('canvas'); canvas.width = 2400; canvas.height = 1800;
        const context = canvas.getContext('2d'); if (context === null) throw new Error('no canvas');
        context.fillStyle = color; context.fillRect(0, 0, 2400, 1800); context.fillStyle = '#fff'; context.fillRect(100, 100, 600, 400);
        const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.9); });
        if (blob === null) throw new Error('no blob');
        made.push({ name: `Shelf ${index + 1}.jpg`, data: [...new Uint8Array(await blob.arrayBuffer())] });
      }
      return made;
    });
    await page.getByRole('button', { name: '+ Upload' }).click();
    const upload = page.getByRole('dialog', { name: 'Upload' });
    await upload.getByLabel('Choose files').setInputFiles(photos.map((photo) => ({ name: photo.name, mimeType: 'image/jpeg', buffer: Buffer.from(photo.data) })));
    await expect(upload.getByRole('list', { name: 'Files to upload' }).getByText('✓ Ready')).toHaveCount(3);
    await upload.getByRole('button', { name: 'Upload 3 files' }).click();
    await expect(page.getByText('3 files uploaded.')).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: /Cards/u }).click();
    const thumbs = page.locator('.dc-thumb--img img');
    await expect(thumbs).toHaveCount(3);
    for (const thumb of await thumbs.all()) {
      await expect(thumb).toHaveAttribute('src', /[?&]thumb=1$/u);
      // The small copy from the server is at most 480 px on its longest side; the uploaded photo is 2000 px.
      await expect.poll(() => thumb.evaluate((image: HTMLImageElement) => image.complete ? Math.max(image.naturalWidth, image.naturalHeight) : 0)).toBeGreaterThan(0);
      expect(await thumb.evaluate((image: HTMLImageElement) => Math.max(image.naturalWidth, image.naturalHeight))).toBeLessThanOrEqual(480);
      const response = await page.request.get(String(await thumb.getAttribute('src')));
      expect(response.headers()['content-type']).toBe('image/jpeg');
      expect((await response.body()).byteLength).toBeLessThan(60_000);
    }
    // The full photo still opens as before.
    const full = await page.request.get(String(await thumbs.first().getAttribute('src')).replace(/[?&]thumb=1$/u, ''));
    expect(full.status()).toBe(200);
  } finally {
    await context.close(); await pool.end();
  }
});

test('The one-time code box opens straight away while the code is sent', async ({ page }) => {
  await page.goto('/sign-in');
  await page.getByLabel('Email address').fill(`nobody-${Date.now()}@example.test`);
  await page.getByRole('button', { name: 'Send one-time code' }).click();
  await expect(page.getByLabel('One-time code')).toBeVisible({ timeout: 500 });
  await expect(page.getByText('Sending your code…')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Verify and sign in' })).toBeDisabled();
  await expect(page.getByText('A one-time code was sent if this account is eligible.')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Verify and sign in' })).toBeEnabled();
});
