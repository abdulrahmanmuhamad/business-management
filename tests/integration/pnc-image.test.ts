import * as db from '@bm/database';
import {randomUUID,createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterAll,describe,it,expect} from 'vitest';
import {createLocalPrivateObjectStorage,buildPrivateEvidenceObjectKey} from '@bm/integrations';
import {pncFixture} from '../support/pnc-ingestion-fixture.js';
import {syntheticPncImage} from '../support/pnc-image-fixture.js';
import {localPncImageAdapter} from '../../apps/worker/src/pnc-local-ocr.js';
import {processOnePncIngestionWork} from '../../apps/worker/src/pnc-ingestion.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??''),inspector=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??''),worker=db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL??'');
const root=resolve('.local/bm018-image-tests',randomUUID()),storage=createLocalPrivateObjectStorage(root);
afterAll(async()=>{try{while((await db.processOnePncFoundationJob(worker)).status!=='idle'){/* Drain owned synthetic jobs. */}}finally{await Promise.all([runtime.end(),inspector.end(),worker.end()]);}});
async function inspectTenant<T>(tenant:string,action:(client:db.TenantClient)=>Promise<T>):Promise<T>{const client=await inspector.connect();try{await client.query('BEGIN');await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);const result=await action(client);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}}
export async function configureImageFixture(f:Awaited<ReturnType<typeof pncFixture>>,site='TEST_SITE'){
 const command={expected_version:1,site_name:site,safe_serial:null,mapping_evidence_id:await f.evidence(),mapping_evidence_version:1,approval_note:'Synthetic source mapping',idempotency_key:randomUUID()};
 const result=await db.pncSiteSettings(runtime,{...f.base,command});expect(await db.pncSiteSettings(runtime,{...f.base,command})).toEqual(result);
 await expect(db.pncSiteSettings(runtime,{...f.base,command:{...command,safe_serial:'CHANGED'}})).rejects.toBeDefined();
 return result;
}
async function imageEvidence(f:Awaited<ReturnType<typeof pncFixture>>,bytes:Buffer){
 const evidence=randomUUID(),key=buildPrivateEvidenceObjectKey({tenantId:f.tenant,evidenceId:evidence,objectVersion:1}),sha=createHash('sha256').update(bytes).digest('hex');
 await storage.put({tenantId:f.tenant,evidenceId:evidence,objectVersion:1,key,mediaType:'image/png',expectedByteSize:BigInt(bytes.length),expectedSha256:sha,body:(async function*(){yield bytes;})()});
 await inspectTenant(f.tenant,async c=>{
  await c.query("INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)VALUES($1,$2,$3,'pnc_report','manual_upload','operational','clean',1,$4)",[f.tenant,evidence,f.location,f.actor]);
  await c.query("INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)VALUES($1,$2,1,'synthetic.png','image/png',$3,$4,'local-private',$5,$6)",[f.tenant,evidence,bytes.length,sha,key,f.actor]);
 });return evidence;
}
describe('BM-018 image worker and settings with genuine local OCR runtime',()=>{
 it('processes synthetic image bytes, retains original extraction privately, reviews/posts and protects historical results',async()=>{
  const f=await pncFixture(runtime,inspector,db);await configureImageFixture(f);
  await inspectTenant(f.tenant,c=>c.query("UPDATE bm.locations SET timezone='America/New_York' WHERE tenant_id=$1 AND id=$2",[f.tenant,f.location]));
  const evidence=await imageEvidence(f,await syntheticPncImage());
  const receipt=await db.capturePncOperation(runtime,{...f.base,evidenceId:evidence,evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic image source',idempotencyKey:randomUUID()});
  expect(await processOnePncIngestionWork(worker,localPncImageAdapter({pythonExecutable:process.env.PNC_OCR_PYTHON??'',packagesDirectory:process.env.PNC_OCR_PACKAGES??''}),storage)).toMatchObject({status:'succeeded',synthetic:false});
  const status=await db.getPncOperationStatus(runtime,{...f.base,operationId:receipt.operation_id});expect(status.state).toBe('needs_attention');
  const candidate=await db.discoverPnc(runtime,{...f.base,collection:'candidate',recordId:status.result?.resource_id??randomUUID()}) as db.PncCandidate;
  expect(candidate).toMatchObject({parser_version:'pnc-day-report-rapidocr-v1',fields:{report_identifier:'D000012',machine_identifier:'TEST_SITE',total:{minor_units:'123456'},starts_at:'2026-10-14T02:00:00.000Z',ends_at:'2026-10-15T02:00:00.000Z'}});
  expect(JSON.stringify(candidate)).not.toMatch(/raw_text|storage_key|Cashier/);
  const fields={...candidate.fields,coverage_evidence:{claim:'ONE_MACHINE' as const,source_machine_identifiers:['TEST_SITE'],source_statement:'Synthetic verified complete report'}};
  const posted=await db.resolveAndPostPncCandidate(runtime,{...f.base,candidateId:candidate.id,expectedVersion:candidate.version,fields,fieldEvidence:Object.keys(fields).map(field=>({field,page:1})),idempotencyKey:randomUUID()});expect(posted.status).toBe('posted');
  const report=await db.discoverPnc(runtime,{...f.base,collection:'report',recordId:String(posted.matched_report_id)});
  await db.pncSiteSettings(runtime,{...f.base,command:{expected_version:2,site_name:'NEW_SITE',safe_serial:null,mapping_evidence_id:await f.evidence(),mapping_evidence_version:1,approval_note:'Synthetic mapping update',idempotency_key:randomUUID()}});
  expect(await db.discoverPnc(runtime,{...f.base,collection:'report',recordId:String(posted.matched_report_id)})).toEqual(report);
  const original=await inspectTenant(f.tenant,c=>c.query('SELECT extraction FROM bm.pnc_image_extractions WHERE tenant_id=$1 AND candidate_id=$2',[f.tenant,candidate.id]));
  expect(original.rows[0]?.extraction.fields.coverage_evidence.claim).toBe('UNRESOLVED');
  await expect(worker.query('SELECT * FROM bm.pnc_image_extractions')).rejects.toBeDefined();
 });
 it('posts a genuine photo reading automatically when the location allows it and the PNC Safe Drops match (D-47)',async()=>{
  const f=await pncFixture(runtime,inspector,db,{timezone:'America/New_York'});await configureImageFixture(f);
  await db.setPncAutoPost(runtime,{sessionId:f.sessionId,locationId:f.location,enabled:true,expectedVersion:0});
  await db.createSafeDrop(runtime,{...f.base,occurredAt:'2026-10-14T15:00:00Z',category:'PNC Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'123456'},idempotencyKey:randomUUID()});
  const evidence=await imageEvidence(f,await syntheticPncImage());
  const receipt=await db.capturePncOperation(runtime,{...f.base,evidenceId:evidence,evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic image source',idempotencyKey:randomUUID()});
  expect(await processOnePncIngestionWork(worker,localPncImageAdapter({pythonExecutable:process.env.PNC_OCR_PYTHON??'',packagesDirectory:process.env.PNC_OCR_PACKAGES??''}),storage)).toMatchObject({status:'succeeded',synthetic:false});
  const status=await db.getPncOperationStatus(runtime,{...f.base,operationId:receipt.operation_id});
  const candidate=await db.discoverPnc(runtime,{...f.base,collection:'candidate',recordId:status.result?.resource_id??randomUUID()}) as db.PncCandidate;
  expect(candidate).toMatchObject({status:'posted',posted_automatically:true,fields:{report_identifier:'D000012',total:{minor_units:'123456'}}});
  expect((await db.discoverPnc(runtime,{...f.base,collection:'reports'}) as db.PncPage).items).toHaveLength(1);
 });
 it('keeps a confidently read identifier mismatch review-required and cannot silently post it',async()=>{
  const f=await pncFixture(runtime,inspector,db,{timezone:'America/New_York'});await configureImageFixture(f,'TEST_SITE');
  const evidence=await imageEvidence(f,await syntheticPncImage('TESTSITE'));
  const receipt=await db.capturePncOperation(runtime,{...f.base,evidenceId:evidence,evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic exact identifier mismatch',idempotencyKey:randomUUID()});
  expect(await processOnePncIngestionWork(worker,localPncImageAdapter({pythonExecutable:process.env.PNC_OCR_PYTHON??'',packagesDirectory:process.env.PNC_OCR_PACKAGES??''}),storage)).toMatchObject({status:'succeeded',synthetic:false});
  const status=await db.getPncOperationStatus(runtime,{...f.base,operationId:receipt.operation_id});expect(status.state).toBe('needs_attention');
  const candidate=await db.discoverPnc(runtime,{...f.base,collection:'candidate',recordId:status.result?.resource_id??randomUUID()}) as db.PncCandidate;
  expect(candidate.fields.machine_identifier).toBe('TESTSITE');expect(candidate.validation_reasons).toContain('source_conflict');
  const fields={...candidate.fields,coverage_evidence:{claim:'ONE_MACHINE' as const,source_machine_identifiers:['TESTSITE'],source_statement:'Synthetic complete source'}};
  const reviewed=await db.resolveAndPostPncCandidate(runtime,{...f.base,candidateId:candidate.id,expectedVersion:candidate.version,fields,fieldEvidence:Object.keys(fields).map(field=>({field,page:1})),idempotencyKey:randomUUID()});
  expect(reviewed).toMatchObject({version:candidate.version+1,status:'needs_attention',matched_report_id:null,validation_reasons:['source_conflict'],fields:{machine_identifier:'TESTSITE',coverage_evidence:{claim:'ONE_MACHINE'}}});
  expect(await db.discoverPnc(runtime,{...f.base,collection:'candidate',recordId:candidate.id})).toEqual(reviewed);
  expect((await db.discoverPnc(runtime,{...f.base,collection:'reports'}) as db.PncPage).items).toHaveLength(0);
  const original=await inspectTenant(f.tenant,c=>c.query('SELECT extraction FROM bm.pnc_image_extractions WHERE tenant_id=$1 AND candidate_id=$2',[f.tenant,candidate.id]));
  expect(original.rows[0]?.extraction.fields.machine_identifier).toBe('TESTSITE');
  expect(original.rows[0]?.extraction.fields.coverage_evidence.claim).toBe('UNRESOLVED');
 });
 it('blocks a missing photo Report Number even before OCR, without partial review/posting',async()=>{
  const f=await pncFixture(runtime,inspector,db,{timezone:'America/New_York'});await configureImageFixture(f);
  const candidate=await db.capturePncCandidate(runtime,{...f.base,evidenceId:await imageEvidence(f,await syntheticPncImage()),evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic photo review before OCR',idempotencyKey:randomUUID()});
  const fields:db.PncFields={report_identifier:null,machine_identifier:'TEST_SITE',starts_at:'2026-10-14T02:00:00Z',ends_at:'2026-10-15T02:00:00Z',total:{currency:'USD',minor_units:'123456'},coverage_evidence:{claim:'ONE_MACHINE',source_machine_identifiers:['TEST_SITE'],source_statement:'Synthetic source review'}};
  await expect(db.resolveAndPostPncCandidate(runtime,{...f.base,candidateId:candidate.id,expectedVersion:1,fields,fieldEvidence:Object.keys(fields).map(field=>({field,page:1})),idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM422'});
  expect(await db.discoverPnc(runtime,{...f.base,collection:'candidate',recordId:candidate.id})).toMatchObject({version:1,status:'queued'});
  expect((await db.discoverPnc(runtime,{...f.base,collection:'reports'}) as db.PncPage).items).toHaveLength(0);
 });
 it('denies settings to ordinary assigned employees and foreign locations',async()=>{
  const f=await pncFixture(runtime,inspector,db),foreign=await pncFixture(runtime,inspector,db);
  const actor=await db.provisionIdentity(runtime,{email:`pnc-${randomUUID()}@example.invalid`,name:'Synthetic employee',emailVerified:true});
  const member=await db.addTenantMembership(runtime,{tenantId:f.tenant,actorUserId:f.actor,subjectUserId:actor,role:'employee',idempotencyKey:randomUUID()});
  await db.assignLocation(runtime,{tenantId:f.tenant,actorUserId:f.actor,membershipId:member,locationId:f.location,role:'employee',activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
  const session=randomUUID();await runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)",[session,actor,randomUUID(),f.tenant]);
  await expect(db.pncSiteSettings(runtime,{sessionId:session,locationId:f.location})).rejects.toBeDefined();
  await expect(db.pncSiteSettings(runtime,{...f.base,locationId:foreign.location})).rejects.toBeDefined();
 });
 it('normalizes deterministically, rejects same-tenant ambiguous mapping and leaves current source unchanged',async()=>{
  const f=await pncFixture(runtime,inspector,db);await configureImageFixture(f,'TEST_SITE');const other=randomUUID();
  await inspectTenant(f.tenant,c=>c.query("INSERT INTO bm.locations SELECT (jsonb_populate_record(NULL::bm.locations,to_jsonb(l)||jsonb_build_object('id',$3::text,'name','Synthetic other location'))).* FROM bm.locations l WHERE tenant_id=$1 AND id=$2",[f.tenant,f.location,other]));
  await expect(db.pncSiteSettings(runtime,{...f.base,locationId:other,command:{expected_version:0,site_name:' test_site ',safe_serial:null,mapping_evidence_id:await f.evidence(),mapping_evidence_version:1,approval_note:'Synthetic conflict',idempotency_key:randomUUID()}})).rejects.toMatchObject({code:'BM409'});
  expect(await db.pncSiteSettings(runtime,f.base)).toMatchObject({site_name:'TEST_SITE',version:2});
 });
 it('keeps one report number distinct across two configured safes in the same tenant and rejects conflicting window content',async()=>{
  const f=await pncFixture(runtime,inspector,db);await configureImageFixture(f);const other=randomUUID(),machine=randomUUID(),evidence=randomUUID();
  await inspectTenant(f.tenant,async c=>{
   await c.query("INSERT INTO bm.locations SELECT (jsonb_populate_record(NULL::bm.locations,to_jsonb(l)||jsonb_build_object('id',$3::text,'name','Synthetic second safe location'))).* FROM bm.locations l WHERE tenant_id=$1 AND id=$2",[f.tenant,f.location,other]);
   await c.query("INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,external_reference,active_from)VALUES($1,$2,$3,'Synthetic second safe','SECOND_SITE','2020-01-01')",[f.tenant,machine,other]);
   await c.query("INSERT INTO bm.location_pnc_reporting_policies(tenant_id,location_id,effective_from,cutoff_local_time)VALUES($1,$2,'2020-01-01','22:00')",[f.tenant,other]);
   await c.query("INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)VALUES($1,$2,$3,'pnc_report','manual_upload','operational','clean',1,$4)",[f.tenant,evidence,other,f.actor]);
   await c.query("INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)VALUES($1,$2,1,'synthetic.pdf','application/pdf',8,$3,'local-test',$4,$5)",[f.tenant,evidence,'a'.repeat(64),`tenants/${f.tenant}/evidence/${evidence}/versions/1/original`,f.actor]);
  });
  await db.pncSiteSettings(runtime,{...f.base,locationId:other,command:{expected_version:0,site_name:'SECOND_SITE',safe_serial:null,mapping_evidence_id:evidence,mapping_evidence_version:1,approval_note:'Synthetic second location mapping',idempotency_key:randomUUID()}});
  const fields=(site:string,minor='100'):db.PncFields=>({report_identifier:'D000012',machine_identifier:site,starts_at:'2026-10-12T22:00:00Z',ends_at:'2026-10-13T22:00:00Z',total:{currency:'USD',minor_units:minor},coverage_evidence:{claim:'ONE_MACHINE',source_machine_identifiers:[site],source_statement:'Synthetic complete safe report'}});
  const capture=async(locationId:string,evidenceId:string)=>db.capturePncCandidate(runtime,{...f.base,locationId,evidenceId,evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic identity proof',idempotencyKey:randomUUID()});
  const first=await capture(f.location,await f.evidence()),second=await capture(other,evidence);
  const post=async(candidate:db.PncCandidate,locationId:string,site:string,minor='100')=>db.resolveAndPostPncCandidate(runtime,{...f.base,locationId,candidateId:candidate.id,expectedVersion:candidate.version,fields:fields(site,minor),fieldEvidence:Object.keys(fields(site)).map(field=>({field,page:1})),idempotencyKey:randomUUID()});
  const wrong=await db.resolvePncCandidate(runtime,{...f.base,candidateId:first.id,expectedVersion:first.version,fields:fields('SECOND_SITE'),fieldEvidence:Object.keys(fields('SECOND_SITE')).map(field=>({field,page:1})),idempotencyKey:randomUUID()});expect(wrong.status).toBe('needs_attention');expect(wrong.validation_reasons).toContain('source_conflict');
  const a=await post(wrong,f.location,'TEST_SITE'),b=await post(second,other,'SECOND_SITE');expect(a.status).toBe('posted');expect(b.status).toBe('posted');expect(a.matched_report_id).not.toBe(b.matched_report_id);
  const conflict=await capture(f.location,await f.evidence());await expect(post(conflict,f.location,'TEST_SITE','101')).rejects.toMatchObject({code:'BM409'});
  expect(await db.discoverPnc(runtime,{...f.base,collection:'candidate',recordId:conflict.id})).toMatchObject({version:1,status:'queued'});
  const report=await db.discoverPnc(runtime,{...f.base,collection:'report',recordId:String(a.matched_report_id)});expect(report).toMatchObject({report_identifier:'D000012',machine_total:{minor_units:'100'}});
 });
});
