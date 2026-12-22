import {writeTestEvidence} from '../support/test-evidence.js';
import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {afterAll,beforeAll,expect,it} from 'vitest';
import * as db from '@bm/database';
import {createPosMigrationTenant,createPosMigrationEvidence} from '../support/pos-migration-fixture.js';
import {outageDatabase} from '../support/outage-database.mjs';
import {createOwnedDatabasePool,endOwnedDatabasePool} from '../support/owned-database-pool.js';
import {reconciliationFixture} from '../support/pnc-reconciliation-fixture.js';
import {required} from '../support/required-value.js';
import { restrictPartner } from "../support/restricted-partner.js";
if(existsSync('.env'))process.loadEnvFile('.env');
const isolated=outageDatabase(process.env,db.createDatabasePool);
const runtime=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_DATABASE_URL??''),worker=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_WORKER_DATABASE_URL??''),inspect=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_MIGRATION_DATABASE_URL??'');
let f:Awaited<ReturnType<typeof createPosMigrationTenant>>;
beforeAll(async()=>{await isolated.setup();f=await createPosMigrationTenant(runtime,'Synthetic BM027');});
afterAll(async()=>{try{await Promise.all([endOwnedDatabasePool(runtime),endOwnedDatabasePool(worker),endOwnedDatabasePool(inspect)]);}finally{await isolated.close();}});
const command=():db.OperationalReportRequest=>({location_ids:[f.locations[0]],period:'daily',from_date:'2026-01-01',through_date:'2026-01-01',format:'json'});
const require=createRequire(new URL('../../packages/contracts/package.json',import.meta.url));
const Ajv=require('ajv/dist/2020.js').default,formats=require('ajv-formats').default,ajv=new Ajv({strict:false});formats(ajv);ajv.addSchema(JSON.parse(readFileSync('docs/m0/contracts/schemas.json','utf8')),'bm');
function valid(name:string,value:unknown){const v=ajv.compile({$ref:`bm#/$defs/${name}`});expect(v(value),JSON.stringify(v.errors)).toBe(true);}
async function publish(cmd=command(),sessionId=f.owner.sessionId){
 const request=await db.requestOperationalReport(runtime,{sessionId,command:cmd,idempotencyKey:randomUUID()});
 const claim=await db.claimOperationalReport(worker);expect(claim.job_id).toBe(request.operation_id);expect(await db.settleOperationalReport(worker,claim)).toMatchObject({status:'succeeded'});
 const status=await db.readOperationalReport<{report_id:string}>(runtime,{sessionId,kind:'status',id:request.operation_id});valid('ReportOperation',await db.readOperationalReport(runtime,{sessionId,kind:'status',id:request.operation_id}));
 const report=await db.readOperationalReport(runtime,{sessionId,kind:'report',id:status.report_id});valid('ReportRevision',report);
 const actorRows=await inspect.query("SELECT actor FROM bm.outbox_events WHERE aggregate_id=$1 AND event_type='report.revision.published.v1'",[status.report_id]);for(const row of actorRows.rows)valid('Actor',row.actor);
 const rows=await db.readOperationalReport<{items:Record<string,unknown>[]}>(runtime,{sessionId,kind:'rows',id:status.report_id});for(const row of rows.items)valid('ReportDay',row);
 return {id:status.report_id,report,rows:rows.items};
}
async function actor(role:'partner'|'manager'|'employee',loc=f.locations[0]){
 const user=await db.provisionIdentity(runtime,{email:`bm027-${randomUUID()}@example.invalid`,name:`Synthetic ${role}`,emailVerified:true});
 const member=await db.addTenantMembership(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectUserId:user,role,idempotencyKey:randomUUID()});
 if(role==='partner')await restrictPartner(runtime,{tenantId:f.tenantId,ownerUserId:f.owner.userId,membershipId:member,inspector:inspect});
 const assignment=role==='partner'?null:await db.assignLocation(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,membershipId:member,locationId:loc,role,activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
 const sid=randomUUID();await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`,[sid,user,randomUUID(),f.tenantId]);
 return {user,member,sid,assignment};
}
async function grants(member:string,loc=f.locations[0],sales=false){for(const feature of ['operations','financial_reports',...(sales?['sales_categories' as const]:[])] as const)await db.delegatePermission(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:member,
 grant:{locationId:loc,feature,actions:['view'],fields:[feature==='financial_reports'?'reports.*':'operations.*'],canDelegate:false},idempotencyKey:randomUUID()});}
async function drop(units:string,date='2026-01-01',loc=f.locations[0]){return db.createSafeDrop(runtime,{sessionId:f.owner.sessionId,locationId:loc,occurredAt:`${date}T12:00:00Z`,category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:units},idempotencyKey:randomUUID()});}
it('discovers only complete authorized projections and traverses revision history without hidden counts',async()=>{
 const loc=f.locations[2],manager=await actor('manager',loc),employee=await actor('employee',loc);await grants(manager.member,loc);
 const cmd={...command(),location_ids:[loc],from_date:'2026-09-01',through_date:'2026-09-01'};
 const ownerReport=await publish(cmd),first=await publish(cmd,manager.sid),second=await publish(cmd,manager.sid);
 const scope={sessionId:manager.sid,locationId:loc};
 const catalog=await db.discoverOperationalReports<{id:string}>(runtime,scope);
 expect(catalog.items.map(r=>r.id)).toContain(second.id);expect(catalog.items.map(r=>r.id)).not.toContain(ownerReport.id);
 expect(Object.keys(catalog).sort()).toEqual(['items','next_id']);
 const history=await db.discoverOperationalReports<{id:string}>(runtime,{...scope,anchorId:first.id,limit:1});
 expect(history.items).toHaveLength(1);expect(history.next_id).toBeTruthy();
 const tail=await db.discoverOperationalReports<{id:string}>(runtime,{...scope,anchorId:first.id,limit:1,afterId:required(history.next_id)});
 expect(new Set([...history.items,...tail.items].map(r=>r.id))).toEqual(new Set([first.id,second.id]));expect(tail.next_id).toBeNull();
 for(const input of [{...scope,locationId:f.locations[1]},{...scope,anchorId:ownerReport.id},{...scope,anchorId:randomUUID()},{...scope,sessionId:employee.sid}])await expect(db.discoverOperationalReports(runtime,input)).rejects.toMatchObject({code:'BM404'});
 await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive' WHERE tenant_id=$1 AND id=$2",[f.tenantId,manager.assignment]);
 await expect(db.discoverOperationalReports(runtime,scope)).rejects.toMatchObject({code:'BM404'});
 await expect(db.withWorkerTransaction(worker,c=>c.query('SELECT bm.reporting_discover($1,NULL,$2,NULL,NULL,20)',[f.owner.sessionId,loc]))).rejects.toMatchObject({code:'42501'});
 await expect(db.withApplicationTransaction(runtime,c=>c.query('SELECT bm.reporting_visible_revision($1,NULL,$2)',[f.owner.sessionId,first.id]))).rejects.toMatchObject({code:'42501'});
});
it('publishes one exact immutable daily representation through the real worker boundary',async()=>{
 const request=await db.requestOperationalReport(runtime,{sessionId:f.owner.sessionId,command:command(),idempotencyKey:randomUUID()});
 expect(await db.readOperationalReport(runtime,{sessionId:f.owner.sessionId,kind:'status',id:request.operation_id})).toMatchObject({state:'queued',report_id:null});
 const claim=await db.claimOperationalReport(worker);expect(claim.status).toBe('claimed');
 expect(await db.readOperationalReport(runtime,{sessionId:f.owner.sessionId,kind:'status',id:request.operation_id})).toMatchObject({state:'processing'});
 const result=await db.settleOperationalReport(worker,claim);expect(result).toMatchObject({status:'succeeded'});
 const status=await db.readOperationalReport<{report_id:string}>(runtime,{sessionId:f.owner.sessionId,kind:'status',id:request.operation_id});
 const report=await db.readOperationalReport(runtime,{sessionId:f.owner.sessionId,kind:'report',id:status.report_id});expect(report).toMatchObject({version:1,freshness:'current'});
 const rows=await db.readOperationalReport<{items:Record<string,unknown>[]}>(runtime,{sessionId:f.owner.sessionId,kind:'rows',id:status.report_id});
 expect(rows.items[0]).toMatchObject({safe_drops:{total:{currency:'USD',minor_units:'0'}},pos:{gross:null,void:null},ebt:{state:'disabled'}});
 expect(await db.settleOperationalReport(worker,claim)).toMatchObject({status:'succeeded'});
 expect((await inspect.query("SELECT count(*)::int n FROM bm.outbox_events WHERE aggregate_id=$1 AND event_type='report.revision.published.v1'",[status.report_id])).rows[0]?.n).toBe(1);
});
it('uses an independent integer oracle beyond bigint; cancellations preserve old versions and trigger a revision',async()=>{
 const max='9223372036854775807';const entries=await Promise.all([drop(max),drop(max),drop('9007199254740993')]);
 const first=await publish();expect(first.rows[0]).toMatchObject({safe_drops:{total:{minor_units:'18455751272964292607'}}});
 expect((await inspect.query(`SELECT sum(s.amount_minor_units)::text total FROM bm.safe_drop_revisions s JOIN bm.operation_records h ON h.tenant_id=s.tenant_id AND h.current_revision_id=s.operation_revision_id WHERE s.tenant_id=$1 AND s.location_id=$2 AND h.current_state='active'`,[f.tenantId,f.locations[0]])).rows[0]?.total).toBe('18455751272964292607');
 await db.cancelSafeDrop(runtime,{sessionId:f.owner.sessionId,locationId:f.locations[0],recordId:required(entries[0]).id,expectedVersion:1,cancellationReason:'Synthetic duplicate',idempotencyKey:randomUUID()});
 expect(await db.readOperationalReport(runtime,{sessionId:f.owner.sessionId,kind:'report',id:first.id})).toMatchObject({freshness:'revision_pending'});
 expect((await db.readOperationalReport<{items:unknown[]}>(runtime,{sessionId:f.owner.sessionId,kind:'rows',id:first.id})).items).toEqual(first.rows);
 expect(await db.processOneOperationalReport(worker)).toMatchObject({status:'succeeded'});
 const head=(await inspect.query('SELECT latest_revision_id FROM bm.reporting_series WHERE tenant_id=$1 AND latest_revision_id<>$2 ORDER BY id',[f.tenantId,first.id])).rows.find(x=>x.latest_revision_id!==first.id)?.latest_revision_id as string;
 expect(head).toBeTruthy();expect(await db.readOperationalReport(runtime,{sessionId:f.owner.sessionId,kind:'report',id:first.id})).toMatchObject({freshness:'superseded'});
});
it('validates all required period families and rejects impossible dates, nulls, duplicate locations and renderer requests',async()=>{
 for(const [period,from,through]of [['daily','2026-02-03','2026-02-03'],['weekly','2026-02-02','2026-02-08'],['monthly','2024-02-01','2024-02-29'],['yearly','2024-01-01','2024-12-31'],['custom','2026-01-02','2026-01-04']] as const){
  const result=await publish({...command(),period,from_date:from,through_date:through});expect(result.report).toMatchObject({period,from_date:from,through_date:through});
 }
 for(const patch of [{from_date:'2026-02-30'},{format:null},{format:'csv'},{period:'weekly'},{period:'monthly'},{through_date:'2027-01-02'},{location_ids:[f.locations[0],f.locations[0]]}])
  await expect(db.requestOperationalReport(runtime,{sessionId:f.owner.sessionId,command:{...command(),...patch} as db.OperationalReportRequest,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM422'});
});
it('enforces exact manager/partner scope, employee and foreign denials, hidden payroll invariance and revoked retrieval',async()=>{
 const manager=await actor('manager'),partner=await actor('partner'),employee=await actor('employee');await grants(manager.member);await grants(partner.member);
 const managerReport=await publish(command(),manager.sid),partnerReport=await publish(command(),partner.sid);
 expect(managerReport.rows[0]).toMatchObject({payouts:{scope:'non_payroll_only',payroll:null},pos:{sales_state:'unavailable'}});
 await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01' WHERE tenant_id=$1 AND id=$2",[f.tenantId,employee.member]);
 for(const units of ['1','9223372036854775807'])await db.createPayout(runtime,{sessionId:f.owner.sessionId,locationId:f.locations[0],occurredAt:'2026-01-01T12:00:00Z',method:'Cash',purpose:'Payroll',paySubjectId:required(employee.assignment),amount:{currency:'USD',minorUnits:units},notes:'PRIVATE-REPORT-NOTE',idempotencyKey:randomUUID()});
 expect(await db.readOperationalReport(runtime,{sessionId:manager.sid,kind:'report',id:managerReport.id})).toEqual(managerReport.report);
 expect((await db.readOperationalReport<{items:unknown[]}>(runtime,{sessionId:partner.sid,kind:'rows',id:partnerReport.id})).items).toEqual(partnerReport.rows);
 const second=await publish(command(),manager.sid);expect(second.rows).toEqual(managerReport.rows);
 expect(JSON.stringify(second)).not.toMatch(/PRIVATE-REPORT-NOTE|pay_subject|storage_key|advance|reason/u);
 for(const sid of [employee.sid])await expect(db.requestOperationalReport(runtime,{sessionId:sid,command:command(),idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM404'});
 for(const loc of [f.locations[1],randomUUID()])await expect(db.requestOperationalReport(runtime,{sessionId:manager.sid,command:{...command(),location_ids:[loc]},idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM404'});
 const foreign=await createPosMigrationTenant(runtime,'Synthetic BM027 foreign');await expect(db.readOperationalReport(runtime,{sessionId:foreign.owner.sessionId,kind:'report',id:managerReport.id})).rejects.toMatchObject({code:'BM404'});
 await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive' WHERE tenant_id=$1 AND id=$2",[f.tenantId,manager.assignment]);
 await expect(db.readOperationalReport(runtime,{sessionId:manager.sid,kind:'report',id:managerReport.id})).rejects.toMatchObject({code:'BM404'});
});
it('retains exact POS, Lottery and Fuel meanings without exposing source notes or mutating business facts',async()=>{
 const loc=f.locations[1],date='2026-01-10',base={sessionId:f.owner.sessionId,locationId:loc};
 const evidence=await createPosMigrationEvidence(inspect,f,loc),receipt=await db.submitPosReport(runtime,{...base,business_date:date,shift_assignment_id:null,evidence_id:evidence,evidence_version:1,override_note:'PRIVATE-OVERRIDE',idempotencyKey:randomUUID()});
 await db.recordEvidencedSales(runtime,{...base,business_date:date,report_id:receipt.id,report_version:receipt.version,gross_sales:{currency:'USD',minor_units:'123456'},void_total:{currency:'USD',minor_units:'0'},categories:[],evidence_id:evidence,idempotencyKey:randomUUID()});
 await db.configureLottery(runtime,{...base,enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
 for(const [component,a,r]of [['Lottery Sales','142000','140000'],['Lottery Payouts','57000','58000'],['Scratch-Off Sales','88000','90000']])for(const [field,units]of [['Actual',a],['Registered',r]])await db.mutateLottery(runtime,{...base,action:'create',payload:{business_date:date,component,field,amount:{currency:'USD',minor_units:units}},idempotencyKey:randomUUID()});
 const config=await db.discoverFuel(runtime,{...base,collection:'configuration'}),grade=String(config.items.find(x=>x.kind==='grade'&&x.label==='Regular')?.id),tank=String(config.items.find(x=>x.kind==='tank'&&x.grade_id===grade)?.id);
 const fuelBase={business_date:date,grade_id:grade,tank_id:tank,shift_assignment_id:null};let version=0;const deliveries:string[]=[];
 for(const [kind,gallons]of [['opening','8500'],['delivery','3000'],['delivery','2000'],['sold','4200'],['closing','9250']]){
  const value=await db.mutateFuel(runtime,{...base,action:'create',payload:{...fuelBase,kind,gallons,occurred_at:date+'T12:00:00Z',expected_worksheet_version:version++},idempotencyKey:randomUUID()});if(kind==='delivery')deliveries.push(String(value.id));
 }
 await db.mutateFuel(runtime,{...base,action:'confirm',payload:{...fuelBase,expected_version:5,mode:'complete_list',confirmed_delivery_ids:deliveries},idempotencyKey:randomUUID()});
 const facts=async()=>JSON.stringify((await inspect.query(`SELECT (SELECT count(*) FROM bm.operation_records WHERE tenant_id=$1) operations,(SELECT count(*) FROM bm.economic_events WHERE tenant_id=$1) economic,(SELECT count(*) FROM bm.business_days WHERE tenant_id=$1) days,(SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1) audits`,[f.tenantId])).rows);
 const before=await facts(),r=await publish({...command(),location_ids:[loc],from_date:date,through_date:date});expect(await facts()).toBe(before);
 expect(r.rows[0]).toMatchObject({pos:{gross:{minor_units:'123456'},void:{minor_units:'0'}},lottery:{lottery_sales:{difference:{minor_units:'2000'}},lottery_payouts:{difference:{minor_units:'-1000'}},scratch_off_sales:{difference:{minor_units:'-2000'}}},fuel:[{expected_closing:'9300',over_short:'-50',delivery_total:'5000',sold:'4200'}]});
 expect(JSON.stringify(r)).not.toContain(evidence);expect(JSON.stringify(r)).not.toContain('PRIVATE-OVERRIDE');
});
it('uses retained local business calendars across DST, partitions locations and traverses frozen pages exactly',async()=>{
 const loc=f.locations[2],settings=await db.getLocationSettings(runtime,{sessionId:f.owner.sessionId,locationId:loc});
 await db.updateLocationSettings(runtime,{sessionId:f.owner.sessionId,locationId:loc,command:{expected_version:settings.version,timezone:'America/New_York',business_day_cutoff:'22:00'},idempotencyKey:randomUUID()});
 await drop('100','2026-03-08',loc);const result=await publish({...command(),location_ids:[loc,f.locations[1]],period:'custom',from_date:'2026-03-07',through_date:'2026-03-09'});
 const dst=result.rows.find(r=>r.location_id===loc&&r.business_date==='2026-03-07');expect(dst).toMatchObject({calendar:{starts_at:'2026-03-08T03:00:00+00:00',ends_at:'2026-03-09T02:00:00+00:00',timezone:'America/New_York'},safe_drops:{total:{minor_units:'100'}}});
 let after='0';const seen:Record<string,unknown>[]=[];for(let i=0;i<10;i++){const page=await db.readOperationalReport<{items:Record<string,unknown>[];next_ordinal:string|null}>(runtime,{sessionId:f.owner.sessionId,kind:'rows',id:result.id,limit:1,afterOrdinal:after});seen.push(...page.items);if(page.next_ordinal===null)break;after=page.next_ordinal;}
 expect(seen).toEqual(result.rows);expect(new Set(seen.map(x=>`${x.location_id}:${x.business_date}`)).size).toBe(6);
 const oracle=(await inspect.query('SELECT data FROM bm.reporting_rows WHERE tenant_id=$1 AND report_id=$2 ORDER BY ordinal',[f.tenantId,result.id])).rows.map(x=>x.data);expect(seen).toEqual(oracle);
 const plan=(await inspect.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT data FROM bm.reporting_rows WHERE tenant_id=$1 AND report_id=$2 AND ordinal>1 ORDER BY ordinal LIMIT 2',[f.tenantId,result.id])).rows;writeTestEvidence("initial-page-plan.json",plan);
});
it('rechecks queued authority, rejects worker forgery and proves genuine concurrent SKIP LOCKED claims',async()=>{
 const partner=await actor('partner');await grants(partner.member);const key=randomUUID();
 const first=await db.requestOperationalReport(runtime,{sessionId:partner.sid,command:command(),idempotencyKey:key});expect(await db.requestOperationalReport(runtime,{sessionId:partner.sid,command:command(),idempotencyKey:key})).toEqual(first);
 const second=await db.requestOperationalReport(runtime,{sessionId:partner.sid,command:{...command(),location_ids:[f.locations[0]],from_date:'2026-01-02',through_date:'2026-01-02'},idempotencyKey:randomUUID()});
 const lock=await inspect.connect();await lock.query('BEGIN');await lock.query('SELECT id FROM bm.durable_jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[f.tenantId,first.operation_id]);
 let claim:db.ReportingClaim;try{claim=await db.claimOperationalReport(worker);expect(claim.job_id).toBe(second.operation_id);}finally{await lock.query('ROLLBACK');lock.release();}
 expect(await db.settleOperationalReport(worker,required(claim))).toMatchObject({status:'succeeded'});
 const pending=await db.claimOperationalReport(worker);expect(pending.job_id).toBe(first.operation_id);
 expect(await db.settleOperationalReport(worker,{...pending,lease_token:randomUUID()})).toMatchObject({status:'stale'});
 await inspect.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[f.tenantId,partner.member]);
 expect(await db.settleOperationalReport(worker,pending)).toMatchObject({status:'quarantined'});
 expect(await db.readOperationalReport(runtime,{sessionId:f.owner.sessionId,kind:'status',id:first.operation_id})).toEqual({operation_id:first.operation_id,state:'failed',report_id:null});
 await expect(db.readOperationalReport(runtime,{sessionId:partner.sid,kind:'status',id:first.operation_id})).rejects.toMatchObject({code:'BM404'});
 await expect(db.withWorkerTransaction(worker,c=>c.query('SELECT * FROM bm.reporting_revisions'))).rejects.toMatchObject({code:'42501'});
 await expect(db.withApplicationTransaction(runtime,c=>c.query('SELECT bm.reporting_claim(30)'))).rejects.toMatchObject({code:'42501'});
});
it('requires explicit reports support scope, denies ordinary administrators and expires READ_ONLY/FULL access at every boundary',async()=>{
 for(const mode of ['READ_ONLY','FULL'] as const){
  const user=await db.provisionIdentity(runtime,{email:`bm027-support-${randomUUID()}@example.invalid`,name:'Synthetic report support',emailVerified:true});
  await inspect.query('INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)',[user]);const sid=randomUUID();
  await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`,[sid,user,randomUUID(),f.tenantId]);
  await expect(db.requestOperationalReport(runtime,{sessionId:sid,command:command(),idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM404'});
  const startsAt=new Date(Date.now()-60000).toISOString(),endsAt=new Date(Date.now()+3000).toISOString(),recordTypes=['operations','reports'] as const,actions=['view'] as const,fields=['operations.*','reports.*'];
  const requested=await db.requestSupportGrant(runtime,{sessionId:sid,administratorId:user,locationIds:[f.locations[0]],mode,recordTypes,actions,fields,startsAt,endsAt,idempotencyKey:randomUUID()});
  const grant=await db.approveOrExtendSupportGrant(runtime,{sessionId:f.owner.sessionId,grantId:requested.id,expectedVersion:requested.version,mode,recordTypes,actions,fields,startsAt,endsAt,idempotencyKey:randomUUID()});
  await runtime.query('UPDATE bm_auth.sessions SET selected_support_grant_id=$2 WHERE id=$1',[sid,grant.id]);
  const scope={sessionId:sid,supportGrantId:grant.id},key=randomUUID(),request=await db.requestOperationalReport(runtime,{...scope,command:command(),idempotencyKey:key});
  const claim=await db.claimOperationalReport(worker);expect(claim.job_id).toBe(request.operation_id);expect(await db.settleOperationalReport(worker,claim)).toMatchObject({status:'succeeded'});
  const status=await db.readOperationalReport<{report_id:string}>(runtime,{...scope,kind:'status',id:request.operation_id});
  const eventActor=(await inspect.query("SELECT actor FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='report.revision.published.v1'",[f.tenantId,status.report_id])).rows[0]?.actor;valid('Actor',eventActor);expect(eventActor).toEqual({id:user,kind:'support',support_grant_id:grant.id});
  expect((await db.readOperationalReport<{items:unknown[]}>(runtime,{...scope,kind:'rows',id:status.report_id})).items[0]).toMatchObject({payouts:{scope:'non_payroll_only'},pos:{sales_state:'unavailable'}});
  await expect(db.requestOperationalReport(runtime,{...scope,command:{...command(),location_ids:[f.locations[1]]},idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM404'});
  if(mode==='FULL')await db.revokeSupportGrant(runtime,{sessionId:f.owner.sessionId,grantId:grant.id,expectedVersion:grant.version,idempotencyKey:randomUUID()});
  else await new Promise(resolve=>setTimeout(resolve,Math.max(0,Date.parse(endsAt)-Date.now()+10)));
  for(const kind of ['report','rows','inputs'] as const)await expect(db.readOperationalReport(runtime,{...scope,kind,id:status.report_id})).rejects.toMatchObject({code:'BM404'});
  await expect(db.requestOperationalReport(runtime,{...scope,command:command(),idempotencyKey:key})).rejects.toMatchObject({code:'BM404'});
 }
});
it('retains EBT zero versus missing and complete tender coverage without inventing POS gross',async()=>{
 const a=await actor('employee'),b=await actor('employee'),loc=f.locations[0],today=new Date().toISOString().slice(0,10),base={sessionId:f.owner.sessionId,locationId:loc};
 const draft=await db.createScheduleVersion(runtime,{...base,label:'Synthetic BM027 EBT roster',idempotencyKey:randomUUID()});
 const schedule=await db.publishScheduleVersion(runtime,{sessionId:f.owner.sessionId,scheduleVersionId:draft.scheduleVersionId,expectedScheduleVersion:draft.version,
 assignments:[required(a.assignment),required(b.assignment)].map(employeeLocationId=>({employeeLocationId,localDate:today,localStartAt:today+'T00:00:00',localEndAt:today+'T23:59:00',resolvedStartAt:today+'T00:00:00Z',resolvedEndAt:today+'T23:59:00Z',startUtcOffsetSeconds:0,endUtcOffsetSeconds:0,responsibilities:['operations'],overlapApproved:false})),idempotencyKey:randomUUID()});
 await db.configureEbt(runtime,{...base,enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
 const create=(i:number,units:string)=>db.mutateEbt(runtime,{...base,action:'create',payload:{business_date:today,shift_assignment_id:schedule.assignmentIds[i],amount:{currency:'USD',minor_units:units}},idempotencyKey:randomUUID()});
 await create(0,'0');const cmd={...command(),from_date:today,through_date:today};const partial=await publish(cmd);
 expect(partial.rows[0]).toMatchObject({ebt:{state:'incomplete',subtotal:{minor_units:'0'},expected_shifts:2,missing_shifts:1},pos:{gross:null}});
 await create(1,'10000');const complete=await publish(cmd);expect(complete.rows[0]).toMatchObject({ebt:{state:'complete',subtotal:{minor_units:'10000'},missing_shifts:0},pos:{gross:null}});
});
it.each([
 ['2026-03-07','2026-03-08T03:00:00Z','2026-03-09T02:00:00Z'],
 ['2026-10-31','2026-11-01T02:00:00Z','2026-11-02T03:00:00Z']
])('keeps independent PNC half-open DST window %s and the machine-minus-recorded oracle',async(date,start,end)=>{
 const pnc=await reconciliationFixture(runtime,inspect,db,{timezone:'America/New_York',start,end,minor:'255000'});
 await pnc.drop('260000',start);await pnc.drop('777',end);await pnc.drop('999',start,'Reg Safe');
 const op=await db.enqueuePncReconciliation(runtime,{...pnc.base,windowId:pnc.report.window_id,command:pnc.command(),idempotencyKey:randomUUID()});
 expect(await db.processOnePncReconciliation(worker)).toMatchObject({status:'succeeded'});
 const status=await db.readPncComparison(runtime,{...pnc.base,kind:'status',recordId:op.operation_id});expect(status.state).toBe('succeeded');
 const result=await publish({...command(),location_ids:[pnc.location],from_date:date,through_date:date},pnc.sessionId);
 expect(result.rows[0]).toMatchObject({pnc:[{window:{timezone:'America/New_York',local_start_date:date},comparison:{status:'mismatch',recorded_total:{minor_units:'260000'},machine_total:{minor_units:'255000'},difference:{minor_units:'-5000'}}}]});
 expect(JSON.stringify(result)).not.toMatch(/storage_key|raw_ocr|source_statement|original_filename/u);
 // The ordinary business date differs from this PNC window's local-start date.
 // BM-019's location epoch makes the frozen current comparison stale.
 await pnc.drop('1',new Date(Date.parse(start)+3*60*60*1000).toISOString());
 expect(await db.readOperationalReport(runtime,{sessionId:pnc.sessionId,kind:'report',id:result.id})).toMatchObject({freshness:'revision_pending'});
});
it('freezes one MVCC snapshot across a concurrent source commit and retains pending invalidation for the next version',async()=>{
 const cmd={...command(),period:'custom' as const,from_date:'2026-04-01',through_date:'2026-04-02'},op=await db.requestOperationalReport(runtime,{sessionId:f.owner.sessionId,command:cmd,idempotencyKey:randomUUID()}),claim=await db.claimOperationalReport(worker);
 expect(claim.job_id).toBe(op.operation_id);const gate=await inspect.connect(),key=270270;
 await gate.query('BEGIN');await gate.query('SELECT pg_advisory_xact_lock($1)',[key]);
 await inspect.query(`CREATE FUNCTION bm.bm027_snapshot_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.ordinal=1 THEN PERFORM pg_advisory_xact_lock(270270); END IF; RETURN NEW; END $$`);
 await inspect.query('CREATE TRIGGER bm027_snapshot_pause BEFORE INSERT ON bm.reporting_rows FOR EACH ROW EXECUTE FUNCTION bm.bm027_snapshot_pause()');
 const generating=db.settleOperationalReport(worker,claim);
 try{
  let blocked=false;for(let i=0;i<100;i++){blocked=(await inspect.query("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=$1 AND NOT granted) present",[key])).rows[0]?.present===true;if(blocked)break;await new Promise(resolve=>setTimeout(resolve,10));}
  expect(blocked).toBe(true);await drop('200','2026-04-02');await gate.query('ROLLBACK');
  expect(await generating).toMatchObject({status:'succeeded'});
 }finally{await gate.query('ROLLBACK');gate.release();await inspect.query('DROP TRIGGER bm027_snapshot_pause ON bm.reporting_rows');await inspect.query('DROP FUNCTION bm.bm027_snapshot_pause()');}
 const status=await db.readOperationalReport<{report_id:string}>(runtime,{sessionId:f.owner.sessionId,kind:'status',id:op.operation_id});
 const rows=await db.readOperationalReport<{items:unknown[]}>(runtime,{sessionId:f.owner.sessionId,kind:'rows',id:status.report_id});expect(rows.items).toHaveLength(2);
 expect(rows.items[1]).toMatchObject({safe_drops:{total:{minor_units:'0'}}});expect(await db.readOperationalReport(runtime,{sessionId:f.owner.sessionId,kind:'report',id:status.report_id})).toMatchObject({freshness:'revision_pending'});
 expect((await publish(cmd)).rows[1]).toMatchObject({safe_drops:{total:{minor_units:'200'}}});
});
it('publishes one canonical reference event and routes revision notices only to readers authorized for the entire frozen projection',async()=>{
 const privileged=await actor('partner'),ordinary=await actor('manager');await grants(privileged.member,f.locations[0],true);await grants(ordinary.member);
 await db.delegatePermission(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:privileged.member,grant:{locationId:null,feature:'payroll',actions:['view'],fields:['payroll.*'],canDelegate:false},idempotencyKey:randomUUID()});
 const result=await publish();expect(await db.readOperationalReport(runtime,{sessionId:privileged.sid,kind:'report',id:result.id})).toEqual(result.report);
 await expect(db.readOperationalReport(runtime,{sessionId:ordinary.sid,kind:'report',id:result.id})).rejects.toMatchObject({code:'BM404'});
 for(let n=0;n<2000;n++){const processed=await db.processOneNotificationEvent(worker);if(processed.status==='idle')break;if(n===1999)throw Error('Synthetic notification backlog did not converge.');}
 const events=(await inspect.query("SELECT id,payload FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='report.revision.published.v1'",[f.tenantId,result.id])).rows;
 expect(events).toHaveLength(1);valid('ReportPayload',events[0]?.payload);expect(JSON.stringify(events)).not.toMatch(/minor_units|notes|storage|pay_subject/u);
 const inbox=(await inspect.query("SELECT recipient_id FROM bm.notification_inbox WHERE tenant_id=$1 AND target_id=$2 AND kind='report_revision'",[f.tenantId,result.id])).rows.map(x=>x.recipient_id);
 expect(inbox).toContain(privileged.member);expect(inbox).not.toContain(ordinary.member);expect(new Set(inbox).size).toBe(inbox.length);
});
it('aggregates signed Lottery differences and exact gallons beyond individual storage bounds with explicit coverage counts',async()=>{
 const base={sessionId:f.owner.sessionId,locationId:f.locations[1]},dates=['2026-01-11','2026-01-12'];
 for(const date of dates)for(const component of ['Lottery Sales','Lottery Payouts','Scratch-Off Sales'])for(const [field,units]of [['Actual','9223372036854775807'],['Registered','0']])await db.mutateLottery(runtime,{...base,action:'create',payload:{business_date:date,component,field,amount:{currency:'USD',minor_units:units}},idempotencyKey:randomUUID()});
 const config=await db.discoverFuel(runtime,{...base,collection:'configuration'}),grade=String(config.items.find(x=>x.kind==='grade'&&x.label==='Regular')?.id),tank=String(config.items.find(x=>x.kind==='tank'&&x.grade_id===grade)?.id);
 const payload={business_date:dates[0],grade_id:grade,tank_id:tank,shift_assignment_id:null};const deliveries:string[]=[];let version=0;
 for(const [kind,gallons]of [['opening','0'],['delivery','999999999999999999.999999'],['delivery','999999999999999999.999999'],['sold','0'],['closing','0']]){
  const value=await db.mutateFuel(runtime,{...base,action:'create',payload:{...payload,kind,gallons,occurred_at:dates[0]+'T12:00:00Z',expected_worksheet_version:version++},idempotencyKey:randomUUID()});if(kind==='delivery')deliveries.push(String(value.id));
 }
 await db.mutateFuel(runtime,{...base,action:'confirm',payload:{...payload,expected_version:5,mode:'complete_list',confirmed_delivery_ids:deliveries},idempotencyKey:randomUUID()});
 const result=await publish({...command(),location_ids:[f.locations[1]],period:'custom',from_date:dates[0]??'',through_date:dates[1]??''});
 expect(result.rows[0]).toMatchObject({fuel:[{expected_closing:'1999999999999999999.999998',over_short:'-1999999999999999999.999998'}]});
 expect(result.report).toMatchObject({summary:[{days:2,modules:{lottery:{lottery_sales:{difference:{minor_units:'18446744073709551614'},paired_days:2},lottery_payouts:{difference:{minor_units:'18446744073709551614'}}},fuel:[{unit:'US_gallon',worksheet_days:1,delivered:'1999999999999999999.999998'}]}}]});
});
it('keeps manager Payroll at A from granting Payroll totals, provenance or dirty metadata at B in a combined report',async()=>{
 const manager=await actor('manager'),employee=await actor('employee',f.locations[1]);
 await db.assignLocation(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,membershipId:manager.member,locationId:f.locations[1],role:'manager',activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
 await grants(manager.member);await grants(manager.member,f.locations[1]);
 // A valid persisted exact-location delegation uses the established private
 // payout field chain, independently of the report/Operations grants above.
 await inspect.query(`INSERT INTO bm.permission_grants(tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,granted_by_membership_id,grant_source)
 SELECT $1,$2,$3,$4,'payroll',ARRAY['view'],ARRAY['payroll.*'],false,m.id,'owner_delegation' FROM bm.tenant_memberships m WHERE m.tenant_id=$1 AND m.user_id=$5`,[f.tenantId,randomUUID(),manager.member,f.locations[0],f.owner.userId]);
 await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01' WHERE tenant_id=$1 AND id=$2",[f.tenantId,employee.member]);
 const payout=(units:string)=>db.createPayout(runtime,{sessionId:f.owner.sessionId,locationId:f.locations[1],occurredAt:'2026-01-05T12:00:00Z',method:'Cash',purpose:'Payroll',paySubjectId:required(employee.assignment),amount:{currency:'USD',minorUnits:units},idempotencyKey:randomUUID()});
 await payout('1');const cmd={...command(),location_ids:[f.locations[0],f.locations[1]],from_date:'2026-01-05',through_date:'2026-01-05'},first=await publish(cmd,manager.sid);
 expect(first.rows.find(r=>r.location_id===f.locations[0])).toMatchObject({payouts:{scope:'all_authorized'}});
 expect(first.rows.find(r=>r.location_id===f.locations[1])).toMatchObject({payouts:{scope:'non_payroll_only',payroll:null,total:{minor_units:'0'}}});
 await payout('9223372036854775807');expect(await db.readOperationalReport(runtime,{sessionId:manager.sid,kind:'report',id:first.id})).toEqual(first.report);
 const second=await publish(cmd,manager.sid);expect(second.rows).toEqual(first.rows);expect(second.report.summary).toEqual(first.report.summary);
});
it('treats a literal support star as a label and never as Payroll field authority',async()=>{
 const employee=await actor('employee'),loc=f.locations[0],date=new Date().toISOString().slice(0,10);
 await db.createPayout(runtime,{sessionId:f.owner.sessionId,locationId:loc,occurredAt:new Date().toISOString(),method:'Cash',purpose:'Payroll',paySubjectId:required(employee.assignment),amount:{currency:'USD',minorUnits:'77777'},idempotencyKey:randomUUID()});
 const user=await db.provisionIdentity(runtime,{email:`bm027-literal-${randomUUID()}@example.invalid`,name:'Synthetic literal field support',emailVerified:true});await inspect.query('INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)',[user]);const sid=randomUUID();
 await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)`,[sid,user,randomUUID(),f.tenantId]);
 const startsAt=new Date(Date.now()-60000).toISOString(),endsAt=new Date(Date.now()+3600000).toISOString(),recordTypes=['operations','reports','payroll'] as const,actions=['view'] as const,fields=['operations.*','reports.*','*'];
 const requested=await db.requestSupportGrant(runtime,{sessionId:sid,administratorId:user,locationIds:[loc],mode:'READ_ONLY',recordTypes,actions,fields,startsAt,endsAt,idempotencyKey:randomUUID()});
 const grant=await db.approveOrExtendSupportGrant(runtime,{sessionId:f.owner.sessionId,grantId:requested.id,expectedVersion:requested.version,mode:'READ_ONLY',recordTypes,actions,fields,startsAt,endsAt,idempotencyKey:randomUUID()});
 await runtime.query('UPDATE bm_auth.sessions SET selected_support_grant_id=$2 WHERE id=$1',[sid,grant.id]);
 const scope={sessionId:sid,supportGrantId:grant.id},request=await db.requestOperationalReport(runtime,{...scope,command:{...command(),from_date:date,through_date:date},idempotencyKey:randomUUID()}),claim=await db.claimOperationalReport(worker);
 expect(claim.job_id).toBe(request.operation_id);expect(await db.settleOperationalReport(worker,claim)).toMatchObject({status:'succeeded'});
 const status=await db.readOperationalReport<{report_id:string}>(runtime,{...scope,kind:'status',id:request.operation_id}),rows=await db.readOperationalReport<{items:unknown[]}>(runtime,{...scope,kind:'rows',id:status.report_id});
 expect(rows.items[0]).toMatchObject({payouts:{scope:'non_payroll_only',payroll:null,total:{minor_units:'0'}}});expect(JSON.stringify(rows)).not.toContain('77777');
 await runtime.query('UPDATE bm_auth.sessions SET selected_support_grant_id=NULL WHERE id=$1',[sid]);
 const allowedFields=['operations.*','reports.*','payroll.*'],allowedRequest=await db.requestSupportGrant(runtime,{sessionId:sid,administratorId:user,locationIds:[loc],mode:'READ_ONLY',recordTypes,actions,fields:allowedFields,startsAt,endsAt,idempotencyKey:randomUUID()});
 const allowed=await db.approveOrExtendSupportGrant(runtime,{sessionId:f.owner.sessionId,grantId:allowedRequest.id,expectedVersion:allowedRequest.version,mode:'READ_ONLY',recordTypes,actions,fields:allowedFields,startsAt,endsAt,idempotencyKey:randomUUID()});
 await runtime.query('UPDATE bm_auth.sessions SET selected_support_grant_id=$2 WHERE id=$1',[sid,allowed.id]);
 const permitted={sessionId:sid,supportGrantId:allowed.id},next=await db.requestOperationalReport(runtime,{...permitted,command:{...command(),from_date:date,through_date:date},idempotencyKey:randomUUID()}),nextClaim=await db.claimOperationalReport(worker);expect(nextClaim.job_id).toBe(next.operation_id);expect(await db.settleOperationalReport(worker,nextClaim)).toMatchObject({status:'succeeded'});
 const available=await db.readOperationalReport<{report_id:string}>(runtime,{...permitted,kind:'status',id:next.operation_id});expect((await db.readOperationalReport<{items:unknown[]}>(runtime,{...permitted,kind:'rows',id:available.report_id})).items[0]).toMatchObject({payouts:{scope:'all_authorized',payroll:{minor_units:'77777'},total:{minor_units:'77777'}}});
});
