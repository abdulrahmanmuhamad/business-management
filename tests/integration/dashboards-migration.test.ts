import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, it, onTestFinished } from "vitest";
import { createDatabasePool, getLocationSettings, getLocationDashboard, updateLocationSettings, createSafeDrop, submitPosReport } from "@bm/database";
import { createPosMigrationTenant, createPosMigrationEvidence } from "../support/pos-migration-fixture.js";
import { createOwnedDatabasePool, endOwnedDatabasePool } from "../support/owned-database-pool.js";
import { cleanupDisposableDatabase } from "../support/disposable-database.mjs";

if (existsSync(".env")) process.loadEnvFile(".env");
const migrations = "packages/database/migrations";

async function fixture(head = "077_bm025_dashboard_settings.sql") {
  const admin = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
  const name = `mg05_${randomUUID().replaceAll("-", "")}_test`;
  const url = new URL(process.env.TEST_MIGRATION_DATABASE_URL ?? ""); url.pathname = `/${name}`;
  const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? ""); runtimeUrl.pathname = `/${name}`;
  const owner = createOwnedDatabasePool(url.toString()), runtime = createOwnedDatabasePool(runtimeUrl.toString());
  mkdirSync(".local", { recursive: true });
  const directory = mkdtempSync(resolve(".local/bm025-migration-"));
  const scripts = resolve(directory, "packages/database/scripts"), copied = resolve(directory, migrations);
  mkdirSync(scripts, { recursive: true }); mkdirSync(copied, { recursive: true });
  symlinkSync(resolve("packages/database/node_modules"), resolve(directory, "packages/database/node_modules"), "junction");
  for (const file of ["migrate.mjs", "migration-checksum.mjs"]) copyFileSync(resolve("packages/database/scripts", file), resolve(scripts, file));
  for (const file of readdirSync(migrations).filter(n => /^\d{3}_.*\.sql$/u.test(n) && n < head).sort()) copyFileSync(resolve(migrations, file), resolve(copied, file));
  await admin.query(`CREATE DATABASE "${name}"`);
  onTestFinished(async () => {
    try { await cleanupDisposableDatabase({ admin, name, owned: true, closeClients: async () => {
      const closed = await Promise.allSettled([endOwnedDatabasePool(runtime), endOwnedDatabasePool(owner)]);
      const errors = closed.filter(result => result.status === "rejected").map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, "POS migration fixture close failed.");
    } }); } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 60_000);
  const run = () => {
    const result = spawnSync(process.execPath, [resolve(scripts, "migrate.mjs")], { encoding: "utf8", env: { ...process.env, MIGRATION_DATABASE_URL: url.toString() } });
    if (result.error) throw result.error;
    return result;
  };
  const add = (fault = false) => writeFileSync(resolve(copied, head), Buffer.concat([readFileSync(resolve(migrations, head)), Buffer.from(fault ? "\nSELECT 1/0;\n" : "")]));
  const fingerprint = async () => {
    const tables = await owner.query("SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('bm','bm_auth','bm_migrations') ORDER BY 1,2");
    const rows: Record<string, unknown> = {};
    for (const table of tables.rows) {
      const relation = `"${String(table.schemaname)}"."${String(table.tablename)}"`;
      rows[relation] = (await owner.query(`SELECT to_jsonb(t) row FROM ${relation} t ORDER BY to_jsonb(t)::text`)).rows;
    }
    return rows;
  };
  return { owner, runtime, run, add, fingerprint };
}

it('BM-025A clean 077 application/replay and protected migrations remain unchanged',async()=>{
 const f=await fixture();f.add();expect(f.run().status).toBe(0);
 const before=await f.fingerprint();expect(before['"bm_migrations"."applied"']).toHaveLength(77);
 expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(before);
 const {createHash}=await import('node:crypto');
 for(const file of readdirSync(migrations).filter(n=>/^\d{3}_/u.test(n)&&n<'077_')){
  const original=spawnSync('git',['show',`c961cd2441f3dd7966911ff70683917b616020b8:${migrations}/${file}`]);expect(original.status).toBe(0);
  const hash=(bytes:Buffer)=>createHash('sha256').update(bytes.toString('utf8').replaceAll('\r\n','\n')).digest('hex');
  expect(hash(readFileSync(resolve(migrations,file)))).toBe(hash(original.stdout));
 }
});

it('R1 clean 001–078 application and unchanged replay preserve all rows',async()=>{
 const f=await fixture('078_bm025_safe_settings_transitions.sql');f.add();expect(f.run().status).toBe(0);
 const before=await f.fingerprint();expect(before['"bm_migrations"."applied"']).toHaveLength(78);
 expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(before);
});

it('R1 executable 077 empty-location failure, populated upgrade, transactional fault, replay and history ACL proof',async()=>{
 const f=await fixture('078_bm025_safe_settings_transitions.sql');expect(f.run().status).toBe(0);
 const target=await createPosMigrationTenant(f.runtime,'Synthetic R1 parent reproduction');
 const scope={sessionId:target.owner.sessionId,locationId:target.locations[0]},initial=await getLocationSettings(f.runtime,scope);
 for(const patch of [{business_day_cutoff:'01:00'},{currency:'EUR'},{timezone:'America/New_York'},{pnc_cutoff:'21:30'}]){
  await expect(updateLocationSettings(f.runtime,{...scope,command:{expected_version:initial.version,...patch},idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM409'});
 }
 await createSafeDrop(f.runtime,{...scope,occurredAt:'2026-01-10T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'9007199254740993'},idempotencyKey:randomUUID()});
 await submitPosReport(f.runtime,{...scope,business_date:'2026-01-10',shift_assignment_id:null,evidence_id:await createPosMigrationEvidence(f.owner,target,scope.locationId),evidence_version:1,override_note:'Synthetic populated 077 source',idempotencyKey:randomUUID()});
 const before=await f.fingerprint();
 const catalog=async()=> (await f.owner.query(`SELECT
  (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.oid) FROM pg_proc p WHERE pronamespace='bm'::regnamespace) functions,
  (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.oid) FROM pg_class c WHERE relnamespace='bm'::regnamespace) relations,
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='bm'::regnamespace) triggers`)).rows;
 const beforeCatalog=await catalog();
 const definition=async()=>(await f.owner.query("SELECT pg_get_functiondef('bm.location_settings_update(uuid,uuid,uuid,jsonb,text)'::regprocedure) definition")).rows[0]?.definition;
 const old=await definition();f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');
 expect(await f.fingerprint()).toEqual(before);expect(await definition()).toBe(old);
 expect(await catalog()).toEqual(beforeCatalog);
 expect((await f.owner.query("SELECT to_regprocedure('bm.location_settings_restrictions(uuid,uuid)') p")).rows[0]?.p).toBeNull();
 f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();
 expect(after['"bm_migrations"."applied"']).toHaveLength(78);
 for(const [table,rows] of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);
 expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
 const key=randomUUID(),command={expected_version:initial.version,currency:'EUR',business_day_cutoff:'01:00'};
 const changed=await updateLocationSettings(f.runtime,{...scope,command,idempotencyKey:key});expect(changed).toMatchObject({currency:'EUR',business_day_cutoff:'01:00'});
 const committed=await f.fingerprint();expect(await updateLocationSettings(f.runtime,{...scope,command,idempotencyKey:key})).toEqual(changed);expect(await f.fingerprint()).toEqual(committed);
 expect(committed['"bm"."business_days"']).toEqual(before['"bm"."business_days"']);
 const acl=await f.owner.query(`SELECT p.proname,pg_get_userbyid(p.proowner) owner,p.prosecdef,p.proconfig,
 has_function_privilege('bm_app',p.oid,'EXECUTE') app,has_function_privilege('bm_worker',p.oid,'EXECUTE') worker,
 NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') public_denied
 FROM pg_proc p WHERE p.pronamespace='bm'::regnamespace AND p.proname IN('location_settings_restrictions','lock_settings_dependency')`);
 expect(acl.rows).toHaveLength(2);for(const row of acl.rows)expect(row).toMatchObject({owner:'bm_queue_executor',prosecdef:true,proconfig:['search_path=pg_catalog'],app:false,worker:false,public_denied:true});
 for(const role of ['bm_app']){
  const c=await f.runtime.connect();try{await c.query('BEGIN');await c.query(`SET LOCAL ROLE ${role}`);
   await expect(c.query('UPDATE bm.location_settings_revisions SET snapshot=\'{}\'')).rejects.toMatchObject({code:'42501'});
  }finally{await c.query('ROLLBACK');c.release();}
 }
 expect((await f.owner.query("SELECT has_table_privilege('bm_worker','bm.location_settings_revisions','UPDATE') allowed")).rows[0]?.allowed).toBe(false);
 const {createHash}=await import('node:crypto');
 for(const file of readdirSync(migrations).filter(n=>/^\d{3}_/u.test(n)&&n<'078_')){
  const original=spawnSync('git',['show',`58722752c3a1dc056d283522a40a81575a1d5cb0:${migrations}/${file}`]);expect(original.status).toBe(0);
  const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');expect(hash(readFileSync(resolve(migrations,file)))).toBe(hash(original.stdout));
 }
});

it('BM-025A populated upgrade preserves every old row; injected transaction failure rolls back DDL/data/ACLs',async()=>{
 const f=await fixture();expect(f.run().status).toBe(0);
 const target=await createPosMigrationTenant(f.runtime,'Synthetic BM025 populated 076');
 const before=await f.fingerprint();
 const definition=async()=>(await f.owner.query("SELECT pg_get_functiondef('bm.fuel_context(uuid,uuid,uuid,text,boolean,date,boolean)'::regprocedure) definition")).rows[0]?.definition;
 const old=await definition();f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');
 expect(await f.fingerprint()).toEqual(before);expect(await definition()).toBe(old);
 expect((await f.owner.query("SELECT to_regclass('bm.location_settings_revisions') revision")).rows[0]?.revision).toBeNull();
 f.add();expect(f.run().status).toBe(0);
 const after=await f.fingerprint();expect(after['"bm_migrations"."applied"']).toHaveLength(77);
 for(const [table,rows] of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);
 expect(after['"bm"."location_settings_revisions"']).toEqual([]);
 const base={sessionId:target.owner.sessionId,locationId:target.locations[0]};
 expect((await getLocationSettings(f.runtime,base)).name).toContain('Synthetic BM025');
 await getLocationDashboard(f.runtime,{...base,businessDate:'2026-10-21'});
 expect(await f.fingerprint()).toEqual(after);
 const acl=await f.owner.query(`SELECT p.proname,pg_get_userbyid(p.proowner) owner,p.prosecdef,p.proconfig,
 has_function_privilege('bm_app',p.oid,'EXECUTE') app,has_function_privilege('bm_worker',p.oid,'EXECUTE') worker,
 NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') public_denied
 FROM pg_proc p WHERE p.pronamespace='bm'::regnamespace AND p.proname IN('location_settings_context','location_settings_read','location_settings_update','dashboard_location','dashboard_managed','dashboard_technical') ORDER BY p.proname`);
 expect(acl.rows).toHaveLength(6);
 for(const row of acl.rows)expect(row).toMatchObject({owner:'bm_queue_executor',prosecdef:true,proconfig:['search_path=pg_catalog'],app:row.proname!=='location_settings_context',worker:false,public_denied:true});
 expect((await f.owner.query(`SELECT relrowsecurity,relforcerowsecurity,has_table_privilege('bm_app',oid,'SELECT') app,
 has_table_privilege('bm_worker',oid,'SELECT') worker FROM pg_class WHERE oid='bm.location_settings_revisions'::regclass`)).rows[0])
 .toEqual({relrowsecurity:true,relforcerowsecurity:true,app:false,worker:false});
 expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
});
