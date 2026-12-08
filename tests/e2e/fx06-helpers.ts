import { randomUUID } from 'node:crypto';
import { expect, type Browser, type Page, type Request } from '@playwright/test';
import { actorContext, createHttpTenant, mutationHeaders, runtimePool } from './bm013-http-helpers';

// Shared FX-06 browser helpers (no tests here).
export const headers = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
export const shortDate = (date: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(new Date(`${date}T00:00:00Z`));
export const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Every POST the page sends to `path`, with its JSON body, in order. */
export function sent(page: Page, path: string): { readonly bodies: unknown[] } {
  const record = { bodies: [] as unknown[] };
  page.on('request', (request: Request) => { if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith(path)) record.bodies.push(request.postDataJSON()); });
  return record;
}

/** A gas-station tenant with Regular and Premium tanks started 40 days before this month; the owner's Fuel page open. */
export async function fuelPage(browser: Browser, name: string) {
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

