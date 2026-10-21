import { randomUUID,createHash } from "node:crypto";
import { seedEbtPos } from "../support/ebt-pos-fixture";
import { existsSync,readFileSync,readdirSync } from "node:fs";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { createOwnedDatabasePool,endOwnedDatabasePool } from "../support/owned-database-pool";
import { cleanupDisposableDatabase } from "../support/disposable-database.mjs";
import { submitPosReport, recordEvidencedSales, createDatabasePool,createTenantFoundation,provisionIdentity,provisionTenantPrimaryOwner,createSafeDrop,discoverFuel,mutateFuel,addTenantMembership,assignLocation,createScheduleVersion,publishScheduleVersion,configureEbt,mutateEbt,getEbtDay, configurePncSource, capturePncCandidate, claimPncFoundationJob, settlePncFoundationJob, revokeSession, type PncJobClaim } from "@bm/database";
if(existsSync(".env"))process.loadEnvFile(".env");
const url=process.env.TEST_MIGRATION_DATABASE_URL;if(!url)throw new Error("Test migration URL required");
const name=`mg05_${randomUUID().replaceAll("-","")}_test`,admin=createDatabasePool(url);
const target=new URL(url);target.pathname=`/${name}`;
if(!["127.0.0.1","localhost","[::1]"].includes(target.hostname)||!/^mg05_[a-f0-9]{32}_test$/u.test(name))throw new Error("Unsafe personal Fuel migration fixture target");
const pool=createOwnedDatabasePool(target.toString());
const directory="packages/database/migrations/",files=readdirSync(directory).filter(f=>/^0(?:[0-5][0-9]|6[0-9])_.*\.sql$/u.test(f)).sort();
const source=readFileSync(directory+"070_mg05_pnc_foundation.sql","utf8");
let before:string,owned=false;
let readerSession:string,readerLocation:string,readerDate:string;
let fixtureTenant:string;
let fixtureLocation:string,fixtureActor:string,fixtureSession:string;
let committedClaim:PncJobClaim;
async function fingerprint(){
  const tables=await pool.query<{schema:string;name:string}>(`SELECT schemaname AS schema,tablename AS name FROM pg_tables
    WHERE schemaname IN('bm','bm_auth','bm_migrations') ORDER BY schemaname,tablename`);
  const data=[];
  const client=await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)",[fixtureTenant]);
    for(const t of tables.rows){
      const canRead=(await client.query("SELECT has_table_privilege('bm_queue_executor',$1,'SELECT') AS allowed",[`${t.schema}.${t.name}`])).rows[0]?.allowed===true;
      if(canRead)await client.query("SET LOCAL ROLE bm_queue_executor");
      const rows=await client.query(`SELECT COALESCE(jsonb_agg(row ORDER BY row::text),'[]'::jsonb) AS data FROM
        (SELECT to_jsonb(t) AS row FROM "${t.schema}"."${t.name}" t) rows`);
      data.push([t.schema,t.name,rows.rows[0]?.data]);
      if(canRead)await client.query("RESET ROLE");
    }
  } finally {await client.query("ROLLBACK");client.release();}
  const acl=await pool.query(`SELECT n.nspname,c.relname,c.relacl,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('bm','bm_auth','bm_migrations') ORDER BY 1,2`);
  const functions=await pool.query(`SELECT p.proname,pg_get_function_identity_arguments(p.oid),pg_get_functiondef(p.oid) AS definition,p.proacl,p.proconfig,p.proowner::regrole::text FROM pg_proc p
    WHERE p.pronamespace='bm'::regnamespace ORDER BY 1,2`);
  const schemas=await pool.query("SELECT nspname,nspacl,nspowner::regrole::text FROM pg_namespace WHERE nspname IN('bm','bm_auth','bm_migrations') ORDER BY nspname");
  return JSON.stringify({data,acl:acl.rows,functions:functions.rows,schemas:schemas.rows});
}
describe("MG-05 exact populated 069 upgrade and fault rollback",()=>{
  beforeAll(async()=>{
    expect(files).toHaveLength(69);
    if((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1",[name])).rowCount!==0)throw new Error("Generated personal Fuel migration database already exists; refusing ownership");
    owned=true;await admin.query(`CREATE DATABASE "${name}"`);
    await pool.query("CREATE SCHEMA bm_migrations; CREATE TABLE bm_migrations.applied(name text PRIMARY KEY,checksum text NOT NULL)");
    for(const file of files){const text=readFileSync(directory+file,"utf8");await pool.query("BEGIN");
      try{await pool.query(text);await pool.query("INSERT INTO bm_migrations.applied VALUES($1,$2)",[file,createHash("sha256").update(text.replaceAll("\r\n","\n")).digest("hex")]);await pool.query("COMMIT");}
      catch(e){await pool.query("ROLLBACK");throw e;}}
    const tenant=randomUUID(),entity=randomUUID(),location=randomUUID();
    fixtureTenant=tenant;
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
      fixtureLocation=location;fixtureActor=actor;fixtureSession=session;
      await createSafeDrop(runtime,{sessionId:session,locationId:location,occurredAt:"2026-10-12T12:00:00Z",category:"Reg Safe",amount:{currency:"USD",minorUnits:"12345"},
        pncMachineId:null,notes:"Synthetic pre-065 history",idempotencyKey:randomUUID()});
      const config=await discoverFuel(runtime,{sessionId:session,locationId:location,collection:"configuration"});
      const grade=String(config.items.find(i=>i.kind==="grade"&&i.label==="Regular")?.id);
      const tank=String(config.items.find(i=>i.kind==="tank"&&i.grade_id===grade)?.id);
      const contribution=await mutateFuel(runtime,{sessionId:session,locationId:location,action:"create",idempotencyKey:randomUUID(),payload:{business_date:"2026-10-12",
        grade_id:grade,tank_id:tank,shift_assignment_id:null,kind:"delivery",gallons:"10.000001",occurred_at:"2026-10-12T12:00:00Z",expected_worksheet_version:0}});
      await mutateFuel(runtime,{sessionId:session,locationId:location,action:"correct",recordId:String(contribution.id),idempotencyKey:randomUUID(),payload:{
        expected_version:1,gallons:"11",occurred_at:"2026-10-12T12:00:00Z",reason:"Synthetic populated 066 revision"}});
      const employee=await provisionIdentity(runtime,{email:`ebt-upgrade-${randomUUID()}@example.test`,name:"Synthetic EBT employee",emailVerified:true});
      const membership=await addTenantMembership(runtime,{tenantId:tenant,actorUserId:actor,subjectUserId:employee,role:"employee",idempotencyKey:randomUUID()});
      const relation=await assignLocation(runtime,{tenantId:tenant,actorUserId:actor,membershipId:membership,locationId:location,role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
      const now=Math.floor(Date.now()/1000)*1000,start=new Date(Math.max(now-3600000,Date.parse(new Date(now).toISOString().slice(0,10)+"T00:00:00Z"))),end=new Date(now+3600000),date=new Date(now).toISOString().slice(0,10);
      const draft=await createScheduleVersion(runtime,{sessionId:session,locationId:location,label:"Populated 067",idempotencyKey:randomUUID()});
      const schedule=await publishScheduleVersion(runtime,{sessionId:session,scheduleVersionId:draft.scheduleVersionId,expectedScheduleVersion:draft.version,assignments:[{employeeLocationId:relation,localDate:start.toISOString().slice(0,10),localStartAt:start.toISOString().slice(0,19),localEndAt:end.toISOString().slice(0,19),resolvedStartAt:start.toISOString(),resolvedEndAt:end.toISOString(),startUtcOffsetSeconds:0,endUtcOffsetSeconds:0,responsibilities:["operations"],overlapApproved:false}],idempotencyKey:randomUUID()});
      await configureEbt(runtime,{sessionId:session,locationId:location,enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
      const ebt=await mutateEbt(runtime,{sessionId:session,locationId:location,action:"create",idempotencyKey:randomUUID(),payload:{business_date:date,shift_assignment_id:schedule.assignmentIds[0],amount:{currency:"USD",minor_units:"0"}}});
      await mutateEbt(runtime,{sessionId:session,locationId:location,action:"correct",recordId:String(ebt.id),idempotencyKey:randomUUID(),payload:{expected_version:1,amount:{currency:"USD",minor_units:"10000"},reason:"Populated 067 EBT revision"}});
      await mutateEbt(runtime,{sessionId:session,locationId:location,action:"cancel",recordId:String(ebt.id),idempotencyKey:randomUUID(),payload:{expected_version:2,reason:"Populated 067 retained cancellation"}});
      await mutateEbt(runtime,{sessionId:session,locationId:location,action:"create",idempotencyKey:randomUUID(),payload:{business_date:date,shift_assignment_id:schedule.assignmentIds[0],amount:{currency:"USD",minor_units:"10000"}}});
      const reader=await provisionIdentity(runtime,{email:`ebt-067-reader-${randomUUID()}@example.test`,name:"Synthetic assignment-only",emailVerified:true});
      const readerMember=await addTenantMembership(runtime,{tenantId:tenant,actorUserId:actor,subjectUserId:reader,role:"employee",idempotencyKey:randomUUID()});
      await assignLocation(runtime,{tenantId:tenant,actorUserId:actor,membershipId:readerMember,locationId:location,role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
      readerSession=randomUUID();readerLocation=location;readerDate=date;
      await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,[readerSession,reader,randomUUID(),tenant]);
      expect((await pool.query("SELECT bm.resolve_operations_authority($1,$2,$3,'employee',NULL,$4,'view',ARRAY['operations.*'],false,clock_timestamp())->>'allowed' AS allowed",[tenant,reader,readerMember,location])).rows[0]?.allowed).toBe("true");
      expect((await configureEbt(runtime,{sessionId:readerSession,locationId:location})).enabled).toBe(true);
      expect((await getEbtDay(runtime,{sessionId:readerSession,locationId:location,businessDate:date})).subtotal.minor_units).toBe("10000");
      await seedEbtPos({ submitPosReport, recordEvidencedSales }, runtime,pool,{tenant,location,ownerId:actor,sessionId:session,date:"2026-10-12"});
    }finally{await endOwnedDatabasePool(runtime);}
    before=await fingerprint();
  });
  afterAll(async()=>{
    await cleanupDisposableDatabase({admin,name,owned,closeClients:()=>endOwnedDatabasePool(pool)});
  },60_000);
  it("a fault after all 070 DDL rolls back data, ACLs, functions and ledger exactly to 069",async()=>{
    const client=await pool.connect();
    try{await client.query("BEGIN");await client.query(source);await client.query("INSERT INTO bm_migrations.applied VALUES('070_mg05_pnc_foundation.sql','fault')");
      await expect(client.query("SELECT 1/0")).rejects.toMatchObject({code:"22012"});
    }finally{await client.query("ROLLBACK");client.release();}
    expect(await fingerprint()).toBe(before);
    expect((await pool.query("SELECT max(name) FROM bm_migrations.applied")).rows[0]?.max).toBe("069_bm022_lottery_cells.sql");
    expect((await pool.query("SELECT to_regprocedure('bm.ebt_read_day(uuid,uuid,uuid,date)') AS function")).rows[0]?.function).not.toBeNull();
  });
  it("preserves all populated 069 rows, forced RLS and narrow executor ACLs",async()=>{
    await pool.query("BEGIN");try{await pool.query(source);await pool.query("INSERT INTO bm_migrations.applied VALUES($1,$2)",
      ["070_mg05_pnc_foundation.sql",createHash("sha256").update(source).digest("hex")]);await pool.query("COMMIT");}catch(e){await pool.query("ROLLBACK");throw e;}
    expect((await pool.query("SELECT default_kind FROM bm.fuel_grades ORDER BY default_kind")).rows).toEqual([{default_kind:"Premium"},{default_kind:"Regular"}]);
    const rows=await pool.query(`SELECT relname,relrowsecurity,relforcerowsecurity,has_table_privilege('bm_app',oid,'INSERT,UPDATE,DELETE') AS writes
      FROM pg_class WHERE relnamespace='bm'::regnamespace AND relname LIKE 'pnc_%' AND relname<>'pnc_machines' AND relkind='r'`);
    expect(rows.rows).toHaveLength(6);for(const row of rows.rows){expect(row.relrowsecurity).toBe(true);expect(row.relforcerowsecurity).toBe(true);expect(row.writes).toBe(false);}
    const functions=await pool.query(`SELECT proname,proowner::regrole::text AS owner,proconfig FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname LIKE 'pnc_%'`);
    for(const row of functions.rows){expect(row.owner).toBe("bm_queue_executor");expect(row.proconfig).toContain("search_path=pg_catalog");}
    const privileges=await pool.query(`SELECT proname,has_function_privilege('bm_app',oid,'EXECUTE') AS app,
      has_function_privilege('bm_worker',oid,'EXECUTE') AS worker,
      EXISTS(SELECT 1 FROM aclexplode(proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public
      FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname LIKE 'pnc_%'`);
    expect(privileges.rows).toHaveLength(16);for(const row of privileges.rows){expect(row.app).toBe(['pnc_configure','pnc_capture','pnc_resolve_candidate','pnc_post_report','pnc_discover','pnc_operation_status','pnc_candidate_operation'].includes(row.proname));expect(row.worker).toBe(["pnc_claim_next_job","pnc_settle_job"].includes(row.proname));expect(row.public).toBe(false);}
    const after=JSON.parse(await fingerprint()) as {data:unknown[][]};const old=JSON.parse(before) as {data:unknown[][]};
    expect(after.data.filter(r=>r[0]!=="bm_migrations" && old.data.some(o=>o[0]===r[0] && o[1]===r[1]))).toEqual(old.data.filter(r=>r[0]!=="bm_migrations"));
    const runtimeUrl=new URL(process.env.TEST_DATABASE_URL??"");runtimeUrl.pathname=`/${name}`;
    const runtime=createOwnedDatabasePool(runtimeUrl.toString());
    try {
      expect((await configureEbt(runtime,{sessionId:readerSession,locationId:readerLocation})).enabled).toBe(true);
      expect((await getEbtDay(runtime,{sessionId:readerSession,locationId:readerLocation,businessDate:readerDate})).subtotal.minor_units).toBe("10000");
      await expect(runtime.query("SELECT bm.ebt_context($1,NULL,$2,'view',false)",[readerSession,readerLocation])).rejects.toMatchObject({code:"42501"});
    } finally { await endOwnedDatabasePool(runtime); }
    expect((await pool.query("SELECT has_schema_privilege('bm_queue_executor','bm','CREATE') AS create,pg_has_role('bm_app','bm_queue_executor','MEMBER') AS assume")).rows[0]).toEqual({create:false,assume:false});
  });
  it("R1 upgrades an already accepted expired-session 070 job; full 071 fault rollback preserves all data and ACLs",async()=>{
    const runtimeUrl=new URL(process.env.TEST_DATABASE_URL??"");runtimeUrl.pathname=`/${name}`;
    const workerUrl=new URL(process.env.TEST_WORKER_DATABASE_URL??"");workerUrl.pathname=`/${name}`;
    const runtime=createOwnedDatabasePool(runtimeUrl.toString()),worker=createOwnedDatabasePool(workerUrl.toString());
    const machine=randomUUID(),evidence=randomUUID();
    try {
      const client=await pool.connect();
      try {await client.query("BEGIN");await client.query("SELECT set_config('app.tenant_id',$1,true)",[fixtureTenant]);
        await client.query("INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,external_reference,active_from) VALUES($1,$2,$3,'Synthetic R1 upgrade','SYNTHETIC','2020-01-01')",[fixtureTenant,machine,fixtureLocation]);
        await client.query("INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id) VALUES($1,$2,$3,'pnc_report','manual_upload','operational','clean',1,$4)",[fixtureTenant,evidence,fixtureLocation,fixtureActor]);
        await client.query("INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id) VALUES($1,$2,1,'synthetic.pdf','application/pdf',8,$3,'local-test',$4,$5)",[fixtureTenant,evidence,"a".repeat(64),`tenants/${fixtureTenant}/evidence/${evidence}/versions/1/original`,fixtureActor]);
        await client.query("COMMIT");
      } finally {await client.query("ROLLBACK");client.release();}
      await configurePncSource(runtime,{sessionId:fixtureSession,locationId:fixtureLocation,expectedVersion:0,machineId:machine,printedIdentifier:"SYNTHETIC",allowMissingIdentifier:true,mappingEvidenceId:evidence,mappingEvidenceVersion:1,approvalNote:"Synthetic R1 upgrade",idempotencyKey:randomUUID()});
      const candidate=await capturePncCandidate(runtime,{sessionId:fixtureSession,locationId:fixtureLocation,evidenceId:evidence,evidenceVersion:1,shiftAssignmentId:null,overrideNote:"Synthetic R1 upgrade",idempotencyKey:randomUUID()});
      await pool.query("UPDATE bm_auth.sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[fixtureSession]);
      const starting=await fingerprint(),r1=readFileSync(directory+"071_mg05_durable_capture_authority.sql","utf8");
      const upgrade=await pool.connect();
      try {await upgrade.query("BEGIN");await upgrade.query(r1);await expect(upgrade.query("SELECT 1/0")).rejects.toMatchObject({code:"22012"});}
      finally {await upgrade.query("ROLLBACK");upgrade.release();}
      expect(await fingerprint()).toBe(starting);
      await pool.query("BEGIN");try {await pool.query(r1);await pool.query("INSERT INTO bm_migrations.applied VALUES($1,$2)",["071_mg05_durable_capture_authority.sql",createHash("sha256").update(r1.replaceAll("\r\n","\n")).digest("hex")]);await pool.query("COMMIT");}catch(e){await pool.query("ROLLBACK");throw e;}
      const beforeRows=JSON.parse(starting) as {data:unknown[][]},afterRows=JSON.parse(await fingerprint()) as {data:unknown[][]};
      expect(afterRows.data.filter(row=>row[0]!=="bm_migrations"&&beforeRows.data.some(old=>old[0]===row[0]&&old[1]===row[1]))).toEqual(beforeRows.data.filter(row=>row[0]!=="bm_migrations"));
      const acl=await pool.query("SELECT has_table_privilege('bm_app','bm.pnc_capture_authorities','SELECT,INSERT,UPDATE,DELETE') app,has_table_privilege('bm_worker','bm.pnc_capture_authorities','SELECT,INSERT,UPDATE,DELETE') worker");
      expect(acl.rows[0]).toEqual({app:false,worker:false});
      await expect(runtime.query("SELECT bm.pnc_worker_context($1)",[randomUUID()])).rejects.toMatchObject({code:"42501"});
      const claim=await claimPncFoundationJob(worker);expect(claim.status).toBe("claimed");
      committedClaim=claim;
      expect(await settlePncFoundationJob(worker,claim,"synthetic_attention")).toMatchObject({status:"succeeded",result:{resource_type:"candidate",resource_id:candidate.id}});
      expect(await settlePncFoundationJob(worker,claim,"synthetic_attention")).toMatchObject({status:"succeeded"});
    } finally {await Promise.all([endOwnedDatabasePool(runtime),endOwnedDatabasePool(worker)]);}
  });
  it("D-42 preserves populated 071 state, rolls back all 072 DDL atomically and retains committed history after actual invalidation",async()=>{
    const source072=readFileSync(directory+"072_mg05_capture_security_invalidation.sql","utf8"),starting=await fingerprint();
    const client=await pool.connect();
    try {await client.query("BEGIN");await client.query(source072);await expect(client.query("SELECT 1/0")).rejects.toMatchObject({code:"22012"});}
    finally {await client.query("ROLLBACK");client.release();}
    expect(await fingerprint()).toBe(starting);
    await pool.query("BEGIN");try {await pool.query(source072);await pool.query("INSERT INTO bm_migrations.applied VALUES($1,$2)",["072_mg05_capture_security_invalidation.sql",createHash("sha256").update(source072.replaceAll("\r\n","\n")).digest("hex")]);await pool.query("COMMIT");}catch(error){await pool.query("ROLLBACK");throw error;}
    const beforeRows=JSON.parse(starting) as {data:unknown[][]},afterRows=JSON.parse(await fingerprint()) as {data:unknown[][]};
    expect(afterRows.data.filter(row=>row[0]!=="bm_migrations"&&beforeRows.data.some(old=>old[0]===row[0]&&old[1]===row[1]))).toEqual(beforeRows.data.filter(row=>row[0]!=="bm_migrations"));
    const acl=await pool.query(`SELECT relrowsecurity,relforcerowsecurity,relowner::regrole::text owner,
      has_table_privilege('bm_app',oid,'SELECT,INSERT,UPDATE,DELETE') app,has_table_privilege('bm_worker',oid,'SELECT,INSERT,UPDATE,DELETE') worker,
      has_table_privilege('bm_test_runtime',oid,'SELECT,INSERT,UPDATE,DELETE') login FROM pg_class WHERE oid='bm_auth.pnc_capture_invalidations'::regclass`);
    expect(acl.rows[0]).toEqual({relrowsecurity:true,relforcerowsecurity:true,owner:"bm_test",app:false,worker:false,login:false});
    const functions=await pool.query("SELECT proowner::regrole::text owner,proconfig,has_function_privilege('bm_app',oid,'EXECUTE') app,has_function_privilege('bm_worker',oid,'EXECUTE') worker,EXISTS(SELECT 1 FROM aclexplode(proacl) WHERE grantee=0) public FROM pg_proc WHERE oid='bm.pnc_record_security_invalidation()'::regprocedure");
    expect(functions.rows[0]).toEqual({owner:"bm_queue_executor",proconfig:["search_path=pg_catalog"],app:false,worker:false,public:false});
    const runtimeUrl=new URL(process.env.TEST_DATABASE_URL??"");runtimeUrl.pathname=`/${name}`;
    const workerUrl=new URL(process.env.TEST_WORKER_DATABASE_URL??"");workerUrl.pathname=`/${name}`;
    const runtime=createOwnedDatabasePool(runtimeUrl.toString()),worker=createOwnedDatabasePool(workerUrl.toString());
    try {
      const token=String((await runtime.query("SELECT token FROM bm_auth.sessions WHERE id=$1",[fixtureSession])).rows[0]?.token);
      expect(await revokeSession(runtime,fixtureActor,token)).toBe(true);
      expect(await settlePncFoundationJob(worker,committedClaim,"synthetic_attention")).toMatchObject({status:"succeeded"});
      const finalRows=JSON.parse(await fingerprint()) as {data:unknown[][]};
      expect(finalRows.data.filter(row=>row[0]==="bm")).toEqual(afterRows.data.filter(row=>row[0]==="bm"));
    } finally {await Promise.all([endOwnedDatabasePool(runtime),endOwnedDatabasePool(worker)]);}
  });
});
