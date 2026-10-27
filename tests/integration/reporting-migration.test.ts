import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {expect,it} from 'vitest';
import {migrationFixture} from '../support/settings-migration-fixture.js';
import {createPosMigrationTenant} from '../support/pos-migration-fixture.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const head='085_bm027_operational_reporting.sql';
it('preserves all 84 protected migration bytes; populated upgrade, injected runner fault, clean apply and replay retain source history',async()=>{
 for(const name of readdirSync('packages/database/migrations').filter(n=>n<head)){
  const original=execFileSync('git',['show',`41ca8957731c8c424db39cdb85f256b15bc9dcd8:packages/database/migrations/${name}`]);
  expect(createHash('sha256').update(readFileSync(`packages/database/migrations/${name}`)).digest('hex')).toBe(createHash('sha256').update(original).digest('hex'));
 }
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);await createPosMigrationTenant(f.runtime,'Synthetic BM027 populated upgrade');const before=await f.fingerprint();
 f.add(true);const failed=f.run();expect(failed.status).not.toBe(0);expect(failed.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);
 f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();for(const [table,rows]of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);
 const security=(await f.owner.query(`SELECT relname,relrowsecurity,relforcerowsecurity,has_table_privilege('bm_app',c.oid,'SELECT') app_read,has_table_privilege('bm_worker',c.oid,'SELECT') worker_read FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='bm' AND relname LIKE 'reporting_%' AND relkind='r' ORDER BY relname`)).rows;
 expect(security).toHaveLength(6);for(const row of security)expect(row).toMatchObject({relrowsecurity:true,relforcerowsecurity:true,app_read:false,worker_read:false});
 const functions=(await f.owner.query(`SELECT p.proname,pg_get_userbyid(p.proowner) owner,p.proconfig,has_function_privilege('public',p.oid,'EXECUTE') public_execute FROM pg_proc p WHERE p.pronamespace='bm'::regnamespace AND p.proname LIKE 'reporting_%'`)).rows;
 for(const row of functions){expect(row.owner).toBe('bm_queue_executor');expect(row.public_execute).toBe(false);expect(row.proconfig).toContain('search_path=pg_catalog');}
 expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
 const clean=await migrationFixture(head);clean.add();expect(clean.run().status).toBe(0);const cleanRows=await clean.fingerprint();expect(clean.run().status).toBe(0);expect(await clean.fingerprint()).toEqual(cleanRows);
});
