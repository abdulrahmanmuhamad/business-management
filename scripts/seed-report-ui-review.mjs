import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import * as db from '../packages/database/dist/index.js';
import {loadEnvironment,requireLocalInfrastructure} from './environment.mjs';
loadEnvironment();requireLocalInfrastructure(process.env);
if(process.env.BM_ENV!=='development'||process.env.NOTIFICATION_EXTERNAL_ENABLED==='true')throw Error('Synthetic review requires local development with external transports disabled.');
const run=randomUUID(),root=resolve('.local/bm027b-review'),destination=resolve(root,run);
if(spawnSync('git',['check-ignore','--quiet',destination+'/review.json']).status!==0)throw Error('Review evidence must be ignored.');
mkdirSync(root,{recursive:true});mkdirSync(destination);
const tenantId=randomUUID(),locationId=randomUUID(),runtime=db.createDatabasePool(process.env.DATABASE_URL),worker=db.createDatabasePool(process.env.WORKER_DATABASE_URL),sessions=[];
const actors=[],reports=[];
try{
 await db.createTenantFoundation(runtime,{tenantId,tenantName:'Synthetic BM-027B review '+run,legalEntityId:randomUUID(),legalEntityName:'Synthetic review LLC',locationId,locationName:'Synthetic North Market - café and extended operational review location',locationType:'gas_station',timezone:'America/New_York',currency:'USD',currencyPrecision:2,pncWindowCutoff:'22:00',businessDayCutoff:'04:00'});
 let owner;
 for(const role of ['primary_owner','partner','manager','employee']){
  const email=`bm027b-${role}-${run.slice(0,8)}@example.invalid`,userId=await db.provisionIdentity(runtime,{email,name:`Synthetic report ${role}`,emailVerified:true});
  const member=role==='primary_owner'?await db.provisionTenantPrimaryOwner(runtime,tenantId,userId):await db.addTenantMembership(runtime,{tenantId,actorUserId:owner.userId,subjectUserId:userId,role,idempotencyKey:randomUUID()});
  if(role==='primary_owner')owner={userId};
  if(['manager','employee'].includes(role))await db.assignLocation(runtime,{tenantId,actorUserId:owner.userId,membershipId:member,locationId,role,activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
  if(['partner','manager'].includes(role))for(const feature of ['operations','financial_reports'])await db.delegatePermission(runtime,{tenantId,actorUserId:owner.userId,subjectMembershipId:member,grant:{locationId,feature,actions:feature==='financial_reports'?['view','export']:['view'],fields:[feature==='financial_reports'?'reports.*':'operations.*'],canDelegate:false},idempotencyKey:randomUUID()});
  const sessionId=randomUUID();sessions.push(sessionId);await runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)",[sessionId,userId,randomUUID(),tenantId]);actors.push({role,email,userId,sessionId});
 }
 const sessionId=actors[0].sessionId,base={sessionId,locationId},businessDate='2026-01-01';
 for(const minorUnits of ['9223372036854775807','9223372036854775807','9007199254740993'])await db.createSafeDrop(runtime,{...base,occurredAt:businessDate+'T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits},idempotencyKey:randomUUID()});
 await db.configureLottery(runtime,{...base,enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
 for(const [component,actual,registered] of [['Lottery Sales','142000','140000'],['Lottery Payouts','57000','58000'],['Scratch-Off Sales','88000','90000']])for(const [field,minor_units] of [['Actual',actual],['Registered',registered]])await db.mutateLottery(runtime,{...base,action:'create',payload:{business_date:businessDate,component,field,amount:{currency:'USD',minor_units}},idempotencyKey:randomUUID()});
 for(const actor of actors.filter(a=>a.role!=='employee')){
  const receipt=await db.requestOperationalReport(runtime,{sessionId:actor.sessionId,command:{location_ids:[locationId],period:'daily',from_date:businessDate,through_date:businessDate,format:'json'},idempotencyKey:randomUUID()});let status={state:'queued'};
  for(let n=0;n<100&&status.state!=='available';n++){await db.processOneOperationalReport(worker);status=await db.readOperationalReport(runtime,{sessionId:actor.sessionId,kind:'status',id:receipt.operation_id});if(status.state==='failed')throw Error('Synthetic review generation failed.');}
  if(status.state!=='available')throw Error('Synthetic review did not converge.');
  reports.push({role:actor.role,report_id:status.report_id,url:`/reports?location=${locationId}&period=daily&from=${businessDate}&through=${businessDate}&revision=${status.report_id}`});
 }
 writeFileSync(resolve(destination,'review.json'),JSON.stringify({synthetic:true,tenantId,locationId,businessDate,accounts:actors.map(({role,email})=>({role,email})),reports,oracle:{safe_drops_minor_units:'18455751272964292607',lottery_differences:['2000','-1000','-2000']},qualification:'Synthetic local review only. No POS/PNC evidence, live provider or source completeness is claimed.'},null,2),{flag:'wx'});
 console.log(`Synthetic review receipt: ${resolve(destination,'review.json')}`);
}finally{if(sessions.length)await runtime.query('DELETE FROM bm_auth.sessions WHERE id=ANY($1::uuid[])',[sessions]);await Promise.all([runtime.end(),worker.end()]);}
