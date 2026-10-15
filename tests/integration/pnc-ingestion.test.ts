import * as database from '@bm/database';
import {existsSync} from 'node:fs';
import{randomUUID}from'node:crypto';
import{afterAll,describe,it,expect}from'vitest';
import{createDatabasePool,capturePncOperation,discoverPnc,resolveAndPostPncCandidate,type PncCandidate}from'@bm/database';
import{pncFixture,pncSyntheticFields,pncSyntheticRefs}from'../support/pnc-ingestion-fixture.js';
import{processOnePncIngestionWork,syntheticPncAdapter}from'../../apps/worker/src/pnc-ingestion.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const runtime=createDatabasePool(process.env.TEST_DATABASE_URL??''),inspector=createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??''),worker=createDatabasePool(process.env.TEST_WORKER_DATABASE_URL??'');
afterAll(async()=>{
 try{while((await database.processOnePncFoundationJob(worker)).status!=='idle'){/* Drain retained synthetic pending jobs before the next suite/browser worker. */}}
 finally{await Promise.all([runtime.end(),inspector.end(),worker.end()]);}
});
describe('BM-018 synthetic ingestion orchestration',()=>{
 it('atomically captures, dispatches, reviews/posts and replays without duplicating effects',async()=>{
 const f=await pncFixture(runtime,inspector,database),key=randomUUID(),input={...f.base,evidenceId:await f.evidence(),evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic approver capture',idempotencyKey:key};
 const receipt=await capturePncOperation(runtime,input);expect(await capturePncOperation(runtime,input)).toMatchObject({operation_id:receipt.operation_id});
 await expect(capturePncOperation(runtime,{...input,overrideNote:'changed'})).rejects.toBeDefined();
 let found=false;for(let n=0;n<100;n++){const result=await processOnePncIngestionWork(worker,syntheticPncAdapter);if(result.status==='idle')break;if('result'in result&&result.result){const own=await database.getPncOperationStatus(runtime,{...f.base,operationId:receipt.operation_id});if(own.state==='needs_attention'){found=true;break;}}}expect(found).toBe(true);
 const page=await discoverPnc(runtime,{...f.base,collection:'candidates'});const candidate=(page as {items:PncCandidate[]}).items[0];if(!candidate)throw Error("Missing synthetic candidate");
 const resolved={...f.base,candidateId:candidate.id,expectedVersion:candidate.version,fields:pncSyntheticFields,fieldEvidence:pncSyntheticRefs,idempotencyKey:randomUUID()};
 const posted=await resolveAndPostPncCandidate(runtime,resolved);expect(posted.status).toBe('posted');expect(await resolveAndPostPncCandidate(runtime,resolved)).toEqual(posted);
 const report=await discoverPnc(runtime,{...f.base,collection:'report',recordId:String(posted.matched_report_id)});expect(report).toMatchObject({machine_total:pncSyntheticFields.total});
 });
 it('leaves conflicts in Needs Attention and rolls back a losing replacement review',async()=>{
 const f=await pncFixture(runtime,inspector,database);
 const capture=async(replaces?:{id:string;version:number})=>{await capturePncOperation(runtime,{...f.base,evidenceId:await f.evidence(),evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic review',...(replaces?{replacesReportId:replaces.id,expectedReplacedVersion:replaces.version}:{}),idempotencyKey:randomUUID()});const p=await discoverPnc(runtime,{...f.base,collection:'candidates'});return(p as {items:PncCandidate[]}).items;};
 const [c]=await capture();if(!c)throw Error("Missing synthetic candidate");const input={...f.base,candidateId:c.id,expectedVersion:1,fields:{...pncSyntheticFields,machine_identifier:'CONTRADICTORY'},fieldEvidence:pncSyntheticRefs,idempotencyKey:randomUUID()};
 const invalid=await resolveAndPostPncCandidate(runtime,input);expect(invalid.status).toBe('needs_attention');expect(invalid.validation_reasons).toContain('source_conflict');
 const posted=await resolveAndPostPncCandidate(runtime,{...input,expectedVersion:invalid.version,fields:pncSyntheticFields,idempotencyKey:randomUUID()});
 const oldReport=String(posted.matched_report_id);const before=await capture({id:oldReport,version:1});const after=await capture({id:oldReport,version:1});const replacements=after.filter(x=>x.id!==c.id);expect(before.length).toBe(2);expect(replacements.length).toBe(2);
 const outcomes=await Promise.allSettled(replacements.map(x=>resolveAndPostPncCandidate(runtime,{...f.base,candidateId:x.id,expectedVersion:1,fields:pncSyntheticFields,fieldEvidence:pncSyntheticRefs,idempotencyKey:randomUUID()})));
 expect(outcomes.filter(x=>x.status==='fulfilled')).toHaveLength(1);expect(outcomes.filter(x=>x.status==='rejected')).toHaveLength(1);
 const loser=replacements[outcomes.findIndex(x=>x.status==='rejected')];if(!loser)throw Error('Missing losing candidate');expect(await discoverPnc(runtime,{...f.base,collection:'candidate',recordId:loser.id})).toMatchObject({version:1,status:'queued'});
 });
});
