// Isolated synthetic local review; no provider, genuine-source or rollout claim.
import { mkdir,writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import * as db from '../packages/database/dist/index.js';
import { pncFixture,pncSyntheticFields,pncSyntheticRefs } from '../tests/support/pnc-ingestion-fixture.ts';
import { loadEnvironment,requireLocalInfrastructure } from './environment.mjs';
loadEnvironment();requireLocalInfrastructure(process.env);
if(process.env.BM_ENV!=='development')throw Error('Synthetic review requires development.');
const runtime=db.createDatabasePool(process.env.DATABASE_URL??''),inspector=db.createDatabasePool(process.env.MIGRATION_DATABASE_URL??'');
try{
 const f=await pncFixture(runtime,inspector,db,{timezone:'America/New_York'});
 const candidate=await db.capturePncCandidate(runtime,{...f.base,evidenceId:await f.evidence(),evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic BM-019 review source; no extraction claim',idempotencyKey:randomUUID()});
 const fields={...pncSyntheticFields,starts_at:'2026-10-13T02:00:00Z',ends_at:'2026-10-14T02:00:00Z',total:{currency:'USD',minor_units:'260000'}};
 const reviewed=await db.resolvePncCandidate(runtime,{...f.base,candidateId:candidate.id,expectedVersion:candidate.version,fields,fieldEvidence:pncSyntheticRefs,idempotencyKey:randomUUID()});
 const report=await db.postPncReport(runtime,{...f.base,candidateId:candidate.id,expectedVersion:reviewed.version,idempotencyKey:randomUUID()});
 await db.createSafeDrop(runtime,{...f.base,occurredAt:fields.starts_at,category:'PNC Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'260000'},idempotencyKey:randomUUID()});
 const email=(await runtime.query('SELECT email FROM bm_auth.users WHERE id=$1',[f.actor])).rows[0].email;
 const review={synthetic:true,email,location_id:f.location,window_id:report.window_id,url:`http://localhost:${process.env.WEB_PORT??'3000'}/operations?location=${f.location}`,instructions:'Start dev, sign in with this synthetic email and the locally captured OTP, select this location, Browse PNC windows, open Oct 12–13, Run reconciliation, Check reconciliation processing. Expected recorded/report 260000 and difference 0. No real site mapping or image extraction acceptance.'};
 const directory=resolve('.local','bm019-review-'+randomUUID());await mkdir(directory,{recursive:true});await writeFile(resolve(directory,'review.json'),JSON.stringify(review,null,2)+'\n');
 console.log(JSON.stringify({...review,evidence_directory:directory},null,2));
}finally{await Promise.all([runtime.end(),inspector.end()]);}
