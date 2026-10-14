import{randomUUID}from'node:crypto';
import{createDatabasePool,createTenantFoundation,provisionIdentity,provisionTenantPrimaryOwner,addTenantMembership,assignLocation,delegatePermission,configureLottery,mutateLottery,withTenantTransaction}from'../packages/database/dist/index.js';
import{loadEnvironment,requireLocalInfrastructure}from'./environment.mjs';
loadEnvironment();requireLocalInfrastructure(process.env);if(process.env.BM_ENV!=='development')throw Error('Development-only synthetic Lottery seed');
const pool=createDatabasePool(process.env.DATABASE_URL),inspect=createDatabasePool(process.env.MIGRATION_DATABASE_URL);
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const tenant=id(220000),entity=id(220001),location=id(220002),disabled=id(220003);
const accounts=[['owner','primary_owner',id(220010)],['manager','manager',id(220011)],['employee','employee',id(220012)]];
const date=new Date().toISOString().slice(0,10);
try{
 const exists=(await inspect.query('SELECT 1 FROM bm.tenants WHERE id=$1',[tenant])).rowCount!==0;
 if(!exists){
  await createTenantFoundation(pool,{tenantId:tenant,legalEntityId:entity,locationId:location,tenantName:'Synthetic BM-022 review',legalEntityName:'Synthetic Lottery entity',locationName:'Synthetic enabled Lottery station',locationType:'gas_station',timezone:'UTC',currency:'USD',currencyPrecision:2,pncWindowCutoff:'22:00',businessDayCutoff:'00:00'});
  await withTenantTransaction(pool,tenant,c=>c.query(`INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
   VALUES($1,$2,$3,'Synthetic disabled Lottery station','gas_station','UTC','USD',2,'22:00','00:00')`,[tenant,disabled,entity]));
  const sessions={};
  try{
   for(const[label,role,user]of accounts){await provisionIdentity(pool,{id:user,email:`lottery-${label}@example.invalid`,name:`Synthetic Lottery ${label}`,emailVerified:true});
    const member=role==='primary_owner'?await provisionTenantPrimaryOwner(pool,tenant,user):await addTenantMembership(pool,{tenantId:tenant,actorUserId:id(220010),subjectUserId:user,role,idempotencyKey:`bm022-member-${label}`});
    if(role!=='primary_owner')await assignLocation(pool,{tenantId:tenant,actorUserId:id(220010),membershipId:member,locationId:location,role,activeFrom:'2020-01-01',idempotencyKey:`bm022-assignment-${label}`});
    if(role==='manager')await delegatePermission(pool,{tenantId:tenant,actorUserId:id(220010),subjectMembershipId:member,grant:{locationId:location,feature:'operations',actions:['view','create','edit','cancel','manage_settings'],fields:['operations.*'],canDelegate:false},idempotencyKey:'bm022-manager-grant'});
    sessions[label]=randomUUID();await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,statement_timestamp()+interval '1 hour','passkey',statement_timestamp(),$4)`,[sessions[label],user,randomUUID(),tenant]);
   }
   await configureLottery(pool,{sessionId:sessions.owner,locationId:location,enabled:true,expectedVersion:0,idempotencyKey:'bm022-enable'});
   for(const[component,actual,registered]of[['Lottery Sales','142000','140000'],['Lottery Payouts','57000','58000'],['Scratch-Off Sales','88000','90000']])for(const[field,units,label]of[['Actual',actual,'employee'],['Registered',registered,'owner']]){
    await mutateLottery(pool,{sessionId:sessions[label],locationId:location,action:'create',payload:{business_date:date,component,field,amount:{currency:'USD',minor_units:units}},idempotencyKey:`bm022-${component}-${field}`});
   }
  }finally{await pool.query('DELETE FROM bm_auth.sessions WHERE id=ANY($1::uuid[])',[Object.values(sessions)]);}
 }
 console.log(JSON.stringify({synthetic:true,reused:exists,tenant,location,disabled,business_date:exists?'Use the original retained review date':date,accounts:accounts.map(([label])=>`lottery-${label}@example.invalid`),start_url:process.env.BETTER_AUTH_URL+'/sign-in',instructions:'Individual email OTP via local capture; no schedule required. Reruns retain edits and never reset review data.'},null,2));
}finally{await Promise.all([pool.end(),inspect.end()]);}
