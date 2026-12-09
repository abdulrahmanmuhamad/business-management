import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptCustomerSetup, addTenantMembership, admitCustomerExportTransfer, assignLocation, authorizeCustomerExportDownload,
  cancelSafeDrop, captureCustomerExportSnapshot, claimCustomerExport, configureCustomerBudget,
  correctSafeDrop, createDatabasePool, createSafeDrop, failCustomerExport, finishCustomerExport,
  heartbeatCustomerExport, listCustomerExports, provisionCustomerSetup, provisionIdentity,
  readCustomerExport, readCustomerExportChunk, readCustomerUsage, readWorkerUnresolvedFailures,
  releaseCustomerExportLease, requestCustomerExport, requestOwnAdvance, saveFormDraft, saveQuickbooksApp, selectSessionBusiness, startCustomerSetup,
  withTenantTransaction, type CustomerExportClaim, type CustomerExportRecord
} from "@bm/database";
import {
  buildPrivateEvidenceObjectKey, createLocalPrivateObjectStorage, customerExportArtifactPath,
  type PrivateObjectStorage
} from "@bm/integrations";
import { processClaimedCustomerExport, processOneCustomerExport } from "../../apps/worker/src/customer-exports.js";
import { customerExportAvailability } from "../../apps/web/lib/customer-export-availability.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (!runtimeUrl || !migrationUrl || !workerUrl) throw new Error("Customer export tests require isolated database roles.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl), worker = createDatabasePool(workerUrl);
const run = promisify(execFile), hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
interface Customer { tenant: string; location: string; owner: string; session: string; membership: string; marker: string; evidence: string; originals: Map<string,Buffer> }
let root: string, storage: PrivateObjectStorage, operator: string, operatorSession: string, a: Customer, b: Customer;
let firstA: CustomerExportRecord, firstB: CustomerExportRecord;
const previousPrivateRoot=process.env.PRIVATE_OBJECT_STORAGE_ROOT;
const suffix = randomUUID(), credential = `SYNTHETIC_EXPORT_CREDENTIAL_${suffix}`, otherDraft = `PRIVATE_OTHER_FORM_${suffix}`;
async function* bytes(value: Uint8Array) { yield value; }
async function session(user: string, tenant?: string) {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`, [id,user,randomUUID().replaceAll("-", ""),tenant??null]);
  return id;
}
async function executor(tenant: string, sql: string, values: readonly unknown[] = []) {
  const client = await inspect.connect();
  try {
    await client.query("BEGIN;SET LOCAL ROLE bm_queue_executor");
    await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.customer_export_tenant',$1,true)", [tenant]);
    const result = await client.query(sql,[...values]); await client.query("COMMIT"); return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
async function capturedState(claim:CustomerExportClaim) {
  const client=await inspect.connect();
  try {
    await client.query("BEGIN;SET LOCAL ROLE bm_bootstrap_owner");
    const row=(await client.query<{rows:number;files:number;snapshot_at:Date|null;maximum_bytes:string|null}>(`SELECT
      (SELECT count(*)::int FROM bm.customer_export_snapshot_rows x WHERE x.tenant_id=$1 AND x.export_id=$2 AND x.token=$3) AS "rows",
      (SELECT count(*)::int FROM bm.customer_export_snapshot_files x WHERE x.tenant_id=$1 AND x.export_id=$2 AND x.token=$3) AS files,
      a.snapshot_at,a.maximum_bytes::text maximum_bytes FROM bm.customer_export_attempts a
      WHERE a.tenant_id=$1 AND a.export_id=$2 AND a.token=$3`,[claim.tenant_id,claim.id,claim.token])).rows[0];
    await client.query("COMMIT");if(row===undefined)throw new Error("Expected this fixture's private capture metadata.");return row;
  }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
async function makeLoggedOutFixtureDue(claim:CustomerExportClaim) {
  const client=await inspect.connect();
  try {
    await client.query("BEGIN;SET LOCAL ROLE bm_bootstrap_owner");
    const result=await client.query("UPDATE bm.customer_export_requests SET available_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 AND lease_token=$3 AND state='queued'",[claim.tenant_id,claim.id,claim.token]);
    expect(result.rowCount).toBe(1);await client.query("COMMIT");
  }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
async function customer(label: string): Promise<Customer> {
  const email = `export-owner-${label}-${suffix}@example.test`;
  const owner = await provisionIdentity(pool,{ email,name:`Synthetic export owner ${label}`,emailVerified:true }), sid = await session(owner);
  const setup = await startCustomerSetup(pool,operatorSession,{owner_email:email,business_name:`UNRELATED_${label}_${suffix}`,
    legal_name:`Synthetic ${label} LLC`,location_name:`Synthetic ${label} store`,location_type:"gas_station",timezone:"UTC"},randomUUID());
  await acceptCustomerSetup(pool,sid,setup.id);
  const created = await provisionCustomerSetup(pool,operatorSession,setup.id);
  if (!created.tenant_id || !created.location_id || !created.owner_membership_id) throw new Error("Expected complete synthetic provisioning.");
  await selectSessionBusiness(pool,sid,created.tenant_id);
  return { tenant:created.tenant_id,location:created.location_id,owner,session:sid,membership:created.owner_membership_id,
    marker:`UNRELATED_${label}_${suffix}`,evidence:randomUUID(),originals:new Map() };
}
async function original(target: Customer, id: string, version: number, value: Buffer) {
  const key = buildPrivateEvidenceObjectKey({tenantId:target.tenant,evidenceId:id,objectVersion:version});
  await storage.put({tenantId:target.tenant,evidenceId:id,objectVersion:version,key,mediaType:"text/csv",expectedByteSize:BigInt(value.byteLength),expectedSha256:hash(value),body:bytes(value)});
  return key;
}
async function seedHistory(target: Customer, versions: boolean) {
  // Immutable historical catalogs are deliberate isolated fixtures. This does
  // not claim that an upload/OCR/provider or real email was exercised here.
  for (const version of versions ? [1,2] : [1]) {
    const content = Buffer.from(`customer,invoice,total\n${target.marker},INV-001,9007199254740993\nversion,${version},محفوظ\n`);
    const key = await original(target,target.evidence,version,content);
    const parent = version===1 ? `WITH created AS (INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)
      VALUES($1,$2,$9,'entry_attachment','manual_upload','operational','clean',1,$8) RETURNING id)` : "";
    await executor(target.tenant,`${parent} INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,provider_object_version,created_by_actor_id)
      SELECT $1,$2,$3,'same-invoice.csv','text/csv',$4,$5,'local-private',$6,$7,$8 ${version===1?"FROM created":"WHERE $9::uuid IS NOT NULL"}`,
    [target.tenant,target.evidence,version,content.length,hash(content),key,`sha256:${hash(content)}`,target.owner,target.location]);
    target.originals.set(`evidence/${target.evidence}/versions/${version}/original`,content);
  }
  if(versions) await executor(target.tenant,"UPDATE bm.evidence_objects SET current_object_version=2,version=version+1 WHERE tenant_id=$1 AND id=$2",[target.tenant,target.evidence]);
  const doc = randomUUID(), content = Buffer.from(`${target.marker} original company document\n`), key = await original(target,doc,1,content);
  await executor(target.tenant,`INSERT INTO bm.document_objects(tenant_id,id,storage_key,provider_object_version,byte_size,checksum_sha256,media_type)
    VALUES($1,$2,$3,$4,$5,$6,'text/plain')`,[target.tenant,doc,key,`sha256:${hash(content)}`,content.length,hash(content)]);
  await executor(target.tenant,`INSERT INTO bm.document_items(tenant_id,location_id,kind,name,object_id,visibility,created_by)
    VALUES($1,NULL,'file','same-invoice.txt',$2,'owners',$3)`,[target.tenant,doc,target.owner]);
  target.originals.set(`documents/${doc}/versions/1/original`,content);
  const command = {sessionId:target.session,locationId:target.location,occurredAt:new Date().toISOString(),category:"Reg Safe" as const,
    amount:{currency:"USD",minorUnits:"9007199254740993"},pncMachineId:null,evidenceIds:[target.evidence],notes:`${target.marker} INV-001 original محفوظ`,idempotencyKey:randomUUID()};
  const saved = await createSafeDrop(pool,command);
  if (versions) {
    const corrected = await correctSafeDrop(pool,{...command,recordId:saved.id,expectedVersion:1,amount:{currency:"USD",minorUnits:"9007199254740995"},notes:`${target.marker} revised`,idempotencyKey:randomUUID()});
    await cancelSafeDrop(pool,{sessionId:target.session,locationId:target.location,recordId:saved.id,expectedVersion:corrected.safeDrop.version,cancellationReason:"Synthetic retained cancellation",idempotencyKey:randomUUID()});
  }
  await saveQuickbooksApp(pool,{sessionId:target.session,environment:"sandbox",clientId:"synthetic-client",secretEnc:credential});
  await withTenantTransaction(pool,target.tenant,client=>client.query(`INSERT INTO bm.tenant_settings(tenant_id,key,value)
    VALUES($1,'export_fixture',jsonb_build_object('label',$2::text,'invoice_number','INV-001','exact',9007199254740993::numeric,'access_token',$3::text))`,[target.tenant,target.marker,credential]));
}
const request = (target: Customer,key=randomUUID()) => requestCustomerExport(pool,{sessionId:target.session,tenantId:target.tenant,idempotencyKey:key,formatVersion:1});
const processExport = (adapter=storage) => processOneCustomerExport(worker,adapter,root,{minimumFreeBytes:0n,release:"synthetic-export-test"});
async function unpack(target: Customer,record: CustomerExportRecord) {
  const authorized = await authorizeCustomerExportDownload(pool,target.session,target.tenant,record.id);
  const path = customerExportArtifactPath(root,{tenantId:target.tenant,exportId:record.id,token:authorized.artifact_token});
  const archive = await readFile(path);
  expect(hash(archive)).toBe(record.sha256); expect(String(archive.byteLength)).toBe(record.byte_size);
  const directory = await mkdtemp(join(root,"inspect-")); await run("tar",["-xzf",path,"-C",directory]);
  const manifest = JSON.parse(await readFile(join(directory,"manifest.json"),"utf8")) as Record<string,unknown> & {
    format:string;tenant_id:string;coverage:{relation:string;row_count:string;scope:string}[];tables:{relation:string;path:string;byte_size:string;sha256:string;row_count:string}[];
    files_count:string;files:{path:string;byte_size:string;sha256:string};numeric_encoding:string
  };
  return {directory,manifest};
}
beforeAll(async () => {
  root=await mkdtemp(join(tmpdir(),"bm-customer-export-")); storage=createLocalPrivateObjectStorage(root,{maximumByteSize:50*1024*1024});
  process.env.PRIVATE_OBJECT_STORAGE_ROOT=root;
  operator=await provisionIdentity(pool,{email:`export-operator-${suffix}@example.test`,name:"Synthetic export operator",emailVerified:true});
  await inspect.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)",[operator]); operatorSession=await session(operator);
  a=await customer("A"); b=await customer("B");
  const shared = await addTenantMembership(pool,{tenantId:b.tenant,actorUserId:b.owner,subjectUserId:a.owner,role:"employee",idempotencyKey:randomUUID()});
  await assignLocation(pool,{tenantId:b.tenant,actorUserId:b.owner,membershipId:shared,locationId:b.location,role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
  await seedHistory(a,true); await seedHistory(b,false);
  await saveFormDraft(pool,{sessionId:a.session,locationId:a.location,kind:"operations.safe-drop",scope:"identical-export-scope",data:{notes:`OWN_DRAFT_${suffix}`},expectedRevision:0});
  const person = await provisionIdentity(pool,{email:`export-employee-${suffix}@example.test`,name:"Synthetic A employee",emailVerified:true});
  const membership = await addTenantMembership(pool,{tenantId:a.tenant,actorUserId:a.owner,subjectUserId:person,role:"employee",idempotencyKey:randomUUID()});
  const assignment = await assignLocation(pool,{tenantId:a.tenant,actorUserId:a.owner,membershipId:membership,locationId:a.location,role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
  const employeeSession = await session(person,a.tenant);
  await saveFormDraft(pool,{sessionId:employeeSession,locationId:a.location,kind:"operations.safe-drop",scope:"identical-export-scope",data:{notes:otherDraft},expectedRevision:0});
  await requestOwnAdvance(pool,{sessionId:employeeSession,employeeLocationId:assignment,requestedDate:new Date().toISOString().slice(0,10),amount:{currency:"USD",minorUnits:"12345"},notes:`PAYROLL_HISTORY_${suffix}`,idempotencyKey:randomUUID()});
});
afterAll(async () => {
  // End only these synthetic originating sessions and settle any interrupted
  // fixture work through the narrow capability. Preserve database history.
  if (a!==undefined && b!==undefined) {
    await inspect.query("DELETE FROM bm_auth.sessions WHERE user_id=ANY($1::uuid[])",[[a.owner,b.owner]]);
    const active = (await executor(a.tenant,"SELECT tenant_id,id,lease_token AS token,attempts AS attempt FROM bm.customer_export_requests WHERE tenant_id=ANY($1::uuid[]) AND state='preparing'",[[a.tenant,b.tenant]])).rows as CustomerExportClaim[];
    for (const claim of active) await failCustomerExport(worker,claim,"AUTHORIZATION_LOST");
    const client=await inspect.connect();
    try {
      await client.query("BEGIN;SET LOCAL ROLE bm_queue_executor");
      const failures=(await client.query("SELECT tenant_id,id FROM bm.customer_export_requests WHERE tenant_id=ANY($1::uuid[]) AND state='failed'",[[a.tenant,b.tenant]])).rows;
      for (const failed of failures) await client.query("SELECT bm.worker_failure_resolve($1,'customer_export',$2,'isolated-export-fixture','Observed isolated failure; original history retained')",[failed.tenant_id,failed.id]);
      await client.query("COMMIT");
    } finally {client.release();}
  }
  await Promise.all([pool.end(),inspect.end(),worker.end()]); if(root!==undefined)await rm(root,{recursive:true,force:true});
  if(previousPrivateRoot===undefined)delete process.env.PRIVATE_OBJECT_STORAGE_ROOT;else process.env.PRIVATE_OBJECT_STORAGE_ROOT=previousPrivateRoot;
});

describe("complete authorized asynchronous customer export", () => {
  it("captures a consistent source through the narrow worker capability",async () => {
    const fresh=await session(a.owner,a.tenant);
    const requested=await requestCustomerExport(pool,{sessionId:fresh,tenantId:a.tenant,idempotencyKey:randomUUID(),formatVersion:1});
    const claim=await claimCustomerExport(worker);
    if(claim.status!=="claimed")throw new Error("Expected an authorized export claim");
    expect(claim.id).toBe(requested.id);
    try {
      const snapshot=await captureCustomerExportSnapshot(worker,claim);
      expect(snapshot).toMatchObject({tenant_id:a.tenant,export_id:requested.id,maximum_bytes:"2147483648"});
      expect(await heartbeatCustomerExport(worker,claim)).toBe(true);
      const chunks:Buffer[]=[];let ordinal="1",offset="0";
      for (;;) {
        const chunk=await readCustomerExportChunk(worker,claim,"bm.safe_drop_revisions",ordinal,offset);
        if(chunk.done)break;
        if(chunk.bytes===null)throw new Error("Expected source bytes");
        chunks.push(chunk.bytes);ordinal=chunk.next_ordinal;offset=chunk.next_offset;
      }
      const text=Buffer.concat(chunks).toString();
      expect(text).toContain('"9007199254740993"');expect(text).toContain('"9007199254740995"');
    } finally {
      await inspect.query("DELETE FROM bm_auth.sessions WHERE id=$1",[fresh]);
      await failCustomerExport(worker,claim,"AUTHORIZATION_LOST");
    }
  });
  it("keeps the two-argument worker RPC compatible with its recorded default cap",async()=>{
    const fresh=await session(b.owner,b.tenant),requested=await requestCustomerExport(pool,{sessionId:fresh,tenantId:b.tenant,idempotencyKey:randomUUID(),formatVersion:1});
    const claim=await claimCustomerExport(worker);if(claim.status!=="claimed")throw new Error("Expected the legacy worker capture claim");
    expect(claim.id).toBe(requested.id);
    const connection=await worker.connect();
    try {
      await connection.query("BEGIN ISOLATION LEVEL REPEATABLE READ;SET LOCAL ROLE bm_worker");
      const legacy=(await connection.query<{snapshot:{tenant_id:string;maximum_bytes:string}}>("SELECT bm.customer_export_snapshot($1,$2) snapshot",[claim.id,claim.token])).rows[0]?.snapshot;
      expect(legacy).toMatchObject({tenant_id:b.tenant,maximum_bytes:"2147483648"});
      await connection.query("COMMIT");
      expect((await capturedState(claim)).maximum_bytes).toBe("2147483648");
    }finally{
      await connection.query("ROLLBACK");connection.release();
      await inspect.query("DELETE FROM bm_auth.sessions WHERE id=$1",[fresh]);await failCustomerExport(worker,claim,"AUTHORIZATION_LOST");
    }
  });

  it("idempotently exports two unrelated provisioned customers with exact history and original file versions",async () => {
    const before=(await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")?.used_units??"0";
    const key=randomUUID(), receipts=await Promise.all(Array.from({length:8},()=>request(a,key)));
    firstA=receipts[0] as CustomerExportRecord; firstB=await request(b,key);
    expect(new Set(receipts.map(row=>row.id)).size).toBe(1);expect(firstB.id).not.toBe(firstA.id);
    expect((await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")).toMatchObject({used_units:(BigInt(before)+1n).toString()});
    const claimA=await claimCustomerExport(worker),claimB=await claimCustomerExport(worker);
    if(claimA.status!=="claimed"||claimB.status!=="claimed")throw new Error("Expected both customer-scoped worker slots");
    expect(new Set([claimA.tenant_id,claimB.tenant_id])).toEqual(new Set([a.tenant,b.tenant]));
    const outcomes=await Promise.all([claimA,claimB].map(claim=>processClaimedCustomerExport(worker,claim,storage,root,{minimumFreeBytes:0n,release:"synthetic-export-test"})));
    expect(outcomes.map(row=>row.status)).toEqual(["ready","ready"]);
    firstA=await readCustomerExport(pool,a.session,a.tenant,firstA.id);firstB=await readCustomerExport(pool,b.session,b.tenant,firstB.id);
    for (const [target,record,foreign] of [[a,firstA,b],[b,firstB,a]] as const) {
      const archive=await unpack(target,record), manifest=archive.manifest;
      expect(manifest).toMatchObject({format:"bm-customer-export-v1",tenant_id:target.tenant,numeric_encoding:"exact_decimal_strings_recursively",files_count:String(target.originals.size),maximum_payload_bytes:"2147483648"});
      const actualRelations=(await inspect.query<{ relation:string }>(`SELECT n.nspname||'.'||c.relname AS relation FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname IN ('bm','bm_auth') AND c.relkind IN ('r','p') ORDER BY relation`)).rows.map(row=>row.relation);
      expect(manifest.coverage.map(row=>row.relation).sort()).toEqual(actualRelations);
      let data="";
      for (const entry of manifest.tables) {
        const content=await readFile(join(archive.directory,entry.path));expect(hash(content)).toBe(entry.sha256);expect(String(content.byteLength)).toBe(entry.byte_size);
        expect(content.length===0?0:content.toString().trimEnd().split("\n").length).toBe(Number(entry.row_count));data+=content.toString();
      }
      expect(data).toContain(target.marker);expect(data).toContain('"amount_minor_units": "9007199254740993"');expect(data).not.toContain(foreign.marker);
      expect(data).not.toContain(foreign.tenant);expect(data).not.toContain(credential);expect(data).not.toContain(otherDraft);
      if(target===a){expect(data).toContain('"amount_minor_units": "9007199254740995"');expect(data).toContain("Synthetic retained cancellation");expect(data).toContain(`OWN_DRAFT_${suffix}`);expect(data).toContain(`PAYROLL_HISTORY_${suffix}`);}
      for (const [path,originalBytes] of target.originals) expect(await readFile(join(archive.directory,path))).toEqual(originalBytes);
      const catalog=await readFile(join(archive.directory,manifest.files.path));expect(hash(catalog)).toBe(manifest.files.sha256);
      expect(catalog.toString().trim().split("\n")).toHaveLength(target.originals.size);
      expect((await readdir(join(archive.directory,"data"))).length).toBe(manifest.tables.length);
      const claim=claimA.id===record.id?claimA:claimB;
      expect(await finishCustomerExport(worker,claim,{byteSize:BigInt(record.byte_size??"0"),sha256:record.sha256??"",manifest})).toMatchObject({id:record.id,state:"ready"});
    }
    expect((await listCustomerExports(pool,a.session,a.tenant)).items[0]?.request_key).toBe(key);
    expect((await executor(a.tenant,"SELECT 1 FROM bm.tenant_memberships WHERE user_id=$1",[operator])).rowCount).toBe(0);
  });

  it("stops unfinished preparation on normal logout and resumes the same owner request after sign-in",async()=>{
    const fresh=await session(a.owner,a.tenant),key=randomUUID();
    const before=(await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")?.used_units??"0";
    const requested=await requestCustomerExport(pool,{sessionId:fresh,tenantId:a.tenant,idempotencyKey:key,formatVersion:1});
    const claim=await claimCustomerExport(worker);if(claim.status!=="claimed")throw new Error("Expected ordinary owner claim");
    expect(claim.id).toBe(requested.id);
    await inspect.query("DELETE FROM bm_auth.sessions WHERE id=$1",[fresh]);
    expect(await processClaimedCustomerExport(worker,claim,storage,root,{minimumFreeBytes:0n})).toMatchObject({status:"authorization_lost",exportId:requested.id});
    expect(await readCustomerExport(pool,a.session,a.tenant,requested.id)).toMatchObject({state:"authorization_lost",request_key:key});
    const resumed=await request(a,key);expect(resumed).toMatchObject({id:requested.id,state:"queued"});
    expect(await processExport()).toMatchObject({status:"ready",exportId:requested.id});
    expect((await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")).toMatchObject({used_units:(BigInt(before)+1n).toString()});
    const ready=await readCustomerExport(pool,a.session,a.tenant,requested.id);expect(ready).toMatchObject({state:"ready",attempts:2});
    expect((await unpack(a,ready)).manifest.files_count).toBe(String(a.originals.size));
  });

  it("keeps its original owner receipt when an archive is unavailable and verifies the exact restored bytes",async()=>{
    const before=(await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")?.used_units;
    const identity=await authorizeCustomerExportDownload(pool,a.session,a.tenant,firstA.id);
    const artifact=customerExportArtifactPath(root,{tenantId:a.tenant,exportId:firstA.id,token:identity.artifact_token});
    const retained=join(root,"retained-original-for-restore.tar.gz");
    expect(await customerExportAvailability(pool,a.session,a.tenant,firstA,false)).toMatchObject({id:firstA.id,state:"prepared",download_path:null});
    await rename(artifact,retained);
    try {
      expect(await customerExportAvailability(pool,a.session,a.tenant,firstA,true)).toMatchObject({id:firstA.id,state:"unavailable",sha256:firstA.sha256,error_code:"ARTIFACT_UNAVAILABLE",download_path:null});
      expect(await readCustomerExport(pool,a.session,a.tenant,firstA.id)).toMatchObject({id:firstA.id,state:"ready",sha256:firstA.sha256,completed_at:firstA.completed_at});
    } finally {await rename(retained,artifact);}
    expect(await customerExportAvailability(pool,a.session,a.tenant,firstA,true)).toMatchObject({id:firstA.id,state:"ready",sha256:firstA.sha256,download_path:firstA.download_path});
    expect((await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")?.used_units).toBe(before);
  });

  it("bounds materialized rows before insert and rolls back the whole over-cap capture",async()=>{
    const fresh=await session(a.owner,a.tenant),requested=await requestCustomerExport(pool,{sessionId:fresh,tenantId:a.tenant,idempotencyKey:randomUUID(),formatVersion:1});
    const claim=await claimCustomerExport(worker);if(claim.status!=="claimed")throw new Error("Expected the owner's bounded capture claim");
    expect(claim.id).toBe(requested.id);
    const originalBytes=[...a.originals.values()].reduce((sum,value)=>sum+BigInt(value.byteLength),0n),rowBudget=8192n;
    const financial=async()=> (await executor(a.tenant,"SELECT operation_revision_id,amount_minor_units::text amount FROM bm.safe_drop_revisions WHERE tenant_id=$1 ORDER BY operation_revision_id",[a.tenant])).rows;
    const before=await financial();
    try {
      // Nontransactional, fixture-only byte counter observes actual staging
      // before a rollback. It neither reads nor changes business history.
      await inspect.query(`CREATE SEQUENCE bm.test_export_staged_bytes;
        CREATE FUNCTION bm.test_export_staged_bytes() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
        DECLARE prior bigint;BEGIN
          IF NEW.export_id=TG_ARGV[0]::uuid THEN
            SELECT CASE WHEN is_called THEN last_value ELSE 0 END INTO prior FROM bm.test_export_staged_bytes;
            PERFORM setval('bm.test_export_staged_bytes'::regclass,prior+octet_length(NEW.data_text)+1,true);
          END IF;RETURN NEW;END $$;
        CREATE TRIGGER test_export_staged_bytes AFTER INSERT ON bm.customer_export_snapshot_rows
          FOR EACH ROW EXECUTE FUNCTION bm.test_export_staged_bytes('${requested.id}')`);
      await expect(captureCustomerExportSnapshot(worker,claim,originalBytes+rowBudget)).rejects.toMatchObject({code:"BM413"});
      const observed=(await inspect.query<{bytes:string}>("SELECT CASE WHEN is_called THEN last_value ELSE 0 END::text bytes FROM bm.test_export_staged_bytes")).rows[0]?.bytes;
      expect(BigInt(observed??"0")).toBeGreaterThan(0n);expect(BigInt(observed??"0")).toBeLessThanOrEqual(rowBudget);
      expect(await capturedState(claim)).toEqual({rows:0,files:0,snapshot_at:null,maximum_bytes:null});
      expect(await financial()).toEqual(before);
    }finally{
      await inspect.query("DROP TRIGGER IF EXISTS test_export_staged_bytes ON bm.customer_export_snapshot_rows;DROP FUNCTION IF EXISTS bm.test_export_staged_bytes();DROP SEQUENCE IF EXISTS bm.test_export_staged_bytes");
      await inspect.query("DELETE FROM bm_auth.sessions WHERE id=$1",[fresh]);await failCustomerExport(worker,claim,"AUTHORIZATION_LOST");
    }
  });

  it("uses the worker's configured byte cap before files or rows are staged",async()=>{
    const fresh=await session(a.owner,a.tenant),requested=await requestCustomerExport(pool,{sessionId:fresh,tenantId:a.tenant,idempotencyKey:randomUUID(),formatVersion:1});
    const claim=await claimCustomerExport(worker);if(claim.status!=="claimed")throw new Error("Expected the configured worker claim");
    expect(claim.id).toBe(requested.id);
    expect(await processClaimedCustomerExport(worker,claim,storage,root,{maximumBytes:1n,minimumFreeBytes:0n})).toMatchObject({status:"queued",exportId:requested.id,error:"CAPACITY_UNAVAILABLE"});
    expect(await capturedState(claim)).toEqual({rows:0,files:0,snapshot_at:null,maximum_bytes:null});
    await expect(readFile(customerExportArtifactPath(root,{tenantId:a.tenant,exportId:requested.id,token:claim.token}))).rejects.toMatchObject({code:"ENOENT"});
    expect(await readCustomerExport(pool,a.session,a.tenant,requested.id)).toMatchObject({state:"queued",error_code:"CAPACITY_UNAVAILABLE"});
    // End this synthetic originating session, then advance only its technical
    // polling timestamp so the canonical claim performs ordinary logout cleanup.
    await inspect.query("DELETE FROM bm_auth.sessions WHERE id=$1",[fresh]);
    await makeLoggedOutFixtureDue(claim);
    expect(await claimCustomerExport(worker)).toEqual({status:"idle"});
    expect(await readCustomerExport(pool,a.session,a.tenant,requested.id)).toMatchObject({state:"authorization_lost"});
  });

  it("keeps the pending queue bound during original-receipt recovery without charging again",async()=>{
    const key=randomUUID(),failed=await request(a,key),claim=await claimCustomerExport(worker);
    if(claim.status!=="claimed")throw new Error("Expected the original recoverable receipt claim");
    expect(claim.id).toBe(failed.id);expect(await failCustomerExport(worker,claim,"INTEGRITY_FAILURE")).toBe("failed");
    const original=await readCustomerExport(pool,a.session,a.tenant,failed.id);
    const pending=await Promise.all([request(a),request(a),request(a)]);
    const before=(await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")?.used_units;
    await expect(request(a,key)).rejects.toMatchObject({code:"BM429"});
    expect(await readCustomerExport(pool,a.session,a.tenant,failed.id)).toEqual(original);
    expect((await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")?.used_units).toBe(before);
    expect((await processExport()).status).toBe("ready");
    expect(await request(a,key)).toMatchObject({id:failed.id,state:"queued"});
    expect((await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")?.used_units).toBe(before);
    expect((await executor(a.tenant,"SELECT count(*)::int n FROM bm.customer_export_requests WHERE tenant_id=$1 AND state IN ('queued','preparing')",[a.tenant])).rows[0]?.n).toBe(3);
    for(let ordinal=0;ordinal<3;ordinal++)expect((await processExport()).status).toBe("ready");
    for(const record of [...pending,failed])expect(await readCustomerExport(pool,a.session,a.tenant,record.id)).toMatchObject({state:"ready"});
  });

  it("uses the configured export budget once and keeps confirmed receipts available at the limit",async()=>{
    const used=(await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")?.used_units??"0";
    const limit=(BigInt(used)+1n).toString();
    await configureCustomerBudget(pool,{sessionId:operatorSession,tenantId:a.tenant,resource:"exports",limitUnits:limit,
      windowSeconds:86400,expectedVersion:0,idempotencyKey:randomUUID(),reason:"Clearly synthetic customer export allowance"});
    const key=randomUUID(),requested=await request(a,key);
    expect(await processExport()).toMatchObject({status:"ready",exportId:requested.id});
    expect(await request(a,key)).toMatchObject({id:requested.id,state:"ready"});
    expect((await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")).toMatchObject({used_units:limit});
    await expect(request(a)).rejects.toMatchObject({code:"BM429"});
    expect(await readCustomerExport(pool,b.session,b.tenant,firstB.id)).toMatchObject({id:firstB.id,state:"ready"});
    const ready=await readCustomerExport(pool,a.session,a.tenant,requested.id);
    expect((await unpack(a,ready)).manifest.tenant_id).toBe(a.tenant);
    const transfer=await admitCustomerExportTransfer(pool,{sessionId:a.session,expectedTenantId:a.tenant,idempotencyKey:randomUUID()});
    if(!transfer.allowed)throw new Error("Expected preserved completed-archive access at the allowance limit.");
    try {
      expect(transfer.tenant_id).toBe(a.tenant);
      expect(await admitCustomerExportTransfer(pool,{sessionId:a.session,expectedTenantId:a.tenant,idempotencyKey:randomUUID()})).toMatchObject({allowed:false});
      const other=await admitCustomerExportTransfer(pool,{sessionId:b.session,expectedTenantId:b.tenant,idempotencyKey:randomUUID()});
      if(!other.allowed)throw new Error("Expected the unrelated customer's reserved share of global capacity.");
      expect(await releaseCustomerExportLease(pool,{sessionId:b.session,leaseId:other.lease_id,leaseToken:other.lease_token})).toBe(true);
      expect((await readCustomerUsage(pool,a.session)).items.find(row=>row.resource==="exports")).toMatchObject({used_units:limit});
      expect(await readCustomerExport(pool,a.session,a.tenant,requested.id)).toMatchObject({id:requested.id,state:"ready",sha256:ready.sha256});
    }finally{expect(await releaseCustomerExportLease(pool,{sessionId:a.session,leaseId:transfer.lease_id,leaseToken:transfer.lease_token})).toBe(true);}
    expect((await readWorkerUnresolvedFailures(worker))["customer-export-worker"]??0).toBe(0);
  });
});
