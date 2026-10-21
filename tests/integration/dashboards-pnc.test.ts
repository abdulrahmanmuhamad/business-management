import { randomUUID } from 'node:crypto';
import { existsSync,readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll,expect,it } from 'vitest';
import * as db from '@bm/database';
import { reconciliationFixture } from '../support/pnc-reconciliation-fixture.js';
import { pncFixture,pncSyntheticFields,pncSyntheticRefs } from '../support/pnc-ingestion-fixture.js';
import { writeQueryPlanEvidence } from '../support/test-evidence.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??''),inspect=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??''),worker=db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL??'');
afterAll(async()=>{try{while((await db.processOnePncReconciliation(worker)).status!=='idle'){/* finite accepted fixtures */}while((await db.processOnePncFoundationJob(worker)).status!=='idle'){/* retain exact durable history */}}finally{await Promise.all([runtime.end(),inspect.end(),worker.end()]);}});
const require=createRequire(new URL('../../packages/contracts/package.json',import.meta.url));const Ajv=require('ajv/dist/2020.js').default,formats=require('ajv-formats').default,ajv=new Ajv({strict:false});formats(ajv);ajv.addSchema(JSON.parse(readFileSync('docs/m0/contracts/schemas.json','utf8')),'bm');const schema=ajv.compile({$ref:'bm#/$defs/LocationDashboard'});
it('BM-025 R1 does not flatten separately dated PNC policies into one cutoff',async()=>{
 const f=await pncFixture(runtime,inspect,db),client=await inspect.connect();
 try{await client.query('BEGIN');await client.query("SELECT set_config('app.tenant_id',$1,true)",[f.tenant]);
  await client.query("INSERT INTO bm.location_pnc_reporting_policies(tenant_id,location_id,effective_from,cutoff_local_time) VALUES($1,$2,'2030-01-01','21:00')",[f.tenant,f.location]);await client.query('COMMIT');
 }finally{await client.query('ROLLBACK');client.release();}
 const settings=await db.getLocationSettings(runtime,f.base);expect(settings.transitions?.pnc_cutoff).toEqual(['dependent_history_requires_review']);
 await expect(db.updateLocationSettings(runtime,{...f.base,command:{expected_version:settings.version,pnc_cutoff:'21:30'},idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM409'});
 expect(await db.getLocationSettings(runtime,f.base)).toEqual(settings);
});
it('BM-025 R1 unused PNC policy edits govern new DST windows; posted sources and intervals survive business-cutoff changes',async()=>{
 const f=await pncFixture(runtime,inspect,db,{timezone:'America/New_York'});
 let settings=await db.getLocationSettings(runtime,f.base);
 settings=await db.updateLocationSettings(runtime,{...f.base,command:{expected_version:settings.version,pnc_cutoff:'21:30'},idempotencyKey:randomUUID()});
 const candidate=await db.capturePncCandidate(runtime,{...f.base,evidenceId:await f.evidence(),evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic R1 DST source',idempotencyKey:randomUUID()});
 const revision=await db.resolvePncCandidate(runtime,{...f.base,candidateId:candidate.id,expectedVersion:candidate.version,
  fields:{...pncSyntheticFields,starts_at:'2026-03-08T02:30:00Z',ends_at:'2026-03-09T01:30:00Z'},fieldEvidence:pncSyntheticRefs,idempotencyKey:randomUUID()});
 expect(revision.status).toBe('validated');
 const report=await db.postPncReport(runtime,{...f.base,candidateId:candidate.id,expectedVersion:revision.version,idempotencyKey:randomUUID()});
 const window=await db.readPncComparison(runtime,{...f.base,kind:'window',recordId:report.window_id});
 const facts=async()=>{const c=await inspect.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('app.tenant_id',$1,true)",[f.tenant]);
  return (await c.query(`SELECT (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.pnc_windows t WHERE tenant_id=$1) windows,
   (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.pnc_reports t WHERE tenant_id=$1) reports,
   (SELECT jsonb_agg(to_jsonb(t) ORDER BY version) FROM bm.pnc_candidate_revisions t WHERE tenant_id=$1) revisions,
   (SELECT jsonb_agg(to_jsonb(t) ORDER BY effective_from) FROM bm.location_pnc_reporting_policies t WHERE tenant_id=$1) policies`,[f.tenant])).rows;
 }finally{await c.query('ROLLBACK');c.release();}};
 const before=await facts();settings=await db.updateLocationSettings(runtime,{...f.base,command:{expected_version:settings.version,business_day_cutoff:'01:00'},idempotencyKey:randomUUID()});
 expect(await facts()).toEqual(before);expect(await db.readPncComparison(runtime,{...f.base,kind:'window',recordId:report.window_id})).toEqual(window);
 expect(settings.transitions).toMatchObject({timezone:['dependent_history_requires_review'],currency:['dependent_history_requires_review'],pnc_cutoff:['dependent_history_requires_review'],business_day_cutoff:[]});
 for(const change of [{timezone:'UTC'},{currency:'EUR'},{currency_precision:3},{pnc_cutoff:'22:00'}]){
  await expect(db.updateLocationSettings(runtime,{...f.base,command:{expected_version:settings.version,...change},idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM409'});
  expect(await facts()).toEqual(before);
 }
});
it('PNC missing comparison, exact zero, stale and signed aggregate preserve module/window semantics',async()=>{
 const max='9223372036854775807',f=await reconciliationFixture(runtime,inspect,db,{minor:max});
 const base={...f.base,businessDate:'2026-10-12'};
 const read=()=>db.getLocationDashboard(runtime,base);
 expect((await read()).pnc).toMatchObject({state:'incomplete',report_state:'received',comparison:null,difference:null});
 const run=async()=>{
  await db.enqueuePncReconciliation(runtime,{...f.base,windowId:f.report.window_id,command:f.command(),idempotencyKey:randomUUID()});
  const result=await db.processOnePncReconciliation(worker);expect(result.status).toBe('succeeded');
 };
 await f.drop(max);await run();expect((await read()).pnc).toMatchObject({state:'complete',comparison:'matched',difference:{currency:'USD',minor_units:'0'}});
 await f.drop(max);expect((await read()).pnc.state).toBe('stale');await f.drop(max);await run();
 const result=await read();expect(result.pnc).toMatchObject({state:'incomplete',comparison:'mismatch',difference:{currency:'USD',minor_units:'-18446744073709551614'}});
 expect(schema(result),JSON.stringify(schema.errors)).toBe(true);expect(result.business_date).toBe('2026-10-12');
 expect(JSON.stringify(result)).not.toMatch(/cashier|override_note|storage_key|parser|candidate|payroll/iu);
});
it('FS-07 natural source-date and first/later location keysets remain bounded with representative history',async()=>{
 const f=await reconciliationFixture(runtime,inspect,db),client=await inspect.connect();
 try{
  await client.query('BEGIN');await client.query("SELECT set_config('app.tenant_id',$1,true)",[f.tenant]);
  await client.query(`INSERT INTO bm.pnc_windows(tenant_id,id,location_id,machine_id,source_version,timezone,local_start_date,cutoff_local_time,starts_at,ends_at,currency,policy_effective_from,policy_version)
  SELECT w.tenant_id,gen_random_uuid(),w.location_id,w.machine_id,w.source_version,w.timezone,'1980-01-01'::date+n,'22:00',
   '1980-01-01T22:00:00Z'::timestamptz+n*interval '1 day','1980-01-02T22:00:00Z'::timestamptz+n*interval '1 day',w.currency,w.policy_effective_from,w.policy_version
  FROM bm.pnc_windows w CROSS JOIN generate_series(1,10000) n WHERE w.tenant_id=$1 AND w.id=$2`,[f.tenant,f.report.window_id]);
  await client.query(`INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
   SELECT tenant_id,gen_random_uuid(),legal_entity_id,'Synthetic FS07 restaurant','restaurant',timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff
   FROM bm.locations CROSS JOIN generate_series(1,1000) n WHERE tenant_id=$1 AND id=$2`,[f.tenant,f.location]);
  await client.query('ANALYZE bm.pnc_windows');await client.query('ANALYZE bm.locations');
  const explain=async(sql:string,args:unknown[])=>(await client.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+sql,args)).rows[0]?.['QUERY PLAN'];
  const window=await explain('SELECT id FROM bm.pnc_windows WHERE tenant_id=$1 AND location_id=$2 AND local_start_date=$3 ORDER BY id LIMIT 3',[f.tenant,f.location,'2000-01-01']);
  const first=await explain('SELECT id FROM bm.locations WHERE tenant_id=$1 ORDER BY id LIMIT 6',[f.tenant]);
  const median=(await client.query('SELECT id FROM bm.locations WHERE tenant_id=$1 ORDER BY id OFFSET 500 LIMIT 1',[f.tenant])).rows[0]?.id;
  const later=await explain('SELECT id FROM bm.locations WHERE tenant_id=$1 AND id>$2 ORDER BY id LIMIT 6',[f.tenant,median]);
  const nodes=(p:Record<string,unknown>):Record<string,unknown>[]=>[p,...((p.Plans??[]) as Record<string,unknown>[]).flatMap(nodes)];
  for(const [name,value] of Object.entries({window,first,later})){
   const plan=value[0].Plan;expect(plan['Actual Rows']).toBeLessThanOrEqual(name==='window'?3:6);expect(plan['Shared Hit Blocks']+plan['Shared Read Blocks']).toBeLessThan(200);
   const index=nodes(plan).find(p=>String(p['Index Cond']).includes('tenant_id')&&String(p['Node Type']).includes('Index'));expect(index).toBeDefined();
   if(name==='window')expect(String(index?.['Index Cond'])).toContain('local_start_date');if(name==='later')expect(String(index?.['Index Cond'])).toContain('id >');
  }
  writeQueryPlanEvidence({ticket:'BM-025A',synthetic:true,volumes:{windows:10000,locations:1000},window,first,later,limitations:'Natural bounded source/keyset queries; authority and complete dashboard correctness are tested separately.'});
 }finally{await client.query('ROLLBACK');client.release();}
});
