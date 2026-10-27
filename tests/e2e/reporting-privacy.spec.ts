import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {expect,test,type BrowserContext} from '@playwright/test';
import {required} from '../support/required-value.js';
import * as db from '../../packages/database/dist/index.js';
import {actorContext,createHttpTenant,createTenantActor,createSupportActor,inspectionPool,mutationHeaders,runtimePool} from './bm013-http-helpers.js';
const headers={origin:'http://localhost:3100','sec-fetch-site':'same-origin'};
test('BM-027A R2 paired restricted HTTP projections conceal hidden creation correction cancellation including metadata',async({browser})=>{
 const pool=runtimePool(),inspect=inspectionPool(),worker=db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL??''),f=await createHttpTenant(pool,'r2-private'),loc=f.locations[0];
 const employee=await createTenantActor(pool,f,'employee',[loc],'r2-subject');
 await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01' WHERE tenant_id=$1 AND id=$2",[f.tenantId,employee.membershipId]);
 const manager=await createTenantActor(pool,f,'manager',[loc],'r2-manager'),partner=await createTenantActor(pool,f,'partner',[],'r2-partner');
 for(const actor of [manager,partner])for(const feature of ['operations','financial_reports'])await db.delegatePermission(pool,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:required(actor.membershipId),grant:{locationId:loc,feature,actions:['view'],fields:[feature==='financial_reports'?'reports.*':'operations.*'],canDelegate:false},idempotencyKey:randomUUID()});
 const support=[];for(const mode of ['READ_ONLY','FULL'] as const)support.push(await createSupportActor(pool,inspect,f,{label:'r2-'+mode,mode,recordTypes:['operations','reports'] as never,fields:['operations.*','reports.*']}));
 const contexts=await Promise.all([manager,partner,...support,f.owner].map(a=>actorContext(browser,a)));
 const command={location_ids:[loc],period:'custom',from_date:'2026-01-01',through_date:'2026-01-02',format:'json'};
 async function get(c:BrowserContext,url:string){const r=await c.request.get(url,{headers});expect(r.status(),await r.text()).toBe(200);return r.json();}
 async function capture(c:BrowserContext){
  const r=await c.request.post('/api/v1/reports',{headers:mutationHeaders(),data:command});expect(r.status(),await r.text()).toBe(202);const receipt=await r.json();
  await expect.poll(async()=>(await inspect.query('SELECT result_id FROM bm.reporting_requests WHERE tenant_id=$1 AND id=$2',[f.tenantId,receipt.operation_id])).rows[0]?.result_id??null).not.toBeNull();
  const status=await get(c,'/api/v1/reports/operations/'+receipt.operation_id);expect(status.state).toBe('available');
  const id=required(status).report_id,detail=await get(c,`/api/v1/reports/${id}`),rows=await get(c,`/api/v1/reports/${id}/rows?limit=1`),inputs=await get(c,`/api/v1/reports/${id}/inputs?limit=1`);
  const tail=await get(c,`/api/v1/reports/${id}/rows?limit=1&cursor=${encodeURIComponent(rows.next_cursor)}`);
  const err=await c.request.get(`/api/v1/reports/${id}/rows?payroll=true`,{headers});expect(err.status()).toBe(400);const {request_id,...error}=await err.json();expect(request_id).toMatch(/^[a-f0-9-]{36}$/u);
  return {id,operation:receipt.operation_id,status,detail,rows,inputs,tail,error};
 }
 const evidence:unknown[]=[];
 const observations:{phase:string;after:Awaited<ReturnType<typeof capture>>[]}[]=[];
 try{
  const baseline=[];for(const c of contexts)baseline.push(await capture(c));evidence.push({baseline});
  const base={sessionId:f.owner.sessionId,locationId:loc,occurredAt:'2026-01-01T12:00:00Z',method:'Cash' as const,purpose:'Payroll' as const,paySubjectId:required(employee.employeeLocationIds[0]),amount:{currency:'USD',minorUnits:'100'}};
  async function restrictedEffects(){
   for(let n=0;n<500;n++){if((await db.processOneNotificationEvent(worker)).status==='idle')break;if(n===499)throw Error('Notification queue did not converge');}
   return (await inspect.query(`SELECT s.id,s.latest_revision_id,
    (SELECT count(*) FROM bm.reporting_dirty d WHERE d.tenant_id=s.tenant_id AND d.series_id=s.id) dirty,
    (SELECT count(*) FROM bm.reporting_revisions r WHERE r.tenant_id=s.tenant_id AND r.series_id=s.id) revisions,
    (SELECT count(*) FROM bm.notification_inbox n JOIN bm.reporting_revisions r ON r.tenant_id=n.tenant_id AND r.id=n.target_id WHERE r.tenant_id=s.tenant_id AND r.series_id=s.id) notices
    FROM bm.reporting_series s WHERE s.tenant_id=$1 AND NOT (s.scope->$2->>'payroll')::boolean ORDER BY s.id`,[f.tenantId,loc])).rows;
  }
  let priorEffects=await restrictedEffects();
  const payout=await db.createPayout(pool,{...base,idempotencyKey:randomUUID()});
  for(const phase of ['created','corrected','cancelled']){
   if(phase==='corrected')await db.correctPayout(pool,{...base,recordId:payout.id,expectedVersion:1,amount:{currency:'USD',minorUnits:'200'},idempotencyKey:randomUUID()});
   if(phase==='cancelled')await db.cancelPayout(pool,{sessionId:base.sessionId,locationId:loc,recordId:payout.id,expectedVersion:2,cancellationReason:'r2 hidden cancellation',idempotencyKey:randomUUID()});
   expect(await restrictedEffects()).toEqual(priorEffects);
   const after=[];for(const c of contexts)after.push(await capture(c));
   const database=(await inspect.query('SELECT r.*,s.scope,(SELECT jsonb_agg(x ORDER BY ordinal) FROM bm.reporting_rows x WHERE x.tenant_id=r.tenant_id AND x.report_id=r.id) rows FROM bm.reporting_revisions r JOIN bm.reporting_series s ON s.tenant_id=r.tenant_id AND s.id=r.series_id WHERE r.tenant_id=$1 ORDER BY r.generated_at',[f.tenantId])).rows;
   evidence.push({phase,after,database});writeFileSync(test.info().outputPath(phase+'.json'),JSON.stringify(evidence,null,2),{flag:'wx'});
   observations.push({phase,after});priorEffects=await restrictedEffects();
  }
  for(const {phase,after} of observations){
   for(let i=0;i<4;i++){
    const before=required(baseline[i]),next=required(after[i]),c=required(contexts[i]);
    expect(next.rows.items).toEqual(before.rows.items);expect(next.tail.items).toEqual(before.tail.items);expect(next.inputs.items).toEqual(before.inputs.items);expect(next.error).toEqual(before.error);
    // Only explicit generation identity, clock and revision-chain fields differ.
    // Each is validated, rather than dropping all report metadata from equality.
    const {id,version,supersedes_id,snapshot_at,generated_at,...semantic}=next.detail;
    const {id:oldId,version:oldVersion,supersedes_id:oldSupersedes,snapshot_at:oldSnapshot,generated_at:oldGenerated,...oldSemantic}=before.detail;
    expect(semantic).toEqual(oldSemantic);expect(id).toBe(next.id);expect(version).toBeGreaterThan(oldVersion);expect(supersedes_id).toBeTruthy();expect(Date.parse(snapshot_at)).toBeGreaterThanOrEqual(Date.parse(oldSnapshot));expect(Date.parse(generated_at)).toBeGreaterThanOrEqual(Date.parse(oldGenerated));expect(oldId).toBe(before.id);expect(oldSupersedes).toBeNull();
    const oldPage=await get(c,`/api/v1/reports/${before.id}/rows?limit=1`);expect(oldPage.items).toEqual(before.rows.items);expect(oldPage.report_id).toBe(before.id);expect(oldPage.next_cursor).toBeTruthy();
    expect(next.status).toEqual({operation_id:next.operation,state:'available',report_id:next.id});expect(next.inputs.next_cursor).toBeNull();expect(next.tail.next_cursor).toBeNull();
   }
   expect(required(after[4]).rows.items[0].payouts.payroll.minor_units).toBe(phase==='created'?'100':phase==='corrected'?'200':'0');
   expect(required(after[4]).rows.items[0].calendar.persisted).toBe(true);
   const historicalFull=await get(required(contexts[4]),`/api/v1/reports/${required(after[4]).id}/rows?limit=1`);expect(historicalFull.items).toEqual(required(after[4]).rows.items);
  }
 }finally{await Promise.all([...contexts.map(c=>c.close()),pool.end(),inspect.end(),worker.end()]);}
});

test('BM-027A R2 paired historical HTTP calendars ignore hidden-only persistence and retain authorized snapshots',async({browser})=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'r2-history'),loc=f.locations[0],twin=f.locations[1];
 const manager=await createTenantActor(pool,f,'manager',[loc,twin],'r2-history-manager'),employee=await createTenantActor(pool,f,'employee',[loc],'r2-history-subject');
 await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01' WHERE tenant_id=$1 AND id=$2",[f.tenantId,employee.membershipId]);
 for(const locationId of [loc,twin]){
  for(const feature of ['operations','financial_reports'])await db.delegatePermission(pool,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:required(manager.membershipId),grant:{locationId,feature,actions:['view'],fields:[feature==='financial_reports'?'reports.*':'operations.*'],canDelegate:false},idempotencyKey:randomUUID()});
  await db.updateLocationSettings(pool,{sessionId:f.owner.sessionId,locationId,command:{expected_version:1,timezone:'America/New_York',name:'Identical public location'},idempotencyKey:randomUUID()});
 }
 const managed=await actorContext(browser,manager),owner=await actorContext(browser,f.owner);
 async function get(c:BrowserContext,path:string){const r=await c.request.get(path,{headers});expect(r.status(),await r.text()).toBe(200);return r.json();}
 async function capture(c:BrowserContext,location:string){
  const r=await c.request.post('/api/v1/reports',{headers:mutationHeaders(),data:{location_ids:[location],period:'daily',from_date:'2026-03-08',through_date:'2026-03-08',format:'json'}});expect(r.status()).toBe(202);const receipt=await r.json();
  await expect.poll(async()=>(await inspect.query('SELECT result_id FROM bm.reporting_requests WHERE tenant_id=$1 AND id=$2',[f.tenantId,receipt.operation_id])).rows[0]?.result_id??null).not.toBeNull();
  const status=await get(c,'/api/v1/reports/operations/'+receipt.operation_id);expect(status.state).toBe('available');const id=status.report_id;
  return {id,detail:await get(c,'/api/v1/reports/'+id),rows:await get(c,`/api/v1/reports/${id}/rows`),inputs:await get(c,`/api/v1/reports/${id}/inputs`)};
 }
 function paired(a:Awaited<ReturnType<typeof capture>>,b:Awaited<ReturnType<typeof capture>>){
  expect(a.rows.items).toHaveLength(1);expect(b.rows.items).toHaveLength(1);expect(a.rows.items[0].location_id).toBe(loc);expect(b.rows.items[0].location_id).toBe(twin);
  expect({...a.rows.items[0],location_id:twin}).toEqual(b.rows.items[0]);expect(a.inputs.items).toEqual(b.inputs.items);
  expect(a.detail.summary.map((x:Record<string,unknown>)=>({...x,location_id:twin}))).toEqual(b.detail.summary);
 }
 try{
  const baseline=await capture(managed,loc),noActivity=await capture(managed,twin);paired(baseline,noActivity);
  const p=await db.createPayout(pool,{sessionId:f.owner.sessionId,locationId:loc,occurredAt:'2026-03-08T12:00:00Z',method:'Cash',purpose:'Payroll',paySubjectId:required(employee.employeeLocationIds[0]),amount:{currency:'USD',minorUnits:'100'},idempotencyKey:randomUUID()});
  await db.cancelPayout(pool,{sessionId:f.owner.sessionId,locationId:loc,recordId:p.id,expectedVersion:1,cancellationReason:'Synthetic hidden history',idempotencyKey:randomUUID()});
  const hidden=await capture(managed,loc),empty=await capture(managed,twin);paired(hidden,empty);expect(hidden.rows.items).toEqual(baseline.rows.items);
  for(const locationId of [loc,twin])await db.updateLocationSettings(pool,{sessionId:f.owner.sessionId,locationId,command:{expected_version:2,business_day_cutoff:'22:00'},idempotencyKey:randomUUID()});
  const settings=await capture(managed,loc),twinSettings=await capture(managed,twin);paired(settings,twinSettings);expect(settings.rows.items[0].calendar).toMatchObject({persisted:false,cutoff:'22:00',starts_at:'2026-03-09T02:00:00+00:00',ends_at:'2026-03-10T02:00:00+00:00'});
  const full=await capture(owner,loc);expect(full.rows.items[0].calendar).toEqual({...baseline.rows.items[0].calendar,persisted:true});
  expect(await get(managed,`/api/v1/reports/${hidden.id}/rows`)).toEqual(hidden.rows);
  writeFileSync(test.info().outputPath('historical-pairs.json'),JSON.stringify({baseline,noActivity,hidden,empty,settings,twinSettings,full},null,2),{flag:'wx'});
 }finally{await Promise.all([managed.close(),owner.close(),pool.end(),inspect.end()]);}
});

test('BM-027A R2 HTTP legacy restricted snapshots fail closed uniformly while full history remains available',async({browser})=>{
 const pool=runtimePool(),inspect=inspectionPool(),f=await createHttpTenant(pool,'r2-legacy'),loc=f.locations[0],manager=await createTenantActor(pool,f,'manager',[loc],'r2-legacy-manager');
 for(const feature of ['operations','financial_reports'])await db.delegatePermission(pool,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:required(manager.membershipId),grant:{locationId:loc,feature,actions:['view'],fields:[feature==='financial_reports'?'reports.*':'operations.*'],canDelegate:false},idempotencyKey:randomUUID()});
 const managed=await actorContext(browser,manager),owner=await actorContext(browser,f.owner),evidence=[];
 try{
  for(const context of [managed,owner]){
   const r=await context.request.post('/api/v1/reports',{headers:mutationHeaders(),data:{location_ids:[loc],period:'daily',from_date:'2026-01-01',through_date:'2026-01-01',format:'json'}});expect(r.status()).toBe(202);const receipt=await r.json();
   let id:string|null=null;await expect.poll(async()=>{id=(await inspect.query('SELECT result_id FROM bm.reporting_requests WHERE tenant_id=$1 AND id=$2',[f.tenantId,receipt.operation_id])).rows[0]?.result_id??null;return id;}).not.toBeNull();
   // Insert a legacy-shaped synthetic materialization; never update an existing
   // snapshot or disable immutability. The real 089->090 upgrade is proved in PG.
   const legacy=randomUUID(),operation=randomUUID();await inspect.query(`INSERT INTO bm.reporting_revisions(tenant_id,id,series_id,version,supersedes_id,snapshot_at,generated_at,summary,metadata_policy_version)
    SELECT tenant_id,$2,series_id,1000,id,snapshot_at,generated_at,summary,1 FROM bm.reporting_revisions WHERE tenant_id=$1 AND id=$3`,[f.tenantId,legacy,id]);
   await inspect.query('INSERT INTO bm.reporting_rows SELECT tenant_id,$2,ordinal,data FROM bm.reporting_rows WHERE tenant_id=$1 AND report_id=$3',[f.tenantId,legacy,id]);
   await inspect.query('INSERT INTO bm.reporting_requests(tenant_id,id,series_id,originating_session_id,result_id) SELECT tenant_id,$2,series_id,originating_session_id,$3 FROM bm.reporting_requests WHERE tenant_id=$1 AND id=$4',[f.tenantId,operation,legacy,receipt.operation_id]);
   const full=context===owner;
   for(const reader of [managed,owner])for(const suffix of ['', '/rows','/inputs']){const response=await reader.request.get(`/api/v1/reports/${legacy}${suffix}`,{headers});expect(response.status()).toBe(full&&reader===owner?200:404);const body=await response.json();if(response.status()===404){const {request_id,...stable}=body;expect(request_id).toMatch(/^[a-f0-9-]{36}$/u);expect(stable).toEqual({code:'NOT_FOUND',message:'The requested report is unavailable.'});}evidence.push({legacy,full,status:response.status(),body});}
   if(!full)for(const reader of [managed,owner])expect((await reader.request.get(`/api/v1/reports/operations/${operation}`,{headers})).status()).toBe(404);
  }
  writeFileSync(test.info().outputPath('legacy-http.json'),JSON.stringify(evidence,null,2),{flag:'wx'});
 }finally{await Promise.all([managed.close(),owner.close(),pool.end(),inspect.end()]);}
});
