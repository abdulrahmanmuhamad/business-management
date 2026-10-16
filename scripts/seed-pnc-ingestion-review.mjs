// Local synthetic review only. Never connects to a customer or provider.
import {mkdir,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import * as database from '../packages/database/dist/index.js';
import {pncFixture} from '../tests/support/pnc-ingestion-fixture.ts';
import {loadEnvironment,requireLocalInfrastructure} from './environment.mjs';
loadEnvironment();requireLocalInfrastructure(process.env);
if(process.env.BM_ENV!=='development')throw new Error('Synthetic review setup requires development.');
const runtime=database.createDatabasePool(process.env.DATABASE_URL??'');
const inspector=database.createDatabasePool(process.env.MIGRATION_DATABASE_URL??'');
try{
 const f=await pncFixture(runtime,inspector,database,{timezone:'America/New_York'});
 const result=await runtime.query('SELECT email FROM bm_auth.users WHERE id=$1',[f.actor]);
 const review={synthetic:true,email:result.rows[0].email,location_id:f.location,machine_id:f.machine,url:'http://localhost:'+(process.env.WEB_PORT??'3000')+'/operations?location='+f.location,warning:'Synthetic mapping metadata only; no genuine source extraction acceptance. Upload an authorized original or synthetic intake fixture to observe processing.'};
 const dir=resolve('.local','bm018-review-'+randomUUID());await mkdir(dir,{recursive:true});await writeFile(resolve(dir,'review.json'),JSON.stringify(review,null,2)+'\n');
 console.log(JSON.stringify({...review,evidence_directory:dir},null,2));
}finally{await Promise.all([runtime.end(),inspector.end()]);}
