import {writeTestEvidence} from '../support/test-evidence.js';
import {randomUUID} from 'node:crypto';
import {expect,test} from '@playwright/test';
import * as db from '../../packages/database/dist/index.js';
import {actorContext,createHttpTenant,createTenantActor,inspectionPool,mutationHeaders,runtimePool} from './bm013-http-helpers.js';
const headers={origin:'http://localhost:3100','sec-fetch-site':'same-origin'};
test('BM-027A R1 authenticated HTTP exposes current, revision_pending and superseded/current across module regeneration',async({browser})=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'Synthetic R1 HTTP'),locationId=f.locations[0],sessionId=f.owner.sessionId;
 const staff=await createTenantActor(pool,f,'employee',[locationId],'Synthetic R1 denied settings'),owner=await actorContext(browser,f.owner),employee=await actorContext(browser,staff);
 const settings=`/api/v1/locations/${locationId}/lottery/settings`,command={location_ids:[locationId],period:'daily',from_date:'2026-01-01',through_date:'2026-01-01',format:'json'};
 const gate=await inspect.connect(),key=827090;
 let installed=false;
 try{
  const enabled=await owner.request.post(settings,{headers:mutationHeaders(),data:{enabled:true,expected_version:0}});expect(enabled.status(),await enabled.text()).toBe(200);
  for(const [field,units] of [['Actual','120'],['Registered','100']])await db.mutateLottery(pool,{sessionId,locationId,action:'create',payload:{business_date:'2026-01-01',component:'Lottery Sales',field,amount:{currency:'USD',minor_units:units}},idempotencyKey:randomUUID()});
  const response=await owner.request.post('/api/v1/reports',{headers:mutationHeaders(),data:command});expect(response.status(),await response.text()).toBe(202);const receipt=await response.json();
  let id='';await expect.poll(async()=>{const status=await owner.request.get(`/api/v1/reports/operations/${receipt.operation_id}`,{headers});expect(status.status()).toBe(200);const body=await status.json();id=body.report_id;return body.state;}).toBe('available');
  const read=async(reportId=id)=>{const r=await owner.request.get(`/api/v1/reports/${reportId}`,{headers});expect(r.status(),await r.text()).toBe(200);expect(r.headers()['cache-control']).toContain('no-store');return r.json();};
  const rows=async(reportId=id)=>{const r=await owner.request.get(`/api/v1/reports/${reportId}/rows`,{headers});expect(r.status(),await r.text()).toBe(200);return r.json();};
  const before=await read(),original=await rows();expect(before).toMatchObject({version:1,freshness:'current'});expect(original).toMatchObject({items:[{lottery:{lottery_sales:{difference:{minor_units:'20'}}}}]});
  await gate.query('BEGIN');await gate.query('SELECT pg_advisory_xact_lock($1)',[key]);
  await inspect.query(`CREATE FUNCTION bm.r1_http_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tenant_id='${f.tenantId}'::uuid THEN PERFORM pg_advisory_xact_lock(${key}); END IF; RETURN NEW; END $$; CREATE TRIGGER r1_http_pause BEFORE INSERT ON bm.reporting_rows FOR EACH ROW EXECUTE FUNCTION bm.r1_http_pause()`);installed=true;
  const keySave=randomUUID(),disable={enabled:false,expected_version:1};
  const denied=await employee.request.post(settings,{headers:mutationHeaders(),data:disable});expect(denied.status()).toBe(404);expect(await read()).toEqual(before);
  const changed=await owner.request.post(settings,{headers:mutationHeaders(keySave),data:disable});expect(changed.status(),await changed.text()).toBe(200);const during=await read();expect(during).toMatchObject({id,version:1,freshness:'revision_pending'});expect(await rows()).toEqual(original);
  expect((await owner.request.post(settings,{headers:mutationHeaders(keySave),data:disable})).status()).toBe(200);
  expect((await owner.request.post(settings,{headers:mutationHeaders(),data:{enabled:false,expected_version:2}})).status()).toBe(200);
  expect(await read()).toEqual(during);
  await gate.query('ROLLBACK');
  const latest=async()=>String((await inspect.query('SELECT s.latest_revision_id FROM bm.reporting_revisions r JOIN bm.reporting_series s ON s.tenant_id=r.tenant_id AND s.id=r.series_id WHERE r.tenant_id=$1 AND r.id=$2',[f.tenantId,id])).rows[0]?.latest_revision_id);
  await expect.poll(async()=> (await read(await latest())).version).toBe(2);const second=await latest(),after=await read(second);expect(after).toMatchObject({version:2,freshness:'current',supersedes_id:id});expect(await read()).toMatchObject({freshness:'superseded'});expect(await rows(second)).toMatchObject({items:[{lottery:null}]});expect(await rows()).toEqual(original);
  const reenabled=await owner.request.post(settings,{headers:mutationHeaders(),data:{enabled:true,expected_version:3}});expect(reenabled.status(),await reenabled.text()).toBe(200);
  await expect.poll(async()=> (await read(await latest())).version).toBe(3);const third=await latest();expect(await read(third)).toMatchObject({freshness:'current'});expect(await rows(third)).toEqual({...original,report_id:third});
  const events=(await inspect.query("SELECT aggregate_id,count(*)::int n FROM bm.outbox_events WHERE tenant_id=$1 AND event_type='report.revision.published.v1' GROUP BY 1",[f.tenantId])).rows;expect(events).toHaveLength(3);expect(events.every(e=>e.n===1)).toBe(true);
  writeTestEvidence("http-proof.json",{before,during,after,reenabled:await read(third),original,disabled:await rows(second),events});
 }finally{await gate.query('ROLLBACK');gate.release();if(installed)await inspect.query('DROP TRIGGER r1_http_pause ON bm.reporting_rows; DROP FUNCTION bm.r1_http_pause()');await Promise.all([owner.close(),employee.close(),pool.end(),inspect.end()]);}
});
