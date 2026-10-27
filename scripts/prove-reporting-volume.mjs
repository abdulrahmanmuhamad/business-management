import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import * as db from '../packages/database/dist/index.js';
import {outageDatabase} from '../tests/support/outage-database.mjs';
import {migrationChecksums} from '../packages/database/scripts/migration-checksum.mjs';
process.loadEnvFile('.env');
const isolated=outageDatabase(process.env,db.createDatabasePool),root='.local/bm027-evidence/volume';mkdirSync(root,{recursive:true});
const disconnects=new Map();
function ownedPool(url){const pool=db.createDatabasePool(url),pending=new Set();disconnects.set(pool,pending);pool.on('connect',c=>{const ended=new Promise(resolve=>c.once('end',resolve));pending.add(ended);void ended.then(()=>pending.delete(ended));});return pool;}
async function closePool(pool){await pool.end();await Promise.all([...disconnects.get(pool)]);}
const runtime=ownedPool(isolated.environment.OUTAGE_TEST_DATABASE_URL),inspect=ownedPool(isolated.environment.OUTAGE_TEST_MIGRATION_DATABASE_URL),worker=ownedPool(isolated.environment.OUTAGE_TEST_WORKER_DATABASE_URL);
const started=Date.now(),evidence={commands:[],volumes:{},plans:{},checks:{},elapsedMs:0};
const migrationBytes=readFileSync('packages/database/migrations/085_bm027_operational_reporting.sql');
const freshnessMigrationBytes=readFileSync('packages/database/migrations/086_bm027_pnc_report_freshness.sql');
const actorMigrationBytes=readFileSync('packages/database/migrations/087_bm027_report_actor_envelope.sql');
const supportMigrationBytes=readFileSync('packages/database/migrations/088_bm027_support_payroll_fields.sql');
async function createPosMigrationTenant(pool,label){
 const tenantId=randomUUID(),entity=randomUUID(),locations=[randomUUID(),randomUUID(),randomUUID()];
 await db.createTenantFoundation(pool,{tenantId,legalEntityId:entity,locationId:locations[0],tenantName:label,legalEntityName:label,locationName:label,locationType:'gas_station',timezone:'UTC',currency:'USD',currencyPrecision:2,businessDayCutoff:'00:00',pncWindowCutoff:'22:00'});
 for(const loc of locations.slice(1))await db.withTenantTransaction(pool,tenantId,c=>c.query(`INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff) VALUES($1,$2,$3,'Synthetic volume','gas_station','UTC','USD',2,'22:00','00:00')`,[tenantId,loc,entity]));
 const userId=await db.provisionIdentity(pool,{email:`bm027-${randomUUID()}@example.invalid`,name:label,emailVerified:true});await db.provisionTenantPrimaryOwner(pool,tenantId,userId);
 const sessionId=randomUUID();await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`,[sessionId,userId,randomUUID(),tenantId]);
 return {tenantId,locations,owner:{userId,sessionId}};
}
async function createPosMigrationEvidence(inspector,f,loc){
 const id=randomUUID(),c=await inspector.connect();try{await c.query('BEGIN');await c.query('SET CONSTRAINTS ALL DEFERRED');
  await c.query(`INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id) VALUES($1,$2,$3,'pos_report','manual_upload','operational','clean',1,$4)`,[f.tenantId,id,loc,f.owner.userId]);
  await c.query(`INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id) VALUES($1,$2,1,'synthetic-volume.pdf','application/pdf',8,$3,'local-test',$4,$5)`,[f.tenantId,id,'a'.repeat(64),`tenants/${f.tenantId}/evidence/${id}/versions/1/original`,f.owner.userId]);await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}return id;
}
try{
 await isolated.setup();const f=await createPosMigrationTenant(runtime,'Synthetic BM027 volume'),locations=[...f.locations];
 const entity=(await inspect.query('SELECT legal_entity_id FROM bm.locations WHERE tenant_id=$1 AND id=$2',[f.tenantId,f.locations[0]])).rows[0].legal_entity_id;
 for(let n=3;n<7;n++){const loc=randomUUID();await db.withTenantTransaction(runtime,f.tenantId,c=>c.query(`INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff) VALUES($1,$2,$3,$4,'gas_station','UTC','USD',2,'22:00','00:00')`,[f.tenantId,loc,entity,`Synthetic volume ${n}`]));locations.push(loc);}
 const users=[];for(let n=0;n<99;n++){const user=await db.provisionIdentity(runtime,{email:`bm027-volume-${randomUUID()}@example.invalid`,name:'Synthetic volume employee',emailVerified:true}),member=await db.addTenantMembership(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectUserId:user,role:'employee',idempotencyKey:randomUUID()});
  await db.assignLocation(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,membershipId:member,locationId:locations[n%7],role:'employee',activeFrom:'2020-01-01',idempotencyKey:randomUUID()});users.push(user);}
 console.log('BM027 volume: seven locations and 100 synthetic users prepared');
 const templates=[];for(let day=0;day<90;day++){const date=new Date(Date.UTC(2026,0,1+day)).toISOString().slice(0,10);for(const loc of locations){templates.push((await db.createSafeDrop(runtime,{sessionId:f.owner.sessionId,locationId:loc,occurredAt:date+'T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'100'},idempotencyKey:randomUUID()})).id);}}
 // Constraint-enforced synthetic current heads; 630 real API-created templates
 // preserve every location/day snapshot. Batches drain deferred FK checks before
 // the next batch, avoiding quadratic pending-trigger growth.
 const c=await inspect.connect();try{
  await c.query('BEGIN');await c.query('SET CONSTRAINTS ALL DEFERRED');
  await c.query(`CREATE TEMP TABLE bm027_volume_ids AS SELECT n,($1::uuid[])[1+((n-1)%630)] template,gen_random_uuid() record_id,gen_random_uuid() revision_id,gen_random_uuid() event_id FROM generate_series(1,99370) n`,[templates]);
  await c.query('CREATE UNIQUE INDEX ON bm027_volume_ids(n)');await c.query('ANALYZE bm027_volume_ids');
  await c.query(`CREATE TEMP TABLE bm027_volume_templates AS SELECT h.id,to_jsonb(h) head,to_jsonb(r) revision,to_jsonb(s) safe,to_jsonb(e) economic
   FROM bm.operation_records h JOIN bm.operation_record_revisions r ON r.tenant_id=h.tenant_id AND r.id=h.current_revision_id
   JOIN bm.safe_drop_revisions s ON s.tenant_id=h.tenant_id AND s.operation_revision_id=h.current_revision_id
   JOIN bm.economic_events e ON e.tenant_id=h.tenant_id AND e.id=h.economic_event_id WHERE h.tenant_id=$1`,[f.tenantId]);
  await c.query('CREATE UNIQUE INDEX ON bm027_volume_templates(id)');await c.query('ANALYZE bm027_volume_templates');
  await c.query('GRANT SELECT ON bm027_volume_ids,bm027_volume_templates TO bm_queue_executor');await c.query('COMMIT');
  for(let first=1;first<=99370;first+=500){const last=Math.min(99370,first+499),values=[f.tenantId,first,last];
   await c.query('BEGIN');await c.query('SET LOCAL ROLE bm_queue_executor');await c.query('SET CONSTRAINTS ALL DEFERRED');
   for(const [table,column,patch]of [['economic_events','economic',"jsonb_build_object('id',i.event_id)"],['operation_records','head',"jsonb_build_object('id',i.record_id,'economic_event_id',i.event_id,'current_revision_id',i.revision_id)"],['operation_record_revisions','revision',"jsonb_build_object('id',i.revision_id,'operation_record_id',i.record_id,'command_id',gen_random_uuid())"],['safe_drop_revisions','safe',"jsonb_build_object('operation_revision_id',i.revision_id,'operation_record_id',i.record_id)"]]){
    // table/column/patch come only from this fixed test-owned list.
    await c.query(`INSERT INTO bm.${table} SELECT (jsonb_populate_record(NULL::bm.${table},t.${column}||${patch})).* FROM bm027_volume_ids i JOIN bm027_volume_templates t ON t.id=i.template WHERE i.n BETWEEN $1 AND $2`,[values[1],values[2]]);
   }
   await c.query('COMMIT');if(first%10000===1)console.log(`BM027 volume: ${last+630} operational revisions`);
  }
 }catch(error){console.error('BM027 fixture first failure',{code:error.code,message:error.message,stack:error.stack});await c.query('ROLLBACK').catch(rollback=>console.error('BM027 fixture rollback failed',{message:rollback.message}));throw error;}finally{c.release();}
 for(let i=0;i<1000;i++)await createPosMigrationEvidence(inspect,f,locations[i%7]);
 const operations=[];for(let i=0;i<100;i++){const date=new Date(Date.UTC(2026,0,1+(i%90))).toISOString().slice(0,10);operations.push(await db.requestOperationalReport(runtime,{sessionId:f.owner.sessionId,command:{location_ids:[locations[i%7]],period:'daily',from_date:date,through_date:date,format:'json'},idempotencyKey:randomUUID()}));}
 const volumes=(await inspect.query(`SELECT (SELECT count(*)::int FROM bm.operation_record_revisions WHERE tenant_id=$1) revisions,(SELECT count(*)::int FROM bm.evidence_objects WHERE tenant_id=$1) evidence,(SELECT count(*)::int FROM bm.durable_jobs WHERE tenant_id=$1 AND consumer='reporting-worker' AND status='pending') queued,(SELECT count(*)::int FROM bm.tenant_memberships WHERE tenant_id=$1) users,(SELECT count(*)::int FROM bm.locations WHERE tenant_id=$1) locations,(SELECT count(DISTINCT business_date)::int FROM bm.business_days WHERE tenant_id=$1) days`,[f.tenantId])).rows[0];
 assert.deepEqual(volumes,{revisions:100000,evidence:1000,queued:100,users:100,locations:7,days:90});evidence.volumes=volumes;console.log('BM027 representative volumes verified',volumes);
 for(let i=0;i<100;i++){const claim=await db.claimOperationalReport(worker);assert.equal(claim.status,'claimed');assert.equal((await db.settleOperationalReport(worker,claim)).status,'succeeded');}console.log('BM027 volume: all 100 queued daily reports published');
 await inspect.query('ANALYZE bm.operation_records');await inspect.query('ANALYZE bm.safe_drop_revisions');
 const command={location_ids:locations,period:'custom',from_date:'2026-01-01',through_date:'2026-03-31',format:'json'},op=await db.requestOperationalReport(runtime,{sessionId:f.owner.sessionId,command,idempotencyKey:randomUUID()}),claim=await db.claimOperationalReport(worker);
 assert.equal(claim.job_id,op.operation_id);const generationStart=Date.now();assert.equal((await db.settleOperationalReport(worker,claim)).status,'succeeded');evidence.checks.generationMs=Date.now()-generationStart;
 const status=await db.readOperationalReport(runtime,{sessionId:f.owner.sessionId,kind:'status',id:op.operation_id}),report=await db.readOperationalReport(runtime,{sessionId:f.owner.sessionId,kind:'report',id:status.report_id});
 assert.equal(report.summary.reduce((sum,g)=>sum+BigInt(g.safe_drop_movements.minor_units),0n),10000000n);
 const seen=[],refs=[];for(const [kind,target]of [['rows',seen],['inputs',refs]]){let afterOrdinal='0';for(;;){const page=await db.readOperationalReport(runtime,{sessionId:f.owner.sessionId,kind,id:status.report_id,afterOrdinal,limit:100});target.push(...page.items);if(page.next_ordinal===null)break;afterOrdinal=page.next_ordinal;}}
 const oracle=(await inspect.query('SELECT data FROM bm.reporting_rows WHERE tenant_id=$1 AND report_id=$2 ORDER BY ordinal',[f.tenantId,status.report_id])).rows.map(r=>r.data);assert.deepEqual(seen,oracle);assert.equal(seen.length,630);assert.equal(refs.length,100000);assert.equal(new Set(refs.map(r=>r.revision_id)).size,100000);evidence.checks={...evidence.checks,rows:630,provenance:100000,exactTraversal:true,oracleMinorUnits:'10000000'};
 for(const [name,sql,args]of [
 ['sourceDense',`SELECT sum(s.amount_minor_units),jsonb_agg(jsonb_build_object('kind','safe_drop','id',h.id,'revision_id',s.operation_revision_id,'version',h.current_version) ORDER BY h.id) FROM bm.safe_drop_revisions s JOIN bm.operation_records h ON h.tenant_id=s.tenant_id AND h.id=s.operation_record_id AND h.current_revision_id=s.operation_revision_id AND h.current_state='active' WHERE s.tenant_id=$1 AND s.location_id=$2 AND s.business_day_id=(SELECT id FROM bm.business_days WHERE tenant_id=$1 AND location_id=$2 AND business_date='2026-01-01')`,[f.tenantId,locations[0]]],
  ['sourceSparse',`SELECT sum(s.amount_minor_units) FROM bm.safe_drop_revisions s JOIN bm.operation_records h ON h.tenant_id=s.tenant_id AND h.id=s.operation_record_id AND h.current_revision_id=s.operation_revision_id AND h.current_state='active' WHERE s.tenant_id=$1 AND s.location_id=$2 AND s.business_day_id=(SELECT id FROM bm.business_days WHERE tenant_id=$1 AND location_id=$2 AND business_date='2025-01-01')`,[f.tenantId,locations[0]]],
  ['rowsFirst','SELECT data FROM bm.reporting_rows WHERE tenant_id=$1 AND report_id=$2 AND ordinal>0 ORDER BY ordinal LIMIT 100',[f.tenantId,status.report_id]],
  ['rowsLater','SELECT data FROM bm.reporting_rows WHERE tenant_id=$1 AND report_id=$2 AND ordinal>500 ORDER BY ordinal LIMIT 100',[f.tenantId,status.report_id]],
  ['inputsFirst','SELECT data FROM bm.reporting_inputs WHERE tenant_id=$1 AND report_id=$2 AND ordinal>0 ORDER BY ordinal LIMIT 100',[f.tenantId,status.report_id]],
  ['inputsLater','SELECT data FROM bm.reporting_inputs WHERE tenant_id=$1 AND report_id=$2 AND ordinal>99000 ORDER BY ordinal LIMIT 100',[f.tenantId,status.report_id]]
 ]){
  const plan=(await inspect.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+sql,args)).rows[0]['QUERY PLAN'];evidence.plans[name]=plan;
  if(/First|Later/u.test(name)){assert.equal(plan[0].Plan['Node Type'],'Limit');assert.ok(plan[0].Plan['Actual Rows']<=100);const scans=JSON.stringify(plan);assert.match(scans,/Index (Only )?Scan/u);}
  if(name==='sourceDense'){const nodes=[];const walk=n=>{nodes.push(n);for(const child of n.Plans??[])walk(child);};walk(plan[0].Plan);const scan=nodes.find(n=>n['Relation Name']==='safe_drop_revisions');assert.ok(scan);assert.ok(scan['Actual Rows']<=200);assert.ok((scan['Rows Removed by Filter']??0)<=200);assert.match(JSON.stringify(plan),/business_day_id/u);}
 }
 evidence.migration={name:'085_bm027_operational_reporting.sql',sha256:createHash('sha256').update(migrationBytes).digest('hex'),applied:(await inspect.query("SELECT checksum FROM bm_migrations.applied WHERE name='085_bm027_operational_reporting.sql'")).rows[0].checksum};
 assert.equal(evidence.migration.applied,migrationChecksums(migrationBytes).checksum);assert.deepEqual(readFileSync('packages/database/migrations/085_bm027_operational_reporting.sql'),migrationBytes);
 evidence.freshness_migration={name:'086_bm027_pnc_report_freshness.sql',sha256:createHash('sha256').update(freshnessMigrationBytes).digest('hex'),applied:(await inspect.query("SELECT checksum FROM bm_migrations.applied WHERE name='086_bm027_pnc_report_freshness.sql'")).rows[0].checksum};
 assert.equal(evidence.freshness_migration.applied,migrationChecksums(freshnessMigrationBytes).checksum);assert.deepEqual(readFileSync('packages/database/migrations/086_bm027_pnc_report_freshness.sql'),freshnessMigrationBytes);
 evidence.actor_migration={name:'087_bm027_report_actor_envelope.sql',sha256:createHash('sha256').update(actorMigrationBytes).digest('hex'),applied:(await inspect.query("SELECT checksum FROM bm_migrations.applied WHERE name='087_bm027_report_actor_envelope.sql'")).rows[0].checksum};
 assert.equal(evidence.actor_migration.applied,migrationChecksums(actorMigrationBytes).checksum);assert.deepEqual(readFileSync('packages/database/migrations/087_bm027_report_actor_envelope.sql'),actorMigrationBytes);
 evidence.support_migration={name:'088_bm027_support_payroll_fields.sql',sha256:createHash('sha256').update(supportMigrationBytes).digest('hex'),applied:(await inspect.query("SELECT checksum FROM bm_migrations.applied WHERE name='088_bm027_support_payroll_fields.sql'")).rows[0].checksum};
 assert.equal(evidence.support_migration.applied,migrationChecksums(supportMigrationBytes).checksum);assert.deepEqual(readFileSync('packages/database/migrations/088_bm027_support_payroll_fields.sql'),supportMigrationBytes);
 const actors=(await inspect.query("SELECT actor FROM bm.outbox_events WHERE tenant_id=$1 AND event_type='report.revision.published.v1'",[f.tenantId])).rows;assert.equal(actors.length,101);for(const row of actors)assert.deepEqual(row.actor,{id:f.owner.userId,kind:'user',support_grant_id:null});
 evidence.elapsedMs=Date.now()-started;writeFileSync(root+'/proof.json',JSON.stringify(evidence,null,2));console.log('BM027 volume proof passed',evidence.checks);
}catch(error){const failure={name:error.name,message:error.message,code:error.code,stack:error.stack,elapsedMs:Date.now()-started};writeFileSync(root+'/failure.json',JSON.stringify(failure,null,2));console.error('BM027 volume proof failed',failure);throw error;
}finally{await Promise.all([closePool(runtime),closePool(inspect),closePool(worker)]);await isolated.close();}
