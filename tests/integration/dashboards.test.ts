import { randomUUID } from "node:crypto";
import { existsSync,readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll,beforeAll,expect,it } from "vitest";
import * as db from "@bm/database";
import { createPosMigrationTenant,createPosMigrationEvidence } from "../support/pos-migration-fixture.js";
import { required } from "../support/required-value.js";
import { restrictPartner } from "../support/restricted-partner.js";

if(existsSync('.env'))process.loadEnvFile('.env');
const runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??''),inspect=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??'');
let f:Awaited<ReturnType<typeof createPosMigrationTenant>>,foreign:Awaited<ReturnType<typeof createPosMigrationTenant>>;
const today=new Date().toISOString().slice(0,10);
const actors:Record<string,{user:string;member:string;sessionId:string;assignment:string}>={};
const base=()=>({sessionId:f.owner.sessionId,locationId:f.locations[0],businessDate:today});
async function session(user:string,tenant:string|null=f.tenantId){const id=randomUUID();await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
 VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`,[id,user,randomUUID(),tenant]);return id;}
const require=createRequire(new URL('../../packages/contracts/package.json',import.meta.url));
const Ajv=require('ajv/dist/2020.js').default,formats=require('ajv-formats').default,ajv=new Ajv({strict:false});formats(ajv);
ajv.addSchema(JSON.parse(readFileSync('docs/m0/contracts/schemas.json','utf8')),'bm');
const schema=ajv.compile({$ref:'bm#/$defs/LocationDashboard'}),settingsSchema=ajv.compile({$ref:'bm#/$defs/LocationSettings'});
beforeAll(async()=>{
 f=await createPosMigrationTenant(runtime,'Synthetic BM025');foreign=await createPosMigrationTenant(runtime,'Synthetic BM025 other');
 for(const role of ['partner','manager','employee'] as const){
  const user=await db.provisionIdentity(runtime,{email:`bm025-${randomUUID()}@example.invalid`,name:`Synthetic ${role}`,emailVerified:true});
  const member=await db.addTenantMembership(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectUserId:user,role,idempotencyKey:randomUUID()});
  if(role==='partner')await restrictPartner(runtime,{tenantId:f.tenantId,ownerUserId:f.owner.userId,membershipId:member});
  const assignment=role==='partner'?'':await db.assignLocation(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,membershipId:member,locationId:f.locations[0],role,activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
  if(role!=='employee')await db.delegatePermission(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:member,
   grant:{locationId:f.locations[0],feature:'operations',actions:['view'],fields:['operations.*'],canDelegate:false},idempotencyKey:randomUUID()});
  actors[role]={user,member,sessionId:await session(user),assignment};
 }
});
afterAll(async()=>{await Promise.all([runtime.end(),inspect.end()]);});
it('owner gets closed independent source/module states; restaurant has no Fuel and reads create no business facts',async()=>{
 const facts=async()=>JSON.stringify((await inspect.query(`SELECT (SELECT count(*) FROM bm.business_days WHERE tenant_id=$1) days,
 (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1) audit,(SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1) outbox,
 (SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1) commands`,[f.tenantId])).rows);
 const before=await facts(),page=await db.getManagedDashboard(runtime,{sessionId:f.owner.sessionId,businessDate:today,limit:10});
 expect(page.items).toHaveLength(3);expect(page.next_id).toBeNull();
 for(const item of page.items){expect(schema(item),JSON.stringify(schema.errors)).toBe(true);expect(item.completeness).not.toBe('complete');expect(item.pos.state).toBe('missing');expect(item.ebt.state).toBe('disabled');}
 expect(page.items.find(i=>i.type==='restaurant')?.fuel.state).toBe('not_applicable');expect(await facts()).toBe(before);
});
it('partner/manager/employee receive only current exact-location Operations scope without a live shift',async()=>{
 for(const actor of Object.values(actors)){
  const page=await db.getManagedDashboard(runtime,{sessionId:actor.sessionId,businessDate:today,limit:10});
  expect(page.items.map(i=>i.location_id)).toEqual([f.locations[0]]);
  expect((await db.getLocationDashboard(runtime,{...base(),sessionId:actor.sessionId})).location_id).toBe(f.locations[0]);
  for(const loc of [f.locations[1],foreign.locations[0],randomUUID()])await expect(db.getLocationDashboard(runtime,{...base(),sessionId:actor.sessionId,locationId:loc})).rejects.toMatchObject({code:'BM404'});
 }
 await expect(db.getLocationDashboard(runtime,{...base(),sessionId:required(actors.employee).sessionId,businessDate:'2020-01-01'})).rejects.toMatchObject({code:'BM404'});
});
it('keyset pages bound authorized locations and cannot combine ordinary scope at A with different field scope at B',async()=>{
 const first=await db.getManagedDashboard(runtime,{sessionId:f.owner.sessionId,businessDate:today,limit:1});
 expect(first.items).toHaveLength(1);expect(first.next_id).not.toBeNull();
 const second=await db.getManagedDashboard(runtime,{sessionId:f.owner.sessionId,businessDate:today,limit:10,afterId:required(first.next_id)});
 expect(new Set([...first.items,...second.items].map(i=>i.location_id)).size).toBe(3);
 await db.delegatePermission(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:required(actors.partner).member,
  grant:{locationId:f.locations[1],feature:'operations',actions:['view'],fields:['payroll'],canDelegate:false},idempotencyKey:randomUUID()});
 const page=await db.getManagedDashboard(runtime,{sessionId:required(actors.partner).sessionId,businessDate:today});expect(page.items.map(i=>i.location_id)).toEqual([f.locations[0]]);
 expect(JSON.stringify(page)).not.toMatch(/payroll|advance|evidence|notes|salary|storage_key/iu);
});
it('POS receipt is independent of completion and omits evidence, actor and saved sales fields',async()=>{
 const evidence=await createPosMigrationEvidence(inspect,f,f.locations[0]);
 await db.submitPosReport(runtime,{...base(),business_date:today,shift_assignment_id:null,evidence_id:evidence,evidence_version:1,override_note:'private synthetic note',idempotencyKey:randomUUID()});
 const result=await db.getLocationDashboard(runtime,base());expect(result.pos).toMatchObject({state:'complete',receipt:'received',version:1});expect(result.completeness).not.toBe('complete');
 expect(schema(result),JSON.stringify(schema.errors)).toBe(true);expect(JSON.stringify(result)).not.toContain(evidence);expect(JSON.stringify(result)).not.toContain('private synthetic note');
});
it('settings action is separate from view; snapshots, optimistic conflict, safe mutable core and replay preserve history',async()=>{
 const initial=await db.getLocationSettings(runtime,base());expect(settingsSchema(initial),JSON.stringify(settingsSchema.errors)).toBe(true);
 await expect(db.getLocationSettings(runtime,{...base(),sessionId:required(actors.employee).sessionId})).rejects.toMatchObject({code:'BM404'});
 await expect(db.updateLocationSettings(runtime,{...base(),sessionId:required(actors.manager).sessionId,command:{expected_version:initial.version,name:'forged'},idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM404'});
 const key=randomUUID(),command={expected_version:initial.version,name:'Synthetic renamed station'};
 const updated=await db.updateLocationSettings(runtime,{...base(),command,idempotencyKey:key});expect(updated.version).toBe(initial.version+1);expect(updated.name).toBe(command.name);
 expect(await db.updateLocationSettings(runtime,{...base(),command,idempotencyKey:key})).toEqual(updated);
 await expect(db.updateLocationSettings(runtime,{...base(),command,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM409'});
 await expect(db.updateLocationSettings(runtime,{...base(),command:{...command,name:'Changed payload'},idempotencyKey:key})).rejects.toMatchObject({code:'BM409'});
 await expect(db.updateLocationSettings(runtime,{...base(),command:{expected_version:updated.version,legal_entity_id:randomUUID()},idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM409'});
 expect((await db.getLocationSettings(runtime,base())).currency).toBe(initial.currency);
 const client=await inspect.connect();try{await client.query('BEGIN');await client.query("SELECT set_config('app.tenant_id',$1,true)",[f.tenantId]);
  const rows=await client.query('SELECT snapshot FROM bm.location_settings_revisions WHERE tenant_id=$1 AND location_id=$2 ORDER BY version',[f.tenantId,f.locations[0]]);expect(rows.rows.map(r=>r.snapshot.name)).toEqual([initial.name,updated.name]);
 }finally{await client.query('ROLLBACK');client.release();}
});
it('READ_ONLY/FULL support scope, real attribution, revocation and expiry apply to settings and replay',async()=>{
 for(const mode of ['READ_ONLY','FULL'] as const){
  const admin=await db.provisionIdentity(runtime,{email:`bm025-admin-${randomUUID()}@example.invalid`,name:'Synthetic admin',emailVerified:true});
  await inspect.query('INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)',[admin]);const sid=await session(admin);
  expect(await db.getTechnicalDashboard(runtime,sid)).toEqual({status:'ready',database:'available'});
  await expect(db.getLocationDashboard(runtime,{...base(),sessionId:sid})).rejects.toMatchObject({code:'BM404'});
  const startsAt=new Date(Date.now()-1000).toISOString(),endsAt=new Date(Date.now()+3600000).toISOString();
  const actions=mode==='FULL'?['view','settings'] as const:['view'] as const,recordTypes=['operations','locations'] as const,fields=['operations.*','locations.settings'];
  const request=await db.requestSupportGrant(runtime,{sessionId:sid,administratorId:admin,locationIds:[f.locations[0]],mode,recordTypes,actions,fields,startsAt,endsAt,idempotencyKey:randomUUID()});
  const grant=await db.approveOrExtendSupportGrant(runtime,{sessionId:f.owner.sessionId,grantId:request.id,expectedVersion:request.version,mode,recordTypes,actions,fields,startsAt,endsAt,idempotencyKey:randomUUID()});
  await runtime.query('UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=$3 WHERE id=$1',[sid,f.tenantId,grant.id]);
  const scope={...base(),sessionId:sid,supportGrantId:grant.id};expect((await db.getLocationDashboard(runtime,scope)).location_id).toBe(f.locations[0]);
  const settings=await db.getLocationSettings(runtime,scope),command={expected_version:settings.version,name:`Synthetic ${mode}`,pnc_cutoff:'21:30'},key=randomUUID();
  expect(settings.transitions?.can_manage).toBe(mode==='FULL');
  await expect(db.updateLocationSettings(runtime,{...scope,locationId:f.locations[1],command,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM404'});
  if(mode==='READ_ONLY')await expect(db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key})).rejects.toMatchObject({code:'BM404'});
  else {
   await db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key});
   const audit=await inspect.query("SELECT actor_id,actor_kind,support_grant_id FROM bm.audit_events WHERE tenant_id=$1 AND location_id=$2 AND action='location.settings' ORDER BY recorded_at DESC LIMIT 1",[f.tenantId,f.locations[0]]);
   expect(audit.rows[0]).toEqual({actor_id:admin,actor_kind:'support',support_grant_id:grant.id});
  }
  await db.revokeSupportGrant(runtime,{sessionId:f.owner.sessionId,grantId:grant.id,expectedVersion:grant.version,idempotencyKey:randomUUID()});
  await expect(db.getLocationSettings(runtime,scope)).rejects.toMatchObject({code:'BM404'});
  await expect(db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key})).rejects.toMatchObject({code:'BM404'});
 }
 await expect(db.getTechnicalDashboard(runtime,f.owner.sessionId)).rejects.toMatchObject({code:'BM404'});
});
it('hidden Payroll values and private notes do not change any shared dashboard or status',async()=>{
 const snapshot=async()=>Promise.all(Object.values(actors).map(async a=>{const value=await db.getLocationDashboard(runtime,{...base(),sessionId:a.sessionId});return {...value,as_of:'normalized-clock'};}));
 const before=await snapshot();
 for(const amount of ['1','9007199254740993'])await db.createPayout(runtime,{...base(),occurredAt:new Date().toISOString(),method:'Cash',purpose:'Payroll',
  paySubjectId:required(actors.employee).assignment,amount:{currency:'USD',minorUnits:amount},notes:`PRIVATE-PAYROLL-${amount}`,idempotencyKey:randomUUID()});
 expect(await snapshot()).toEqual(before);
});
it('expired persisted support grants deny dashboard/settings reads and settings replay',async()=>{
 const user=await db.provisionIdentity(runtime,{email:`expired-bm025-${randomUUID()}@example.invalid`,name:'Synthetic expired support',emailVerified:true});
 await inspect.query('INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)',[user]);const sid=await session(user),gid=randomUUID();
 await inspect.query(`INSERT INTO bm.support_grants(tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,starts_at,ends_at,status,
 requested_by_user_id,approved_by_membership_id,approved_at,record_types,public_actions,public_fields,scope_contract_version)
 VALUES($1,$2,$3,'FULL',$4::uuid[],bm.support_internal_features(ARRAY['operations','locations']),bm.support_internal_actions(ARRAY['view','settings']),
 bm.support_internal_fields(ARRAY['operations.*','locations.settings']),clock_timestamp()-interval '2 minutes',clock_timestamp()+interval '3 seconds','approved',$3,
 (SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$5),clock_timestamp()-interval '2 minutes',ARRAY['operations','locations'],ARRAY['view','settings'],ARRAY['operations.*','locations.settings'],1)`,[f.tenantId,gid,user,[f.locations[0]],f.owner.userId]);
 await runtime.query('UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=$3 WHERE id=$1',[sid,f.tenantId,gid]);
 const scope={...base(),sessionId:sid,supportGrantId:gid};
 const settings=await db.getLocationSettings(runtime,scope),command={expected_version:settings.version,pnc_cutoff:'21:15'},key=randomUUID();
 await db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key});
 const expiry=(await inspect.query('SELECT ends_at FROM bm.support_grants WHERE tenant_id=$1 AND id=$2',[f.tenantId,gid])).rows[0]?.ends_at as Date;
 await new Promise(resolve=>setTimeout(resolve,Math.max(0,expiry.getTime()-Date.now()+20)));
 await expect(db.getLocationDashboard(runtime,scope)).rejects.toMatchObject({code:'BM404'});
 await expect(db.getLocationSettings(runtime,scope)).rejects.toMatchObject({code:'BM404'});
 await expect(db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key})).rejects.toMatchObject({code:'BM404'});
});
it('EBT zero is received and exact large totals stay separate from POS; Lottery differences stay per row',async()=>{
 const actor=required(actors.employee),now=Math.floor(Date.now()/1000)*1000,start=new Date(Math.max(now-600000,Date.parse(today+'T00:00:00Z'))),end=new Date(now+3600000);
 const draft=await db.createScheduleVersion(runtime,{...base(),label:'Synthetic BM025 roster',idempotencyKey:randomUUID()});
 const schedule=await db.publishScheduleVersion(runtime,{sessionId:f.owner.sessionId,scheduleVersionId:draft.scheduleVersionId,expectedScheduleVersion:draft.version,
  assignments:[{employeeLocationId:actor.assignment,localDate:today,localStartAt:start.toISOString().slice(0,19),localEndAt:end.toISOString().slice(0,19),resolvedStartAt:start.toISOString(),resolvedEndAt:end.toISOString(),startUtcOffsetSeconds:0,endUtcOffsetSeconds:0,responsibilities:['operations'],overlapApproved:false}],idempotencyKey:randomUUID()});
 await db.configureEbt(runtime,{...base(),enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
 const pos=(await db.getLocationDashboard(runtime,base())).pos;
 expect((await db.getLocationDashboard(runtime,base())).ebt.state).toBe('incomplete');
 const contribution=await db.mutateEbt(runtime,{...base(),action:'create',payload:{business_date:today,shift_assignment_id:schedule.assignmentIds[0],amount:{currency:'USD',minor_units:'0'}},idempotencyKey:randomUUID()});
 expect((await db.getLocationDashboard(runtime,base())).ebt).toEqual({state:'complete',subtotal:{currency:'USD',minor_units:'0'}});
 await db.mutateEbt(runtime,{...base(),action:'correct',recordId:String(contribution.id),payload:{expected_version:1,reason:'Synthetic exact amount',amount:{currency:'USD',minor_units:'9007199254740993'}},idempotencyKey:randomUUID()});
 const after=await db.getLocationDashboard(runtime,base());expect(after.ebt).toEqual({state:'complete',subtotal:{currency:'USD',minor_units:'9007199254740993'}});expect(after.pos).toEqual(pos);
 await db.configureLottery(runtime,{...base(),enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
 expect((await db.getLocationDashboard(runtime,base())).lottery.state).toBe('incomplete');
 for(const component of ['Lottery Sales','Lottery Payouts','Scratch-Off Sales'])for(const field of ['Actual','Registered'])await db.mutateLottery(runtime,{...base(),action:'create',payload:{business_date:today,component,field,amount:{currency:'USD',minor_units:field==='Actual'?'9007199254740993':'9007199254740994'}},idempotencyKey:randomUUID()});
 const result=await db.getLocationDashboard(runtime,base());expect(result.lottery).toEqual({state:'complete',rows:Object.fromEntries(['lottery_sales','lottery_payouts','scratch_off_sales'].map(k=>[k,{state:'complete',difference:{currency:'USD',minor_units:'-1'}}]))});expect(schema(result),JSON.stringify(schema.errors)).toBe(true);
});
it('Fuel preserves exact quantities, incomplete coverage and stale delivery confirmation',async()=>{
 const config=await db.discoverFuel(runtime,{...base(),collection:'configuration'}),tank=required(config.items.find(i=>i.kind==='tank'));
 for(const [v,[kind,gallons]] of [['opening','9007199254740993.000001'],['sold','0'],['closing','9007199254740993.000001']].entries())await db.mutateFuel(runtime,{...base(),action:'create',payload:{business_date:today,grade_id:tank.grade_id,tank_id:tank.id,shift_assignment_id:null,kind,gallons,occurred_at:today+'T12:00:00Z',expected_worksheet_version:v},idempotencyKey:randomUUID()});
 expect((await db.getLocationDashboard(runtime,base())).fuel.state).toBe('incomplete');
 await db.mutateFuel(runtime,{...base(),action:'confirm',payload:{business_date:today,grade_id:tank.grade_id,tank_id:tank.id,shift_assignment_id:null,expected_version:3,mode:'no_deliveries',confirmed_delivery_ids:[]},idempotencyKey:randomUUID()});
 const result=await db.getLocationDashboard(runtime,base());expect(result.fuel).toMatchObject({items:[{state:'complete',over_short:'0',delivery_state:'confirmed'}]});
 await db.mutateFuel(runtime,{...base(),action:'create',payload:{business_date:today,grade_id:tank.grade_id,tank_id:tank.id,shift_assignment_id:null,kind:'delivery',gallons:'0',occurred_at:today+'T12:00:00Z',expected_worksheet_version:4},idempotencyKey:randomUUID()});
 expect((await db.getLocationDashboard(runtime,base())).fuel.state).toBe('stale');
});
it('delegated settings grants stay location-scoped and replay rechecks revoked authority',async()=>{
 const actor=required(actors.manager),grant=await db.delegatePermission(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:actor.member,
  grant:{locationId:f.locations[0],feature:'about',actions:['view','manage_settings'],fields:['locations.settings'],canDelegate:false},idempotencyKey:randomUUID()});
 const scope={...base(),sessionId:actor.sessionId},settings=await db.getLocationSettings(runtime,scope),key=randomUUID(),command={expected_version:settings.version,name:'Synthetic delegated edit'};
 const result=await db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key});expect(result.name).toBe(command.name);
 await expect(db.getLocationSettings(runtime,{...scope,locationId:f.locations[1]})).rejects.toMatchObject({code:'BM404'});
 await inspect.query('UPDATE bm.permission_grants SET revoked_at=clock_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2',[f.tenantId,grant]);
 await expect(db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key})).rejects.toMatchObject({code:'BM404'});
 await db.delegatePermission(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:actor.member,
  grant:{locationId:f.locations[0],feature:'about',actions:['manage_settings'],fields:['locations.settings'],canDelegate:false},idempotencyKey:randomUUID()});
 await expect(db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key})).rejects.toMatchObject({code:'BM404'});
});
it('revoked current membership denies reads even when personal history exists',async()=>{
 await inspect.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[f.tenantId,required(actors.employee).member]);
 await expect(db.getLocationDashboard(runtime,{...base(),sessionId:required(actors.employee).sessionId})).rejects.toMatchObject({code:'BM404'});
});
