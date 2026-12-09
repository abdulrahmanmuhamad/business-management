// Real isolated PostgreSQL18.6 + age1.2.1 recovery of actual canonical financial
// commands. Synthetic customers only; no live offsite/service/RPO/RTO claim.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID, generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { captureEncryptedOnlineSet } from "../../infra/staging/ops/online-capture.mjs";
import { withAuthenticatedRecoverySource } from "../../infra/staging/ops/prepare-online-recovery-source.mjs";
import { authorizeTenantRecovery, exportTenantRecovery, recoveryDigest } from "../../infra/staging/ops/tenant-recovery-plan.mjs";
import { applyTenantRecovery, planTenantRecovery } from "../../infra/staging/ops/tenant-recovery.mjs";
import { captureTenantRecoveryFingerprints, verifySelectiveRecovery } from "../../infra/staging/ops/recovery-measurements.mjs";
import { sourceMigrationInventory } from "../../infra/staging/ops/source-migration-head.mjs";
const require = createRequire(new URL("../../packages/database/package.json", import.meta.url));
const { Client } = require("pg");
const url = new URL(process.env.BM_TENANT_RECOVERY_PROBE_DATABASE_URL ?? "");
if (process.env.BM_TENANT_RECOVERY_PROBE_ACK !== "isolated-synthetic-cluster" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.pathname !== "/postgres" || !/^[a-z][a-z0-9_]*_admin$/u.test(url.username)) throw new Error("ISOLATED_SYNTHETIC_CLUSTER_REQUIRED");
const admin = new Client({ connectionString: url.toString() }); await admin.connect();
const sourceAdminUrl = process.env.BM_TENANT_RECOVERY_SOURCE_PROBE_DATABASE_URL ?? url.toString();
const parsedSource = new URL(sourceAdminUrl);
if (!["127.0.0.1", "localhost", "[::1]"].includes(parsedSource.hostname) || parsedSource.pathname !== "/postgres" || !/^[a-z][a-z0-9_]*_admin$/u.test(parsedSource.username)) throw new Error("ISOLATED_SYNTHETIC_SOURCE_CLUSTER_REQUIRED");
const roles = ["bm_app", "bm_worker", "bm_queue_executor", "bm_bootstrap_owner", "bm_bootstrap_executor", "bm_runtime", "bm_test_runtime", "bm_worker_runtime", "bm_test_worker_runtime", "bm_dev", "bm_test", "bm_recovery_probe_runtime"];
const createdRoles = [], database = `bm_tenant_recovery_${randomUUID().replaceAll("-", "")}_test`, root = await mkdtemp("/dev/shm/bm-tenant-recovery-");
const clients = []; let createdDb = false;
try {
  assert.equal((await admin.query("SELECT current_setting('server_version_num') AS version")).rows[0].version, "180006");
  assert.equal((await admin.query("SELECT count(*)::integer AS n FROM pg_roles WHERE rolname=ANY($1::text[])", [roles])).rows[0].n, 0, "probe requires a clean task-owned cluster");
  for (const role of roles) {
    await admin.query(`CREATE ROLE ${role} ${role === "bm_recovery_probe_runtime" ? "LOGIN PASSWORD 'synthetic-recovery-probe-only'" : "NOLOGIN"} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`); createdRoles.push(role);
  }
  await admin.query("GRANT bm_app TO bm_recovery_probe_runtime");
  await admin.query(`CREATE DATABASE ${database}`); createdDb = true;
  const targetUrl = new URL(url); targetUrl.pathname = `/${database}`;
  const migrated = execFileSync(process.execPath, ["packages/database/scripts/migrate.mjs"], { encoding: "utf8", env: { PATH: process.env.PATH, MIGRATION_DATABASE_URL: targetUrl.toString() }, maxBuffer: 4_194_304 });
  assert.ok(migrated.includes(`applied ${sourceMigrationInventory().head}`));
  const connect = async connectionString => { const client = new Client({ connectionString }); await client.connect(); clients.push(client); return client; };
  const target = await connect(targetUrl.toString());
  const runtimeUrl = new URL(targetUrl); runtimeUrl.username = "bm_recovery_probe_runtime"; runtimeUrl.password = "synthetic-recovery-probe-only";
  const runtime = await connect(runtimeUrl.toString());
  const tenantIds = [randomUUID(), randomUUID()], entities = [randomUUID(), randomUUID()], locations = [randomUUID(), randomUUID()];
  const sharedOwner = randomUUID(), operator = randomUUID(), revokedUser = randomUUID(), memberships = [randomUUID(), randomUUID()];
  const ownerSessions = [randomUUID(), randomUUID()], operatorSession = randomUUID(), supportGrantId = randomUUID();
  for (const [id, email] of [[sharedOwner, "shared-owner"], [operator, "actual-operator"], [revokedUser, "revoked-person"]]) {
    await target.query("INSERT INTO bm_auth.users(id,email,name,email_verified) VALUES($1,$2,$3,true)", [id, `${email}-${randomUUID()}@example.test`, `Synthetic ${email}`]);
  }
  for (let i = 0; i < 2; i++) {
    await target.query("INSERT INTO bm.tenants(id,name) VALUES($1,$2)", [tenantIds[i], `Unrelated synthetic customer ${i}`]);
    await target.query("INSERT INTO bm.legal_entities(tenant_id,id,name) VALUES($1,$2,$3)", [tenantIds[i], entities[i], `Synthetic entity ${i}`]);
    await target.query(`INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
      VALUES($1,$2,$3,$4,'gas_station','Etc/UTC','USD',2,'22:00','04:00')`, [tenantIds[i], locations[i], entities[i], `Synthetic location ${i}`]);
    await target.query(`INSERT INTO bm.tenant_memberships(tenant_id,id,user_id,role,status,protected_primary,activated_at)
      VALUES($1,$2,$3,'primary_owner','active',true,clock_timestamp())`, [tenantIds[i], memberships[i], sharedOwner]);
    await target.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
      VALUES($1,$2,$3,clock_timestamp()+interval '2 hours','passkey',clock_timestamp(),$4)`, [ownerSessions[i], sharedOwner, randomUUID(), tenantIds[i]]);
  }
  const revokedMembership = randomUUID();
  await target.query("INSERT INTO bm.tenant_memberships(tenant_id,id,user_id,role,status,activated_at) VALUES($1,$2,$3,'employee','active',clock_timestamp())", [tenantIds[0], revokedMembership, revokedUser]);
  await target.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)", [operator]);
  await target.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at)
    VALUES($1,$2,$3,clock_timestamp()+interval '2 hours','passkey',clock_timestamp())`, [operatorSession, operator, randomUUID()]);
  const types = ["operations", "payroll", "advances", "scheduling", "locations", "business_roles", "reports", "evidence", "retention"], actions = ["view", "export", "create", "edit"];
  const fields = ["operations.*", "payroll.*", "advances.*", "schedules.*", "locations.settings", "memberships.*", "reports.*", "evidence.*", "retention.*"];
  await target.query(`INSERT INTO bm.support_grants(tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
    starts_at,ends_at,status,requested_by_user_id,approved_by_membership_id,approved_at,record_types,public_actions,public_fields,scope_contract_version)
    VALUES($1,$2,$3,'FULL',$4,bm.support_internal_features($5::text[]),bm.support_internal_actions($6::text[]),bm.support_internal_fields($8::text[]),
      clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour','approved',$3,$7,clock_timestamp(),$5,$6,$8,1)`,
  [tenantIds[0], supportGrantId, operator, [locations[0]], types, actions, memberships[0], fields]);
  const safeDrop = async (tenantIndex, key, amount = "12345") => {
    await runtime.query("BEGIN");
    try {
      await runtime.query("SET LOCAL ROLE bm_app; SELECT set_config('bm.large_amount_mode','confirmed',true)");
      const result = (await runtime.query(`SELECT bm.create_safe_drop($1::uuid,NULL::uuid,$2::uuid,$3::timestamptz,0::smallint,NULL::uuid,
        'Synthetic recovery proof',ARRAY[]::uuid[],'Reg Safe','USD',$4::text,NULL::uuid,$5::text) AS result`,
      [ownerSessions[tenantIndex], locations[tenantIndex], occurredAt, amount, key])).rows[0].result;
      await runtime.query("COMMIT"); return result;
    } catch (error) { await runtime.query("ROLLBACK"); throw error; }
  };
  const occurredAt = new Date().toISOString(), originalKey = `same-key-${randomUUID()}`;
  const original = await safeDrop(0, originalKey, "9007199254740993"), otherOriginal = await safeDrop(1, originalKey);
  const dirs = Object.fromEntries(["sourceConfiguration", "targetEvidence", "publication", "scratch", "receipts"].map(name => [name, join(root, name)]));
  for (const path of Object.values(dirs)) await mkdir(path, { mode: 0o700 });
  const fileKeys = [];
  for (let i = 0; i < 2; i++) {
    const evidenceId = randomUUID(), key = `tenants/${tenantIds[i]}/evidence/${evidenceId}/versions/1/original`, content = Buffer.from(`customer ${i} original with identical original filename`);
    await mkdir(dirname(join(dirs.targetEvidence, key)), { recursive: true, mode: 0o700 }); await writeFile(join(dirs.targetEvidence, key), content);
    await target.query("BEGIN");
    await target.query(`INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)
      VALUES($1,$2,$3,'entry_attachment','manual_upload','operational','clean',1,$4)`, [tenantIds[i], evidenceId, locations[i], sharedOwner]);
    await target.query(`INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)
      VALUES($1,$2,1,'same-filename.txt','text/csv',$3,$4,'local-private',$5,$6)`, [tenantIds[i], evidenceId, content.length, recoveryDigest(content), key, sharedOwner]);
    await target.query("COMMIT"); fileKeys.push(key);
  }
  for (const name of ["staging.env", "staging.deployment.env", "release.env", "Caddyfile"]) await writeFile(join(dirs.sourceConfiguration, name), "SYNTHETIC_CONFIG=true\n", { mode: 0o600 });
  const sourceSha = "a".repeat(40), runtimeIdentityFile = join(root, "runtime.json"), identityFile = join(root, "offline-age-identity");
  await writeFile(runtimeIdentityFile, JSON.stringify({ format: "bm-recovery-runtime-v1", source: sourceSha, images: Object.fromEntries(["web", "worker", "ops", "postgres", "caddy"].map(name => [name, `${name}@sha256:${"b".repeat(64)}`])) }));
  execFileSync("age-keygen", ["-o", identityFile], { stdio: "pipe" });
  const recipient = execFileSync("age-keygen", ["-y", identityFile], { encoding: "utf8" }).trim();
  const keys = generateKeyPairSync("ed25519", { privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const env = { PATH: process.env.PATH, PGHOST: url.hostname, PGPORT: url.port || "5432", PGUSER: decodeURIComponent(url.username), PGDATABASE: database };
  const capture = await captureEncryptedOnlineSet({ client: target, source: sourceSha, recipient, signingKey: keys.privateKey,
    configurationRoot: dirs.sourceConfiguration, runtimeIdentityFile, evidenceRoot: dirs.targetEvidence, publicationRoot: dirs.publication, scratchRoot: dirs.scratch, env, signal: AbortSignal.timeout(240_000) });
  // Changes after the captured point must survive. Shared identity and revoked
  // membership are deliberately different from backup, never copied backwards.
  await target.query("UPDATE bm_auth.users SET name='Synthetic current name' WHERE id=$1", [sharedOwner]);
  await target.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2", [tenantIds[0], revokedMembership]);
  await safeDrop(1, `newer-other-${randomUUID()}`);
  // Fixture-only corruption bypass. The recovery engine never has this path.
  await target.query("BEGIN; SET LOCAL session_replication_role=replica");
  for (const table of ["safe_drop_revisions", "operation_record_revisions", "operation_records", "economic_events", "idempotency_records"]) await target.query(`DELETE FROM bm.${table} WHERE tenant_id=$1`, [tenantIds[0]]);
  await target.query("COMMIT"); await writeFile(join(dirs.targetEvidence, fileKeys[0]), "corrupt original bytes retained for diagnosis");
  const literalStarGrant = randomUUID();
  await target.query(`INSERT INTO bm.support_grants SELECT (jsonb_populate_record(NULL::bm.support_grants,
    to_jsonb(g)||jsonb_build_object('id',$3::uuid,'public_fields',ARRAY['*'],'fields',bm.support_internal_fields(ARRAY['*'])))).*
    FROM bm.support_grants g WHERE tenant_id=$1 AND id=$2`, [tenantIds[0], supportGrantId, literalStarGrant]);
  await assert.rejects(authorizeTenantRecovery(target, { tenantId: tenantIds[0], operatorSessionId: operatorSession, supportGrantId: literalStarGrant }), /AUTHORIZATION_REQUIRED/u);
  await assert.rejects(authorizeTenantRecovery(target, { tenantId: tenantIds[0], operatorSessionId: ownerSessions[0], supportGrantId }), /AUTHORIZATION_REQUIRED/u);
  const timingSession = randomUUID();
  await target.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at)
    VALUES($1,$2,$3,clock_timestamp()+interval '2 hours','passkey',clock_timestamp())`, [timingSession, operator, randomUUID()]);
  const revoker = await connect(targetUrl.toString());
  let before = await captureTenantRecoveryFingerprints(target);
  const otherFileBefore = recoveryDigest(await readFile(join(dirs.targetEvidence, fileKeys[1])));
  const result = await withAuthenticatedRecoverySource({ receivedRoot: dirs.publication, id: capture.id, source: sourceSha, publicKey: keys.publicKey,
    identityFile, scratchRoot: dirs.scratch, adminConnectionString: sourceAdminUrl, signal: AbortSignal.timeout(240_000), useSource: async ({ client, evidenceRoot, provenance }) => {
      assert.equal((await client.query("SHOW default_transaction_read_only")).rows[0].default_transaction_read_only, "on");
      const data = await exportTenantRecovery({ client, tenantId: tenantIds[0], source: provenance });
      const request = { tenantId: tenantIds[0], requestKey: randomUUID(), operatorSessionId: operatorSession, supportGrantId, approvalReference: "synthetic-owner-approval/recovery-probe" };
      const arguments_ = { client: target, data, request, sourceEvidenceRoot: evidenceRoot, targetEvidenceRoot: dirs.targetEvidence };
      // Commit logout after the maintenance transaction has read its catalog,
      // but before it acquires locks. A pinned SERIALIZABLE snapshot would keep
      // seeing the deleted session; current authority must instead deny it.
      const timingRequest = { ...request, requestKey: randomUUID(), operatorSessionId: timingSession };
      const timingPlan = await planTenantRecovery({ ...arguments_, request: timingRequest });
      let loggedOut = false, afterLogout;
      const timingClient = { query: async (...args) => {
        if (typeof args[0] === "string" && args[0].startsWith("LOCK TABLE") && !loggedOut) {
          await revoker.query("DELETE FROM bm_auth.sessions WHERE id=$1", [timingSession]); loggedOut = true;
          afterLogout = await captureTenantRecoveryFingerprints(revoker);
        }
        return target.query(...args);
      } };
      await assert.rejects(applyTenantRecovery({ ...arguments_, client: timingClient, request: timingRequest, approvedPlanSha256: timingPlan.sha256,
        receiptRoot: dirs.receipts, fileOwner: { uid: process.getuid(), gid: process.getgid() } }), /AUTHORIZATION_REQUIRED/u);
      assert.equal(loggedOut, true); assert.deepEqual(await captureTenantRecoveryFingerprints(target), afterLogout);
      assert.equal(await readFile(join(dirs.targetEvidence, fileKeys[0]), "utf8"), "corrupt original bytes retained for diagnosis");
      before = afterLogout;
      const plan = await planTenantRecovery(arguments_); assert.ok(plan.tables.reduce((sum, t) => sum + t.missingRows, 0) >= 5);
      assert.equal(plan.files.filter(file => file.state === "corrupt").length, 1);
      await assert.rejects(applyTenantRecovery({ ...arguments_, approvedPlanSha256: "0".repeat(64), receiptRoot: dirs.receipts, fileOwner: { uid: process.getuid(), gid: process.getgid() } }), /REAPPROVAL/u);
      // Failure after real row/file work must restore the corrupt prior bytes and
      // leave all DB scopes exactly at the before fingerprint.
      const failureClient = { query: (...args) => typeof args[0] === "string" && args[0].startsWith("INSERT INTO bm.audit_events") ? Promise.reject(new Error("SYNTHETIC_RECEIPT_FAILURE")) : target.query(...args) };
      await assert.rejects(applyTenantRecovery({ ...arguments_, client: failureClient, approvedPlanSha256: plan.sha256, receiptRoot: dirs.receipts, fileOwner: { uid: process.getuid(), gid: process.getgid() } }), /SYNTHETIC_RECEIPT_FAILURE/u);
      assert.deepEqual(await captureTenantRecoveryFingerprints(target), before);
      assert.equal(await readFile(join(dirs.targetEvidence, fileKeys[0]), "utf8"), "corrupt original bytes retained for diagnosis");
      const receipt = await applyTenantRecovery({ ...arguments_, approvedPlanSha256: plan.sha256, receiptRoot: dirs.receipts, fileOwner: { uid: process.getuid(), gid: process.getgid() } });
      assert.ok(receipt.recoveredRows >= 5); assert.equal(receipt.repairedFiles, 1); assert.equal(receipt.quarantineRetained, true);
      const after = await captureTenantRecoveryFingerprints(target); assert.equal(verifySelectiveRecovery({ before, after, tenantId: tenantIds[0] }).unaffectedTenants, 1);
      assert.equal(recoveryDigest(await readFile(join(dirs.targetEvidence, fileKeys[1]))), otherFileBefore);
      const again = await applyTenantRecovery({ ...arguments_, approvedPlanSha256: plan.sha256, receiptRoot: dirs.receipts, fileOwner: { uid: process.getuid(), gid: process.getgid() } });
      assert.equal(again.idempotentReplay, true); assert.deepEqual(await captureTenantRecoveryFingerprints(target), after);
      await assert.rejects(applyTenantRecovery({ ...arguments_, request: { ...request, approvalReference: "changed-intent" }, approvedPlanSha256: plan.sha256,
        receiptRoot: dirs.receipts, fileOwner: { uid: process.getuid(), gid: process.getgid() } }), /KEY_CHANGED_INTENT/u);
      const conflicting = structuredClone(data), row = conflicting.tables.find(table => table.name === "safe_drop_revisions").rows[0];
      row.value = row.value.replace("9007199254740993", "9007199254740994");
      const content = { ...conflicting }; delete content.sha256; conflicting.sha256 = recoveryDigest(content);
      await assert.rejects(planTenantRecovery({ ...arguments_, data: conflicting }), /EXISTING_ROW_CONFLICT/u);
      // Server commits, acknowledgement is lost: authenticated installed bytes
      // and quarantine/journal must stay, not roll back to corrupt old bytes.
      const uncertainRequest = { ...request, requestKey: randomUUID() };
      await writeFile(join(dirs.targetEvidence, fileKeys[0]), "second corrupt bytes retained after unknown commit");
      const uncertainArguments = { ...arguments_, request: uncertainRequest };
      const uncertainPlan = await planTenantRecovery(uncertainArguments);
      const lostAcknowledgement = { query: async (...args) => {
        const result = await target.query(...args);
        if (args[0] === "COMMIT") throw new Error("SYNTHETIC_COMMIT_ACKNOWLEDGEMENT_LOST");
        return result;
      } };
      await assert.rejects(applyTenantRecovery({ ...uncertainArguments, client: lostAcknowledgement, approvedPlanSha256: uncertainPlan.sha256,
        receiptRoot: dirs.receipts, fileOwner: { uid: process.getuid(), gid: process.getgid() } }), /COMMIT_ACKNOWLEDGEMENT_LOST/u);
      assert.equal((await target.query("SELECT count(*)::integer AS n FROM bm.audit_events WHERE tenant_id=$1 AND id=$2 AND action='tenant.selective_recovery.completed'", [tenantIds[0], uncertainRequest.requestKey])).rows[0].n, 1);
      assert.equal(await readFile(join(dirs.targetEvidence, fileKeys[0]), "utf8"), await readFile(join(evidenceRoot, fileKeys[0]), "utf8"));
      const retained = (await readdir(dirs.targetEvidence)).find(name => name.startsWith(`.recovery-${uncertainRequest.requestKey}-`)); assert.ok(retained);
      assert.equal(JSON.parse(await readFile(join(dirs.targetEvidence, retained, "commit-attempted.json"), "utf8")).intentSha256, uncertainPlan.intentSha256);
      assert.equal(await readFile(join(dirs.targetEvidence, retained, "quarantine", "1.original"), "utf8"), "second corrupt bytes retained after unknown commit");
      const reconciled = await applyTenantRecovery({ ...uncertainArguments, approvedPlanSha256: uncertainPlan.sha256,
        receiptRoot: dirs.receipts, fileOwner: { uid: process.getuid(), gid: process.getgid() } });
      assert.equal(reconciled.idempotentReplay, true); assert.equal(reconciled.repairedFiles, 1);
      const expiredGrantId = randomUUID();
      await target.query(`INSERT INTO bm.support_grants SELECT (jsonb_populate_record(NULL::bm.support_grants,
        to_jsonb(g)||jsonb_build_object('id',$3::uuid,'ends_at',clock_timestamp()-interval '1 second'))).* FROM bm.support_grants g WHERE tenant_id=$1 AND id=$2`, [tenantIds[0], supportGrantId, expiredGrantId]);
      await assert.rejects(authorizeTenantRecovery(target, { ...request, supportGrantId: expiredGrantId }), /AUTHORIZATION_REQUIRED/u);
      return receipt;
    } });
  const replay = await safeDrop(0, originalKey, "9007199254740993"); assert.deepEqual(replay, original, "original command must recover the saved original response");
  await runtime.query("BEGIN; SET LOCAL ROLE bm_app");
  try {
    const read = (await runtime.query("SELECT bm.get_safe_drop($1::uuid,NULL::uuid,$2::uuid,$3::uuid) AS result", [ownerSessions[0], locations[0], original.id])).rows[0].result;
    assert.equal(read.id, original.id); assert.equal(read.amount.minorUnits, "9007199254740993");
    await runtime.query("COMMIT");
  } catch (error) { await runtime.query("ROLLBACK"); throw error; }
  const created = await safeDrop(0, `new-work-${randomUUID()}`, "23456"); assert.notDeepEqual(created, original);
  assert.equal((await target.query("SELECT count(*)::integer AS n FROM bm.operation_records WHERE tenant_id=$1", [tenantIds[0]])).rows[0].n, 2);
  assert.equal((await target.query("SELECT status FROM bm.tenant_memberships WHERE tenant_id=$1 AND id=$2", [tenantIds[0], revokedMembership])).rows[0].status, "revoked");
  assert.notDeepEqual(original, otherOriginal); assert.equal((await readdir(dirs.receipts)).length, 2);
  assert.equal((await admin.query("SELECT count(*)::integer AS n FROM pg_database WHERE datname LIKE 'bm_recovery_%_test'")).rows[0].n, 0);
  console.log(`REAL SYNTHETIC TENANT RECOVERY PASSED: signed9-artifact integrity and3required-artifact age authentication; actual ${sourceMigrationInventory().head} isolated source restore+ANALYZE; missing SafeDrop/history/original receipt ${result.recoveredRows} rows; corrupt private file repaired+quarantined; other customer+shared security unchanged; rollback/idempotence/conflict/expiry/literal-star refusal; logout committed before locks denied; lost COMMIT acknowledgement preserves durable rows/files and reconciles; authorized read/original replay once/new write. Same-host rehearsal; no live recovery/RPO/RTO claim.`);
} finally {
  for (const client of clients.toReversed()) await client.end();
  if (createdDb) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  for (const role of createdRoles.toReversed()) await admin.query(`DROP ROLE ${role}`);
  await admin.end(); await rm(root, { recursive: true, force: true });
}
