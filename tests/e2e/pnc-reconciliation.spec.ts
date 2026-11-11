import * as db from '../../packages/database/dist/index.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Ajv2020 from '../../packages/contracts/node_modules/ajv/dist/2020.js';
import addFormats from '../../packages/contracts/node_modules/ajv-formats/dist/index.js';
import { test,expect } from '@playwright/test';
import { reconciliationFixture } from '../support/pnc-reconciliation-fixture.js';
import { actorContext,mutationHeaders } from './bm013-http-helpers.js';
const headers={origin:'http://localhost:3100','sec-fetch-site':'same-origin'};
const ajv=new Ajv2020({strict:false});addFormats(ajv);
ajv.addSchema(JSON.parse(readFileSync('docs/m0/contracts/schemas.json','utf8')),'bm');
const validateRun=ajv.compile({$ref:'bm#/$defs/PncReconciliation'});
for(const width of [1280,390])test(`BM-019 R1 exact aggregate HTTP, display and persisted history at ${width}px`,async({browser},info)=>{
 const runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??''),inspector=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??'');
 const f=await reconciliationFixture(runtime,inspector,db,{minor:'9223372036854775807'});
 await f.drop('9223372036854775807');await f.drop('9223372036854775807');
 const ctx=await actorContext(browser,{userId:f.actor,sessionId:f.sessionId,sessionToken:f.sessionToken,employeeLocationIds:[]});
 try{
  const endpoint='/api/v1/locations/'+f.location,windowPath=endpoint+'/pnc-windows/'+f.report.window_id;
  async function reconcile(){
   const accepted=await ctx.request.post(windowPath+'/reconciliations',{headers:mutationHeaders(),data:f.command()});expect(accepted.status()).toBe(202);
   const receipt=await accepted.json();
   await expect.poll(async()=>{const response=await ctx.request.get(endpoint+'/pnc-reconciliation-operations/'+receipt.operation_id,{headers});expect(response.status()).toBe(200);return(await response.json()).state;}).toBe('succeeded');
   const response=await ctx.request.get(windowPath+'/reconciliation',{headers});expect(response.status()).toBe(200);
   const run=await response.json();expect(validateRun(run),JSON.stringify(validateRun.errors)).toBe(true);return run;
  }
  const first=await reconcile();expect(first.recorded_total).toEqual({currency:'USD',minor_units:'18446744073709551614'});
  expect(first.difference).toEqual({currency:'USD',minor_units:'-9223372036854775807'});
  await f.drop('9223372036854775807');const second=await reconcile();
  expect(second.recorded_total).toEqual({currency:'USD',minor_units:'27670116110564327421'});
  expect(second.difference).toEqual({currency:'USD',minor_units:'-18446744073709551614'});
  const page=await ctx.newPage();await page.setViewportSize({width,height:900});await page.goto('/operations?module=pnc&location='+f.location);
  const panel=page.getByRole('region',{name:'PNC reconciliation'});
  await panel.getByRole('button',{name:'Browse PNC windows'}).click();await panel.getByRole('button',{name:/2026-10-12 to 2026-10-13/}).click();
  await expect(panel.getByText('USD 276,701,161,105,643,274.21',{exact:true})).toBeVisible();
  await expect(panel.getByText('-USD 184,467,440,737,095,516.14',{exact:true})).toBeVisible();
  await page.reload();await panel.getByRole('button',{name:'Browse PNC windows'}).click();await panel.getByRole('button',{name:/2026-10-12 to 2026-10-13/}).click();
  await panel.getByRole('button',{name:'Run 1 — stale'}).click();
  await expect(panel.getByText('USD 184,467,440,737,095,516.14',{exact:true})).toBeVisible();
  await expect(panel.getByText('-USD 92,233,720,368,547,758.07',{exact:true})).toBeVisible();
  const oldResponse=await ctx.request.get(endpoint+'/pnc-reconciliations/'+first.id,{headers});expect(oldResponse.status()).toBe(200);
  const old=await oldResponse.json();expect(validateRun(old),JSON.stringify(validateRun.errors)).toBe(true);expect(old).toEqual({...first,status:'stale'});
  const historyResponse=await ctx.request.get(windowPath+'/reconciliation-history',{headers});expect(historyResponse.status()).toBe(200);
  const history=await historyResponse.json();expect(history.items.map((r:{id:string})=>r.id)).toEqual([first.id,second.id]);
  for(const run of history.items)expect(validateRun(run),JSON.stringify(validateRun.errors)).toBe(true);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:info.outputPath('r1-exact-aggregate.png'),fullPage:true});
 }finally{await ctx.close();await Promise.all([runtime.end(),inspector.end()]);}
});
for(const width of [1280,390])test(`BM-019 comparison, queued rerun, stale inputs and retained history at ${width}px`,async({browser},info)=>{
 const runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??''),inspector=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??'');
 const f=await reconciliationFixture(runtime,inspector,db,{timezone:'America/New_York',start:'2026-10-13T02:00:00Z',end:'2026-10-14T02:00:00Z'});await f.drop();
 const ctx=await actorContext(browser,{userId:f.actor,sessionId:f.sessionId,sessionToken:f.sessionToken,employeeLocationIds:[]});
 try{
  const page=await ctx.newPage();await page.setViewportSize({width,height:900});await page.goto('/operations?module=pnc&location='+f.location);
  const panel=page.getByRole('region',{name:'PNC reconciliation'});await panel.getByRole('button',{name:'Browse PNC windows'}).click();
  await panel.getByRole('button',{name:/2026-10-12 to 2026-10-13/}).click();await expect(panel.getByText('Difference = report total − recorded total')).toBeVisible();
  const accepted=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/reconciliations'));await panel.getByRole('button',{name:'Run reconciliation',exact:true}).click();const firstReceipt=await(await accepted).json();await expect(panel.getByText('Queued. This receipt is not a completed reconciliation.')).toBeVisible();
  // Worker polling is 250ms; exact status is checked within the repository's
  // normal browser assertion deadline, no sleeps or per-test timeout extension.
  await expect.poll(async()=>{const r=await ctx.request.get('/api/v1/locations/'+f.location+'/pnc-reconciliation-operations/'+firstReceipt.operation_id,{headers});return(await r.json()).state;}).toBe('succeeded');await panel.getByRole('button',{name:'Check reconciliation processing'}).click();await expect(panel.getByText('Run version 1',{exact:true})).toBeVisible();
  await expect(panel.getByText('matched',{exact:true})).toBeVisible();await panel.getByRole('button',{name:'View included records'}).click();await expect(panel.getByRole('link',{name:'PNC Safe Drop revision 1'})).toBeVisible();
  const current=await db.readPncComparison<Record<string,unknown>>(runtime,{...f.base,kind:'current',recordId:f.report.window_id});
  await f.drop('1');await panel.getByRole('button',{name:'Refresh comparison'}).click();await expect(panel.getByText('stale',{exact:true})).toBeVisible();
  const acceptedAgain=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/reconciliations'));await panel.getByRole('button',{name:'Run reconciliation',exact:true}).click();const secondReceipt=await(await acceptedAgain).json();await expect.poll(async()=>{const r=await ctx.request.get('/api/v1/locations/'+f.location+'/pnc-reconciliation-operations/'+secondReceipt.operation_id,{headers});return(await r.json()).state;}).toBe('succeeded');await panel.getByRole('button',{name:'Check reconciliation processing'}).click();await expect(panel.getByText('Run version 2',{exact:true})).toBeVisible();
  await expect(panel.getByText('mismatch',{exact:true})).toBeVisible();await panel.getByRole('button',{name:'Run 1 — stale'}).click();await expect(panel.getByText('Run version 1',{exact:true})).toBeVisible();await expect(panel.getByText('USD 2,600.00',{exact:true})).toHaveCount(2);
  const endpoint='/api/v1/locations/'+f.location;
  expect((await ctx.request.get(endpoint+'/pnc-reconciliations/'+String(current.id),{headers})).status()).toBe(200);
  expect((await ctx.request.post(endpoint+'/pnc-windows/'+f.report.window_id+'/reconciliations',{headers:mutationHeaders(),data:{...f.command(),tenant_id:randomUUID()}})).status()).toBe(400);
  const other=await reconciliationFixture(runtime,inspector,db);
  expect((await ctx.request.get('/api/v1/locations/'+other.location+'/pnc-windows/'+other.report.window_id,{headers})).status()).toBe(404);
  await page.screenshot({path:info.outputPath('comparison.png'),fullPage:true});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  // Revocation + delayed old-run response cannot restore data or controls.
  let entered:()=>void=()=>{},release:()=>void=()=>{};const started=new Promise<void>(r=>{entered=r;}),gate=new Promise<void>(r=>{release=r;});
  await page.route('**'+endpoint+'/pnc-reconciliations/'+String(current.id),async route=>{entered();await gate;await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(current)});});
  await panel.getByRole('button',{name:'Run 1 — stale'}).click();await started;
  await db.revokeSession(runtime,f.actor,f.sessionToken);
  // The refresh is independent of the delayed response and sees real revocation.
  const refresh=await ctx.request.get(endpoint+'/pnc-windows/'+f.report.window_id+'/comparison',{headers});expect([401,404]).toContain(refresh.status());
  // A second UI request triggers the component's authority-loss fence.
  await panel.getByRole('button',{name:'Refresh comparison'}).click();await expect(panel.getByRole('alert')).toBeVisible();release();
  await expect(panel.getByRole('button',{name:'Run reconciliation',exact:true})).toHaveCount(0);await expect(panel.getByRole('heading',{name:'Window comparison'})).toHaveCount(0);
 }finally{await ctx.close();await Promise.all([runtime.end(),inspector.end()]);}
});
test('BM-019 delegated manager and assignment-based employee comparison perspectives',async({browser},info)=>{
 const runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??''),inspector=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??'');
 const f=await reconciliationFixture(runtime,inspector,db);await f.drop();
 try{for(const role of ['manager','employee'] as const){
  const userId=await db.provisionIdentity(runtime,{email:`bm019-browser-${randomUUID()}@example.invalid`,name:'Synthetic '+role,emailVerified:true});
  const membershipId=await db.addTenantMembership(runtime,{tenantId:f.tenant,actorUserId:f.actor,subjectUserId:userId,role,idempotencyKey:randomUUID()});
  const relation=await db.assignLocation(runtime,{tenantId:f.tenant,actorUserId:f.actor,membershipId,locationId:f.location,role,activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
  if(role==='manager')await db.delegatePermission(runtime,{tenantId:f.tenant,actorUserId:f.actor,subjectMembershipId:membershipId,grant:{locationId:f.location,feature:'operations',actions:['view','approve'],fields:['operations.*'],canDelegate:false},idempotencyKey:randomUUID()});
  const sessionId=randomUUID(),sessionToken=randomUUID();await runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)",[sessionId,userId,sessionToken,f.tenant]);
  const context=await actorContext(browser,{userId,sessionId,sessionToken,membershipId,employeeLocationIds:[relation]});
  try{
   const page=await context.newPage();await page.setViewportSize({width:390,height:900});await page.goto('/operations?module=pnc&location='+f.location);
   if(role==='employee')await page.getByText('PNC comparison',{exact:true}).click();const panel=page.getByRole('region',{name:'PNC reconciliation'});await expect(panel).toBeVisible();await panel.getByRole('button',{name:'Browse PNC windows'}).click();await panel.getByRole('button',{name:/2026-10-12 to 2026-10-13/}).click();
   if(role==='manager')await expect(panel.getByRole('button',{name:'Run reconciliation',exact:true})).toBeVisible();
   else{await expect(panel.getByRole('button',{name:'Run reconciliation',exact:true})).toHaveCount(0);expect((await context.request.post('/api/v1/locations/'+f.location+'/pnc-windows/'+f.report.window_id+'/reconciliations',{headers:mutationHeaders(),data:f.command()})).status()).toBe(404);}
   await page.screenshot({path:info.outputPath(role+'.png'),fullPage:true});
  }finally{await context.close();}
 }}finally{await Promise.all([runtime.end(),inspector.end()]);}
});
