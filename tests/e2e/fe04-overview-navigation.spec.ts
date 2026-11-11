import { writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';
import { BUSINESS_READ_LIMIT, BUSINESS_READ_WINDOW_MILLISECONDS as windowMs } from '../../apps/web/lib/business-rate-limit';
import { dashboardModules, summaryLabels, type Dashboard } from '../../apps/web/app/dashboard-model';

const origin = 'http://localhost:3100';
const headers = { origin, 'sec-fetch-site': 'same-origin' };
type ReadEvent = { id: string; url: string; timestamp: number; initiator: unknown; type: string; status?: number; retryAfter?: string | null };
async function observe(page: Page) {
  const reads: ReadEvent[] = [], documents: { url: string; at: number }[] = [];
  await page.addInitScript(() => { (window as Window & { fe04Document?: string }).fe04Document = crypto.randomUUID(); });
  const cdp = await page.context().newCDPSession(page); await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', value => { if (/\/locations\/[^/]+\/dashboard(?:-period)?\?/u.test(value.request.url)) reads.push({ id: value.requestId, url: value.request.url, timestamp: value.timestamp, initiator: value.initiator, type: value.type ?? 'Other' }); });
  cdp.on('Network.responseReceived', value => { const read = reads.find(item => item.id === value.requestId); if (read) { read.status = value.response.status; read.retryAfter = Object.entries(value.response.headers).find(([key]) => key.toLowerCase() === 'retry-after')?.[1] as string | undefined ?? null; } });
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) documents.push({ url: frame.url(), at: Date.now() }); });
  return { reads, documents };
}
const realm = (page: Page) => page.evaluate(() => (window as Window & { fe04Document?: string }).fe04Document);
const ready = (page: Page) => expect(page.getByRole('button', { name: 'Refresh overview', exact: true })).toBeEnabled({ timeout: windowMs + 30_000 });
async function alignReproductionWindow() {
  // Arrange the reported sequence inside one genuine fixed server window.
  // Wait only for its actual minute boundary when less than45 seconds remain.
  const reset = Math.floor(Date.now() / windowMs) * windowMs + windowMs;
  if (reset - Date.now() < 45_000) await new Promise(resolve => setTimeout(resolve, reset - Date.now()));
}

test('FE04-QA-02 exact navigation sequence has bounded reads and correct location/period changes', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic FE04 QA02 sequence'), context = await actorContext(browser, target.owner), page = await context.newPage();
  const network = await observe(page), today = new Date().toISOString().slice(0, 10), days = Number(today.slice(-2));
  // All-location periods use the shell's New York fallback; these exact-location
  // fixtures use UTC. Do not conflate the two dates around UTC midnight.
  const allToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  const allDays = Number(allToday.slice(-2));
  const previous = new Date(`${today.slice(0, 7)}-01T00:00:00Z`); previous.setUTCMonth(previous.getUTCMonth() - 1); const month = previous.toISOString().slice(0, 7);
  const previousThrough = new Date(Date.UTC(previous.getUTCFullYear(), previous.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  try {
    await alignReproductionWindow(); await page.goto('/?location=all'); await ready(page);
    await expect(page.locator('.owner-stats article strong').nth(1)).toHaveText(String(allDays * 3));
    expect(network.reads).toHaveLength(3); expect(network.reads.every(read => read.status === 200)).toBe(true); expect(new Set(network.reads.map(read => read.url)).size).toBe(network.reads.length);
    const initialRealm = await realm(page), initialCount = network.reads.length;
    const attention = page.locator('.owner-attention details').first(); await attention.locator('summary').click(); await attention.getByRole('link').first().click(); await expect(page).toHaveURL(/\/operations\?location=.*&date=.*&module=/u);
    await page.goto(`/administration?location=${target.locations[0]}`); await page.getByRole('navigation', { name: 'Administration sections' }).getByRole('link', { name: 'People & access', exact: true }).click(); await expect(page.getByRole('heading', { name: 'People & access', exact: true })).toBeVisible();
    await page.goto(`/?location=${target.locations[0]}`); const returnRealm = await realm(page); expect(returnRealm).not.toBe(initialRealm);
    await ready(page); expect(network.reads.slice(initialCount)).toHaveLength(1);
    const returnedCount = network.reads.length;
    const selectedRead = page.waitForResponse(response => response.url().includes(`/locations/${target.locations[0]}/dashboard-period?from_date=${month}-01&through_date=${previousThrough}`), { timeout: windowMs * 2 }); await page.getByRole('combobox', { name: 'Period', exact: true }).selectOption(month); await selectedRead; await ready(page);
    await expect(page.locator('.owner-stats article strong').nth(1)).toHaveText(String(Number(previousThrough.slice(-2)))); await expect(page.locator('.owner-heading')).toContainText(`${month}-01`);
    const changedPeriod = network.reads.slice(returnedCount); expect(changedPeriod).toHaveLength(1); expect(changedPeriod.every(read => read.status === 200 && read.url.includes(`from_date=${month}`))).toBe(true);
    const changedLocation = page.waitForResponse(response => response.url().includes(`/locations/${target.locations[1]}/dashboard-period?from_date=${today.slice(0, 7)}-01&through_date=${today}`), { timeout: Math.ceil(days / BUSINESS_READ_LIMIT) * windowMs });
    await page.getByLabel('Location', { exact: true }).selectOption(target.locations[1]); await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await changedLocation; await ready(page);
    await expect(page.getByRole('combobox', { name: 'Period', exact: true })).toHaveValue('current'); await expect(page.locator('.owner-table tbody tr')).toHaveCount(1); await expect(page.locator('.owner-table')).toContainText('location B');
    expect(network.reads.slice(returnedCount + 1)).toHaveLength(1); expect(network.reads.every(read => read.status === 200)).toBe(true);
    writeFileSync(info.outputPath('navigation-network.json'), JSON.stringify({ ...network, initialRealm, returnRealm, initialCount, previousMonthReads: 1, nextLocationReads: 1, coveredDays: days }, null, 2)); await page.screenshot({ path: info.outputPath('selected-context.png') });
  } finally { await context.close(); await pool.end(); }
});

test('Owner attention retains every authorized source check and keyboard drilldown when closed panels render on opening', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic attention rendering');
  const context = await actorContext(browser, target.owner), page = await context.newPage();
  const periods: Promise<{ items: Dashboard[] }>[] = [];
  page.on('response', response => {
    if (response.url().includes('/dashboard-period?')) periods.push(response.json());
  });
  try {
    await page.goto('/?location=all'); await ready(page);
    expect(periods).toHaveLength(3);
    const items = (await Promise.all(periods)).flatMap(period => period.items);
    const flagged = items.map(item => ({ item, checks: dashboardModules(item).filter(({ key }) => ['missing', 'incomplete', 'stale', 'unavailable'].includes(item[key].state)) })).filter(row => row.checks.length > 0);
    expect(flagged.length).toBeGreaterThan(0);
    const details = page.locator('.owner-attention details'), first = details.first();
    await expect(details).toHaveCount(flagged.length);
    await expect(first).not.toHaveAttribute('open');
    const summary = first.locator('summary'); await summary.focus(); await page.keyboard.press('Enter');
    await expect(first).toHaveAttribute('open'); await expect(first.getByRole('link').first()).toBeVisible();
    await expect(first.locator(':scope > small')).toContainText('Checked ');
    await summary.focus(); await page.keyboard.press('Enter'); await expect(first).not.toHaveAttribute('open');
    await details.evaluateAll(elements => { for (const element of elements) (element as HTMLDetailsElement).open = true; });
    const expected = flagged.flatMap(({ item, checks }) => checks.map(({ key, label, module }) => ({
      href: `/operations?location=${item.location_id}&date=${item.business_date}&module=${module}`,
      text: `${label} · ${summaryLabels[item[key].state]} →`
    })));
    const links = page.locator('.owner-attention details p a');
    await expect(links).toHaveCount(expected.length);
    const actual = await links.evaluateAll(elements => elements.map(element => ({ href: element.getAttribute('href'), text: element.textContent })));
    const key = (link: { href: string | null; text: string | null }) => `${link.href}\n${link.text}`;
    expect(actual.sort((a,b) => key(a).localeCompare(key(b)))).toEqual(expected.sort((a,b) => key(a).localeCompare(key(b))));
    await expect(page.locator('.owner-attention details > small')).toHaveCount(flagged.length);
    expect(periods).toHaveLength(3);
    await expect(page.getByRole('button', { name: 'Refresh overview', exact: true })).toBeEnabled();
    await expect(page.getByRole('combobox', { name: 'Period', exact: true })).toBeEnabled();
  } finally { await context.close(); await pool.end(); }
});

test('FE04-QA-02 genuine headerless429 has explicit manual recovery without an automatic request storm', async ({ browser }, info) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic FE04 QA02 limit'), context = await actorContext(browser, target.owner), page = await context.newPage(), network = await observe(page);
  const today = new Date().toISOString().slice(0, 10), endpoint = `/api/v1/locations/${target.locations[0]}/dashboard?business_date=${today}`;
  // Burn the unchanged shared daily/period quota, then exercise manual recovery.
  // The existing policy-derived budget includes one real rate-window expiry.
  test.setTimeout((1 + Math.ceil(Number(today.slice(-2)) / BUSINESS_READ_LIMIT)) * windowMs);
  try {
    await alignReproductionWindow();
    const burned: { status: number; at: number }[] = [];
    for (let index = 0; index < 30; index++) { const response = await context.request.get(endpoint, { headers }); burned.push({ status: response.status(), at: Date.now() }); expect(response.status()).toBe(200); }
    await page.goto(`/?location=${target.locations[0]}`); await expect(page.getByRole('alert').filter({ hasText: 'Read limit reached' })).toContainText('did not supply a retry time');
    expect(network.reads).toHaveLength(1); expect(network.reads[0]?.status).toBe(429); expect(network.reads[0]?.retryAfter).toBeNull();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); expect(network.reads).toHaveLength(1);
    await page.getByRole('button', { name: 'Refresh overview', exact: true }).click(); await expect(page.getByRole('alert').filter({ hasText: 'Read limit reached' })).toBeVisible(); expect(network.reads).toHaveLength(2);
    // A full existing server window after a completed burn response is a
    // conservative real expiry bound, without changing policy or test clocks.
    const resetBound = (burned[0]?.at ?? Date.now()) + windowMs; await new Promise(resolve => setTimeout(resolve, Math.max(0, resetBound - Date.now())));
    expect(network.reads).toHaveLength(2);
    const recovered = page.waitForResponse(response => response.url().endsWith(`/dashboard-period?from_date=${today.slice(0, 7)}-01&through_date=${today}`), { timeout: Math.ceil(Number(today.slice(-2)) / BUSINESS_READ_LIMIT) * windowMs });
    await page.getByRole('button', { name: 'Refresh overview', exact: true }).click(); const body = await (await recovered).json(); expect(body.items).toHaveLength(Number(today.slice(-2))); await ready(page);
    expect(network.reads.slice(2)).toHaveLength(1); expect(network.reads.slice(2).every(read => read.status === 200)).toBe(true);
    writeFileSync(info.outputPath('genuine-429-network.json'), JSON.stringify({ burned, ...network }, null, 2));
  } finally { await context.close(); await pool.end(); }
});

test('FE04-QA-02 held old location response cannot replace new authorized context', async ({ browser }, info) => {
  // A bounded period response must retain the existing context fence.
  test.setTimeout(Math.ceil(new Date().getUTCDate() / BUSINESS_READ_LIMIT) * windowMs);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic FE04 QA02 stale'), context = await actorContext(browser, target.owner), page = await context.newPage(), network = await observe(page);
  let release: () => void = () => {}; const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    // Simulate a transport which cannot cancel an already accepted response;
    // retain the real request, authentication and complete server200 body.
    await page.addInitScript(() => { const native = window.fetch; window.fetch = (input, init) => native(input, String(input).includes('/dashboard-period?') ? { ...init, signal: null } : init); });
    let reached: () => void = () => {}, delivered: () => void = () => {}; const held = new Promise<void>(resolve => { reached = resolve; }), completed = new Promise<void>(resolve => { delivered = resolve; });
    await page.route(`**/locations/${target.locations[0]}/dashboard-period?*`, async route => { const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } }); expect(response.status()).toBe(200); reached(); await gate; await route.fulfill({ response }); delivered(); }, { times: 1 });
    await page.goto(`/?location=${target.locations[0]}`); await held;
    const today = new Date().toISOString().slice(0, 10);
    const currentRead = page.waitForResponse(response => response.url().includes(`/locations/${target.locations[1]}/dashboard-period?from_date=${today.slice(0, 7)}-01&through_date=${today}`), { timeout: Math.ceil(Number(today.slice(-2)) / BUSINESS_READ_LIMIT) * windowMs });
    await page.getByLabel('Location', { exact: true }).selectOption(target.locations[1]); await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await currentRead; await ready(page);
    release(); await completed; await expect(page.locator('.owner-table')).toContainText('location B'); await expect(page.locator('.owner-table')).not.toContainText('location A');
    expect(network.reads.filter(read => read.url.includes(target.locations[0]))).toHaveLength(1); expect(network.reads.filter(read => read.url.includes(target.locations[1]))).toHaveLength(1);
    writeFileSync(info.outputPath('stale-network.json'), JSON.stringify(network, null, 2));
  } finally { release(); await context.close(); await pool.end(); }
});
