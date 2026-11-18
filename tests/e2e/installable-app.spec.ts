import { expect, test } from '@playwright/test';

// Owner, 18 Nov 2026: the app can be installed on a phone and opens in its own window.
test('The app describes itself for installing, with its icons, without signing in', async ({ page, request }) => {
  const manifest = await request.get('/manifest.webmanifest');
  expect(manifest.status()).toBe(200);
  const body = await manifest.json() as { name: string; display: string; start_url: string; icons: { src: string; sizes: string }[] };
  expect(body).toMatchObject({ name: 'Business Management', display: 'standalone', start_url: '/' });
  for (const icon of body.icons) {
    const image = await request.get(icon.src);
    expect(image.status(), icon.src).toBe(200);
    expect(image.headers()['content-type']).toBe('image/png');
  }
  await page.goto('/sign-in');
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#0e5560');
  expect((await request.get('/apple-touch-icon.png')).status()).toBe(200);
});
