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
      // Review H4: the phone keeps the copy and asks again; an unchanged photo answers 304 with no picture.
      const etag = response.headers()['etag'];
      expect(etag).toMatch(/^"t1-\d+-[a-f0-9]{40}"$/u);
      expect(response.headers()['cache-control']).toBe('private, no-cache');
      const again = await page.request.get(String(await thumb.getAttribute('src')), { headers: { 'if-none-match': etag } });
      expect(again.status()).toBe(304);
      // Without a sign-in the same question is refused, not answered from the kept copy.
      const outsider = await browser.newContext();
      try {
        const refused = await outsider.request.get(new URL(String(await thumb.getAttribute('src')), page.url()).toString(), { headers: { 'if-none-match': etag } });
        expect([401, 403, 404]).toContain(refused.status());
      } finally { await outsider.close(); }
    }
    // The full photo still opens as before.
    const full = await page.request.get(String(await thumbs.first().getAttribute('src')).replace(/[?&]thumb=1$/u, ''));
    expect(full.status()).toBe(200);
    // Review H4: a part of the file is read from its first byte; the bytes match the whole file's.
    const fullUrl = String(await thumbs.first().getAttribute('src')).replace(/[?&]thumb=1$/u, '');
    const whole = await full.body();
    const middle = await page.request.get(fullUrl, { headers: { range: 'bytes=100-1123' } });
    expect(middle.status()).toBe(206);
    expect(middle.headers()['content-range']).toBe(`bytes 100-1123/${whole.byteLength}`);
    expect((await middle.body()).equals(whole.subarray(100, 1124))).toBe(true);
    const tail = await page.request.get(fullUrl, { headers: { range: 'bytes=-50' } });
    expect(tail.status()).toBe(206);
    expect((await tail.body()).equals(whole.subarray(whole.byteLength - 50))).toBe(true);
    const past = await page.request.get(fullUrl, { headers: { range: `bytes=${whole.byteLength}-` } });
    expect(past.status()).toBe(416);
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
