import {randomUUID}from'node:crypto';
import{createDatabasePool,createTenantFoundation,provisionIdentity,provisionTenantPrimaryOwner,addTenantMembership,assignLocation,delegatePermission,
  createScheduleVersion,publishScheduleVersion,configureEbt,withTenantTransaction}from'../packages/database/dist/index.js';
import{seedEbtPos}from'../tests/support/ebt-pos-fixture.ts';
import{loadEnvironment,requireLocalInfrastructure}from'./environment.mjs';
loadEnvironment();requireLocalInfrastructure(process.env);if(process.env.BM_ENV!=='development')throw Error('Development-only synthetic EBT seed');
const pool=createDatabasePool(process.env.DATABASE_URL),inspect=createDatabasePool(process.env.MIGRATION_DATABASE_URL);
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const tenant=id(210000),entity=id(210001),location=id(210002),disabled=id(210003);
try{
 if((await inspect.query('SELECT 1 FROM bm.tenants WHERE id=$1',[tenant])).rowCount)throw Error('Synthetic BM-021 tenant already exists. Use the retained fixture; this seed does not reset data or refresh schedules.');
 await createTenantFoundation(pool,{tenantId:tenant,legalEntityId:entity,locationId:location,tenantName:'Synthetic BM-021 review',legalEntityName:'Synthetic EBT entity',locationName:'Synthetic enabled EBT station',locationType:'gas_station',timezone:'UTC',currency:'USD',currencyPrecision:2,pncWindowCutoff:'22:00',businessDayCutoff:'00:00'});
 await withTenantTransaction(pool,tenant,c=>c.query(`INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
 VALUES($1,$2,$3,'Synthetic disabled EBT station','gas_station','UTC','USD',2,'22:00','00:00')`,[tenant,disabled,entity]));
 const accounts=[['owner','primary_owner',id(210010)],['manager','manager',id(210011)],['s1','employee',id(210012)],['s2','employee',id(210013)]];
 const sessions={},relations={},members={};
 for(const[label,role,user]of accounts){await provisionIdentity(pool,{id:user,email:`ebt-${label}@example.invalid`,name:`Synthetic EBT ${label}`,emailVerified:true});
 members[label]=role==='primary_owner'?await provisionTenantPrimaryOwner(pool,tenant,user):await addTenantMembership(pool,{tenantId:tenant,actorUserId:id(210010),subjectUserId:user,role,idempotencyKey:randomUUID()});
 if(role!=='primary_owner')relations[label]=await assignLocation(pool,{tenantId:tenant,actorUserId:id(210010),membershipId:members[label],locationId:location,role,activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
 sessions[label]=randomUUID();await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,[sessions[label],user,randomUUID(),tenant]);}
 await delegatePermission(pool,{tenantId:tenant,actorUserId:id(210010),subjectMembershipId:members.manager,grant:{locationId:location,feature:'operations',actions:['view','create','edit','cancel','manage_settings'],fields:['operations.*'],canDelegate:false},idempotencyKey:randomUUID()});
 const now=new Date(),date=now.toISOString().slice(0,10),next=new Date(Date.parse(date+'T00:00:00Z')+86400000).toISOString().slice(0,10);
 const draft=await createScheduleVersion(pool,{sessionId:sessions.owner,locationId:location,label:'Synthetic BM-021 review shifts',idempotencyKey:randomUUID()});
 const published=await publishScheduleVersion(pool,{sessionId:sessions.owner,scheduleVersionId:draft.scheduleVersionId,expectedScheduleVersion:draft.version,
 assignments:['s1','s2'].map(label=>({employeeLocationId:relations[label],localDate:date,localStartAt:date+'T00:00:00',localEndAt:next+'T00:00:00',resolvedStartAt:date+'T00:00:00Z',resolvedEndAt:next+'T00:00:00Z',startUtcOffsetSeconds:0,endUtcOffsetSeconds:0,responsibilities:['operations'],overlapApproved:false})),idempotencyKey:randomUUID()});
 await configureEbt(pool,{sessionId:sessions.owner,locationId:location,enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
 await seedEbtPos(pool,inspect,{tenant,location,ownerId:id(210010),sessionId:sessions.owner,date});
 // These setup sessions are never used as browser login credentials.
 await pool.query('DELETE FROM bm_auth.sessions WHERE id=ANY($1::uuid[])',[Object.values(sessions)]);
 console.log(JSON.stringify({synthetic:true,tenant,location,disabled,business_date:date,assignment_ids:published.assignmentIds,
 accounts:accounts.map(([label])=>`ebt-${label}@example.invalid`),pos_gross_minor_units:'123456',start_url:process.env.BETTER_AUTH_URL+'/sign-in',
 instructions:'Use individual email OTP login and local capture. Review assignments expire at '+next+'T01:00:00Z; no physical attendance claim.'},null,2));
}finally{await Promise.all([pool.end(),inspect.end()]);}
