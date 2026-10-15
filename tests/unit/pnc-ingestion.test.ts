import{describe,it,expect}from'vitest';
import{parsePncSubmission,parsePncResolution}from'../../apps/web/lib/pnc-api.js';
import{pncSyntheticFields,pncSyntheticRefs}from'../support/pnc-ingestion-fixture.js';
import{parseWorkerConfig}from'../../apps/worker/src/config.js';
import{resolve}from'node:path';
const id='10000000-0000-4000-8000-000000000001';
describe('BM-018 untrusted HTTP input',()=>{
 it('requires source evidence and strict command shape',()=>{
 const body={evidence_id:id,evidence_version:1,shift_assignment_id:null,override_note:'Authorized review'};expect(parsePncSubmission(body)).not.toBeNull();
 for(const extra of [{tenant_id:id},{processor_id:id},{total:'123'},{status:'validated'},{expected_replaced_version:1}])expect(parsePncSubmission({...body,...extra})).toBeNull();
 expect(parsePncSubmission({...body,override_note:''})).toBeNull();
 });
 it('bounds evidence references and rejects source authority selectors',()=>{
 const body={expected_version:1,fields:pncSyntheticFields,field_evidence:pncSyntheticRefs};expect(parsePncResolution(body)).not.toBeNull();
 for(const extra of [{notes:'Do not silently discard this review annotation'},{force:true},{tenant_id:id},{field_evidence:[{field:'total',page:0}]},{fields:{...pncSyntheticFields,command:'execute'}},{field_evidence:[{field:'total',page:1,bounding_box:[0,0,2,1]}]}])expect(parsePncResolution({...body,...extra})).toBeNull();
 });
 it('refuses synthetic mode outside explicitly local environments',()=>{
 const env={WORKER_ENABLED:'true',WORKER_DATABASE_URL:'postgresql://synthetic:synthetic@127.0.0.1/bm_test',PRIVATE_OBJECT_STORAGE_ROOT:resolve('.local/synthetic'),PNC_SYNTHETIC:'true'};
 expect(()=>parseWorkerConfig(env)).toThrow('PNC_SYNTHETIC');expect(()=>parseWorkerConfig({...env,BM_ENV:'production'})).toThrow();expect(parseWorkerConfig({...env,BM_ENV:'test'})).toMatchObject({pncSynthetic:true});
 });
});
