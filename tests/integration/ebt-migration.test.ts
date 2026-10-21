import { randomUUID,createHash } from "node:crypto";
import { seedEbtPos } from "../support/ebt-pos-fixture";
import { existsSync,readFileSync,readdirSync } from "node:fs";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { createOwnedDatabasePool,endOwnedDatabasePool } from "../support/owned-database-pool";
import { cleanupDisposableDatabase } from "../support/disposable-database.mjs";
import { submitPosReport, recordEvidencedSales, createDatabasePool,createTenantFoundation,provisionIdentity,provisionTenantPrimaryOwner,createSafeDrop,discoverFuel,mutateFuel } from "@bm/database";
if(existsSync(".env"))process.loadEnvFile(".env");
const url=process.env.TEST_MIGRATION_DATABASE_URL;if(!url)throw new Error("Test migration URL required");
const name=`bm021_${randomUUID().replaceAll("-","")}_test`,admin=createDatabasePool(url);
const target=new URL(url);target.pathname=`/${name}`;
if(!["127.0.0.1","localhost","[::1]"].includes(target.hostname)||!/^bm021_[a-f0-9]{32}_test$/u.test(name))throw new Error("Unsafe personal Fuel migration fixture target");
const pool=createOwnedDatabasePool(target.toString());
const directory="packages/database/migrations/",files=readdirSync(directory).filter(f=>/^0(?:[0-5][0-9]|6[0-6])_.*\.sql$/u.test(f)).sort();
const source=readFileSync(directory+"067_bm021_ebt_shift_contributions.sql","utf8");
let before:string,owned=false;
async function fingerprint(){
  const tables=await pool.query<{schema:string;name:string}>(`SELECT schemaname AS schema,tablename AS name FROM pg_tables
    WHERE schemaname IN('bm','bm_auth','bm_migrations') ORDER BY schemaname,tablename`);
  const data=[];
  for(const t of tables.rows){const rows=await pool.query(`SELECT COALESCE(jsonb_agg(row ORDER BY row::text),'[]'::jsonb) AS data FROM
    (SELECT to_jsonb(t) AS row FROM "${t.schema}"."${t.name}" t) rows`);data.push([t.schema,t.name,rows.rows[0]?.data]);}
  const acl=await pool.query(`SELECT n.nspname,c.relname,c.relacl,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('bm','bm_auth','bm_migrations') ORDER BY 1,2`);
  const functions=await pool.query(`SELECT p.proname,pg_get_function_identity_arguments(p.oid),p.proacl,p.proconfig,p.proowner::regrole::text FROM pg_proc p
    WHERE p.pronamespace='bm'::regnamespace ORDER BY 1,2`);
  return JSON.stringify({data,acl:acl.rows,functions:functions.rows});
}
describe("BM-021 exact populated 066 upgrade and fault rollback",()=>{
  beforeAll(async()=>{
    expect(files).toHaveLength(66);
    if((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1",[name])).rowCount!==0)throw new Error("Generated personal Fuel migration database already exists; refusing ownership");
    owned=true;await admin.query(`CREATE DATABASE "${name}"`);
    await pool.query("CREATE SCHEMA bm_migrations; CREATE TABLE bm_migrations.applied(name text PRIMARY KEY,checksum text NOT NULL)");
    for(const file of files){const text=readFileSync(directory+file,"utf8");await pool.query("BEGIN");
      try{await pool.query(text);await pool.query("INSERT INTO bm_migrations.applied VALUES($1,$2)",[file,createHash("sha256").update(text.replaceAll("\r\n","\n")).digest("hex")]);await pool.query("COMMIT");}
      catch(e){await pool.query("ROLLBACK");throw e;}}
    const tenant=randomUUID(),entity=randomUUID(),location=randomUUID();
    const runtimeUrl=new URL(process.env.TEST_DATABASE_URL??"");runtimeUrl.pathname=`/${name}`;
    const runtime=createOwnedDatabasePool(runtimeUrl.toString());
    try{
      await createTenantFoundation(runtime,{tenantId:tenant,legalEntityId:entity,locationId:location,tenantName:"Synthetic upgrade tenant",
        legalEntityName:"Synthetic upgrade entity",locationName:"Synthetic existing station",locationType:"gas_station",timezone:"UTC",currency:"USD",
        currencyPrecision:2,pncWindowCutoff:"22:00",businessDayCutoff:"00:00"});
      const actor=await provisionIdentity(runtime,{email:`fuel-upgrade-${randomUUID()}@example.test`,name:"Synthetic upgrade owner",emailVerified:true});
      await provisionTenantPrimaryOwner(runtime,tenant,actor);
      const session=randomUUID();await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
        VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,[session,actor,randomUUID(),tenant]);
      await createSafeDrop(runtime,{sessionId:session,locationId:location,occurredAt:"2026-10-12T12:00:00Z",category:"Reg Safe",amount:{currency:"USD",minorUnits:"12345"},
        pncMachineId:null,notes:"Synthetic pre-065 history",idempotencyKey:randomUUID()});
      const config=await discoverFuel(runtime,{sessionId:session,locationId:location,collection:"configuration"});
      const grade=String(config.items.find(i=>i.kind==="grade"&&i.label==="Regular")?.id);
      const tank=String(config.items.find(i=>i.kind==="tank"&&i.grade_id===grade)?.id);
      const contribution=await mutateFuel(runtime,{sessionId:session,locationId:location,action:"create",idempotencyKey:randomUUID(),payload:{business_date:"2026-10-12",
        grade_id:grade,tank_id:tank,shift_assignment_id:null,kind:"delivery",gallons:"10.000001",occurred_at:"2026-10-12T12:00:00Z",expected_worksheet_version:0}});
      await mutateFuel(runtime,{sessionId:session,locationId:location,action:"correct",recordId:String(contribution.id),idempotencyKey:randomUUID(),payload:{
        expected_version:1,gallons:"11",occurred_at:"2026-10-12T12:00:00Z",reason:"Synthetic populated 066 revision"}});
      await seedEbtPos({ submitPosReport, recordEvidencedSales }, runtime,pool,{tenant,location,ownerId:actor,sessionId:session,date:"2026-10-12"});
    }finally{await endOwnedDatabasePool(runtime);}
    before=await fingerprint();
  });
  afterAll(async()=>{
    await cleanupDisposableDatabase({admin,name,owned,closeClients:()=>endOwnedDatabasePool(pool)});
  },60_000);
  it("a fault after all 067 DDL rolls back data, ACLs, functions and ledger exactly to 066",async()=>{
    const client=await pool.connect();
    try{await client.query("BEGIN");await client.query(source);await client.query("INSERT INTO bm_migrations.applied VALUES('067_bm021_ebt_shift_contributions.sql','fault')");
      await expect(client.query("SELECT 1/0")).rejects.toMatchObject({code:"22012"});
    }finally{await client.query("ROLLBACK");client.release();}
    expect(await fingerprint()).toBe(before);
    expect((await pool.query("SELECT max(name) FROM bm_migrations.applied")).rows[0]?.max).toBe("066_bm020_employee_fuel_history.sql");
    expect((await pool.query("SELECT to_regprocedure('bm.ebt_read_day(uuid,uuid,uuid,date)') AS table")).rows[0]?.table).toBeNull();
  });
  it("preserves all populated 066 rows, forced RLS and narrow executor ACLs",async()=>{
    await pool.query("BEGIN");try{await pool.query(source);await pool.query("INSERT INTO bm_migrations.applied VALUES($1,$2)",
      ["067_bm021_ebt_shift_contributions.sql",createHash("sha256").update(source).digest("hex")]);await pool.query("COMMIT");}catch(e){await pool.query("ROLLBACK");throw e;}
    expect((await pool.query("SELECT default_kind FROM bm.fuel_grades ORDER BY default_kind")).rows).toEqual([{default_kind:"Premium"},{default_kind:"Regular"}]);
    const rows=await pool.query(`SELECT relname,relrowsecurity,relforcerowsecurity,has_table_privilege('bm_app',oid,'INSERT,UPDATE,DELETE') AS writes
      FROM pg_class WHERE relnamespace='bm'::regnamespace AND relname LIKE 'ebt_%' AND relkind='r'`);
    expect(rows.rows).toHaveLength(5);for(const row of rows.rows){expect(row.relrowsecurity).toBe(true);expect(row.relforcerowsecurity).toBe(true);expect(row.writes).toBe(false);}
    const functions=await pool.query(`SELECT proname,proowner::regrole::text AS owner,proconfig FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname LIKE 'ebt_%'`);
    for(const row of functions.rows){expect(row.owner).toBe("bm_queue_executor");expect(row.proconfig).toContain("search_path=pg_catalog");}
    const privileges=await pool.query(`SELECT proname,has_function_privilege('bm_app',oid,'EXECUTE') AS app,
      has_function_privilege('bm_worker',oid,'EXECUTE') AS worker,
      EXISTS(SELECT 1 FROM aclexplode(proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public
      FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname LIKE 'ebt_%'`);
    expect(privileges.rows).toHaveLength(10);for(const row of privileges.rows){expect(row.app).toBe(['ebt_configuration','ebt_mutate','ebt_read_day','ebt_discover'].includes(row.proname));expect(row.worker).toBe(false);expect(row.public).toBe(false);}
    const after=JSON.parse(await fingerprint()) as {data:unknown[][]};const old=JSON.parse(before) as {data:unknown[][]};
    expect(after.data.filter(r=>r[0]!=="bm_migrations" && !String(r[1]).startsWith("ebt_"))).toEqual(old.data.filter(r=>r[0]!=="bm_migrations"));
    expect((await pool.query("SELECT has_schema_privilege('bm_queue_executor','bm','CREATE') AS create,pg_has_role('bm_app','bm_queue_executor','MEMBER') AS assume")).rows[0]).toEqual({create:false,assume:false});
  });
});
