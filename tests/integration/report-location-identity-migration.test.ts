import {existsSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import * as db from '@bm/database';
import {migrationFixture} from '../support/settings-migration-fixture.js';
import {createPosMigrationTenant} from '../support/pos-migration-fixture.js';
if(existsSync('.env'))process.loadEnvFile('.env');
it('adds minimal report location identity with atomic rollback, byte-preserved facts and executor-only ownership',async()=>{
 const f=await migrationFixture('092_bm027_report_location_identity.sql');expect(f.run().status).toBe(0);
 const tenant=await createPosMigrationTenant(f.runtime,'Synthetic report location'),before=await f.fingerprint();
 f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);
 f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();for(const [table,rows]of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);
 expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
 expect(await db.getOperationalReportLocation(f.runtime,{sessionId:tenant.owner.sessionId,locationId:tenant.locations[0]})).toEqual({id:tenant.locations[0],name:'Synthetic report location location A',location_type:'gas_station'});
 await expect(db.getOperationalReportLocation(f.runtime,{sessionId:tenant.owner.sessionId,locationId:randomUUID()})).rejects.toMatchObject({code:'BM404'});
 const result=(await f.owner.query("SELECT p.prosecdef,p.proconfig,r.rolname,has_function_privilege('bm_app',p.oid,'execute') app,has_function_privilege('bm_worker',p.oid,'execute') worker,has_function_privilege('public',p.oid,'execute') public FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.oid='bm.reporting_location_identity(uuid,uuid,uuid)'::regprocedure")).rows[0];
 expect(result).toEqual({prosecdef:true,proconfig:['search_path=pg_catalog'],rolname:'bm_queue_executor',app:true,worker:false,public:false});
});
