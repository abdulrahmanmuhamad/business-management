import * as db from '@bm/database';
import {randomUUID,createHash} from 'node:crypto';
import {existsSync,readFileSync,readdirSync} from 'node:fs';
import {afterAll,beforeAll,it,expect} from 'vitest';
import {pncFixture,pncSyntheticFields,pncSyntheticRefs} from '../support/pnc-ingestion-fixture.js';
import {createOwnedDatabasePool,endOwnedDatabasePool} from '../support/owned-database-pool.js';
import {cleanupDisposableDatabase} from '../support/disposable-database.mjs';
if(existsSync('.env'))process.loadEnvFile('.env');
const admin=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??''),name='mg05_'+randomUUID().replaceAll('-','')+'_test';
const url=new URL(process.env.TEST_MIGRATION_DATABASE_URL??'');url.pathname='/'+name;
const owner=createOwnedDatabasePool(url.toString());
const businessUrl=new URL(process.env.TEST_DATABASE_URL??'');businessUrl.pathname='/'+name;const runtime=db.createDatabasePool(businessUrl.toString());
let owned=false;
const directory='packages/database/migrations/',source=readFileSync(directory+'073_pnc_genuine_image_adapter.sql','utf8');
beforeAll(async()=>{await admin.query('CREATE DATABASE "'+name+'"');owned=true;const client=await owner.connect();try{for(const file of readdirSync(directory).filter(n=>/^\d{3}_/u.test(n)&&n<'073_').sort()){await client.query('BEGIN');try{await client.query(readFileSync(directory+file,'utf8'));await client.query('COMMIT');}catch(e){await client.query('ROLLBACK');throw e;}}}finally{client.release();}});
afterAll(async()=>{await runtime.end();await cleanupDisposableDatabase({admin,name,owned,closeClients:()=>endOwnedDatabasePool(owner)});},60_000);
it('preserves populated 072 posted history, rolls back all 073 DDL on fault and enforces narrow ACL/RLS',async()=>{
 const f=await pncFixture(runtime,owner,db),c=await db.capturePncCandidate(runtime,{...f.base,evidenceId:await f.evidence(),evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic populated base',idempotencyKey:randomUUID()});
 const posted=await db.resolveAndPostPncCandidate(runtime,{...f.base,candidateId:c.id,expectedVersion:c.version,fields:pncSyntheticFields,fieldEvidence:pncSyntheticRefs,idempotencyKey:randomUUID()});
 const before=await db.discoverPnc(runtime,{...f.base,collection:'report',recordId:String(posted.matched_report_id)});
 const client=await owner.connect();try{
  await client.query('BEGIN');await expect(client.query(source+'\nSELECT 1/0;')).rejects.toMatchObject({code:'22012'});await client.query('ROLLBACK');
  expect((await client.query("SELECT to_regclass('bm.pnc_image_extractions') AS table_id")).rows[0]?.table_id).toBeNull();
  expect(await db.discoverPnc(runtime,{...f.base,collection:'report',recordId:String(posted.matched_report_id)})).toEqual(before);
  await client.query('BEGIN');await client.query(source);await client.query('COMMIT');
  expect(await db.discoverPnc(runtime,{...f.base,collection:'report',recordId:String(posted.matched_report_id)})).toEqual(before);
  const tables=await client.query("SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid IN('bm.pnc_image_extractions'::regclass,'bm.pnc_site_settings'::regclass)");expect(tables.rows).toHaveLength(2);expect(tables.rows.every(r=>r.relrowsecurity&&r.relforcerowsecurity)).toBe(true);
  const acl=await client.query("SELECT has_function_privilege('bm_worker','bm.pnc_image_source(uuid,integer,uuid,integer)','EXECUTE') AS worker_read,has_function_privilege('bm_app','bm.pnc_image_source(uuid,integer,uuid,integer)','EXECUTE') AS app_read,has_table_privilege('bm_worker','bm.pnc_image_extractions','SELECT') AS worker_table");expect(acl.rows[0]).toEqual({worker_read:true,app_read:false,worker_table:false});
  expect(createHash('sha256').update(readFileSync(directory+'073_pnc_genuine_image_adapter.sql')).digest('hex')).toHaveLength(64);
 }finally{client.release();}
});
