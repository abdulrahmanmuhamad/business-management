// Explicit opt-in genuine evidence run, excluded from normal synthetic gates.
// Supply BM018_GENUINE_MANIFEST; originals and results stay in ignored storage.
import * as db from '@bm/database';
import {randomUUID,createHash} from 'node:crypto';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {it,expect,afterAll} from 'vitest';
import {createLocalPrivateObjectStorage,buildPrivateEvidenceObjectKey} from '@bm/integrations';
import {pncFixture} from '../support/pnc-ingestion-fixture.js';
import {localPncImageAdapter} from '../../apps/worker/src/pnc-local-ocr.js';
import {processOnePncIngestionWork} from '../../apps/worker/src/pnc-ingestion.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const manifest=JSON.parse(await readFile(process.env.BM018_GENUINE_MANIFEST??'','utf8')) as {path:string;site:string|null;report:string;minor:string;start:string;end:string}[];
const runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??''),inspector=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??''),worker=db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL??'');
const evidenceRoot=resolve('.local/bm018-genuine/worker-evidence',randomUUID()),storage=createLocalPrivateObjectStorage(evidenceRoot),results:Record<string,unknown>[]=[];
afterAll(async()=>{await mkdir(evidenceRoot,{recursive:true});await writeFile(resolve(evidenceRoot,'results.json'),JSON.stringify(results,null,2));await Promise.all([runtime.end(),inspector.end(),worker.end()]);});
for(const [index,input] of manifest.entries())it(`genuine original ${index+1}: byte-bound worker extraction, private retention and safe review`,async()=>{
 const f=await pncFixture(runtime,inspector,db),site=input.site??'UNCONFIRMED_SITE';
 await db.pncSiteSettings(runtime,{...f.base,command:{expected_version:1,site_name:site,safe_serial:null,mapping_evidence_id:await f.evidence(),mapping_evidence_version:1,approval_note:'Synthetic location only. Unconfirmed codes are placeholders requiring owner confirmation.',idempotency_key:randomUUID()}});
 const bytes=await readFile(input.path),id=randomUUID(),sha=createHash('sha256').update(bytes).digest('hex'),key=buildPrivateEvidenceObjectKey({tenantId:f.tenant,evidenceId:id,objectVersion:1});
 await storage.put({tenantId:f.tenant,evidenceId:id,objectVersion:1,key,mediaType:'image/jpeg',expectedByteSize:BigInt(bytes.length),expectedSha256:sha,body:(async function*(){yield bytes;})()});
 const c=await inspector.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('app.tenant_id',$1,true)",[f.tenant]);await c.query("UPDATE bm.locations SET timezone='America/New_York' WHERE tenant_id=$1 AND id=$2",[f.tenant,f.location]);
 await c.query("INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)VALUES($1,$2,$3,'pnc_report','manual_upload','operational','clean',1,$4)",[f.tenant,id,f.location,f.actor]);
 await c.query("INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)VALUES($1,$2,1,'authorized-photo.jpeg','image/jpeg',$3,$4,'local-private',$5,$6)",[f.tenant,id,bytes.length,sha,key,f.actor]);await c.query('COMMIT');}finally{c.release();}
 const receipt=await db.capturePncOperation(runtime,{...f.base,evidenceId:id,evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Authorized owner photo in isolated synthetic tenant; no real mapping asserted',idempotencyKey:randomUUID()});
 const outcome=await processOnePncIngestionWork(worker,localPncImageAdapter({pythonExecutable:process.env.PNC_OCR_PYTHON??'',packagesDirectory:process.env.PNC_OCR_PACKAGES??''}),storage);expect(outcome).toMatchObject({status:'succeeded',synthetic:false});
 const status=await db.getPncOperationStatus(runtime,{...f.base,operationId:receipt.operation_id});expect(status.state).toBe('needs_attention');
 const candidate=await db.discoverPnc(runtime,{...f.base,collection:'candidate',recordId:status.result?.resource_id??randomUUID()}) as db.PncCandidate;
 const fields=candidate.fields;const expected={report_identifier:input.report,machine_identifier:input.site,starts_at:input.start,ends_at:input.end,total:{currency:'USD',minor_units:input.minor}};
 const exact=Object.fromEntries(Object.entries(expected).map(([k,v])=>[k,v===null?'unconfirmed':JSON.stringify(fields[k as keyof typeof fields])===JSON.stringify(v)]));
 results.push({image:index+1,sha256:sha,byte_size:bytes.length,tenant_id:f.tenant,location_id:f.location,candidate_id:candidate.id,operation_id:receipt.operation_id,fields,expected_visual_oracle:expected,exact,validation_reasons:candidate.validation_reasons,status:candidate.status});
 const privateClient=await inspector.connect();try{await privateClient.query('BEGIN');await privateClient.query("SELECT set_config('app.tenant_id',$1,true)",[f.tenant]);await privateClient.query('SET LOCAL ROLE bm_queue_executor');const raw=await privateClient.query('SELECT extraction FROM bm.pnc_image_extractions WHERE tenant_id=$1 AND candidate_id=$2',[f.tenant,candidate.id]);await privateClient.query('COMMIT');await mkdir(evidenceRoot,{recursive:true});await writeFile(resolve(evidenceRoot,'extraction-'+(index+1)+'.json'),JSON.stringify(raw.rows[0]?.extraction,null,2));}finally{privateClient.release();}
 expect((await db.discoverPnc(runtime,{...f.base,collection:'reports'}) as db.PncPage).items).toHaveLength(0);
 expect(JSON.stringify(candidate)).not.toMatch(/raw_text|storage_key/);
});
