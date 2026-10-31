import { randomUUID } from 'node:crypto';
import { expect,test } from '@playwright/test';
import { actorContext,createHttpTenant,createTenantActor,createSupportActor,grantPermission,inspectionPool,mutationHeaders,runtimePool } from './bm013-http-helpers.js';
const headers={origin:'http://localhost:3100','sec-fetch-site':'same-origin'};
test('BM-025A real HTTP dashboard/settings contracts, current scope, protected cursors and technical-only admin',async({browser,request})=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'Synthetic BM025 HTTP'),loc=f.locations[0],date=new Date().toISOString().slice(0,10);
 const employee=await createTenantActor(pool,f,'employee',[loc],'Synthetic BM025 employee');
 const manager=await createTenantActor(pool,f,'manager',[loc],'Synthetic BM025 manager');
 await grantPermission(pool,f,manager,loc,'operations',['view'],['operations.*']);
 const admin=await createSupportActor(pool,inspect,f,{label:'Synthetic BM025 technical'});
 const contexts=await Promise.all([f.owner,employee,manager,admin].map(a=>actorContext(browser,a)));
 const [owner,worker,managed,technical]=contexts;if(!owner||!worker||!managed||!technical)throw Error('Actor contexts unavailable');
 try{
  const url=`/api/v1/locations/${loc}/dashboard?business_date=${date}`;
  expect((await request.get(url,{headers})).status()).toBe(401);
  for(const context of [owner,worker,managed]){
   const result=await context.request.get(url,{headers});expect(result.status(),await result.text()).toBe(200);
   expect(result.headers()['cache-control']).toContain('no-store');expect(await result.json()).toMatchObject({location_id:loc,business_date:date,completeness:'incomplete',ebt:{state:'disabled'}});
  }
  const periodUrl=`/api/v1/locations/${loc}/dashboard-period?from_date=${date}&through_date=${date}`;
  expect((await request.get(periodUrl,{headers})).status()).toBe(401);
  expect((await owner.request.get(periodUrl,{headers:{origin:'https://foreign.invalid','sec-fetch-site':'cross-site'}})).status()).toBe(403);
  const period=await owner.request.get(periodUrl,{headers});expect(period.status()).toBe(200);expect(period.headers()['cache-control']).toContain('no-store');expect((await period.json()).items).toHaveLength(1);
  for(const query of ['from_date=2026-01-01&through_date=2026-02-01','from_date=2026-02-30&through_date=2026-02-30','from_date=2026-01-02&through_date=2026-01-01','from_date=2026-01-01&through_date=2026-01-02&tenant_id='+f.tenantId,'from_date=2026-01-01&from_date=2026-01-02&through_date=2026-01-02'])expect((await owner.request.get(periodUrl.split('?')[0]+'?'+query,{headers})).status()).toBe(400);
  expect((await technical.request.get(periodUrl,{headers})).status()).toBe(404);
  expect((await worker.request.get(periodUrl.replace(loc,f.locations[1]),{headers})).status()).toBe(404);
  expect((await technical.request.get(url,{headers})).status()).toBe(404);
  expect(await (await technical.request.get('/api/v1/platform/health',{headers})).json()).toEqual({status:'ready',database:'available'});
  const expired=await createSupportActor(pool,inspect,f,{label:'Synthetic BM025 expired support',mode:'READ_ONLY',expires:'past'});
  const expiredContext=await actorContext(browser,expired);
  try{
   expect((await expiredContext.request.get(url,{headers})).status()).toBe(401);
   const health=await expiredContext.request.get('/api/v1/platform/health',{headers});expect(health.status(),await health.text()).toBe(200);
   expect(await health.json()).toEqual({status:'ready',database:'available'});
  }finally{await expiredContext.close();}
  expect((await owner.request.get('/api/v1/platform/health',{headers})).status()).toBe(404);
  expect((await worker.request.get(`/api/v1/locations/${f.locations[1]}/dashboard?business_date=${date}`,{headers})).status()).toBe(404);
  const first=await owner.request.get(`/api/v1/dashboards/managed?business_date=${date}&limit=1`,{headers});expect(first.status()).toBe(200);
  const page=await first.json() as {items:unknown[];next_cursor:string};expect(page.items).toHaveLength(1);expect(page.next_cursor).toBeTruthy();
  const next=`/api/v1/dashboards/managed?business_date=${date}&limit=1&cursor=${encodeURIComponent(page.next_cursor)}`;
  expect((await owner.request.get(next,{headers})).status()).toBe(200);
  expect((await owner.request.get(next+'x',{headers})).status()).toBe(400);
  expect((await worker.request.get(next,{headers})).status()).toBe(400);
  expect((await owner.request.get(next.replace('limit=1','limit=2'),{headers})).status()).toBe(400);
  const root=`/api/v1/locations/${loc}/settings`,initial=await (await owner.request.get(root,{headers})).json() as {version:number};
  // Unsupported partial/combined inputs fail before persistence through authenticated HTTP.
  const state=async()=> (await inspect.query(`SELECT
   (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.locations t WHERE tenant_id=$1) locations,
   (SELECT count(*) FROM bm.location_settings_revisions WHERE tenant_id=$1) history,
   (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1) audit,
   (SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1) outbox,
   (SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1) keys`,[f.tenantId])).rows;
  const unchanged=await state();
  for(const patch of [{currency_precision:0},{currency:'EUR'},{currency:'XTS',currency_precision:2},{currency:'USD',currency_precision:0}]){
   expect((await owner.request.patch(root,{headers:{...mutationHeaders(randomUUID()),...headers},data:{expected_version:initial.version,...patch}})).status()).toBe(400);
   expect(await state()).toEqual(unchanged);
  }
  const creation={legal_entity_id:f.legalEntityId,name:'Synthetic R2 HTTP creation',type:'gas_station',timezone:'UTC',business_day_cutoff:'00:00',currency:'USD',pnc_reporting_policy:{cutoff_local_time:'22:00',tolerance_minor_units:'0',effective_from:'2026-01-01'}};
  for(const currency of ['EUR','JPY','XTS']){
   const rejected=await owner.request.post('/api/v1/locations',{headers:{...mutationHeaders(randomUUID()),...headers},data:{...creation,currency}});
   expect(rejected.status(),await rejected.text()).toBe(400);expect(await state()).toEqual(unchanged);
  }
  const creationKey=randomUUID(),creationHeaders={...mutationHeaders(creationKey),...headers};
  const created=await owner.request.post('/api/v1/locations',{headers:creationHeaders,data:creation});expect(created.status(),await created.text()).toBe(200);
  // Existing configuration-route fallback maps raw BM409 to 403; state still rejects atomically.
  const createdBody=await created.json(),afterCreation=await state();
  expect(await (await owner.request.post('/api/v1/locations',{headers:creationHeaders,data:creation})).json()).toEqual(createdBody);
  expect((await owner.request.post('/api/v1/locations',{headers:creationHeaders,data:{...creation,name:'Changed creation replay'}})).status()).toBe(403);expect(await state()).toEqual(afterCreation);
  const body={expected_version:initial.version,name:'Synthetic HTTP renamed',timezone:'America/New_York',currency:'USD',currency_precision:2,business_day_cutoff:'01:30',pnc_cutoff:'21:30'},key=randomUUID(),writes={...mutationHeaders(key),...headers};
  expect((await managed.request.patch(root,{headers:writes,data:body})).status()).toBe(404);
  const changed=await owner.request.patch(root,{headers:writes,data:body});expect(changed.status(),await changed.text()).toBe(200);
  expect(await changed.json()).toMatchObject({timezone:'America/New_York',currency:'USD',business_day_cutoff:'01:30',pnc_cutoff:'21:30',transitions:{can_manage:true,currency:[]}});
  expect(await (await owner.request.patch(root,{headers:writes,data:body})).json()).toEqual(await changed.json());
  expect((await owner.request.patch(root,{headers:{...mutationHeaders(randomUUID()),...headers},data:body})).status()).toBe(409);
  expect((await owner.request.patch(root,{headers:writes,data:{...body,name:'Changed replay payload'}})).status()).toBe(409);
  expect((await owner.request.patch(root,{headers:{...mutationHeaders(randomUUID()),...headers},data:{...body,author_id:f.owner.userId}})).status()).toBe(400);
  expect((await owner.request.get(url,{headers:{origin:'https://foreign.invalid','sec-fetch-site':'cross-site'}})).status()).toBe(403);
  // Revoke the active relationship after a successful shared read. Personal
  // relationship/history cannot substitute for current dashboard authority.
  await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive',version=version+1 WHERE tenant_id=$1 AND employee_membership_id=$2",[f.tenantId,employee.membershipId]);
  expect((await worker.request.get(url,{headers})).status()).toBe(404);
 }finally{await Promise.all(contexts.map(c=>c.close()));await Promise.all([pool.end(),inspect.end()]);}
});
