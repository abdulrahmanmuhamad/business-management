import {randomUUID} from 'node:crypto';
import {createDatabasePool,createTenantFoundation,provisionIdentity,provisionTenantPrimaryOwner,addTenantMembership,assignLocation,delegatePermission,
 createScheduleVersion,publishScheduleVersion,discoverFuel,configureFuel,mutateFuel,getFuelWorksheet,withTenantTransaction} from '../packages/database/dist/index.js';
import {loadEnvironment,requireLocalInfrastructure} from './environment.mjs';
loadEnvironment();requireLocalInfrastructure(process.env);if(process.env.BM_ENV!=='development')throw Error('Development-only synthetic seed');
const pool=createDatabasePool(process.env.DATABASE_URL),inspector=createDatabasePool(process.env.MIGRATION_DATABASE_URL);
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const tenantId=id(2000),entity=id(2001),locationId=id(2002),restaurant=id(2003),otherTenant=id(2004);
const accounts=[['owner','primary_owner',id(2010)],['manager','manager',id(2011)],['employee-a','employee',id(2012)],['employee-b','employee',id(2013)]];
const session=async userId=>{const sessionId=randomUUID();await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
 VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,[sessionId,userId,randomUUID(),tenantId]);return sessionId;};
const instructions=async()=>{
 const rows=await inspector.query(`SELECT w.business_date::text,w.grade_id,w.tank_id,w.id,w.version FROM bm.fuel_worksheets w WHERE tenant_id=$1 ORDER BY business_date,tank_id`,[tenantId]);
 console.log('Synthetic BM-020 review fixture. Deployment deferred.');for(const [label]of accounts)console.log(`fuel-${label}@example.invalid`);
 console.log(`Location ${locationId}; restaurant negative ${restaurant}; unrelated tenant ${otherTenant}`);
 console.log(JSON.stringify(rows.rows,null,2));console.log('Sign in at '+process.env.BETTER_AUTH_URL+'/sign-in, capture local OTP, select Synthetic BM-020 tenant, and use authenticated Fuel API requests.');
};
try{
 const prior=await inspector.query('SELECT id FROM bm.tenants WHERE id=$1',[tenantId]);
 if(prior.rowCount){const completeness=await inspector.query(`SELECT
   (SELECT count(*) FROM bm.fuel_worksheets WHERE tenant_id=$1) AS worksheets,
   (SELECT count(*) FROM bm.fuel_coverage_revisions WHERE tenant_id=$1) AS confirmations,
   (SELECT count(*) FROM bm.fuel_revisions WHERE tenant_id=$1) AS revisions,
   (SELECT count(*) FROM bm_auth.users WHERE id=ANY($3::uuid[])) AS accounts,
   EXISTS(SELECT 1 FROM bm.tenants WHERE id=$2) AS foreign_fixture`,[tenantId,otherTenant,accounts.map(account=>account[2])]);
   const state=completeness.rows[0];
   if(Number(state.worksheets)<4||Number(state.confirmations)<4||Number(state.revisions)<16||Number(state.accounts)!==4||!state.foreign_fixture)
     throw Error('Partial synthetic seed: use a fresh isolated development database; do not layer duplicate state.');await instructions();}
 else{
 await createTenantFoundation(pool,{tenantId,legalEntityId:entity,locationId,tenantName:'Synthetic BM-020 tenant',legalEntityName:'Synthetic BM-020 entity',locationName:'Synthetic BM-020 station',
 locationType:'gas_station',timezone:'UTC',currency:'USD',currencyPrecision:2,pncWindowCutoff:'22:00',businessDayCutoff:'00:00'});
 await withTenantTransaction(pool,tenantId,c=>c.query(`INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
 VALUES($1,$2,$3,'Synthetic BM-020 restaurant','restaurant','UTC','USD',2,'22:00','00:00')`,[tenantId,restaurant,entity]));
 const memberships={},relationships={},sessions={};
 for(const [label,role,userId]of accounts){await provisionIdentity(pool,{id:userId,email:`fuel-${label}@example.invalid`,name:`Synthetic Fuel ${label}`,emailVerified:true});
 memberships[label]=role==='primary_owner'?await provisionTenantPrimaryOwner(pool,tenantId,userId):await addTenantMembership(pool,{tenantId,actorUserId:id(2010),subjectUserId:userId,role,idempotencyKey:`fuel-member-${label}`});
 if(role!=='primary_owner')relationships[label]=await assignLocation(pool,{tenantId,actorUserId:id(2010),membershipId:memberships[label],locationId,role,activeFrom:'2020-01-01',idempotencyKey:`fuel-location-${label}`});
 sessions[label]=await session(userId);}
 await delegatePermission(pool,{tenantId,actorUserId:id(2010),subjectMembershipId:memberships.manager,grant:{locationId,feature:'operations',actions:['view','create','edit','cancel','manage_settings'],fields:['operations.*'],canDelegate:false},idempotencyKey:'fuel-manager-grant'});
 const owner={sessionId:sessions.owner,locationId},config=await discoverFuel(pool,{...owner,collection:'configuration'});
 const regular=config.items.find(i=>i.kind==='grade'&&i.label==='Regular'),premium=config.items.find(i=>i.kind==='grade'&&i.label==='Premium');
 const regularTank=config.items.find(i=>i.kind==='tank'&&i.grade_id===regular.id),premiumTank=config.items.find(i=>i.kind==='tank'&&i.grade_id===premium.id);
 const diesel=await configureFuel(pool,{...owner,kind:'grade',label:'Diesel',active:true,expectedVersion:0,idempotencyKey:'fuel-diesel'});
 const dieselTank=await configureFuel(pool,{...owner,kind:'tank',gradeId:diesel.id,label:'Diesel tank',active:true,expectedVersion:0,idempotencyKey:'fuel-diesel-tank'});
 await configureFuel(pool,{...owner,kind:'tank',gradeId:regular.id,label:'Regular second tank',active:true,expectedVersion:0,idempotencyKey:'fuel-regular-second-tank'});
 const now=Math.floor(Date.now()/1000)*1000,start=new Date(now-3600000),end=new Date(now+3600000),date=new Date(now).toISOString().slice(0,10);
 const draft=await createScheduleVersion(pool,{sessionId:sessions.owner,locationId,label:'Synthetic Fuel live contribution window',idempotencyKey:'fuel-draft'});
 const published=await publishScheduleVersion(pool,{sessionId:sessions.owner,scheduleVersionId:draft.scheduleVersionId,expectedScheduleVersion:draft.version,
 assignments:['employee-a','employee-b'].map(label=>({employeeLocationId:relationships[label],localDate:start.toISOString().slice(0,10),localStartAt:start.toISOString().slice(0,19),localEndAt:end.toISOString().slice(0,19),
 resolvedStartAt:start.toISOString(),resolvedEndAt:end.toISOString(),startUtcOffsetSeconds:0,endUtcOffsetSeconds:0,responsibilities:['operations'],overlapApproved:false})),idempotencyKey:'fuel-publish'});
 let version=0;const deliveryIds=[];
 for(const [kind,gallons,label,index]of [['opening','8500','owner',null],['delivery','3000','employee-a',0],['delivery','2000','employee-b',1],['sold','4200','owner',null]]){
  const row=await mutateFuel(pool,{sessionId:sessions[label],locationId,action:'create',idempotencyKey:`fuel-oracle-${kind}-${label}`,payload:{business_date:date,grade_id:regular.id,tank_id:regularTank.id,
  shift_assignment_id:index===null?null:published.assignmentIds[index],kind,gallons,occurred_at:new Date(now).toISOString(),expected_worksheet_version:version++}});if(kind==='delivery')deliveryIds.push(row.id);}
 await mutateFuel(pool,{...owner,action:'confirm',idempotencyKey:'fuel-oracle-coverage',payload:{business_date:date,grade_id:regular.id,tank_id:regularTank.id,shift_assignment_id:null,expected_version:version++,mode:'complete_list',confirmed_delivery_ids:deliveryIds}});
 await mutateFuel(pool,{...owner,action:'create',idempotencyKey:'fuel-oracle-closing',payload:{business_date:date,grade_id:regular.id,tank_id:regularTank.id,shift_assignment_id:null,kind:'closing',gallons:'9250',occurred_at:new Date(now).toISOString(),expected_worksheet_version:version++}});
 const oracle=await getFuelWorksheet(pool,{...owner,businessDate:date,gradeId:regular.id,tankId:regularTank.id});if(oracle.expected_closing!=='9300'||oracle.over_short!=='-50')throw Error('Oracle seed failed');
 for(const [offset,grade,tank,complete]of [[0,premium.id,premiumTank.id,true],[-1,premium.id,premiumTank.id,true],[0,diesel.id,dieselTank.id,false]]){
 const day=new Date(now+offset*86400000).toISOString().slice(0,10);let v=0;
 for(const kind of complete?['opening','sold','closing']:['opening','sold'])await mutateFuel(pool,{...owner,action:'create',idempotencyKey:`fuel-zero-${grade}-${day}-${kind}`,payload:{business_date:day,grade_id:grade,tank_id:tank,shift_assignment_id:null,kind,gallons:'0',occurred_at:day+'T12:00:00Z',expected_worksheet_version:v++}});
 await mutateFuel(pool,{...owner,action:'confirm',idempotencyKey:`fuel-no-delivery-${grade}-${day}`,payload:{business_date:day,grade_id:grade,tank_id:tank,shift_assignment_id:null,expected_version:v++,mode:'no_deliveries',confirmed_delivery_ids:[]}});
 if(!complete){const delivery=await mutateFuel(pool,{...owner,action:'create',idempotencyKey:'fuel-stale-delivery',payload:{business_date:day,grade_id:grade,tank_id:tank,shift_assignment_id:null,kind:'delivery',gallons:'5',occurred_at:day+'T12:00:00Z',expected_worksheet_version:v++}});
 await mutateFuel(pool,{...owner,action:'correct',recordId:delivery.id,idempotencyKey:'fuel-stale-correction',payload:{expected_version:1,gallons:'6',occurred_at:day+'T12:00:00Z',reason:'Synthetic correction history'}});
 await mutateFuel(pool,{...owner,action:'cancel',recordId:delivery.id,idempotencyKey:'fuel-stale-cancellation',payload:{expected_version:2,reason:'Synthetic cancellation history'}});}
 }
 await createTenantFoundation(pool,{tenantId:otherTenant,legalEntityId:id(2005),locationId:id(2006),tenantName:'Synthetic BM-020 unrelated tenant',legalEntityName:'Synthetic unrelated entity',locationName:'Synthetic unrelated station',
 locationType:'gas_station',timezone:'UTC',currency:'USD',currencyPrecision:2,pncWindowCutoff:'22:00',businessDayCutoff:'00:00'});
 await instructions();
 }
}finally{await Promise.all([pool.end(),inspector.end()]);}
