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
  const distribution=async()=>(await client.query(`SELECT
   (SELECT count(*)::integer FROM bm.pnc_windows WHERE tenant_id=$1 AND location_id=$2) windows,
   (SELECT count(*)::integer FROM bm.pnc_windows WHERE tenant_id=$1 AND location_id<>$2) unrelated_location_windows,
   (SELECT count(*)::integer FROM bm.pnc_windows WHERE tenant_id<>$1) unrelated_tenant_windows,
   (SELECT count(*)::integer FROM bm.locations WHERE tenant_id=$1) locations,
   (SELECT count(*)::integer FROM bm.locations WHERE tenant_id<>$1) unrelated_tenant_locations`,[f.tenant,f.location])).rows[0];
  const before=await distribution(),batchMilliseconds:number[]=[];
  // Same 1..10000 series and one transaction; bound each setup statement by 100 rows.
  // Keep row triggers/FKs and the ordinary pool deadline. Setup is outside read measurement.
  const insertWindows=`INSERT INTO bm.pnc_windows(tenant_id,id,location_id,machine_id,source_version,timezone,local_start_date,cutoff_local_time,starts_at,ends_at,currency,policy_effective_from,policy_version)
  SELECT w.tenant_id,gen_random_uuid(),w.location_id,w.machine_id,w.source_version,w.timezone,'1980-01-01'::date+n,'22:00',
   '1980-01-01T22:00:00Z'::timestamptz+n*interval '1 day','1980-01-02T22:00:00Z'::timestamptz+n*interval '1 day',w.currency,w.policy_effective_from,w.policy_version
  FROM bm.pnc_windows w CROSS JOIN generate_series($3::integer,$4::integer) n WHERE w.tenant_id=$1 AND w.id=$2`;
  let setupPlan:unknown;
  for(let start=1;start<=10000;start+=100){
   const at=performance.now(),args=[f.tenant,f.report.window_id,start,start+99];
   if(start===1){
    // Executes this batch once, retaining real trigger timing rather than guessing at setup cost.
    setupPlan=(await client.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+insertWindows,args)).rows[0]?.['QUERY PLAN'];
   }else expect((await client.query(insertWindows,args)).rowCount).toBe(100);
   batchMilliseconds.push(performance.now()-at);
  }
  for(let start=1;start<=1000;start+=100)expect((await client.query(`INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
   SELECT tenant_id,gen_random_uuid(),legal_entity_id,'Synthetic FS07 restaurant','restaurant',timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff
   FROM bm.locations CROSS JOIN generate_series($3::integer,$4::integer) n WHERE tenant_id=$1 AND id=$2`,[f.tenant,f.location,start,start+99])).rowCount).toBe(100);
  const after=await distribution();
  expect(after).toEqual({...before,windows:before.windows+10000,locations:before.locations+1000});
  // Exact generated endpoints/configuration and unique dates prove no gaps, changed overlap or selectivity.
  const dataset=(await client.query(`SELECT count(*)::integer matched,count(DISTINCT w.local_start_date)::integer dates
   FROM generate_series(1,10000) n JOIN bm.pnc_windows w ON w.tenant_id=$1 AND w.location_id=$2
    AND w.local_start_date='1980-01-01'::date+n
   JOIN bm.pnc_windows source ON source.tenant_id=w.tenant_id AND source.id=$3
   WHERE w.starts_at='1980-01-01T22:00:00Z'::timestamptz+n*interval '1 day'
    AND w.ends_at='1980-01-02T22:00:00Z'::timestamptz+n*interval '1 day' AND w.cutoff_local_time='22:00'
    AND (w.machine_id,w.source_version,w.timezone,w.currency,w.policy_effective_from,w.policy_version)=
        (source.machine_id,source.source_version,source.timezone,source.currency,source.policy_effective_from,source.policy_version)`,[f.tenant,f.location,f.report.window_id])).rows[0];
  expect(dataset).toEqual({matched:10000,dates:10000});
  expect((await client.query(`SELECT count(*)::integer n FROM bm.locations l JOIN bm.locations source
   ON source.tenant_id=l.tenant_id AND source.id=$2 WHERE l.tenant_id=$1 AND l.name='Synthetic FS07 restaurant'
    AND l.location_type='restaurant' AND (l.legal_entity_id,l.timezone,l.currency,l.currency_precision,l.pnc_window_cutoff,l.business_day_cutoff)=
     (source.legal_entity_id,source.timezone,source.currency,source.currency_precision,source.pnc_window_cutoff,source.business_day_cutoff)`,[f.tenant,f.location])).rows[0]).toEqual({n:1000});
  await client.query('ANALYZE bm.pnc_windows');await client.query('ANALYZE bm.locations');
  const explain=async(sql:string,args:unknown[])=>(await client.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+sql,args)).rows[0]?.['QUERY PLAN'];
  const windowSql='SELECT id FROM bm.pnc_windows WHERE tenant_id=$1 AND location_id=$2 AND local_start_date=$3 ORDER BY id LIMIT 3';
  const window=await explain(windowSql,[f.tenant,f.location,'2000-01-01']);
  const missing=await explain(windowSql,[f.tenant,f.location,'1979-12-31']);
  const first=await explain('SELECT id FROM bm.locations WHERE tenant_id=$1 ORDER BY id LIMIT 6',[f.tenant]);
  const median=(await client.query('SELECT id FROM bm.locations WHERE tenant_id=$1 ORDER BY id OFFSET 500 LIMIT 1',[f.tenant])).rows[0]?.id;
  const later=await explain('SELECT id FROM bm.locations WHERE tenant_id=$1 AND id>$2 ORDER BY id LIMIT 6',[f.tenant,median]);
  const nodes=(p:Record<string,unknown>):Record<string,unknown>[]=>[p,...((p.Plans??[]) as Record<string,unknown>[]).flatMap(nodes)];
  const plans={window,missing,first,later};
  writeQueryPlanEvidence({ticket:'BM-025A',phase:'before-plan-assertions',synthetic:true,
   setup:{batchSize:100,batchMilliseconds,setupPlan,before,after,dataset},...plans});
  for(const [name,value] of Object.entries(plans)){
   const isWindow=!['first','later'].includes(name),bound=isWindow?3:6;
   const plan=value[0].Plan;expect(plan['Actual Rows']).toBeLessThanOrEqual(bound);expect(plan['Shared Hit Blocks']+plan['Shared Read Blocks']).toBeLessThan(200);
   expect(plan['Actual Rows']).toBe(name==='window'?1:isWindow?0:6);
   const index=nodes(plan).find(p=>String(p['Index Cond']).includes('tenant_id')&&String(p['Node Type']).includes('Index'));expect(index).toBeDefined();
   if(name==='window')expect(String(index?.['Index Cond'])).toContain('local_start_date');if(name==='later')expect(String(index?.['Index Cond'])).toContain('id >');
   expect(index?.['Index Name']).toBe(isWindow?'pnc_windows_dashboard_date':'locations_pkey');
   if(isWindow){expect(String(index?.['Index Cond'])).toContain('location_id');expect(String(index?.['Index Cond'])).toContain('local_start_date');}
   for(const node of nodes(plan)){
    expect(Number(node['Actual Rows'])*Number(node['Actual Loops'])).toBeLessThanOrEqual(bound);
    expect(Number(node['Rows Removed by Filter']??0)*Number(node['Actual Loops'])).toBeLessThanOrEqual(bound);
    expect(Number(node['Rows Removed by Index Recheck']??0)*Number(node['Actual Loops'])).toBeLessThanOrEqual(bound);
    expect(node['Node Type']).not.toBe('Sort');
    if(node['Node Type']==='Index Only Scan'){
     expect(node['Heap Fetches']).toEqual(expect.any(Number));expect(node['Heap Fetches']).toBeLessThanOrEqual(bound);
    }
   }
  }
  const expected=(await client.query('SELECT id FROM bm.locations WHERE tenant_id=$1 ORDER BY id',[f.tenant])).rows.map(r=>r.id);
  const traversed:string[]=[];let cursor:string|null=null;
  for(;;){
   const page=cursor===null?await client.query('SELECT id FROM bm.locations WHERE tenant_id=$1 ORDER BY id LIMIT 6',[f.tenant]):
    await client.query('SELECT id FROM bm.locations WHERE tenant_id=$1 AND id>$2 ORDER BY id LIMIT 6',[f.tenant,cursor]);
   if(page.rows.length===0)break;
   traversed.push(...page.rows.map(r=>r.id));cursor=page.rows.at(-1)?.id;
   expect(traversed.length).toBeLessThanOrEqual(expected.length);
  }
  expect(traversed).toEqual(expected);expect(new Set(traversed).size).toBe(after.locations);
  writeQueryPlanEvidence({ticket:'BM-025A',synthetic:true,volumes:{windows:10000,locations:1000},
   setup:{batchSize:100,batchMilliseconds,setupPlan,before,after,dataset},...plans,
   traversal:{expected:expected.length,actual:traversed.length,unique:new Set(traversed).size},
   limitations:'Natural bounded source/keyset queries; authority and complete dashboard correctness are tested separately.'});
 }finally{await client.query('ROLLBACK');client.release();}
});
