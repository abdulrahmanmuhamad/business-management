import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import * as db from '../packages/database/dist/index.js';
import {loadEnvironment,requireLocalInfrastructure} from './environment.mjs';
loadEnvironment();requireLocalInfrastructure(process.env);
if(process.env.BM_ENV!=='development'||process.env.NOTIFICATION_EXTERNAL_ENABLED==='true')throw Error('Reporting review seed requires local development and disabled external transports.');
const ids={tenant:'00000000-0000-4000-8000-000000002700',entity:'00000000-0000-4000-8000-000000002701',location:'00000000-0000-4000-8000-000000002702'};
const accounts=[['primary_owner','owner','00000000-0000-4000-8000-000000002710'],['partner','partner','00000000-0000-4000-8000-000000002711'],['manager','manager','00000000-0000-4000-8000-000000002712'],['employee','employee','00000000-0000-4000-8000-000000002713']].map(([role,label,id])=>({role,id,email:`bm027-${label}@example.invalid`,name:`Synthetic BM027 ${label}`}));
const runtime=db.createDatabasePool(process.env.DATABASE_URL),inspect=db.createDatabasePool(process.env.MIGRATION_DATABASE_URL),worker=db.createDatabasePool(process.env.WORKER_DATABASE_URL),sessions=[];
try{
 if((await inspect.query('SELECT 1 FROM bm.tenants WHERE id<>$1 LIMIT 1',[ids.tenant])).rowCount)throw Error('This seed requires its own isolated BM027 development database; unrelated data is preserved.');
 if(!(await inspect.query('SELECT 1 FROM bm.tenants WHERE id=$1',[ids.tenant])).rowCount)await db.createTenantFoundation(runtime,{tenantId:ids.tenant,legalEntityId:ids.entity,locationId:ids.location,tenantName:'Synthetic BM027 review',legalEntityName:'Synthetic reporting entity',locationName:'Synthetic reporting station',locationType:'gas_station',timezone:'America/New_York',currency:'USD',currencyPrecision:2,businessDayCutoff:'04:00',pncWindowCutoff:'22:00'});
 const people=[];
 for(const a of accounts){const existing=(await inspect.query('SELECT email FROM bm_auth.users WHERE id=$1',[a.id])).rows[0];if(existing&&existing.email!==a.email)throw Error('Synthetic identity collision.');if(!existing)await db.provisionIdentity(runtime,{id:a.id,email:a.email,name:a.name,emailVerified:true});
  const found=(await inspect.query('SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2',[ids.tenant,a.id])).rows[0],member=found?.id??(a.role==='primary_owner'?await db.provisionTenantPrimaryOwner(runtime,ids.tenant,a.id):await db.addTenantMembership(runtime,{tenantId:ids.tenant,actorUserId:accounts[0].id,subjectUserId:a.id,role:a.role,idempotencyKey:'bm027-review-member-'+a.id}));
  if(['manager','employee'].includes(a.role))await db.assignLocation(runtime,{tenantId:ids.tenant,actorUserId:accounts[0].id,membershipId:member,locationId:ids.location,role:a.role,activeFrom:'2020-01-01',idempotencyKey:'bm027-review-assignment-'+a.id});
  if(['partner','manager'].includes(a.role))for(const feature of ['operations','financial_reports'])await db.delegatePermission(runtime,{tenantId:ids.tenant,actorUserId:accounts[0].id,subjectMembershipId:member,grant:{locationId:ids.location,feature,actions:['view'],fields:[feature==='financial_reports'?'reports.*':'operations.*'],canDelegate:false},idempotencyKey:`bm027-review-grant-${a.id}-${feature}`});
  const sid=randomUUID();sessions.push(sid);await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)`,[sid,a.id,randomUUID(),ids.tenant]);people.push({...a,sid,member});
 }
 const owner=people[0],base={sessionId:owner.sid,locationId:ids.location};
 let source=(await inspect.query(`SELECT d.business_date::text FROM bm.safe_drop_revisions s JOIN bm.business_days d ON d.tenant_id=s.tenant_id AND d.id=s.business_day_id WHERE s.tenant_id=$1 AND s.location_id=$2 LIMIT 1`,[ids.tenant,ids.location])).rows[0];
 if(!source){const entry=await db.createSafeDrop(runtime,{...base,occurredAt:new Date().toISOString(),category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'235000'},notes:'Synthetic review fixture only',idempotencyKey:'bm027-review-drop'});source={business_date:entry.businessDate};}
 const receipts=[];
 for(const person of people.filter(p=>p.role!=='employee')){
  const command={location_ids:[ids.location],period:'daily',from_date:source.business_date,through_date:source.business_date,format:'json'},receipt=await db.requestOperationalReport(runtime,{sessionId:person.sid,command,idempotencyKey:'bm027-review-request-v2-'+person.id});
  let status=await db.readOperationalReport(runtime,{sessionId:person.sid,kind:'status',id:receipt.operation_id});
  if(status.state!=='available'){const claim=await db.claimOperationalReport(worker);if(claim.job_id!==receipt.operation_id)throw Error('Unexpected review reporting backlog.');if((await db.settleOperationalReport(worker,claim)).status!=='succeeded')throw Error('Review report publication failed.');status=await db.readOperationalReport(runtime,{sessionId:person.sid,kind:'status',id:receipt.operation_id});}
  receipts.push({role:person.role,email:person.email,operation_id:receipt.operation_id,report_id:status.report_id});
 }
 mkdirSync('.local/bm027-evidence',{recursive:true});writeFileSync('.local/bm027-evidence/owner-review.json',JSON.stringify({synthetic:true,...ids,business_date:source.business_date,receipts,employee:'bm027-employee@example.invalid'},null,2));
 console.log('Synthetic BM027 reports ready; IDs and dates: .local/bm027-evidence/owner-review.json');for(const p of people)console.log(`${p.role}: ${p.email}`);
 console.log('No external messages or downloadable renderers. Follow docs/acceptance/BM-027.md for local captured OTP and authenticated API walkthrough.');
}finally{if(sessions.length)await runtime.query('DELETE FROM bm_auth.sessions WHERE id=ANY($1::uuid[])',[sessions]);await Promise.all([runtime.end(),inspect.end(),worker.end()]);}
