import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import * as db from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, runtimePool, inspectionPool, createSupportActor } from './bm013-http-helpers.js';
import type { Page, Route } from '@playwright/test';
const headers = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
function gate() {
  let release!: () => void, finish!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const finished = new Promise<void>(resolve => { finish = resolve; });
  return { pending, release, finished, finish };
}
async function holdRevalidation(page: Page) {
  const held = gate();
  await page.route('**/settings?*', async route => {
    if (route.request().headers()['rsc'] !== '1') return route.continue();
    await held.pending; await route.abort().catch(() => {});
  });
  return held;
}
async function holdSuccess(route: Route, started: ReturnType<typeof gate>, held: ReturnType<typeof gate>) {
  const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } });
  expect(response.status()).toBe(200); started.release(); await held.pending;
  await route.fulfill({ response }).catch(() => {}); // The expired view aborts its request.
  held.finish();
}
async function cleared(page: Page, name: string) {
  await expect(page.getByRole('heading', { name: 'Support access ended' })).toBeVisible();
  await expect(page.getByLabel('Location name', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Save|Retry same save/u })).toHaveCount(0);
  await expect(page.getByRole('combobox')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(name);
}

for (const width of [1280, 390]) for (const mode of ['READ_ONLY', 'FULL'] as const) {
  test(`R1 ${mode} transient retry and delayed read across held expiry at ${width}px`, async ({ browser }, info) => {
    const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, `R1 ${mode} ${width}`), loc = f.locations[0];
    const admin = await createSupportActor(pool, inspect, f, { label: `R1 ${mode}`, mode, actions: mode === 'FULL' ? ['view', 'settings'] : ['view'], fields: ['locations.settings', 'name', 'location_type', 'timezone', 'currency'], recordTypes: ['locations'] });
    const context = await actorContext(browser, admin), held = gate(), started = gate();
    let rsc: Awaited<ReturnType<typeof holdRevalidation>> | undefined;
    try {
      const expiry = (await inspect.query('SELECT ends_at FROM bm.support_grants WHERE id=$1', [admin.supportGrantId])).rows[0].ends_at as Date;
      const page = await context.newPage(), url = `/api/v1/locations/${loc}/settings`;
      await page.setViewportSize({ width, height: 900 }); await page.clock.install({ time: new Date() });
      await page.goto(`/settings?location=${loc}`);
      const field = page.getByLabel('Location name', { exact: true }); await expect(field).toBeVisible();
      const name = await field.inputValue();
      if (mode === 'FULL') await field.fill('R1 private draft');
      await page.route(`**${url}`, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
      await page.getByRole('button', { name: 'Reload current settings', exact: true }).click();
      await expect(page.locator('p[role=alert]')).toContainText('Temporarily unavailable');
      await expect(field).toHaveValue(mode === 'FULL' ? 'R1 private draft' : name);
      if (mode === 'FULL') await expect(field).toBeEditable();
      const retried = page.waitForResponse(response => response.url().endsWith(url) && response.request().method() === 'GET');
      await page.getByRole('button', { name: 'Reload current settings', exact: true }).click();
      expect((await retried).status()).toBe(200); await (await retried).finished();
      await expect(page.locator('p[role=alert]')).toHaveCount(0);
      rsc = await holdRevalidation(page);
      await page.route(`**${url}`, route => holdSuccess(route, started, held), { times: 1 });
      await page.getByRole('button', { name: 'Reload current settings', exact: true }).click(); await started.pending;
      await page.clock.fastForward(expiry.getTime() - await page.evaluate(() => Date.now()) + 1);
      await cleared(page, name); held.release(); await held.finished;
      await cleared(page, name); await expect(page.locator('body')).not.toContainText('R1 private draft');
      await page.screenshot({ path: info.outputPath(`cleared-${mode}-${width}.png`), fullPage: true });
    } finally { held.release(); rsc?.release(); await context.close(); await pool.end(); await inspect.end(); }
  });
}

for (const width of [1280, 390]) test(`R1 late FULL save cannot restore an expired editor at ${width}px`, async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'R1 late save'), loc = f.locations[0];
  const admin = await createSupportActor(pool, inspect, f, { label: 'R1 save', mode: 'FULL', actions: ['view', 'settings'], fields: ['locations.settings', 'name', 'location_type', 'timezone', 'currency'], recordTypes: ['locations'] });
  const context = await actorContext(browser, admin), held = gate(), started = gate(); let rsc: Awaited<ReturnType<typeof holdRevalidation>> | undefined;
  try {
    const expiry = (await inspect.query('SELECT ends_at FROM bm.support_grants WHERE id=$1', [admin.supportGrantId])).rows[0].ends_at as Date;
    const page = await context.newPage(), url = `/api/v1/locations/${loc}/settings`;
    await page.setViewportSize({ width, height: 900 }); await page.clock.install({ time: new Date() });
    await page.goto(`/settings?location=${loc}`); await expect(page.getByLabel('Location name', { exact: true })).toBeVisible();
    await page.getByLabel('Location name', { exact: true }).fill('R1 committed before expiry');
    rsc = await holdRevalidation(page);
    await page.route(`**${url}`, route => holdSuccess(route, started, held), { times: 1 });
    await page.getByRole('button', { name: 'Review & save settings', exact: true }).click(); await started.pending;
    await page.clock.fastForward(expiry.getTime() - await page.evaluate(() => Date.now()) + 1);
    await cleared(page, 'R1 committed before expiry'); held.release(); await held.finished; await cleared(page, 'R1 committed before expiry');
    expect((await (await context.request.get(url, { headers })).json()).name).toBe('R1 committed before expiry');
  } finally { held.release(); rsc?.release(); await context.close(); await pool.end(); await inspect.end(); }
});

for (const status of [401, 403]) test(`R1 confirmed ${status} fences an old 200 and requires a new authorized grant for recovery`, async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'R1 denial'), loc = f.locations[0];
  const admin = await createSupportActor(pool, inspect, f, { label: 'R1 denial', mode: 'FULL', actions: ['view', 'settings'], fields: ['locations.settings', 'name', 'location_type', 'timezone', 'currency'], recordTypes: ['locations'] });
  const context = await actorContext(browser, admin), held = gate(), started = gate(); let rsc: Awaited<ReturnType<typeof holdRevalidation>> | undefined;
  try {
    const page = await context.newPage(), url = `/api/v1/locations/${loc}/settings`;
    await page.goto(`/settings?location=${loc}`); const field = page.getByLabel('Location name', { exact: true }); await expect(field).toBeVisible(); const name = await field.inputValue();
    await field.fill('R1 denied draft'); rsc = await holdRevalidation(page);
    await page.route(`**${url}`, route => holdSuccess(route, started, held), { times: 1 });
    await page.getByRole('button', { name: 'Reload current settings', exact: true }).click(); await started.pending;
    await page.route(`**${url}`, route => route.fulfill({ status, json: {} }), { times: 1 });
    await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await cleared(page, name);
    await cleared(page, name); await expect(page.locator('body')).not.toContainText('R1 denied draft');
    rsc.release(); await page.unroute('**/settings?*');
    // Activation requires a fresh technical session, exactly as a new sign-in
    // does. The privileged fixture creates authentication only; approval below
    // still runs as the real tenant owner through the existing database API.
    const sessionId = randomUUID(), sessionToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
    await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at)
      VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp())`, [sessionId, admin.userId, sessionToken]);
    const scope = { mode: 'READ_ONLY' as const, actions: ['view'] as const, fields: ['locations.settings', 'name', 'location_type', 'timezone', 'currency'], recordTypes: ['locations'] as const, startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 3600_000).toISOString() };
    const requested = await db.requestSupportGrant(pool, { sessionId, administratorId: admin.userId, locationIds: [loc], ...scope, idempotencyKey: randomUUID() });
    const approved = await db.approveOrExtendSupportGrant(pool, { sessionId: f.owner.sessionId, grantId: requested.id, expectedVersion: requested.version, ...scope, idempotencyKey: randomUUID() });
    await db.activateSupportGrantSession(pool, { sessionId, grantId: approved.id });
    const renewed = await actorContext(browser, { ...admin, sessionId, sessionToken });
    await context.addCookies(await renewed.cookies()); await renewed.close();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(field).toHaveValue(name); await expect(field).not.toBeEditable();
    held.release(); await held.finished;
    await expect(field).toHaveValue(name); await expect(page.getByRole('button', { name: 'Review & save settings', exact: true })).toHaveCount(0);
  } finally { held.release(); rsc?.release(); await context.close(); await pool.end(); await inspect.end(); }
});

test('R1 already expired delivery and resumed tab clear the whole shell', async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'R1 resume');
  const admin = await createSupportActor(pool, inspect, f, { label: 'R1 resume', mode: 'READ_ONLY', actions: ['view'], fields: ['locations.settings', 'name', 'location_type', 'timezone', 'currency'], recordTypes: ['locations'] });
  const context = await actorContext(browser, admin);
  try {
    const expiry = (await inspect.query('SELECT ends_at FROM bm.support_grants WHERE id=$1', [admin.supportGrantId])).rows[0].ends_at as Date;
    const page = await context.newPage(); await page.clock.install({ time: new Date() });
    await page.goto(`/settings?location=${f.locations[0]}`); await expect(page.getByLabel('Location name', { exact: true })).toBeVisible();
    const rsc = await holdRevalidation(page);
    await page.clock.setSystemTime(new Date(expiry.getTime() + 1)); // Suspend timers, then resume by focus.
    await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await cleared(page, 'R1 resume location A'); rsc.release();
    const delivered = await context.newPage(); await delivered.clock.install({ time: new Date(expiry.getTime() + 1) });
    await delivered.goto(`/settings?location=${f.locations[0]}`); await cleared(delivered, 'R1 resume location A');
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('R1 support location switch discards the previous editor and pending results', async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'R1 switch');
  const admin = await createSupportActor(pool, inspect, f, { label: 'R1 switch', mode: 'FULL', locations: f.locations.slice(0, 2), actions: ['view', 'settings'], fields: ['locations.settings', 'name', 'location_type', 'timezone', 'currency'], recordTypes: ['locations'] });
  const context = await actorContext(browser, admin), held = gate(), started = gate();
  try {
    const page = await context.newPage(), url = `/api/v1/locations/${f.locations[0]}/settings`;
    await page.goto(`/settings?location=${f.locations[0]}`); const field = page.getByLabel('Location name', { exact: true }); await expect(field).toBeVisible();
    await field.fill('R1 old location draft');
    await page.route(`**${url}`, route => holdSuccess(route, started, held), { times: 1 });
    await page.getByRole('button', { name: 'Reload current settings', exact: true }).click(); await started.pending;
    await page.getByLabel('Location', { exact: true }).selectOption(f.locations[1]); await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(field).toHaveValue('R1 switch location B'); held.release(); await held.finished;
    await expect(field).toHaveValue('R1 switch location B'); await expect(field).toBeEditable();
    await expect(page.locator('body')).not.toContainText('R1 old location draft');
  } finally { held.release(); await context.close(); await pool.end(); await inspect.end(); }
});
test('Independent expired support removes protected DOM while expiry revalidation is network-stalled',async({browser},info)=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'Independent expiry network'),loc=f.locations[0];
 const admin=await createSupportActor(pool,inspect,f,{label:'Independent expiry administrator'});
 const endsAt=new Date(Date.now()+12000).toISOString(),scope={mode:'READ_ONLY' as const,actions:['view'] as const,fields:['locations.settings','name','location_type','timezone','currency'],recordTypes:['locations'] as const,startsAt:new Date(Date.now()-60000).toISOString(),endsAt};
 const requested=await db.requestSupportGrant(pool,{sessionId:admin.sessionId,administratorId:admin.userId,locationIds:[loc],...scope,idempotencyKey:randomUUID()});
 const approved=await db.approveOrExtendSupportGrant(pool,{sessionId:f.owner.sessionId,grantId:requested.id,expectedVersion:requested.version,...scope,idempotencyKey:randomUUID()});await db.activateSupportGrantSession(pool,{sessionId:admin.sessionId,grantId:approved.id});
 const context=await actorContext(browser,admin);let release!:()=>void;const held=new Promise<void>(r=>release=r);
 try{const page=await context.newPage();const url=`/api/v1/locations/${loc}/settings`;const initial=page.waitForResponse(r=>r.url().endsWith(url));await page.goto(`/settings?location=${loc}`);expect((await initial).status()).toBe(200);await expect(page.getByLabel('Location name',{exact:true})).toBeVisible();
 await page.route('**/settings?*',async route=>{if(route.request().headers()['rsc']!=='1')return route.continue();await held;await route.abort('failed');});
 const deniedNavigation=page.waitForRequest(r=>new URL(r.url()).pathname==='/settings'&&r.headers()['rsc']==='1');await deniedNavigation;
 expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(endsAt));const direct=await context.request.get(url,{headers});expect(direct.status()).toBe(401);
 await page.screenshot({path:info.outputPath('expired-support-network-loss.png'),fullPage:true});await info.attach('confirmed-expiry.json',{body:JSON.stringify({endsAt,checkedAt:new Date().toISOString(),serverStatus:direct.status(),protectedInputs:await page.getByLabel('Location name',{exact:true}).count(),protectedValue:await page.getByLabel('Location name',{exact:true}).count() ? await page.getByLabel('Location name',{exact:true}).inputValue() : null}),contentType:'application/json'});
 await expect(page.getByLabel('Location name',{exact:true})).toHaveCount(0);
 }finally{release();await context.close();await pool.end();await inspect.end();}
});
