import {randomUUID} from 'node:crypto';
import {expect,test} from '@playwright/test';
import * as db from '../../packages/database/dist/index.js';
import {actorContext,createHttpTenant,createTenantActor,grantPermission,inspectionPool,mutationHeaders,runtimePool} from './bm013-http-helpers.js';
const headers={origin:'http://localhost:3100','sec-fetch-site':'same-origin'};
test('BM-027A authenticated report request, worker publication, exact rows, protected pagination and current-authority denials',async({browser,request})=>{
 const pool=runtimePool(),inspect=inspectionPool(),worker=db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL??''),f=await createHttpTenant(pool,'Synthetic BM027 HTTP');
 const manager=await createTenantActor(pool,f,'manager',[f.locations[0]],'Synthetic report manager'),employee=await createTenantActor(pool,f,'employee',[f.locations[0]],'Synthetic report employee');
 for(const feature of ['operations','financial_reports'] as const)await grantPermission(pool,f,manager,f.locations[0],feature,['view'],[feature==='financial_reports'?'reports.*':'operations.*']);
 const owner=await actorContext(browser,f.owner),managed=await actorContext(browser,manager),staff=await actorContext(browser,employee);
 const command={location_ids:[f.locations[0]],period:'custom',from_date:'2026-01-01',through_date:'2026-01-03',format:'json'};
 try{
  expect((await request.get(`/api/v1/reports/${randomUUID()}`,{headers})).status()).toBe(401);
  expect((await staff.request.post('/api/v1/reports',{headers:mutationHeaders(),data:command})).status()).toBe(404);
  expect((await managed.request.post('/api/v1/reports',{headers:mutationHeaders(),data:{...command,location_ids:[f.locations[1]]}})).status()).toBe(404);
  const key=randomUUID(),accepted=await owner.request.post('/api/v1/reports',{headers:mutationHeaders(key),data:command});expect(accepted.status(),await accepted.text()).toBe(202);
  const receipt=await accepted.json();expect(await (await owner.request.post('/api/v1/reports',{headers:mutationHeaders(key),data:command})).json()).toEqual(receipt);
  // The enabled normal worker is allowed to publish; manual polling uses that
  // same capability and is not an artificial transport or completed fixture.
  let status:{state:string;report_id:string|null}={state:'queued',report_id:null};
  for(let n=0;n<100;n++){
   const response=await owner.request.get(`/api/v1/reports/operations/${receipt.operation_id}`,{headers});expect(response.status(),await response.text()).toBe(200);status=await response.json();
   if(status.state==='available'||status.state==='failed')break;await db.processOneOperationalReport(worker);
  }
  expect(status.state).toBe('available');const id=status.report_id;
  const report=await owner.request.get(`/api/v1/reports/${id}`,{headers});expect(report.status(),await report.text()).toBe(200);expect(report.headers()['cache-control']).toContain('no-store');
  expect(await report.json()).toMatchObject({version:1,representation_version:1,freshness:'current'});
  const firstResponse=await owner.request.get(`/api/v1/reports/${id}/rows?limit=1`,{headers});expect(firstResponse.status(),await firstResponse.text()).toBe(200);const first=await firstResponse.json();
  expect(first.items).toHaveLength(1);expect(first.items[0]).toMatchObject({safe_drops:{total:{minor_units:'0'}},pos:{gross:null}});expect(first.next_cursor).toBeTruthy();
  for(const suffix of ['tamper'])expect((await owner.request.get(`/api/v1/reports/${id}/rows?limit=1&cursor=${encodeURIComponent(first.next_cursor+suffix)}`,{headers})).status()).toBe(400);
  expect((await managed.request.get(`/api/v1/reports/${id}/rows?limit=1&cursor=${encodeURIComponent(first.next_cursor)}`,{headers})).status()).toBe(400);
  expect((await owner.request.get(`/api/v1/reports/${id}/inputs?limit=1&cursor=${encodeURIComponent(first.next_cursor)}`,{headers})).status()).toBe(400);
  const second=await owner.request.get(`/api/v1/reports/${id}/rows?limit=1&cursor=${encodeURIComponent(first.next_cursor)}`,{headers});expect(second.status(),await second.text()).toBe(200);expect((await second.json()).items[0].business_date).toBe('2026-01-02');
  expect((await managed.request.get(`/api/v1/reports/${id}`,{headers})).status()).toBe(404);
  // An old artifact does not outlive its originating authenticated identity.
  await pool.query('DELETE FROM bm_auth.sessions WHERE id=$1',[f.owner.sessionId]);
  expect((await owner.request.get(`/api/v1/reports/${id}`,{headers})).status()).toBe(401);
 }finally{await Promise.all([owner.close(),managed.close(),staff.close(),pool.end(),inspect.end(),worker.end()]);}
});
test('BM-027A owner can use captured local OTP and request the backend representation from a real browser session',async({page,request})=>{
 const pool=runtimePool(),inspect=inspectionPool(),worker=db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL??''),f=await createHttpTenant(pool,'bm027-otp');
 let sessionId:string|undefined;
 try{
  const email=(await inspect.query('SELECT email FROM bm_auth.users WHERE id=$1',[f.owner.userId])).rows[0]?.email as string;
  await page.goto('/sign-in');await page.getByLabel('Email address').fill(email);await page.getByRole('button',{name:'Send one-time code'}).click();
  await expect(page.getByText('A one-time code was sent')).toBeVisible();
  const captured=await request.get(`/api/test/otp?email=${encodeURIComponent(email)}`,{headers:{authorization:`Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}`}});expect(captured.status()).toBe(200);
  const body=await captured.json() as {otp:string};await page.getByLabel('One-time code').fill(body.otp);await page.getByRole('button',{name:'Verify and sign in'}).click();await expect(page).not.toHaveURL(/\/sign-in$/u);
  sessionId=(await inspect.query('SELECT id FROM bm_auth.sessions WHERE user_id=$1 AND id<>$2 ORDER BY created_at DESC LIMIT 1',[f.owner.userId,f.owner.sessionId])).rows[0]?.id as string|undefined;
  await page.goto(`/operations?location=${f.locations[0]}`);
  const date=new Date().toISOString().slice(0,10),response=await page.request.post('/api/v1/reports',{headers:mutationHeaders(),data:{location_ids:[f.locations[0]],period:'daily',from_date:date,through_date:date,format:'json'}});
  expect(response.status(),await response.text()).toBe(202);
  const receipt=await response.json();let state='queued';
  for(let n=0;n<100;n++){state=(await (await page.request.get(`/api/v1/reports/operations/${receipt.operation_id}`,{headers})).json()).state;if(state==='available'||state==='failed')break;await db.processOneOperationalReport(worker);}
  expect(state).toBe('available');
 }finally{if(sessionId)await pool.query('DELETE FROM bm_auth.sessions WHERE id=$1',[sessionId]);await Promise.all([pool.end(),inspect.end(),worker.end()]);}
});
