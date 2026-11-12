import {randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {expect,test,type Page,type BrowserContext} from '@playwright/test';
import * as db from '../../packages/database/dist/index.js';
import {actorContext,createHttpTenant,createTenantActor,createSupportActor,grantPermission,inspectionPool,mutationHeaders,runtimePool,type HttpActor} from './bm013-http-helpers.js';
import type ExcelTypes from '../../apps/web/node_modules/exceljs';
const webRequire=createRequire(new URL('../../apps/web/package.json',import.meta.url)),ExcelJS=webRequire('exceljs') as typeof ExcelTypes;
const headers={origin:'http://localhost:3100','sec-fetch-site':'same-origin'};
async function publish(context:BrowserContext,location:string,from='2026-01-01',through=from){
 const response=await context.request.post('/api/v1/reports',{headers:mutationHeaders(),data:{location_ids:[location],period:from===through?'daily':'custom',from_date:from,through_date:through,format:'json'}});expect(response.status(),await response.text()).toBe(202);
 const receipt=await response.json();let id='';await expect.poll(async()=>{const r=await context.request.get(`/api/v1/reports/operations/${receipt.operation_id}`,{headers});expect(r.status()).toBe(200);const s=await r.json();id=s.report_id;return s.state;}).toBe('available');return id;
}
async function otp(page:Page,inspect:db.DatabasePool,actor:HttpActor){
 const email=String((await inspect.query('SELECT email FROM bm_auth.users WHERE id=$1',[actor.userId])).rows[0]?.email);
 await page.goto('/sign-in');await page.getByLabel('Email address').fill(email);await page.getByRole('button',{name:'Send one-time code'}).click();await expect(page.getByText('A one-time code was sent')).toBeVisible();
 const capture=await page.request.get(`/api/test/otp?email=${encodeURIComponent(email)}`,{headers:{authorization:`Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}`}});expect(capture.status()).toBe(200);
 await page.getByLabel('One-time code').fill((await capture.json()).otp);await page.getByRole('button',{name:'Verify and sign in'}).click();await expect(page).not.toHaveURL(/\/sign-in$/u);return email;
}
const reportUrl=(location:string,id:string)=>`/reports?location=${location}&period=daily&from=2026-01-01&through=2026-01-01&revision=${id}`;
for(const width of [1280,390]){
 test(`BM-027B R1 ${width}px rejects the exact absent Latin glyph safely and preserves selection and alternate exports`,async({browser},info)=>{
  const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'r1-absent-glyph'),context=await actorContext(browser,f.owner),page=await context.newPage(),loc=f.locations[0],name='North \uA7CB Depot';
  try{
   await page.setViewportSize({width,height:844});
   const settings=await db.getLocationSettings(pool,{sessionId:f.owner.sessionId,locationId:loc});
   await db.updateLocationSettings(pool,{sessionId:f.owner.sessionId,locationId:loc,command:{expected_version:settings.version,name},idempotencyKey:randomUUID()});
   const id=await publish(context,loc),url=reportUrl(loc,id),rows=await context.request.get(`/api/v1/reports/${id}/rows`,{headers});
   expect((await rows.json()).items[0].location_name).toBe(name);
   await page.goto(url);await expect(page.getByRole('article')).toBeVisible();let downloads=0;page.on('download',()=>{downloads++;});
   const responsePromise=page.waitForResponse(r=>r.url().endsWith(`/reports/${id}/download?format=pdf`));
   await page.getByRole('button',{name:'Download PDF',exact:true}).click();const response=await responsePromise;
   expect(response.status()).toBe(422);expect(response.headers()['content-type']).toContain('application/json');expect(response.headers()['cache-control']).toBe('no-store, private');expect(response.headers()['content-disposition']).toBeUndefined();
   const failure=await response.json();expect(failure).toEqual({code:'PDF_TEXT_UNSUPPORTED',request_id:expect.stringMatching(/^[0-9a-f-]{36}$/u),message:'The requested report is unavailable.'});
   await expect(page.getByRole('status')).toHaveText('PDF export cannot display some report characters accurately. Your selected report is preserved. Download XLSX, CSV or Print view instead.');
   expect(downloads).toBe(0);await expect(page).toHaveURL(new RegExp(`revision=${id}$`));await expect(page.getByRole('article')).toContainText(name);await expect(page.getByRole('button',{name:'Download PDF',exact:true})).toBeEnabled();
   await page.screenshot({path:info.outputPath('safe-failure.png'),fullPage:true});
   for(const format of ['CSV','XLSX','Print view']){
    const event=page.waitForEvent('download');await page.getByRole('button',{name:format==='Print view'?format:`Download ${format}`,exact:true}).click();const download=await event;expect(await download.failure()).toBeNull();
    const path=info.outputPath(`alternate.${format==='Print view'?'html':format.toLowerCase()}`);await download.saveAs(path);const bytes=readFileSync(path);
    if(format==='XLSX'){const workbook=new ExcelJS.Workbook();await workbook.xlsx.load(new Uint8Array(bytes).buffer);expect(workbook.getWorksheet('Operational report')?.getCell('A2').value).toBe(name);}
    else expect(bytes.toString('utf8')).toContain(name);
   }
   await page.getByRole('button',{name:'Refresh / retry',exact:true}).click();await expect(page.getByRole('article')).toContainText(name);expect(new URL(page.url()).searchParams.get('revision')).toBe(id);
   writeFileSync(info.outputPath('failure.json'),JSON.stringify({name,codepoints:Array.from(name,c=>c.codePointAt(0)),id,failure,downloads},null,2));
  }finally{await Promise.all([context.close(),pool.end(),inspect.end()]);}
 });
 test(`BM-027B R1 ${width}px downloads supported mixed long Latin Greek Cyrillic text with embedded glyphs and exact amounts`,async({browser},info)=>{
  const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'r1-supported-glyphs'),context=await actorContext(browser,f.owner),page=await context.newPage(),loc=f.locations[0];
  const name='North café cafe\u0301 Ångström Łódź Œuvre Straße ẞ ǅ ǽ Αθήνα Москва Й ё “Depot” — '+ 'ÉŁ '.repeat(25)+'South';
  try{
   await page.setViewportSize({width,height:844});const settings=await db.getLocationSettings(pool,{sessionId:f.owner.sessionId,locationId:loc});
   await db.updateLocationSettings(pool,{sessionId:f.owner.sessionId,locationId:loc,command:{expected_version:settings.version,name},idempotencyKey:randomUUID()});
   for(const units of ['9223372036854775807','9223372036854775807','9007199254740993'])await db.createSafeDrop(pool,{sessionId:f.owner.sessionId,locationId:loc,occurredAt:'2026-01-01T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:units},idempotencyKey:randomUUID()});
   const id=await publish(context,loc),rows=await context.request.get(`/api/v1/reports/${id}/rows`,{headers}),payload=await rows.json();expect(payload.items[0].location_name).toBe(name);
   await page.goto(reportUrl(loc,id));await expect(page.getByRole('article')).toContainText(name);
   const event=page.waitForEvent('download'),responsePromise=page.waitForResponse(r=>r.url().endsWith(`/reports/${id}/download?format=pdf`));await page.getByRole('button',{name:'Download PDF',exact:true}).click();const download=await event,response=await responsePromise;
   expect(response.status()).toBe(200);expect(response.headers()['content-type']).toBe('application/pdf');expect(await download.failure()).toBeNull();const path=info.outputPath('supported.pdf');await download.saveAs(path);const bytes=readFileSync(path);expect(bytes.toString('latin1')).toContain('/FontFile2');
   const pdfRequire=createRequire(new URL('../../packages/integrations/package.json',import.meta.url)),pdfjs=await import(pathToFileURL(pdfRequire.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href),task=pdfjs.getDocument({data:new Uint8Array(bytes),useSystemFonts:false}),pdf=await task.promise;const pages:string[]=[];
   try{for(let n=1;n<=pdf.numPages;n++){const p=await pdf.getPage(n),content=await p.getTextContent();let text='';for(const item of content.items){if('str' in item){text+=item.str;expect(item.str).not.toContain('\u0000');expect(item.transform[4]).toBeGreaterThanOrEqual(29);expect(item.transform[4]+item.width).toBeLessThanOrEqual(813);expect(item.transform[5]).toBeGreaterThanOrEqual(item.str.startsWith('Operational report · Revision')?15:42);expect(item.transform[5]).toBeLessThanOrEqual(p.view[3]-29);}}
    expect(text.normalize('NFC')).toContain(name.normalize('NFC'));expect(text).toContain(`Page ${n} of ${pdf.numPages}`);pages.push(text);
   }}finally{await task.destroy();}
   const text=pages.join('\n');for(const value of ['18455751272964292607','Revision 1','2026-01-01','Missing','US gallons','EBT'])expect(text).toContain(value);
   const oracle=(await inspect.query("SELECT sum(r.amount_minor_units)::text total FROM bm.safe_drop_revisions r JOIN bm.operation_records h ON h.tenant_id=r.tenant_id AND h.current_revision_id=r.operation_revision_id WHERE r.tenant_id=$1 AND r.location_id=$2 AND h.current_state='active'",[f.tenantId,loc])).rows[0]?.total;expect(oracle).toBe('18455751272964292607');
   writeFileSync(info.outputPath('pdf-text.txt'),text);writeFileSync(info.outputPath('authorized-rows.json'),JSON.stringify(payload,null,2));writeFileSync(info.outputPath('proof.json'),JSON.stringify({name,codepoints:Array.from(name,c=>c.codePointAt(0)),oracle,pages:pages.length,id},null,2));
   await page.screenshot({path:info.outputPath('supported-screen.png'),fullPage:true});expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }finally{await Promise.all([context.close(),pool.end(),inspect.end()]);}
 });
}
test('BM-027B transient generation status pauses and explicitly resumes the same operation without a second publication request',async({browser})=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'b-status-retry'),context=await actorContext(browser,f.owner),page=await context.newPage(),loc=f.locations[0];
 try{
  await page.goto(`/reports?location=${loc}&period=daily&from=2026-01-01&through=2026-01-01`);
  await page.route('**/api/v1/reports/operations/*',route=>route.fulfill({status:503,contentType:'application/json',body:'{"code":"UNAVAILABLE"}'}),{times:1});
  await page.getByRole('region',{name:'Report selection'}).getByRole('button',{name:'Generate report',exact:true}).click();await expect(page.getByText('Temporarily unavailable.',{exact:false})).toBeVisible();await expect(page.getByRole('region',{name:'Report selection'}).getByRole('button',{name:'Generate report',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Refresh / retry',exact:true}).click();await expect(page.getByRole('article')).toBeVisible();
  expect((await inspect.query('SELECT count(*)::int n FROM bm.reporting_requests WHERE tenant_id=$1',[f.tenantId])).rows[0]?.n).toBe(1);
 }finally{await Promise.all([context.close(),pool.end(),inspect.end()]);}
});
test('BM-027B owner OTP desktop generates a report, downloads and reopens real formats, and reviews mobile/print layouts',async({page},testInfo)=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'b-owner-exports'),loc=f.locations[0];
 try{
  const settings=await db.getLocationSettings(pool,{sessionId:f.owner.sessionId,locationId:loc});await db.updateLocationSettings(pool,{sessionId:f.owner.sessionId,locationId:loc,command:{expected_version:settings.version,timezone:'America/New_York',business_day_cutoff:'04:00'},idempotencyKey:randomUUID()});
  for(const units of ['9223372036854775807','9223372036854775807','9007199254740993'])await db.createSafeDrop(pool,{sessionId:f.owner.sessionId,locationId:loc,occurredAt:'2026-01-01T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:units},idempotencyKey:randomUUID()});
  await otp(page,inspect,f.owner);await page.goto(`/reports?location=${loc}&period=daily&from=2026-01-01&through=2026-01-01`);await page.getByRole('region',{name:'Report selection'}).getByRole('button',{name:'Generate report',exact:true}).click();
  await expect(page.getByRole('article',{name:'Selected operational report'})).toBeVisible();await expect(page.locator('.report-table').getByText('18455751272964292607',{exact:true}).first()).toBeVisible();
  const oracle=(await inspect.query("SELECT sum(r.amount_minor_units)::text total FROM bm.safe_drop_revisions r JOIN bm.operation_records h ON h.tenant_id=r.tenant_id AND h.current_revision_id=r.operation_revision_id WHERE r.tenant_id=$1 AND r.location_id=$2 AND h.current_state='active'",[f.tenantId,loc])).rows[0]?.total;expect(oracle).toBe('18455751272964292607');
  await page.screenshot({path:testInfo.outputPath('owner-desktop.png'),fullPage:true});
  await page.emulateMedia({media:'print'});await expect(page.locator('.sidebar')).toBeHidden();await expect(page.locator('.top-bar')).toBeHidden();await expect(page.getByRole('button',{name:'Regenerate selected period',exact:true})).toBeHidden();await expect(page.getByRole('article')).toBeVisible();await page.emulateMedia({media:'screen'});
  for(const format of ['PDF','XLSX','CSV','Print view']){
   const event=page.waitForEvent('download');await page.getByRole('button',{name:format==='Print view'?format:`Download ${format}`,exact:true}).click();const download=await event;await expect(download.failure()).resolves.toBeNull();
   const path=testInfo.outputPath(`owner.${format==='Print view'?'html':format.toLowerCase()}`);await download.saveAs(path);const bytes=readFileSync(path);
   if(format==='CSV'){const csv=bytes.toString('utf8');expect(csv).toContain('18455751272964292607');expect(csv).toContain('Missing');expect(csv).toContain('Revision 1');}
   if(format==='XLSX'){const workbook=new ExcelJS.Workbook();await workbook.xlsx.load(new Uint8Array(bytes).buffer);const values:string[]=[];workbook.getWorksheet('Operational report')?.eachRow(row=>row.eachCell(cell=>{expect(cell.type).toBe(ExcelJS.ValueType.String);expect(cell.formula).toBeUndefined();expect(cell.hyperlink).toBeUndefined();values.push(String(cell.value));}));expect(values).toContain(oracle);}
   if(format==='PDF'){
    const pdfRequire=createRequire(new URL('../../packages/integrations/package.json',import.meta.url)),pdfjs=await import(pathToFileURL(pdfRequire.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href),task=pdfjs.getDocument({data:new Uint8Array(bytes)}),pdf=await task.promise;let contents='';try{for(let n=1;n<=pdf.numPages;n++){const p=await pdf.getPage(n);contents+=(await p.getTextContent()).items.map((item:{str?:string})=>item.str??'').join(' ');}expect(contents).toContain(oracle);expect(contents).toContain('Revision 1');expect(contents).toContain('America/New_York');}finally{await task.destroy();}
   }
   if(format==='Print view'){const print=await page.context().newPage();await print.goto(pathToFileURL(path).href);await print.emulateMedia({media:'print'});expect(await print.locator('nav,button,input').count()).toBe(0);await expect(print.getByText(oracle,{exact:true}).first()).toBeVisible();await print.pdf({path:testInfo.outputPath('native-print.pdf'),preferCSSPageSize:true});await print.screenshot({path:testInfo.outputPath('print-layout.png'),fullPage:true});await print.close();}
  }
  await page.setViewportSize({width:390,height:844});await page.screenshot({path:testInfo.outputPath('owner-mobile.png'),fullPage:true});expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.reload();await expect(page.getByRole('article')).toBeVisible();expect(new URL(page.url()).searchParams.get('revision')).toBeTruthy();
  await page.goto(`/reports?location=${loc}`);await page.getByRole('link',{name:/Open daily report, 2026-01-01 through 2026-01-01, revision 1/u}).first().click();await expect(page.getByRole('article')).toBeVisible();await expect(page.getByLabel('From',{exact:true})).toHaveValue('2026-01-01');await expect(page.getByRole('combobox',{name:'Report period',exact:true})).toHaveValue('daily');await expect(page.getByRole('button',{name:'Regenerate selected period',exact:true})).toBeEnabled();
  writeFileSync(testInfo.outputPath('oracle.json'),JSON.stringify({synthetic:true,location:loc,oracle,url:page.url()},null,2),{flag:'wx'});
 }finally{await Promise.all([pool.end(),inspect.end()]);}
});
test('BM-027B delegated manager OTP at 390px needs separate export rights and preserves exact non-payroll projection',async({page},testInfo)=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'b-manager-otp'),loc=f.locations[0],manager=await createTenantActor(pool,f,'manager',[loc],'b-delegated-manager');
 try{
  await grantPermission(pool,f,manager,loc,'operations',['view'],['operations.*']);await grantPermission(pool,f,manager,loc,'financial_reports',['view'],['reports.*']);
  await page.setViewportSize({width:390,height:844});await otp(page,inspect,manager);const id=await publish(page.context(),loc);
  await page.goto(reportUrl(loc,id));await expect(page.getByRole('article')).toBeVisible();await expect(page.getByRole('button',{name:'Download PDF'})).toHaveCount(0);
  expect((await page.request.get(`/api/v1/reports/${id}/download?format=csv`,{headers})).status()).toBe(404);
  const exportGrant=await grantPermission(pool,f,manager,loc,'financial_reports',['export'],['reports.*']);await page.reload();await expect(page.getByRole('button',{name:'Download CSV'})).toBeVisible();
  const file=page.waitForEvent('download');await page.getByRole('button',{name:'Download CSV',exact:true}).click();const download=await file;await download.saveAs(testInfo.outputPath('manager.csv'));expect(readFileSync(testInfo.outputPath('manager.csv'),'utf8')).toContain('Non-payroll only');
  await page.screenshot({path:testInfo.outputPath('manager-mobile.png'),fullPage:true});expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect((await page.request.get(`/api/v1/reports?location=${f.locations[1]}`,{headers})).status()).toBe(404);
  await db.revokePermission(pool,{tenantId:f.tenantId,actorUserId:f.owner.userId,grantId:exportGrant,expectedVersion:1,idempotencyKey:randomUUID()});
  await page.getByRole('button',{name:'Download CSV',exact:true}).click();await expect(page.getByRole('article')).toHaveCount(0);
  await page.getByRole('button',{name:'Refresh / retry',exact:true}).click();await expect(page.getByRole('article')).toBeVisible();await expect(page.getByRole('button',{name:'Download CSV',exact:true})).toHaveCount(0);await expect(page.getByRole('button',{name:'Regenerate selected period',exact:true})).toBeEnabled();
  await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive' WHERE tenant_id=$1 AND employee_membership_id=$2",[f.tenantId,manager.membershipId]);
  await page.getByRole('button',{name:'Refresh / retry',exact:true}).click();await expect(page.getByRole('article')).toHaveCount(0);await expect(page.getByRole('region',{name:'Report selection'}).getByRole('button',{name:'Generate report',exact:true})).toBeDisabled();
 }finally{await Promise.all([pool.end(),inspect.end()]);}
});
test('BM-027B selected historical downloads completely traverse over 100 days and enforce safe private response headers',async({browser})=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'B complete pages'),owner=await actorContext(browser,f.owner),loc=f.locations[0];
 try{
  await db.createSafeDrop(pool,{sessionId:f.owner.sessionId,locationId:loc,occurredAt:'2026-04-11T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'87654321'},idempotencyKey:randomUUID()});
  const first=await publish(owner,loc,'2026-01-01','2026-04-11'),second=await publish(owner,loc,'2026-01-01','2026-04-11');expect(first).not.toBe(second);
  const response=await owner.request.get(`/api/v1/reports/${first}/download?format=csv`,{headers});expect(response.status(),await response.text()).toBe(200);
  expect(response.headers()).toMatchObject({'cache-control':'no-store, private','x-content-type-options':'nosniff','referrer-policy':'no-referrer'});expect(response.headers()['content-disposition']).toBe(`attachment; filename="operational-report-${first}-r1.csv"`);expect(response.headers()['content-type']).toBe('text/csv; charset=utf-8');
  const csv=await response.text();expect(csv).toContain('87654321');expect(csv).toContain('2026-04-11');expect(csv).toContain('Revision 1');expect(csv).not.toContain('Revision 2');
  const history=await owner.request.get(`/api/v1/reports/${first}/history?location=${loc}&limit=1`,{headers});expect(history.status()).toBe(200);const h=await history.json();expect(h.next_cursor).toBeTruthy();expect(h.items).toHaveLength(1);
  expect((await owner.request.get(`/api/v1/reports/${first}/history?location=${loc}&limit=1&cursor=${encodeURIComponent(h.next_cursor+'x')}`,{headers})).status()).toBe(400);
  for(const suffix of ['format=csv&format=pdf','format=html','format=csv&tenant=x'])expect((await owner.request.get(`/api/v1/reports/${first}/download?${suffix}`,{headers})).status()).toBe(400);
 }finally{await Promise.all([owner.close(),pool.end(),inspect.end()]);}
});
test('BM-027B private downloads enforce partner, employee, support, foreign identity and revoked authority boundaries',async({browser})=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'B permission matrix'),loc=f.locations[0],contexts:BrowserContext[]=[];
 try{
  const partner=await createTenantActor(pool,f,'partner',[],'B partner'),employee=await createTenantActor(pool,f,'employee',[loc],'B denied employee');
  for(const feature of ['operations','financial_reports'] as const)await grantPermission(pool,f,partner,loc,feature,feature==='financial_reports'?['view','export']:['view'],[feature==='financial_reports'?'reports.*':'operations.*']);
  const readers=[partner,employee];for(const mode of ['READ_ONLY','FULL'] as const)readers.push(await createSupportActor(pool,inspect,f,{label:'B '+mode,mode,actions:['view','export'],recordTypes:['operations','reports'],fields:['operations.*','reports.*']}));
  readers.push(await createSupportActor(pool,inspect,f,{label:'B expired',mode:'READ_ONLY',expires:'past',actions:['view','export'],recordTypes:['operations','reports'],fields:['operations.*','reports.*']}));
  const foreign=await createHttpTenant(pool,'B foreign');readers.push(foreign.owner);
  readers.push(await createSupportActor(pool,inspect,f,{label:'b-admin-without-grant'}));
  readers.push(await createSupportActor(pool,inspect,f,{label:'b-support-without-export',mode:'READ_ONLY',actions:['view'],recordTypes:['operations','reports'],fields:['operations.*','reports.*']}));
  for(const reader of readers)contexts.push(await actorContext(browser,reader));
  const partnerContext=contexts[0];if(!partnerContext)throw Error('Missing partner');const id=await publish(partnerContext,loc);
  for(const [index,context] of contexts.entries()){
   const response=await context.request.get(`/api/v1/reports/${id}/download?format=csv`,{headers});expect(response.status(),await response.text()).toBe(index===0||index===2||index===3?200:index===4?401:404);
   expect((await context.request.get(`/api/v1/reports/${randomUUID()}/download?format=csv`,{headers})).status()).toBe(index===4?401:404);
  }
  for(const index of [2,3]){const actor=readers[index],context=contexts[index];if(!actor?.supportGrantId||!context)throw Error('Missing support');await db.revokeSupportGrant(pool,{sessionId:f.owner.sessionId,grantId:actor.supportGrantId,expectedVersion:1,notes:'Synthetic report export revocation',idempotencyKey:randomUUID()});expect((await context.request.get(`/api/v1/reports/${id}/download?format=xlsx`,{headers})).status()).toBe(401);}
  await inspect.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[f.tenantId,partner.membershipId]);expect((await partnerContext.request.get(`/api/v1/reports/${id}/download?format=pdf`,{headers})).status()).toBe(401);
 }finally{await Promise.all([...contexts.map(c=>c.close()),pool.end(),inspect.end()]);}
});
test('BM-027B transient and delayed responses preserve valid state, cannot restore a previous selection, and clear content after session loss',async({browser})=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'B recovery'),owner=await actorContext(browser,f.owner),loc=f.locations[0],page=await owner.newPage();
 try{
  const id=await publish(owner,loc);await page.goto(reportUrl(loc,id));await expect(page.getByRole('article')).toBeVisible();
  await page.route(`**/api/v1/reports/${id}`,route=>route.fulfill({status:503,contentType:'application/json',body:'{"code":"UNAVAILABLE"}'}),{times:1});await page.getByRole('button',{name:'Refresh / retry',exact:true}).click();await expect(page.getByText('Temporarily unavailable.',{exact:false})).toBeVisible();await expect(page.getByRole('article')).toBeVisible();await expect(page.getByRole('button',{name:'Regenerate selected period',exact:true})).toBeEnabled();
  let release:()=>void=()=>{};const gate=new Promise<void>(resolve=>{release=resolve;});let entered:()=>void=()=>{};const started=new Promise<void>(resolve=>{entered=resolve;});
  await page.route(`**/api/v1/reports/${id}`,async route=>{const response=await route.fetch({headers:{...route.request().headers(),...headers}});entered();await gate;await route.fulfill({response});},{times:1});
  await page.getByRole('button',{name:'Refresh / retry',exact:true}).click();await started;await page.goto(`/reports?location=${loc}&period=daily&from=2026-01-02&through=2026-01-02`);release();await expect(page.getByRole('article')).toHaveCount(0);await expect(page.getByLabel('From',{exact:true})).toHaveValue('2026-01-02');await page.goBack();await expect(page.getByRole('article')).toBeVisible();
  await db.configureLottery(pool,{sessionId:f.owner.sessionId,locationId:loc,enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
  await expect.poll(async()=>{const response=await owner.request.get(`/api/v1/reports/${id}`,{headers});return (await response.json()).freshness;}).toBe('superseded');
  await page.getByRole('button',{name:'Refresh / retry',exact:true}).click();await expect(page.getByText('Revision 1 · superseded',{exact:true})).toBeVisible();expect(new URL(page.url()).searchParams.get('revision')).toBe(id);
  await pool.query('DELETE FROM bm_auth.sessions WHERE id=$1',[f.owner.sessionId]);await page.getByRole('button',{name:'Refresh / retry',exact:true}).click();await expect(page.getByRole('article')).toHaveCount(0);await expect(page.getByRole('region',{name:'Report selection'}).getByRole('button',{name:'Generate report',exact:true})).toBeDisabled();
 }finally{await Promise.all([owner.close(),pool.end(),inspect.end()]);}
});
test('BM-027B actual support expiry clears the open report and cancels an already delayed download',async({browser})=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'b-expiry'),loc=f.locations[0],support=await createSupportActor(pool,inspect,f,{label:'b-expiring-support',mode:'READ_ONLY',endsAt:new Date(Date.now()+5000).toISOString(),actions:['view','export'],recordTypes:['operations','reports'],fields:['operations.*','reports.*']}),context=await actorContext(browser,support),page=await context.newPage();
 let release:()=>void=()=>{};
 try{
  const id=await publish(context,loc);await page.goto(reportUrl(loc,id));await expect(page.getByRole('article')).toBeVisible();
  let entered:()=>void=()=>{};const started=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});let completed:()=>void=()=>{};const done=new Promise<void>(resolve=>{completed=resolve;});let downloads=0;page.on('download',()=>downloads++);
  await page.route(`**/api/v1/reports/${id}/download?format=csv`,async route=>{try{const response=await route.fetch({headers:{...route.request().headers(),...headers}});expect(response.status()).toBe(200);entered();await gate;await route.fulfill({response});}finally{completed();}},{times:1});
  await page.getByRole('button',{name:'Download CSV',exact:true}).click();await started;await expect(page).toHaveURL(/\/sign-in$/u);release();await done;await expect(page.getByRole('article')).toHaveCount(0);await expect(page.getByRole('button',{name:'Download CSV',exact:true})).toHaveCount(0);expect(downloads).toBe(0);
  expect((await context.request.get(`/api/v1/reports/${id}/download?format=pdf`,{headers})).status()).toBe(401);
 }finally{release();await Promise.all([context.close(),pool.end(),inspect.end()]);}
});
test('BM-027B unmounting ignores delayed generation and export responses without switching back to an old selection',async({browser})=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'b-delayed-mutations'),context=await actorContext(browser,f.owner),page=await context.newPage(),loc=f.locations[0];
 let release:()=>void=()=>{};
 try{
  const id=await publish(context,loc);await page.goto(reportUrl(loc,id));await expect(page.getByRole('article')).toBeVisible();
  for(const kind of ['export','generation']){
   let entered:()=>void=()=>{};const started=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
   const pattern=kind==='export'?`**/api/v1/reports/${id}/download?format=csv`:'**/api/v1/reports';
   await page.route(pattern,async route=>{if(kind==='generation'&&route.request().method()!=='POST'){await route.continue();return;}const response=await route.fetch({headers:{...route.request().headers(),...headers}});expect(response.status()).toBe(kind==='export'?200:202);entered();await gate;await route.fulfill({response});},{times:1});
   await page.getByRole('button',{name:kind==='export'?'Download CSV':'Regenerate selected period',exact:true}).click();await started;await page.goto(`/reports?location=${loc}&period=daily&from=2026-01-03&through=2026-01-03`);release();await expect(page.getByRole('article')).toHaveCount(0);await expect(page.getByLabel('From',{exact:true})).toHaveValue('2026-01-03');
   await page.goto(reportUrl(loc,id));await expect(page.getByRole('article')).toBeVisible();
  }
 }finally{release();await Promise.all([context.close(),pool.end(),inspect.end()]);}
});
