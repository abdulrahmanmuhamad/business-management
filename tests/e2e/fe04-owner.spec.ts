import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import * as db from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, createSupportActor, inspectionPool, runtimePool, mutationHeaders, withInspectionTenant } from './bm013-http-helpers';

const readHeaders = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
const formHeading = (page: Page, heading: string) => page.locator('form').filter({ has: page.getByRole('heading', { name: heading, exact: true }) });
async function otp(page: Page, email: string) {
  await page.goto('/sign-in'); await page.getByLabel('Email address').fill(email); await page.getByRole('button', { name: 'Send one-time code' }).click();
  await expect(page.getByText('A one-time code was sent')).toBeVisible();
  const response = await page.request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` } });
  expect(response.status()).toBe(200); const captured = await response.json() as { otp: string };
  await page.getByLabel('One-time code').fill(captured.otp); await page.getByRole('button', { name: 'Verify and sign in' }).click(); await expect(page).not.toHaveURL(/sign-in$/u);
}

test('FE04 genuine OTP/passkey owner creates enrollment, entity and location, saves settings and approves/revokes scoped support', async ({ browser }, info) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'fe04-owner-auth');
  const context = await browser.newContext(), page = await context.newPage();
  const email = (await inspect.query<{ email: string }>('SELECT email FROM bm_auth.users WHERE id=$1', [target.owner.userId])).rows[0]?.email;
  if (!email) throw Error('Missing synthetic owner email');
  const cdp = await context.newCDPSession(page); await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  try {
    await otp(page, email); await page.goto('/account/security'); await page.getByRole('button', { name: 'Register a passkey' }).click(); await expect(page.getByText('Passkey registered.')).toBeVisible();
    await page.getByRole('button', { name: 'Sign out and revoke this session' }).click(); await page.getByRole('button', { name: 'Continue with a passkey' }).click(); await expect(page).not.toHaveURL(/sign-in$/u);
    await page.goto(`/administration?location=${target.locations[0]}&view=people`);
    const invites = page.locator('#invitations'); await invites.locator('summary').click(); await page.getByLabel('Exact recipient email').fill(`fe04-invite-${randomUUID()}@example.invalid`);
    await page.getByRole('button', { name: 'Continue', exact: true }).click(); await expect(page.getByText('No location assignment or permission is submitted with this invitation.')).toBeVisible(); await page.getByRole('button', { name: 'Continue', exact: true }).click();
    const createdInvite = page.waitForResponse(response => response.url().endsWith('/api/v1/enrollment-invitations') && response.request().method() === 'POST'); await page.getByRole('button', { name: 'Create Invitation' }).click(); expect((await createdInvite).status()).toBe(201);
    await expect(invites.locator('summary')).toHaveText('Invitations — 1 pending'); await expect(page.getByLabel('Private invitation link — copy now')).toHaveValue(/\/enroll#token=/u);
    const originalLink=await page.getByLabel('Private invitation link — copy now').inputValue();
    await page.getByRole('button',{name:'Rotate Link',exact:true}).click();await expect(page.getByText('Invitation rotated. The previous link is invalid.')).toBeVisible();expect(await page.getByLabel('Private invitation link — copy now').inputValue()).not.toBe(originalLink);await expect(invites.locator('summary')).toHaveText('Invitations — 1 pending');
    await page.getByRole('button', { name: 'Revoke', exact: true }).click(); await expect(invites.locator('summary')).toHaveText('Invitations — 0 pending');
    await page.goto(`/administration?location=${target.locations[0]}&view=entities`); await page.getByText('Create legal entity', { exact: true }).click();
    await page.getByLabel('Legal entity name').fill('Synthetic FE04 new entity'); await formHeading(page, 'Create Legal Entity').getByRole('button', { name: 'Create Legal Entity' }).click(); await expect(page.getByText('Legal entity created.', { exact: true })).toBeVisible();
    await page.goto(`/administration?location=${target.locations[0]}&view=locations`); await page.getByText('Create location', { exact: true }).click();
    await page.getByRole('combobox', { name: 'Legal entity', exact: true }).selectOption({ label: 'Synthetic FE04 new entity' }); await page.getByLabel('Location name', { exact: true }).fill('Synthetic FE04 new restaurant'); await page.getByRole('combobox', { name: 'Location type', exact: true }).selectOption('restaurant');
    const createdLocation = page.waitForResponse(response => response.url().endsWith('/api/v1/locations') && response.request().method() === 'POST'); await page.getByRole('button', { name: 'Create And Open Location' }).click(); const result = await createdLocation; expect(result.status()).toBe(200); const location = await result.json() as { id: string };
    await page.goto(`/settings?location=${location.id}`); await page.getByLabel('Location name', { exact: true }).fill('Synthetic FE04 renamed restaurant'); await page.getByRole('button', { name: 'Review & save settings', exact: true }).click(); await expect(page.getByText('Settings saved and verified from the server. Historical records are preserved.')).toBeVisible();
    const persisted = await page.request.get(`/api/v1/locations/${location.id}/settings`, { headers: readHeaders }); expect(persisted.status()).toBe(200); expect(await persisted.json()).toMatchObject({ name: 'Synthetic FE04 renamed restaurant', currency: 'USD', currency_precision: 2 });
    const administrator = await createSupportActor(pool, inspect, target, { label: 'Synthetic FE04 technician' });
    const grant = await db.requestSupportGrant(pool, { sessionId: administrator.sessionId, administratorId: administrator.userId, locationIds: [target.locations[0]], actions: ['view'], fields: ['operations.*'], startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 600_000).toISOString(), mode: 'READ_ONLY', recordTypes: ['operations'], idempotencyKey: randomUUID() });
    await page.goto(`/administration?location=${target.locations[0]}&view=support`); const support = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Support Grants', exact: true }) });
    const approval = page.waitForResponse(response => response.url().includes('/approval') && response.request().method() === 'POST'); await support.getByRole('button', { name: 'Approve', exact: true }).click(); expect((await approval).status()).toBe(200);
    await expect(support.getByRole('button', { name: 'Revoke', exact: true })).toBeVisible(); const revocation = page.waitForResponse(response => response.url().includes('/revoke') && response.request().method() === 'POST'); await support.getByRole('button', { name: 'Revoke', exact: true }).click(); expect((await revocation).status()).toBe(200);
    const supportRows = await inspect.query('SELECT status,mode,locations,public_fields FROM bm.support_grants WHERE tenant_id=$1 AND id=$2', [target.tenantId, grant.id]); expect(supportRows.rows[0]).toMatchObject({ status: 'revoked', mode: 'READ_ONLY', locations: [target.locations[0]], public_fields: ['operations.*'] });
    writeFileSync(info.outputPath('persistence.json'), JSON.stringify({ location: location.id, support: supportRows.rows, auth: 'genuine OTP capture + verified virtual WebAuthn registration and sign-in' }, null, 2));
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('FE04 person-centered assignment, exact grant, preset, membership and revocation persist independently', async ({ browser }, info) => {
  test.setTimeout(60_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Synthetic FE04 people');
  const employee = await createTenantActor(pool, target, 'employee', [target.locations[0]], 'Synthetic Nadia Very Long Family Name');
  const context = await actorContext(browser, target.owner), page = await context.newPage();
  try {
    await page.goto(`/administration?location=${target.locations[0]}&view=people`); const row = page.getByRole('row').filter({ hasText: 'Synthetic Nadia' }); await expect(row).toHaveCount(1); await row.getByRole('button', { name: 'Manage access' }).click(); const panel = page.getByRole('dialog', { name: 'Manage access' });
    await expect(panel.getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled(); await panel.getByRole('combobox', { name: 'Assignment state', exact: true }).selectOption('inactive'); await panel.getByRole('button', { name: 'Review assignment', exact: true }).click(); await expect(panel.getByRole('region', { name: 'Review changes' })).toContainText('inactive'); await panel.getByRole('button', { name: 'Save reviewed change' }).click(); await expect(panel.getByRole('button', { name: 'Save reviewed change' })).toHaveCount(0); await expect(panel.getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled();
    await expect(panel.getByRole('combobox', { name: 'Assignment state', exact: true })).toHaveValue('inactive'); expect((await inspect.query('SELECT status,version FROM bm.employee_location_assignments WHERE id=$1', [employee.employeeLocationIds[0]])).rows).toEqual([{ status: 'inactive', version: 2 }]);
    await panel.getByRole('combobox', { name: 'Assignment state', exact: true }).selectOption('active'); await panel.getByRole('button', { name: 'Review assignment', exact: true }).click(); await panel.getByRole('button', { name: 'Save reviewed change' }).click(); await expect(panel.getByRole('button', { name: 'Save reviewed change' })).toHaveCount(0); await expect(panel.getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled(); await expect(panel.getByRole('combobox', { name: 'Assignment state', exact: true })).toHaveValue('active');
    await panel.getByText('Advanced delegation', { exact: true }).click(); const grantForm = panel.locator('form').filter({ has: page.locator('select[name=feature]') }); await grantForm.getByRole('combobox', { name: 'Module', exact: true }).selectOption('financial_reports'); await grantForm.getByLabel('View', { exact: true }).check(); await grantForm.getByRole('combobox', { name: 'Field scope', exact: true }).selectOption('reports.*'); await grantForm.getByRole('button', { name: 'Review grant' }).click(); await panel.getByRole('button', { name: 'Save reviewed change' }).click(); await expect(panel.getByRole('button', { name: 'Save reviewed change' })).toHaveCount(0); await expect(panel.getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled(); await expect(panel.getByRole('button', { name: 'Save reviewed change' })).toHaveCount(0);
    const actual = await inspect.query('SELECT actions,fields,can_delegate,location_id FROM bm.permission_grants WHERE membership_id=$1 AND feature=$2 AND revoked_at IS NULL', [employee.membershipId, 'financial_reports']); expect(actual.rows).toEqual([{ actions: ['view'], fields: ['reports.*'], can_delegate: false, location_id: target.locations[0] }]);
    await panel.locator('summary').filter({ hasText: /^Operational reports$/u }).click(); const reportDetails = panel.locator('details').filter({ has: page.locator('summary').filter({ hasText: /^Operational reports$/u }) }); await reportDetails.getByRole('button', { name: 'Review revocation' }).click(); await panel.getByRole('button', { name: 'Save reviewed change' }).click(); await expect(panel.getByRole('button', { name: 'Save reviewed change' })).toHaveCount(0); await expect(panel.getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled(); await expect(reportDetails.getByRole('button', { name: 'Review revocation' })).toHaveCount(0);
    await panel.getByRole('combobox', { name: 'Selected location', exact: true }).selectOption(target.locations[1]); await expect(panel.getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled(); await panel.getByRole('button', { name: 'Review assignment', exact: true }).click(); await expect(panel.getByRole('region', { name: 'Review changes' })).toContainText('location B'); await panel.getByRole('button', { name: 'Save reviewed change' }).click(); await expect(panel.getByRole('button', { name: 'Save reviewed change' })).toHaveCount(0); await expect(panel.getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled();
    await expect(panel.getByText('Synthetic FE04 people location B · employee · active', { exact: true })).toBeVisible();
    const assignments = await inspect.query('SELECT location_id,status FROM bm.employee_location_assignments WHERE employee_membership_id=$1 ORDER BY location_id', [employee.membershipId]); expect(assignments.rowCount).toBe(2);
    await panel.getByText('Advanced delegation', { exact: true }).click(); await panel.getByRole('button', { name: 'Review preset' }).click(); await expect(panel.getByRole('region', { name: 'Review changes' })).toContainText('Operations view, create, edit and cancel'); await panel.getByRole('button', { name: 'Save reviewed change' }).click(); await expect(panel.getByRole('button', { name: 'Save reviewed change' })).toHaveCount(0); await expect(panel.getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled();
    await panel.getByRole('combobox', { name: 'Membership state', exact: true }).selectOption('suspended'); await panel.getByRole('button', { name: 'Review membership change' }).click(); await panel.getByRole('button', { name: 'Save reviewed change' }).click(); await expect(panel.getByRole('button', { name: 'Save reviewed change' })).toHaveCount(0); await expect(panel.getByRole('combobox', { name: 'Membership state', exact: true })).toHaveValue('suspended');
    expect((await inspect.query('SELECT status,version FROM bm.tenant_memberships WHERE id=$1', [employee.membershipId])).rows).toEqual([{status:'suspended',version:2}]);

    await page.screenshot({ path: info.outputPath('person-panel.png'), fullPage: true }); await panel.getByRole('button', { name: 'Close', exact: true }).click(); await expect(panel).toHaveCount(0);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

for (const width of [390, 440, 768, 1280, 1440]) test(`FE04 populated owner overview, people, locations and keyboard panel at ${width}px`, async ({ browser }, info) => {
  test.setTimeout(60_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic FE04 visual');
  await createTenantActor(pool, target, 'employee', [target.locations[0], target.locations[1]], 'Synthetic Maya'); await createTenantActor(pool, target, 'manager', [target.locations[1]], 'Synthetic Omar');
  const context = await actorContext(browser, target.owner), page = await context.newPage(); await page.setViewportSize({ width, height: 960 });
  try {
    await page.goto('/?location=all'); await expect(page.getByRole('heading', { name: 'The whole business. One clear view.' })).toBeVisible(); await expect(page.getByRole('button', { name: 'Refresh overview', exact: true })).toBeEnabled();
    expect(await page.locator('.owner-table tbody tr').count()).toBe(3); await page.screenshot({ path: info.outputPath(`overview-${width}.png`), fullPage: true });
    const drill = page.getByRole('link', { name: 'Open workspace →' }).first(); await expect(drill).toHaveAttribute('href', /\/operations\?location=[\da-f-]+&date=\d{4}-\d{2}-\d{2}/u);
    await page.goto(`/administration?location=${target.locations[0]}&view=people`); await expect(page.getByRole('button', { name: 'Manage access' })).toHaveCount(3); await expect(page.locator('#invitations')).not.toHaveAttribute('open'); await page.screenshot({ path: info.outputPath(`people-${width}.png`), fullPage: true });
    await page.getByRole('row').filter({ hasText: 'Synthetic Maya' }).getByRole('button', { name: 'Manage access' }).click(); const panel = page.getByRole('dialog', { name: 'Manage access' }); await expect(panel.getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled(); await expect(panel.locator('details').filter({ has: page.locator('summary').filter({ hasText: /^Advanced delegation$/u }) })).not.toHaveAttribute('open');
    for (let index = 0; index < 18; index++) { await page.keyboard.press('Tab'); expect(await panel.evaluate(element => element.contains(document.activeElement))).toBe(true); }
    await panel.evaluate(element => { element.scrollTop = 0; }); const bounds=await panel.boundingBox(); expect(bounds?.x).toBeGreaterThanOrEqual(0); expect(bounds?.y).toBe(0); await page.screenshot({ path: info.outputPath(`panel-${width}.png`) }); await page.keyboard.press('Escape'); await expect(panel).toHaveCount(0); await expect(page.getByRole('row').filter({hasText:'Synthetic Maya'}).getByRole('button',{name:'Manage access'})).toBeFocused();
    await page.goto(`/administration?location=${target.locations[0]}&view=locations`); await expect(page.getByRole('link', { name: 'Open workspace', exact: true })).toHaveCount(3); await expect(page.getByText('Loading current configuration…',{exact:true})).toHaveCount(0); await expect(page.getByText('Configuration unavailable under current authority.',{exact:true})).toHaveCount(0); await page.screenshot({ path: info.outputPath(`locations-${width}.png`), fullPage: true }); if(width===1440){await context.storageState({path:info.outputPath('visual-state.json')});writeFileSync(info.outputPath('visual-scope.json'),JSON.stringify({location:target.locations[0]}));}
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  } finally { await context.close(); await pool.end(); }
});

test('FE04 manager and limited partner controls retain exact location boundaries', async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Synthetic FE04 negative');
  const manager = await createTenantActor(pool, target, 'manager', [target.locations[0]], 'Synthetic bounded manager'); const partner = await createTenantActor(pool, target, 'partner', [], 'Synthetic limited partner');
  const grants = await inspect.query('SELECT id,version FROM bm.permission_grants WHERE membership_id=$1 AND revoked_at IS NULL', [partner.membershipId]); for (const grant of grants.rows) await db.revokePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, grantId: grant.id, expectedVersion: grant.version, idempotencyKey: randomUUID() });
  const contexts = [];
  try { for (const actor of [manager, partner]) {
    const context = await actorContext(browser, actor); contexts.push(context); const page = await context.newPage();
    await page.goto(`/administration?location=${target.locations[0]}&view=people`); await expect(page.getByRole('button', { name: 'Manage access' })).toHaveCount(0);
    const denied = await page.request.post('/api/v1/legal-entities', { headers: mutationHeaders(), data: { name: 'Forbidden entity' } }); expect(denied.ok()).toBe(false);
    const crossLocation = await page.request.get(`/api/v1/locations/${target.locations[1]}/access-setup?collection=assignments&limit=100`, { headers: readHeaders }); expect(crossLocation.ok()).toBe(false);
  } } finally { await Promise.all(contexts.map(context => context.close())); await pool.end(); await inspect.end(); }
});

test('FE04 complete authorized scope covers more than ten locations without first-page totals', async ({ browser }) => {
  test.setTimeout(60_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Synthetic FE04 pages');
  await withInspectionTenant(inspect, target.tenantId, async client => { for (let index = 0; index < 8; index++) await client.query("INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff) VALUES($1,$2,$3,$4,'restaurant','UTC','USD',2,'22:00','00:00')", [target.tenantId, randomUUID(), target.legalEntityId, `Synthetic additional location ${index}`]); });
  const context = await actorContext(browser, target.owner), page = await context.newPage();
  try { const lastRead = page.waitForResponse(response => response.url().includes('/dashboard-period?from_date=') && response.url().endsWith(new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date()))); await page.goto('/?location=all'); await lastRead; await expect(page.getByRole('button', { name: 'Refresh overview', exact: true })).toBeEnabled(); await expect(page.locator('.owner-table tbody tr')).toHaveCount(11); expect(await page.locator('.owner-stats article').first().locator('strong').textContent()).toBe('11'); }
  finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('FE04 conflict and committed-save readback failure require refresh without replay', async ({ browser }, info) => {
  test.setTimeout(60_000);
  const pool=runtimePool(),inspect=inspectionPool(),target=await createHttpTenant(pool,'Synthetic FE04 recovery');
  const member=await createTenantActor(pool,target,'employee',[target.locations[0]],'Recovery person');
  const context=await actorContext(browser,target.owner),page=await context.newPage();
  try {
    await page.goto(`/administration?location=${target.locations[0]}&view=people`); await page.getByRole('row').filter({hasText:'Recovery person'}).getByRole('button',{name:'Manage access'}).click(); const panel=page.getByRole('dialog',{name:'Manage access'});
    await expect(panel.getByRole('button',{name:'Review assignment',exact:true})).toBeEnabled();
    await panel.getByRole('combobox',{name:'Assignment state',exact:true}).selectOption('inactive'); await panel.getByRole('button',{name:'Review assignment',exact:true}).click();
    await db.changeLocationAssignment(pool,{tenantId:target.tenantId,actorUserId:target.owner.userId,assignmentId:member.employeeLocationIds[0] as string,role:'employee',status:'active',activeFrom:'2020-01-01',expectedVersion:1,idempotencyKey:randomUUID()});
    let mutations=0;page.on('request',request=>{if(request.method()==='PATCH'&&request.url().includes('/location-assignments/'))mutations++;});
    const conflict=page.waitForResponse(response=>response.request().method()==='PATCH'&&response.url().includes('/location-assignments/'));await panel.getByRole('button',{name:'Save reviewed change'}).click();expect((await conflict).status()).toBe(409);
    await expect(panel.getByRole('status')).toContainText('State changed.');expect(mutations).toBe(1);expect((await inspect.query('SELECT status,version FROM bm.employee_location_assignments WHERE id=$1',[member.employeeLocationIds[0]])).rows).toEqual([{status:'active',version:2}]);
    await panel.getByRole('button',{name:'Refresh current access'}).click();await expect(panel.getByRole('button',{name:'Review assignment',exact:true})).toBeEnabled();
    await panel.getByRole('combobox',{name:'Assignment state',exact:true}).selectOption('inactive');await panel.getByRole('button',{name:'Review assignment',exact:true}).click();
    await page.route('**/administration/discovery?kind=membership&limit=50',route=>route.fulfill({status:503,json:{error:'UNAVAILABLE'}}),{times:1});
    const saved=page.waitForResponse(response=>response.request().method()==='PATCH'&&response.url().includes('/location-assignments/'));await panel.getByRole('button',{name:'Save reviewed change'}).click();expect((await saved).status()).toBe(200);
    await expect(panel.getByRole('status').filter({hasText:'command saved, but readback failed'})).toContainText('command saved, but readback failed');expect(mutations).toBe(2);await expect(panel.getByRole('button',{name:'Save reviewed change'})).toHaveCount(0);
    expect((await inspect.query('SELECT status,version FROM bm.employee_location_assignments WHERE id=$1',[member.employeeLocationIds[0]])).rows).toEqual([{status:'inactive',version:3}]);
    await panel.getByRole('button',{name:'Refresh current access'}).click();await expect(panel.getByRole('button',{name:'Review assignment',exact:true})).toBeEnabled();await expect(panel.getByRole('combobox',{name:'Assignment state',exact:true})).toHaveValue('inactive');expect(mutations).toBe(2);
    await panel.getByRole('combobox',{name:'Assignment state',exact:true}).selectOption('active');await panel.getByRole('button',{name:'Review assignment',exact:true}).click();
    await page.route('**/administration/discovery?kind=membership&limit=50',route=>route.fulfill({status:503,json:{error:'UNAVAILABLE'}}),{times:1});await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(panel.getByRole('button',{name:'Save reviewed change'})).toBeDisabled();await expect(panel.getByRole('region',{name:'Review changes'})).toContainText('active');expect(mutations).toBe(2);
    await panel.getByRole('button',{name:'Refresh current access'}).click();await expect(panel.getByRole('button',{name:'Review assignment',exact:true})).toBeEnabled();await expect(panel.getByRole('combobox',{name:'Assignment state',exact:true})).toHaveValue('inactive');expect(mutations).toBe(2);
    await page.screenshot({path:info.outputPath('recovered-access.png')});
  }finally{await context.close();await pool.end();await inspect.end();}
});

test('FE04 existing verified account and operational category persist through their supported forms',async({browser})=>{
  const pool=runtimePool(),inspect=inspectionPool(),target=await createHttpTenant(pool,'Synthetic FE04 existing');const email=`fe04-existing-${randomUUID()}@example.invalid`;const user=await db.provisionIdentity(pool,{email,name:'Synthetic Existing Person',emailVerified:true});
  const context=await actorContext(browser,target.owner),page=await context.newPage();
  try{
    await page.goto(`/administration?location=${target.locations[0]}&view=people`);await page.locator('summary').filter({hasText:/^Add an existing verified account$/u}).click();await page.getByLabel('Exact account email').fill(email);await page.getByRole('button',{name:'Find account',exact:true}).click();await page.getByRole('button',{name:'Add reviewed account'}).click();await expect(page.getByText('Membership saved. Configure location assignments in Manage access.')).toBeVisible();await expect(page.getByRole('row').filter({hasText:'Synthetic Existing Person'})).toHaveCount(1);
    expect((await inspect.query('SELECT role,status FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2',[target.tenantId,user])).rows).toEqual([{role:'employee',status:'active'}]);
    await page.goto(`/administration?location=${target.locations[0]}&view=modules`);await page.getByLabel('New category label').fill('Synthetic FE04 category');await page.getByRole('button',{name:'Create Category',exact:true}).click();await expect(page.getByText('Sales category created.',{exact:true})).toBeVisible();await page.reload();await expect(page.getByText('Synthetic FE04 category',{exact:true})).toBeVisible();
  }finally{await context.close();await pool.end();await inspect.end();}
});

test('FE04 denied People refresh fences held old responses and location switches',async({browser})=>{
  const pool=runtimePool(),target=await createHttpTenant(pool,'Synthetic FE04 fence');await createTenantActor(pool,target,'employee',[target.locations[0]],'Fenced person');
  const context=await actorContext(browser,target.owner),page=await context.newPage();
  let release:()=>void=()=>{};const gate=new Promise<void>(resolve=>{release=resolve;});
  try{
    await page.goto(`/administration?location=${target.locations[0]}&view=people`);await expect(page.getByRole('button',{name:'Manage access'})).toHaveCount(2);
    let reached:()=>void=()=>{};const held=new Promise<void>(resolve=>{reached=resolve;});
    let intercepted=0;let delivered:()=>void=()=>{};const completed=new Promise<void>(resolve=>{delivered=resolve;});
    await page.route('**/administration/discovery?kind=membership&limit=50',async route=>{intercepted++;if(intercepted===1){const response=await route.fetch({headers:{...route.request().headers(),...readHeaders}});expect(response.status()).toBe(200);reached();await gate;await route.fulfill({response});delivered();}else if(intercepted===2)await route.fulfill({status:403,json:{error:'forbidden'}});else await route.continue();});
    await page.getByRole('button',{name:'Refresh people'}).click();await held;
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await expect(page.getByRole('alert').filter({hasText:'People access denied'})).toContainText('denied or revoked');release();await completed;await expect(page.getByRole('button',{name:'Manage access'})).toHaveCount(0);
    await page.getByRole('button',{name:'Refresh people'}).click();await expect(page.getByRole('button',{name:'Manage access'})).toHaveCount(2);
    await page.getByRole('row').filter({hasText:'Fenced person'}).getByRole('button',{name:'Manage access'}).click();const panel=page.getByRole('dialog',{name:'Manage access'});await expect(panel.getByRole('button',{name:'Review assignment',exact:true})).toBeEnabled();await panel.getByRole('combobox',{name:'Selected location',exact:true}).selectOption(target.locations[1]);await expect(panel.getByRole('button',{name:'Review assignment',exact:true})).toBeEnabled();await expect(panel.locator('form').filter({has:page.locator('select[name=role]')}).last()).toContainText('location B');
    await page.keyboard.press('Escape');await expect(page.getByRole('row').filter({hasText:'Fenced person'}).getByRole('button',{name:'Manage access'})).toBeFocused();
  }finally{release();await context.close();await pool.end();}
});

test('FE04 overview matches authorized source checks and retained drill-through, Documents sends nothing',async({browser},info)=>{
  test.setTimeout(60_000);
  const pool=runtimePool(),target=await createHttpTenant(pool,'Synthetic FE04 source');const context=await actorContext(browser,target.owner),page=await context.newPage();
  try{
    const source:Record<string,unknown>[]=[];page.on('response',async response=>{if(response.ok()&&response.url().includes('/dashboard-period?from_date='))source.push(...(await response.json()).items);});
    await page.goto('/?location=all');await expect(page.getByRole('button',{name:'Refresh overview',exact:true})).toBeEnabled();
    const stats=page.locator('.owner-stats article strong');const dates=Number(new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date()).slice(-2));expect(source.length).toBe(dates*3);await expect(stats.nth(1)).toHaveText(String(source.length));await expect(stats.nth(2)).toHaveText(String(source.filter(item=>item.completeness==='complete').length));
    const needs=source.filter(item=>['pos','pnc','fuel','ebt','lottery'].some(key=>['missing','incomplete','stale','unavailable'].includes(String((item[key] as {state:string}).state))));await expect(stats.nth(3)).toHaveText(String(needs.length));
    const drill=page.locator('.owner-attention details').first();await drill.locator('summary').click();const link=drill.getByRole('link').first();const href=await link.getAttribute('href');expect(href).toMatch(/location=.*&date=.*&module=/u);await link.click();await expect(page).toHaveURL(`http://localhost:3100${href}`);await expect(page.locator('main h1').first()).toBeVisible();
    await page.goto(`/administration?location=${target.locations[0]}&view=modules`);let writes=0;page.on('request',request=>{if(request.method()==='POST'&&request.url().includes('/api/v1/'))writes++;});await expect(page.getByText(/Coming soon/u)).toHaveCount(0);await expect(page.getByRole('form',{name:/^Shift-only entry/u})).toBeVisible();expect(writes).toBe(0);
    writeFileSync(info.outputPath('overview-proof.json'),JSON.stringify({locationDays:source.length,complete:source.filter(item=>item.completeness==='complete').length,attention:needs.length,drill:href},null,2));
  }finally{await context.close();await pool.end();}
});

test('FE04 owner reuses team workspaces and retains reports and personal destinations',async({browser})=>{
  const pool=runtimePool(),target=await createHttpTenant(pool,'Synthetic FE04 reuse');await createTenantActor(pool,target,'employee',[target.locations[0]],'Synthetic reusable team');const context=await actorContext(browser,target.owner),page=await context.newPage();
  try{
    await page.goto(`/schedule?location=${target.locations[0]}`);await expect(page.locator('.team-calendar')).toHaveCount(1);await expect(page.getByRole('navigation',{name:'Team',exact:true})).toBeVisible();
    await page.goto(`/workforce?location=${target.locations[0]}`);await expect(page.locator('main h1').first()).toBeVisible();await expect(page.getByRole('heading',{name:'Own Time Logs',exact:true})).toHaveCount(0);await expect(page.getByRole('heading',{name:'Own Unscheduled Work',exact:true})).toHaveCount(0);
    for(const route of ['/pay','/reports','/workspace']){await page.goto(`${route}?location=${target.locations[0]}`);await expect(page.locator('main h1').first()).toBeVisible();}
    await expect(page.getByRole('navigation',{name:'Primary navigation',exact:true}).getByRole('link',{name:'My workspace',exact:true})).toHaveCount(1);
  }finally{await context.close();await pool.end();}
});
