import { randomUUID, createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { outageDatabase } from '../support/outage-database.mjs';
import { createOwnedDatabasePool, endOwnedDatabasePool } from '../support/owned-database-pool.js';
import type { DatabasePool } from '@bm/database';
import { writeQueryPlanEvidence } from "../support/test-evidence";
import { capturePncCandidate, configurePncSource, createDatabasePool, createTenantFoundation, discoverPnc,
  claimPncFoundationJob, settlePncFoundationJob, getPncOperationStatus, processOnePncFoundationJob, createSafeDrop, correctSafeDrop, listSafeDropRevisions,
  postPncReport, provisionIdentity, provisionTenantPrimaryOwner, resolvePncCandidate, revokeSession, createAuthDatabasePool,
  addTenantMembership, assignLocation, delegatePermission, revokePermission, createScheduleVersion, publishScheduleVersion,
  requestSupportGrant, approveOrExtendSupportGrant, revokeSupportGrant,
  type PncFields, type PncPage } from "@bm/database";

if (existsSync(".env")) process.loadEnvFile(".env");
// Retain the real 33,000-row workload and deadline while isolating it from other suites.
const isolated = outageDatabase(process.env, createDatabasePool);
const environment = isolated.environment;
// Load the real auth module during collection, like other source imports.
// The unchanged timed hooks cover fixture/database work, not cold transformation.
process.env.DATABASE_URL = environment.OUTAGE_TEST_DATABASE_URL; process.env.BM_ENV = "test";
const logoutAuthModule = await import("../../apps/web/lib/auth");
const runtime = createOwnedDatabasePool(environment.OUTAGE_TEST_DATABASE_URL ?? "");
const inspector = createOwnedDatabasePool(environment.OUTAGE_TEST_MIGRATION_DATABASE_URL ?? "");
const worker = createOwnedDatabasePool(environment.OUTAGE_TEST_WORKER_DATABASE_URL ?? "");
function physicalAuthClose(pool: DatabasePool) {
  const disconnects = new Set<Promise<void>>();
  pool.on('connect', client => {
    const ended = new Promise<void>(resolve => client.once('end', resolve));
    disconnects.add(ended); void ended.then(() => { disconnects.delete(ended); });
  });
  return async () => { await pool.end(); await Promise.all([...disconnects]); };
}
const closeModuleAuth = physicalAuthClose(logoutAuthModule.authPool());
const contractRequire = createRequire(new URL("../../packages/contracts/package.json", import.meta.url));
const Ajv = contractRequire("ajv/dist/2020.js").default;
const formats = contractRequire("ajv-formats").default;
const ajv = new Ajv({ strict: false }); formats(ajv);
const schemas = JSON.parse(readFileSync("docs/m0/contracts/schemas.json", "utf8"));
ajv.addSchema(schemas, "bm");
const candidateSchema = ajv.compile({ $ref: "bm#/$defs/IngestionCandidate" });
const reportSchema = ajv.compile({ $ref: "bm#/$defs/PncReport" });
const payloadSchema = ajv.compile({ $ref: "bm#/$defs/PncReportPayload" });
interface Fixture { tenant: string; location: string; actor: string; sessionId: string; machine: string }
let f: Fixture;
let logoutHandler: (request: Request) => Promise<Response>;
let closeLogout: () => Promise<void>;
const base = () => ({ sessionId: f.sessionId, locationId: f.location });
const fields = (minor = "9223372036854775807"): PncFields => ({ report_identifier: "SYNTHETIC-REPORT",
  machine_identifier: "SYNTHETIC-SAFE", starts_at: "2026-10-12T22:00:00Z", ends_at: "2026-10-13T22:00:00Z",
  total: { currency: "USD", minor_units: minor }, coverage_evidence: { claim: "ONE_MACHINE", source_machine_identifiers: ["SYNTHETIC-SAFE"], source_statement: null } });
const refs = [{ field: "coverage_evidence", page: 1 }, { field: "total", page: 1 }];
async function fixture(): Promise<Fixture> {
  const tenant = randomUUID(), location = randomUUID(), machine = randomUUID();
  await createTenantFoundation(runtime, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location,
    tenantName: "Synthetic MG-05", legalEntityName: "Synthetic entity", locationName: "Synthetic station", locationType: "gas_station",
    timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const actor = await provisionIdentity(runtime, { email: `mg05-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(runtime, tenant, actor);
  const sessionId = await session(actor, tenant);
  const client = await inspector.connect();
  try {
    await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    await client.query("INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,external_reference,active_from) VALUES($1,$2,$3,'Synthetic PNC Safe','SYNTHETIC-SAFE','2020-01-01')", [tenant, machine, location]);
    await client.query("INSERT INTO bm.location_pnc_reporting_policies(tenant_id,location_id,effective_from,cutoff_local_time) VALUES($1,$2,'2020-01-01','22:00')", [tenant, location]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  return { tenant, location, actor, sessionId, machine };
}
async function session(actor: string, tenant: string): Promise<string> {
  const id = randomUUID();
  await runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)", [id, actor, randomUUID(), tenant]);
  return id;
}
async function employeeCapture(window: { readonly startMs: number; readonly endMs: number } = { startMs: -3600000, endMs: 3600000 }) {
  const t = await fixture(); await configure(t);
  const employee = await provisionIdentity(runtime, { email: `r1-${randomUUID()}@example.test`, name: "Synthetic R1 employee", emailVerified: true });
  const membership = await addTenantMembership(runtime, { tenantId: t.tenant, actorUserId: t.actor, subjectUserId: employee, role: "employee", idempotencyKey: randomUUID() });
  const relation = await assignLocation(runtime, { tenantId: t.tenant, actorUserId: t.actor, membershipId: membership, locationId: t.location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  const now = Math.floor(Date.now() / 1000) * 1000;
  const start = new Date(now + window.startMs), end = new Date(now + window.endMs);
  const draft = await createScheduleVersion(runtime, { sessionId: t.sessionId, locationId: t.location, label: "Synthetic R1 responsible shift", idempotencyKey: randomUUID() });
  const schedule = await publishScheduleVersion(runtime, { sessionId: t.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    assignments: [{ employeeLocationId: relation, localDate: start.toISOString().slice(0, 10), localStartAt: start.toISOString().slice(0, 19), localEndAt: end.toISOString().slice(0, 19),
      resolvedStartAt: start.toISOString(), resolvedEndAt: end.toISOString(), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["pnc_report"], overlapApproved: false }], idempotencyKey: randomUUID() });
  const employeeSession = await session(employee, t.tenant);
  const candidate = await capturePncCandidate(runtime, { sessionId: employeeSession, locationId: t.location, evidenceId: await evidence(t), evidenceVersion: 1,
    shiftAssignmentId: schedule.assignmentIds[0], idempotencyKey: randomUUID() });
  const op = await getPncOperationStatus(runtime, { sessionId: t.sessionId, locationId: t.location, candidateId: candidate.id });
  return { t, employee, membership, relation, employeeSession, candidate, op, assignmentId: schedule.assignmentIds[0] };
}
async function evidence(target = f, purpose = "pnc_report", loc = target.location): Promise<string> {
  const id = randomUUID(), client = await inspector.connect();
  try {
    await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [target.tenant]);
    await client.query("INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id) VALUES($1,$2,$3,$4,'manual_upload','operational','clean',1,$5)", [target.tenant, id, loc, purpose, target.actor]);
    await client.query("INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id) VALUES($1,$2,1,'synthetic.pdf','application/pdf',8,$3,'local-test',$4,$5)", [target.tenant, id, "a".repeat(64), `tenants/${target.tenant}/evidence/${id}/versions/1/original`, target.actor]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  return id;
}
async function configure(target = f, expected = 0, printedIdentifier = "SYNTHETIC-SAFE") {
  return configurePncSource(runtime, { sessionId: target.sessionId, locationId: target.location, expectedVersion: expected, machineId: target.machine,
    printedIdentifier, allowMissingIdentifier: true, mappingEvidenceId: await evidence(target), mappingEvidenceVersion: 1,
    approvalNote: "Synthetic approved mapping; no genuine extraction evidence", idempotencyKey: randomUUID() });
}
async function capture(replaces?: { id: string; version: number }) {
  return capturePncCandidate(runtime, { ...base(), evidenceId: await evidence(), evidenceVersion: 1, shiftAssignmentId: null,
    overrideNote: "Synthetic owner override", replacesReportId: replaces?.id, expectedReplacedVersion: replaces?.version, idempotencyKey: randomUUID() });
}
async function resolve(id: string, version = 1, value = fields()) {
  return resolvePncCandidate(runtime, { ...base(), candidateId: id, expectedVersion: version, fields: value, fieldEvidence: refs, idempotencyKey: randomUUID() });
}
async function effects(target = f): Promise<string> {
  const tables = ["pnc_source_revisions", "pnc_candidates", "pnc_candidate_revisions", "pnc_windows", "pnc_reports", "pnc_report_heads", "audit_events", "outbox_events", "outbox_deliveries", "idempotency_records", "job_enqueue_receipts", "consumer_effects", "operation_records", "operation_record_revisions", "safe_drop_revisions", "economic_events", "business_days", "pnc_capture_authorities"];
  const result = [];
  const client = await inspector.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_queue_executor");
    for (const table of tables) result.push((await client.query(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS data FROM bm.${table} t WHERE tenant_id=$1`, [target.tenant])).rows[0]?.data);
  } finally { await client.query("ROLLBACK"); client.release(); }
  return JSON.stringify(result);
}
async function waitForBlocked(pid: number) {
  for (let i = 0; i < 100; i++) {
    if ((await inspector.query("SELECT cardinality(pg_blocking_pids($1))>0 AS blocked", [pid])).rows[0]?.blocked === true) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("Expected real PostgreSQL lock contention was not observed");
}
async function claimOperation(operationId: string, leaseSeconds = 30) {
  let claim = await claimPncFoundationJob(worker, leaseSeconds);
  while (claim.status === "claimed" && claim.job_id !== operationId) {
    await settlePncFoundationJob(worker, claim, "adapter_unavailable"); claim = await claimPncFoundationJob(worker, leaseSeconds);
  }
  expect(claim).toMatchObject({ status: "claimed", job_id: operationId }); return claim;
}
async function originToken(id: string): Promise<string> {
  const result = await runtime.query("SELECT token FROM bm_auth.sessions WHERE id=$1", [id]);
  const token: unknown = result.rows[0]?.token; if (typeof token !== "string") throw new Error("Missing synthetic session"); return token;
}
async function waitForAdvisory(key: string) {
  for (let i = 0; i < 100; i++) {
    const result = await inspector.query(`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
      AND objid=(hashtextextended($1,0)&4294967295)::oid AND classid=((hashtextextended($1,0)>>32)&4294967295)::oid) AS blocked`, [key]);
    if (result.rows[0]?.blocked === true) return;
  }
  throw new Error("Expected security commit-lock contention was not observed");
}
async function waitForDatabaseCondition(sql: string, values: readonly unknown[]) {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN; SET LOCAL ROLE bm_queue_executor");
    for (let i = 0; i < 300; i++) {
      if ((await client.query(sql, [...values])).rows[0]?.ready === true) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("Expected authoritative database condition was not reached");
  } finally { await client.query("ROLLBACK"); client.release(); }
}
describe("MG-05 Foundation — synthetic persistence, never genuine extraction", () => {
  beforeAll(async () => {
    await isolated.setup();
    f = await fixture(); await configure();
    const database = createAuthDatabasePool(environment.OUTAGE_TEST_DATABASE_URL ?? "");
    logoutHandler = logoutAuthModule.createBusinessAuthRequestHandler(logoutAuthModule.createBusinessAuth(database), database);
    closeLogout = physicalAuthClose(database);
  });
  afterAll(async () => {
    // Complete this suite's synthetic pending work before the browser worker
    // starts; no integration and browser workers share a running test fixture.
    try { while ((await processOnePncFoundationJob(worker)).status !== "idle") { /* drain */ } }
    finally {
      try {
        const closed = await Promise.allSettled([endOwnedDatabasePool(runtime), endOwnedDatabasePool(inspector), endOwnedDatabasePool(worker), closeLogout?.(), closeModuleAuth()]);
        const errors = closed.filter(result => result.status === 'rejected').map(result => result.reason);
        if (errors.length) throw new AggregateError(errors, 'PNC fixture disconnect failed');
      } finally { await isolated.close(); }
    }
  });
  it("R1 reproduction: accepted employee capture completes after originating session expiry", async () => {
    const { t, employee, employeeSession, candidate, op } = await employeeCapture();
    expect(op.state).toBe("queued");
    await inspector.query("UPDATE bm_auth.sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [employeeSession]);
    const claim = await claimOperation(op.operation_id);
    expect(claim.job_id).toBe(op.operation_id);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "succeeded", synthetic: true });
    expect((await discoverPnc(runtime, { sessionId: t.sessionId, locationId: t.location, collection: "candidate", recordId: candidate.id }))).toMatchObject({ submitted_by: employee, status: "needs_attention", processor_actor: { kind: "service" } });
    const committed = await effects(t);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "succeeded" });
    expect(await effects(t)).toBe(committed);
    await expect(getPncOperationStatus(runtime, { sessionId: employeeSession, locationId: t.location, candidateId: candidate.id })).rejects.toMatchObject({ code: "BM404" });
  });
  it("accepts a capture inside the responsible shift's grace and refuses one outside it", async () => {
    const minute = 60_000;
    // Shift ended 30 minutes ago: inside the 60-minute grace after.
    await expect(employeeCapture({ startMs: -240 * minute, endMs: -30 * minute })).resolves.toMatchObject({ candidate: { id: expect.any(String) } });
    // Shift ended 90 minutes ago: outside it.
    await expect(employeeCapture({ startMs: -240 * minute, endMs: -90 * minute })).rejects.toMatchObject({ code: "BM404" });
    // Shift starts in 20 minutes: inside the 30-minute grace before (60 once the location setting lands).
    await expect(employeeCapture({ startMs: 20 * minute, endMs: 240 * minute })).resolves.toMatchObject({ candidate: { id: expect.any(String) } });
    // Shift starts in 45 minutes: outside it.
    await expect(employeeCapture({ startMs: 45 * minute, endMs: 240 * minute })).rejects.toMatchObject({ code: "BM404" });
  });
  it("settles a queued employee capture after the responsible shift has ended, keeping the employee's attribution", async () => {
    const minute = 60_000;
    // Captured 30 minutes after the shift ended (inside the grace); the worker settles it later, off shift.
    const { t, employee, candidate, op } = await employeeCapture({ startMs: -240 * minute, endMs: -30 * minute });
    const claim = await claimOperation(op.operation_id);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "succeeded", synthetic: true });
    expect(await discoverPnc(runtime, { sessionId: t.sessionId, locationId: t.location, collection: "candidate", recordId: candidate.id }))
      .toMatchObject({ submitted_by: employee, submitted_by_name: "Synthetic R1 employee", status: "needs_attention", processor_actor: { kind: "service" } });
  });
  it("D-42 actual Better Auth sign-out deletes the login but preserves accepted capture and attribution", async () => {
    const { t, employee, employeeSession, candidate, op } = await employeeCapture();
    const token = await originToken(employeeSession), secret = process.env.BETTER_AUTH_SECRET;
    if (secret === undefined) throw new Error("Synthetic auth secret required");
    const origin = process.env.BETTER_AUTH_URL ?? "";
    const cookie = `bm.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;
    const request = (path: string, post = false) => logoutHandler(new Request(`${origin}/api/auth/${path}`, {
      method: post ? "POST" : "GET", headers: { origin, cookie, ...(post ? { "content-type": "application/json" } : {}) }, ...(post ? { body: "{}" } : {})
    }));
    expect((await (await request("get-session")).json()).user.id).toBe(employee);
    const claim = await claimOperation(op.operation_id);
    expect((await request("sign-out", true)).status).toBe(200);
    expect((await runtime.query("SELECT count(*)::integer n FROM bm_auth.sessions WHERE id=$1", [employeeSession])).rows[0]?.n).toBe(0);
    expect(await (await request("get-session")).json()).toBeNull();
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "succeeded", synthetic: true });
    const committed = await effects(t);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "succeeded" }); expect(await effects(t)).toBe(committed);
    expect(await discoverPnc(runtime, { sessionId: t.sessionId, locationId: t.location, collection: "candidate", recordId: candidate.id })).toMatchObject({ submitted_by: employee, version: 2, status: "needs_attention", processor_actor: { kind: "service" } });
    await expect(getPncOperationStatus(runtime, { sessionId: employeeSession, locationId: t.location, candidateId: candidate.id })).rejects.toMatchObject({ code: "BM404" });
  });
  it("D-42 explicit revokeSession atomically invalidates accepted capture, unlike bare deletion", async () => {
    const { t, employee, employeeSession, candidate, op } = await employeeCapture();
    const token = await originToken(employeeSession), before = await effects(t);
    expect(await revokeSession(runtime, employee, token)).toBe(true);
    expect(await revokeSession(runtime, employee, token)).toBe(false);
    const claim = await claimOperation(op.operation_id);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "quarantined", result: null, error_code: "AUTHORITY_UNAVAILABLE" }); expect(await effects(t)).toBe(before);
    expect(await getPncOperationStatus(runtime, { sessionId: t.sessionId, locationId: t.location, candidateId: candidate.id })).toMatchObject({ state: "failed", result: null, error_code: "AUTHORITY_UNAVAILABLE" });
    const client = await inspector.connect();
    try { await client.query("BEGIN; SET LOCAL ROLE bm_queue_executor");
      expect((await client.query("SELECT actor_id FROM bm_auth.pnc_capture_invalidations WHERE originating_session_id=$1", [employeeSession])).rows).toEqual([{ actor_id: employee }]);
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
  it("D-42 rolls back marker, security event and deletion together on an actual revokeSession failure", async () => {
    const { t, employee, employeeSession, op } = await employeeCapture(); const token = await originToken(employeeSession);
    const name = `r1_security_rollback_${employeeSession.replaceAll("-", "")}`;
    await inspector.query(`CREATE FUNCTION bm.${name}() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
      BEGIN IF OLD.id='${employeeSession}'::uuid THEN RAISE EXCEPTION 'Synthetic deletion failure' USING ERRCODE='40001'; END IF; RETURN OLD; END $$;
      CREATE TRIGGER ${name} BEFORE DELETE ON bm_auth.sessions FOR EACH ROW EXECUTE FUNCTION bm.${name}()`);
    const before = await effects(t);
    try { await expect(revokeSession(runtime, employee, token)).rejects.toMatchObject({ code: "40001" }); }
    finally { await inspector.query(`DROP TRIGGER ${name} ON bm_auth.sessions; DROP FUNCTION bm.${name}()`); }
    expect(await originToken(employeeSession)).toBe(token); expect(await effects(t)).toBe(before);
    expect((await runtime.query("SELECT count(*)::integer n FROM bm_auth.security_events WHERE subject_user_id=$1 AND action='session.queued_captures_invalidated'", [employee])).rows[0]?.n).toBe(0);
    expect(await settlePncFoundationJob(worker, await claimOperation(op.operation_id), "synthetic_attention")).toMatchObject({ status: "succeeded" });
  });
  it("D-42 rejects a substituted security actor and confines invalidation to its originating session", async () => {
    const { t, employee, employeeSession, assignmentId, op } = await employeeCapture(); const token = await originToken(employeeSession);
    await expect(revokeSession(runtime, t.actor, token)).rejects.toThrow("actual session owner"); expect(await originToken(employeeSession)).toBe(token);
    const otherSession = await session(employee, t.tenant);
    const candidate = await capturePncCandidate(runtime, { sessionId: otherSession, locationId: t.location, evidenceId: await evidence(t), evidenceVersion: 1, shiftAssignmentId: assignmentId, idempotencyKey: randomUUID() });
    const otherOp = await getPncOperationStatus(runtime, { sessionId: t.sessionId, locationId: t.location, candidateId: candidate.id });
    const before = await effects(t); expect(await revokeSession(runtime, employee, token)).toBe(true);
    expect(await settlePncFoundationJob(worker, await claimOperation(op.operation_id), "synthetic_attention")).toMatchObject({ status: "quarantined", error_code: "AUTHORITY_UNAVAILABLE" }); expect(await effects(t)).toBe(before);
    expect(await settlePncFoundationJob(worker, await claimOperation(otherOp.operation_id), "synthetic_attention")).toMatchObject({ status: "succeeded" });
  });
  it.each(["membership", "account", "assignment", "permission", "shift", "evidence", "source"])("R1 denies current %s authority loss with no business residue", async loss => {
    const { t, employee, membership, relation, candidate, op } = await employeeCapture();
    const client = await inspector.connect();
    try {
      await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [t.tenant]);
      if (loss === "membership") await client.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp(),version=version+1 WHERE id=$1", [membership]);
      if (loss === "account") await client.query("UPDATE bm_auth.users SET status='suspended' WHERE id=$1", [employee]);
      if (loss === "assignment") await client.query("UPDATE bm.employee_location_assignments SET status='inactive',version=version+1 WHERE id=$1", [relation]);
      if (loss === "permission") await client.query("UPDATE bm.permission_grants SET revoked_at=clock_timestamp(),version=version+1 WHERE membership_id=$1 AND feature='operations'", [membership]);
      if (loss === "shift") await client.query("UPDATE bm.shift_assignments SET state='revoked',version=version+1,revoked_at=clock_timestamp(),revoked_by_actor_id=$2 WHERE employee_location_assignment_id=$1", [relation, t.actor]);
      if (loss === "evidence") {
        await client.query("SET LOCAL ROLE bm_queue_executor");
        await client.query("UPDATE bm.evidence_objects SET status='rejected',version=version+1 WHERE id=(SELECT evidence_id FROM bm.pnc_candidates WHERE tenant_id=$1 AND id=$2)", [t.tenant, candidate.id]);
      }
      if (loss === "source") await client.query("UPDATE bm.pnc_machines SET active_until=clock_timestamp(),version=version+1 WHERE id=$1", [t.machine]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    const before = await effects(t);
    const claim = await claimPncFoundationJob(worker); expect(claim.job_id).toBe(op.operation_id);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "quarantined", error_code: "AUTHORITY_UNAVAILABLE", result: null });
    expect(await effects(t)).toBe(before);
    expect(await getPncOperationStatus(runtime, { sessionId: t.sessionId, locationId: t.location, candidateId: candidate.id })).toMatchObject({ state: "failed", result: null, error_code: "AUTHORITY_UNAVAILABLE" });
  });
  it("R1 binds capture to the original actor and tenant despite mutable session selectors", async () => {
    const { t, employee, employeeSession, candidate, op } = await employeeCapture();
    const foreign = await fixture();
    await inspector.query("UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=NULL,expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [employeeSession, foreign.tenant]);
    const claim = await claimPncFoundationJob(worker); expect(claim.job_id).toBe(op.operation_id);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "succeeded" });
    expect(await discoverPnc(runtime, { sessionId: t.sessionId, locationId: t.location, collection: "candidate", recordId: candidate.id })).toMatchObject({ submitted_by: employee, processor_actor: { kind: "service" } });
    await expect(getPncOperationStatus(runtime, { sessionId: foreign.sessionId, locationId: foreign.location, operationId: op.operation_id })).rejects.toMatchObject({ code: "BM404" });
  });
  it("R1 serializes settlement behind a winning membership revocation and leaves no partial effects", async () => {
    const { t, membership, op } = await employeeCapture();
    const claim = await claimPncFoundationJob(worker); expect(claim.job_id).toBe(op.operation_id);
    const revoker = await inspector.connect(), service = await worker.connect();
    try {
      await revoker.query("BEGIN"); await revoker.query("SELECT set_config('app.tenant_id',$1,true)", [t.tenant]);
      await revoker.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp(),version=version+1 WHERE id=$1", [membership]);
      await service.query("BEGIN; SET LOCAL ROLE bm_worker");
      const pid = Number((await service.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid);
      const pending = service.query("SELECT bm.pnc_settle_job($1,$2,$3,$4,'synthetic_attention') AS result", [claim.job_id, claim.attempt_number, claim.lease_token, claim.job_version]);
      await waitForBlocked(pid);
      const before = await effects(t);
      await revoker.query("COMMIT");
      expect((await pending).rows[0]?.result).toMatchObject({ status: "quarantined", error_code: "AUTHORITY_UNAVAILABLE", result: null });
      await service.query("COMMIT"); expect(await effects(t)).toBe(before);
    } finally { await revoker.query("ROLLBACK"); await service.query("ROLLBACK"); revoker.release(); service.release(); }
  });
  it.each(["membership", "security"])("R1 holds authority through commit when settlement wins concurrent %s invalidation", async change => {
    const { t, employee, employeeSession, membership, candidate, op } = await employeeCapture();
    const token = await originToken(employeeSession);
    const claim = await claimPncFoundationJob(worker); expect(claim.job_id).toBe(op.operation_id);
    const name = `r1_lock_${t.tenant.replaceAll("-", "")}`, gateKey = Math.floor(Math.random() * 1000000000);
    const gate = await inspector.connect(), revoker = await inspector.connect();
    await inspector.query(`CREATE FUNCTION bm.${name}() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
      BEGIN IF NEW.tenant_id='${t.tenant}'::uuid AND NEW.action='internal.pnc.synthetic.handoff.v1' THEN PERFORM pg_advisory_xact_lock(${gateKey}); END IF; RETURN NEW; END $$;
      CREATE TRIGGER ${name} BEFORE INSERT ON bm.audit_events FOR EACH ROW EXECUTE FUNCTION bm.${name}()`);
    let pending: ReturnType<typeof settlePncFoundationJob> | undefined;
    try {
      await gate.query("BEGIN"); await gate.query("SELECT pg_advisory_xact_lock($1)", [gateKey]);
      pending = settlePncFoundationJob(worker, claim, "synthetic_attention");
      // Observe the worker blocked at the effect boundary, after graph locks.
      for (let i = 0; i < 100; i++) {
        const blocked = await inspector.query("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=$1 AND NOT granted) AS blocked", [gateKey]);
        if (blocked.rows[0]?.blocked === true) break;
        if (i === 99) throw new Error("Worker never reached the real effect barrier");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      if (change === "security") {
        const revoke = revokeSession(runtime, employee, token);
        await waitForAdvisory(`pnc-capture-security:${employeeSession}`); await gate.query("COMMIT");
        expect(await pending).toMatchObject({ status: "succeeded" }); expect(await revoke).toBe(true);
      } else {
        await revoker.query("BEGIN"); await revoker.query("SELECT set_config('app.tenant_id',$1,true)", [t.tenant]);
        const pid = Number((await revoker.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid);
        const revoke = revoker.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp(),version=version+1 WHERE id=$1", [membership]);
        await waitForBlocked(pid); await gate.query("COMMIT");
        expect(await pending).toMatchObject({ status: "succeeded" }); await revoke; await revoker.query("COMMIT");
      }
      const committed = await effects(t);
      expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "succeeded" }); expect(await effects(t)).toBe(committed);
      expect(await discoverPnc(runtime, { sessionId: t.sessionId, locationId: t.location, collection: "candidate", recordId: candidate.id })).toMatchObject({ status: "needs_attention", version: 2 });
    } finally {
      await gate.query("ROLLBACK"); await revoker.query("ROLLBACK"); if (pending !== undefined) await pending;
      gate.release(); revoker.release(); await inspector.query(`DROP TRIGGER ${name} ON bm.audit_events; DROP FUNCTION bm.${name}()`);
    }
  });
  it("D-42 a winning actual security invalidation serializes the worker and prevents protected commit", async () => {
    const { t, employee, employeeSession, op } = await employeeCapture(); const token = await originToken(employeeSession);
    const claim = await claimOperation(op.operation_id), gateKey = Math.floor(Math.random() * 1000000000);
    const name = `r1_security_gate_${employeeSession.replaceAll("-", "")}`;
    const gate = await inspector.connect(), service = await worker.connect();
    await inspector.query(`CREATE FUNCTION bm.${name}() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
      BEGIN IF OLD.id='${employeeSession}'::uuid THEN PERFORM pg_advisory_xact_lock(${gateKey}); END IF; RETURN OLD; END $$;
      CREATE TRIGGER ${name} BEFORE DELETE ON bm_auth.sessions FOR EACH ROW EXECUTE FUNCTION bm.${name}()`);
    let invalidation: Promise<boolean> | undefined;
    try {
      await gate.query("BEGIN"); await gate.query("SELECT pg_advisory_xact_lock($1)", [gateKey]);
      invalidation = revokeSession(runtime, employee, token);
      let reached = false;
      for (let i = 0; i < 100; i++) {
        if ((await inspector.query("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=$1 AND NOT granted) AS blocked", [gateKey])).rows[0]?.blocked === true) { reached = true; break; }
      }
      expect(reached).toBe(true);
      await service.query("BEGIN; SET LOCAL ROLE bm_worker"); const pid = Number((await service.query("SELECT pg_backend_pid() pid")).rows[0]?.pid);
      const pending = service.query("SELECT bm.pnc_settle_job($1,$2,$3,$4,'synthetic_attention') AS result", [claim.job_id, claim.attempt_number, claim.lease_token, claim.job_version]);
      await waitForBlocked(pid); const before = await effects(t);
      await gate.query("COMMIT"); expect(await invalidation).toBe(true);
      expect((await pending).rows[0]?.result).toMatchObject({ status: "quarantined", result: null, error_code: "AUTHORITY_UNAVAILABLE" });
      await service.query("COMMIT"); expect(await effects(t)).toBe(before);
    } finally {
      await gate.query("ROLLBACK"); await service.query("ROLLBACK"); if (invalidation !== undefined) await invalidation;
      gate.release(); service.release(); await inspector.query(`DROP TRIGGER ${name} ON bm_auth.sessions; DROP FUNCTION bm.${name}()`);
    }
  });
  it.each(["actor", "tenant", "location", "evidence", "version", "operation", "action"])("R1 rejects substitution of %s in immutable accepted job identity", async substitution => {
    const { t, candidate, op } = await employeeCapture();
    const client = await inspector.connect();
    try {
      await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_queue_executor");
      const replacement = randomUUID();
      const mutations: Record<string, [string, unknown[]]> = {
        actor: ["UPDATE bm.durable_jobs SET payload=jsonb_set(payload,'{session_id}',to_jsonb($2::text)) WHERE id=$1", [op.operation_id, t.sessionId]],
        tenant: ["UPDATE bm.durable_jobs SET tenant_id=$2 WHERE id=$1", [op.operation_id, replacement]],
        location: ["UPDATE bm.durable_jobs SET location_id=NULL WHERE id=$1", [op.operation_id]],
        evidence: ["UPDATE bm.durable_jobs SET evidence_id=$2 WHERE id=$1", [op.operation_id, replacement]],
        version: ["UPDATE bm.durable_jobs SET evidence_object_version=2 WHERE id=$1", [op.operation_id]],
        operation: ["UPDATE bm.durable_jobs SET id=$2 WHERE id=$1", [op.operation_id, replacement]],
        action: ["UPDATE bm.durable_jobs SET payload=jsonb_set(payload,'{action}','\"approve\"') WHERE id=$1", [op.operation_id]]
      };
      const mutation = mutations[substitution]; if (mutation === undefined) throw new Error("Missing fixture mutation");
      await expect(client.query(mutation[0], mutation[1])).rejects.toMatchObject({ code: "55000" });
      await client.query("ROLLBACK");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    const before = await effects(t); const claim = await claimPncFoundationJob(worker); expect(claim.job_id).toBe(op.operation_id);
    expect(await effects(t)).toBe(before);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "succeeded" });
    expect((await discoverPnc(runtime, { sessionId: t.sessionId, locationId: t.location, collection: "candidate", recordId: candidate.id })).status).toBe("needs_attention");
  });
  it("uses durable leases, bounded private status, retry and post-commit acknowledgement without duplicate effects", async () => {
    const candidate = await capture();
    const queued = await getPncOperationStatus(runtime, { ...base(), candidateId: candidate.id });
    expect(queued).toMatchObject({ state: "queued", result: null, error_code: null });
    let claim = await claimPncFoundationJob(worker);
    while (claim.status === "claimed" && claim.job_id !== queued.operation_id) {
      await settlePncFoundationJob(worker, claim, "adapter_unavailable");
      claim = await claimPncFoundationJob(worker);
    }
    expect(claim).toMatchObject({ status: "claimed", job_id: queued.operation_id });
    expect((await getPncOperationStatus(runtime, { ...base(), operationId: queued.operation_id })).state).toBe("running");
    await expect(runtime.query("SELECT bm.pnc_claim_next_job(30)")).rejects.toMatchObject({ code: "42501" });
    const foreign = await fixture();
    await expect(getPncOperationStatus(runtime, { sessionId: foreign.sessionId, locationId: foreign.location, operationId: queued.operation_id })).rejects.toMatchObject({ code: "BM404" });
    await expect(getPncOperationStatus(runtime, { ...base(), operationId: randomUUID() })).rejects.toMatchObject({ code: "BM404" });
    expect(await settlePncFoundationJob(worker, { ...claim, lease_token: randomUUID() }, "synthetic_attention")).toEqual({ status: "stale" });
    expect(await settlePncFoundationJob(worker, claim, "transient_failure")).toMatchObject({ status: "retryable", error_code: "HANDOFF_RETRY" });
    expect((await getPncOperationStatus(runtime, { ...base(), candidateId: candidate.id })).state).toBe("queued");
    await waitForDatabaseCondition("SELECT clock_timestamp()>=available_at AS ready FROM bm.durable_jobs WHERE id=$1", [queued.operation_id]);
    const retry = await claimPncFoundationJob(worker);
    expect(retry).toMatchObject({ status: "claimed", job_id: queued.operation_id, attempt_number: 2 });
    const result = await settlePncFoundationJob(worker, retry, "synthetic_attention");
    expect(result).toMatchObject({ status: "succeeded", synthetic: true, result: { resource_type: "candidate", resource_id: candidate.id } });
    const committed = await effects();
    // Simulate loss of the acknowledgement after COMMIT, then redeliver twice.
    expect(await settlePncFoundationJob(worker, retry, "synthetic_attention")).toMatchObject(result);
    expect(await settlePncFoundationJob(worker, retry, "synthetic_attention")).toMatchObject(result);
    expect(await effects()).toBe(committed);
    expect((await getPncOperationStatus(runtime, { ...base(), candidateId: candidate.id })).state).toBe("needs_attention");
    const projected = await discoverPnc(runtime, { ...base(), collection: "candidate", recordId: candidate.id });
    expect(candidateSchema(projected)).toBe(true);
    expect(projected).toMatchObject({ parser_version: "synthetic-foundation-handoff-v1", processor_actor: { kind: "service" }, status: "needs_attention" });
    await resolve(candidate.id, 2);
    expect((await getPncOperationStatus(runtime, { ...base(), candidateId: candidate.id })).state).toBe("succeeded");
  });
  it("recovers a crashed lease and fails an absent adapter without a report or business handoff", async () => {
    const candidate = await capture();
    const op = await getPncOperationStatus(runtime, { ...base(), candidateId: candidate.id });
    const abandoned = await claimPncFoundationJob(worker, 1);
    expect(abandoned).toMatchObject({ job_id: op.operation_id, status: "claimed" });
    await waitForDatabaseCondition("SELECT clock_timestamp()>=lease_expires_at AS ready FROM bm.durable_jobs WHERE id=$1", [op.operation_id]);
    const recovered = await claimPncFoundationJob(worker);
    expect(recovered).toMatchObject({ job_id: op.operation_id, status: "claimed", attempt_number: 2 });
    expect(await settlePncFoundationJob(worker, abandoned, "synthetic_attention")).toEqual({ status: "stale" });
    const before = await effects();
    expect(await settlePncFoundationJob(worker, recovered, "adapter_unavailable")).toMatchObject({ status: "quarantined", error_code: "ADAPTER_NOT_CONFIGURED", synthetic: false });
    expect(await effects()).toBe(before);
    expect(await getPncOperationStatus(runtime, { ...base(), candidateId: candidate.id })).toMatchObject({ state: "failed", result: null, error_code: "ADAPTER_NOT_CONFIGURED" });
  });
  it("rechecks captured authority and evidence at settlement; expired sessions cannot see private status", async () => {
    const t = await fixture(); await configure(t);
    const candidate = await capturePncCandidate(runtime, { sessionId: t.sessionId, locationId: t.location, evidenceId: await evidence(t), evidenceVersion: 1, shiftAssignmentId: null, overrideNote: "Synthetic", idempotencyKey: randomUUID() });
    const claim = await claimPncFoundationJob(worker);
    const op = await getPncOperationStatus(runtime, { sessionId: t.sessionId, locationId: t.location, candidateId: candidate.id });
    expect(claim.job_id).toBe(op.operation_id);
    await inspector.query("UPDATE bm_auth.sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [t.sessionId]);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "succeeded", synthetic: true });
    const committed = await effects(t);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "succeeded" });
    expect(await effects(t)).toBe(committed);
    await expect(getPncOperationStatus(runtime, { sessionId: t.sessionId, locationId: t.location, candidateId: candidate.id })).rejects.toMatchObject({ code: "BM404" });
  });
  it("resolves selector-free Safe Drops, rejects forged attribution, and retains historical correction identity", async () => {
    const t = await fixture(), target = { sessionId: t.sessionId, locationId: t.location };
    const input = { ...target, occurredAt: "2026-10-12T12:00:00Z", category: "PNC Safe" as const, amount: { currency: "USD", minorUnits: "100" }, pncMachineId: null, idempotencyKey: randomUUID() };
    const created = await createSafeDrop(runtime, input);
    expect(created.pncMachineId).toBe(t.machine);
    expect(await createSafeDrop(runtime, input)).toEqual(created);
    const beforeForgery = await effects(t);
    await expect(createSafeDrop(runtime, { ...input, pncMachineId: f.machine, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM422" });
    expect(await effects(t)).toBe(beforeForgery);
    const client = await inspector.connect();
    try { await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [t.tenant]);
      await client.query("INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,active_from) VALUES($1,$2,$3,'Synthetic ambiguous','2020-01-01')", [t.tenant, randomUUID(), t.location]); await client.query("COMMIT");
    } finally { client.release(); }
    const beforeAmbiguous = await effects(t);
    await expect(createSafeDrop(runtime, { ...input, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM422" });
    expect(await effects(t)).toBe(beforeAmbiguous);
    const corrected = await correctSafeDrop(runtime, { ...input, recordId: created.id, expectedVersion: 1, amount: { currency: "USD", minorUnits: "101" }, idempotencyKey: randomUUID() });
    expect(corrected.safeDrop.pncMachineId).toBe(t.machine);
    const beforeCorrectionDenials = await effects(t);
    await expect(correctSafeDrop(runtime, { ...input, recordId: created.id, expectedVersion: 2, pncMachineId: f.machine, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM422" });
    await expect(correctSafeDrop(runtime, { ...input, recordId: created.id, expectedVersion: 1, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM409" });
    expect(await effects(t)).toBe(beforeCorrectionDenials);
    const history = await listSafeDropRevisions(runtime, { ...target, recordId: created.id });
    expect(history.items).toHaveLength(2);
    expect(history.items.map(r => r.safe_drop.pncMachineId)).toEqual([t.machine, t.machine]);
    for (const category of ["Reg Safe", "Liquid Cash"] as const) {
      expect((await createSafeDrop(runtime, { ...input, category, idempotencyKey: randomUUID() })).pncMachineId).toBeNull();
    }
    const missing = await fixture();
    const beforeMissing = await effects(missing);
    await expect(createSafeDrop(runtime, { ...input, sessionId: missing.sessionId, locationId: missing.location, occurredAt: "2010-01-01T00:00:00Z", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM422" });
    expect(await effects(missing)).toBe(beforeMissing);
    const reg = await createSafeDrop(runtime, { ...input, sessionId: missing.sessionId, locationId: missing.location, occurredAt: "2010-01-01T00:00:00Z", category: "Reg Safe", idempotencyKey: randomUUID() });
    const beforeMissingCorrection = await effects(missing);
    await expect(correctSafeDrop(runtime, { ...input, sessionId: missing.sessionId, locationId: missing.location, recordId: reg.id, expectedVersion: 1, occurredAt: "2010-01-01T00:00:00Z", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM422" });
    expect(await effects(missing)).toBe(beforeMissingCorrection);
  });
  it.each(["session", "permission"])("R1 distinguishes %s clock expiry during settlement", async expiry => {
    const { t, employee, employeeSession, membership, candidate, op } = await employeeCapture();
    const claim = await claimPncFoundationJob(worker, 2);
    expect(claim).toMatchObject({ status: "claimed", job_id: op.operation_id });
    const name = `mg05_clock_expiry_${t.tenant.replaceAll("-", "")}`, gateKey = Math.floor(Math.random() * 1000000000);
    const gate = await inspector.connect();
    // A tenant-bound privileged test trigger holds the effect path across the
    // real database expiry boundary; no production timeout or retry is changed.
    await inspector.query(`CREATE FUNCTION bm.${name}() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
      BEGIN IF NEW.tenant_id='${t.tenant}'::uuid AND NEW.action='internal.pnc.synthetic.handoff.v1' THEN PERFORM pg_advisory_xact_lock(${gateKey}); END IF; RETURN NEW; END $$;
      CREATE TRIGGER ${name} BEFORE INSERT ON bm.audit_events FOR EACH ROW EXECUTE FUNCTION bm.${name}()`);
    let pending: Promise<{ result?: Awaited<ReturnType<typeof settlePncFoundationJob>>; error?: unknown }> | undefined;
    try {
      await gate.query("BEGIN"); await gate.query("SELECT pg_advisory_xact_lock($1)", [gateKey]);
      if (expiry === "session") await inspector.query("UPDATE bm_auth.sessions SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [employeeSession]);
      else {
        const client = await inspector.connect();
        try { await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [t.tenant]);
          await client.query("UPDATE bm.permission_grants SET ends_at=clock_timestamp()+interval '1 second',version=version+1 WHERE tenant_id=$1 AND membership_id=$2 AND feature='operations'", [t.tenant, membership]); await client.query("COMMIT");
        } finally { await client.query("ROLLBACK"); client.release(); }
      }
      const before = await effects(t);
      pending = settlePncFoundationJob(worker, claim, "synthetic_attention").then(result => ({ result }), error => ({ error }));
      await waitForDatabaseCondition("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=$1 AND NOT granted) AS ready", [gateKey]);
      await waitForDatabaseCondition(expiry === "session"
        ? "SELECT clock_timestamp()>=expires_at AS ready FROM bm_auth.sessions WHERE id=$1"
        : "SELECT clock_timestamp()>=ends_at AS ready FROM bm.permission_grants WHERE membership_id=$1 AND feature='operations'", [expiry === "session" ? employeeSession : membership]);
      await gate.query("COMMIT"); const outcome = await pending;
      if (expiry === "session") {
        expect(outcome).toMatchObject({ result: { status: "succeeded", synthetic: true } });
        const committed = await effects(t); const currentSession = await session(employee, t.tenant);
        expect((await getPncOperationStatus(runtime, { sessionId: currentSession, locationId: t.location, candidateId: candidate.id })).state).toBe("needs_attention");
        expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "succeeded" }); expect(await effects(t)).toBe(committed);
      } else {
        expect(outcome).toMatchObject({ error: { code: "BM404" } }); expect(await effects(t)).toBe(before);
        await waitForDatabaseCondition("SELECT clock_timestamp()>=lease_expires_at AS ready FROM bm.durable_jobs WHERE id=$1", [op.operation_id]); const recovered = await claimOperation(op.operation_id);
        expect(await settlePncFoundationJob(worker, recovered, "synthetic_attention")).toMatchObject({ status: "quarantined", error_code: "AUTHORITY_UNAVAILABLE" }); expect(await effects(t)).toBe(before);
      }
    } finally {
      await gate.query("ROLLBACK"); if (pending !== undefined) await pending; gate.release();
      await inspector.query(`DROP TRIGGER ${name} ON bm.audit_events; DROP FUNCTION bm.${name}()`);
    }
  });
  it("fails missing and ambiguous configuration without residue or machine creation", async () => {
    const t = await fixture(), ev = await evidence(t);
    const before = await effects(t);
    await expect(capturePncCandidate(runtime, { sessionId: t.sessionId, locationId: t.location, evidenceId: ev, evidenceVersion: 1, shiftAssignmentId: null, overrideNote: "Synthetic", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM422" });
    expect(await effects(t)).toBe(before);
    const client = await inspector.connect();
    try { await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [t.tenant]);
      await client.query("INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,active_from) VALUES($1,$2,$3,'Ambiguous synthetic safe','2020-01-01')", [t.tenant, randomUUID(), t.location]);
      await client.query("COMMIT"); } finally { client.release(); }
    await expect(configure(t)).rejects.toMatchObject({ code: "BM422" });
    expect(await effects(t)).toBe(before);
  });
  it("rejects forged configuration machine references and wrong evidence tenant/purpose/version", async () => {
    const foreign = await fixture();
    const mapping = await evidence();
    const before = await effects();
    await expect(configurePncSource(runtime, { ...base(), expectedVersion: 1, machineId: foreign.machine, printedIdentifier: "Forged", allowMissingIdentifier: true,
      mappingEvidenceId: mapping, mappingEvidenceVersion: 1, approvalNote: "Forged", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM422" });
    for (const [ev, version] of [[await evidence(foreign), 1], [await evidence(f, "pos_report"), 1], [await evidence(), 2]] as const) {
      await expect(capturePncCandidate(runtime, { ...base(), evidenceId: ev, evidenceVersion: version, shiftAssignmentId: null, overrideNote: "Synthetic", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM404" });
    }
    expect(await effects()).toBe(before);
  });
  it("deduplicates evidence-bound identities and enforces current same-key payload identity", async () => {
    const input = { ...base(), evidenceId: await evidence(), evidenceVersion: 1, shiftAssignmentId: null, overrideNote: "Synthetic", idempotencyKey: randomUUID() };
    const c = await capturePncCandidate(runtime, input); expect(candidateSchema(c), ajv.errorsText(candidateSchema.errors)).toBe(true);
    const before = await effects();
    expect(await capturePncCandidate(runtime, input)).toEqual(c); expect(await effects()).toBe(before);
    expect((await capturePncCandidate(runtime, { ...input, idempotencyKey: randomUUID() })).id).toBe(c.id);
    const after = await effects();
    await expect(capturePncCandidate(runtime, { ...input, overrideNote: "Changed" })).rejects.toMatchObject({ code: "BM409" });
    expect(await effects()).toBe(after);
    await expect(postPncReport(runtime, { ...base(), candidateId: c.id, expectedVersion: 1, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM409" });
    expect(await effects()).toBe(after);
  });
  it("retains Needs Attention for source, currency, interval, partial coverage and unreadable totals", async () => {
    for (const [value, reason] of [
      [{ ...fields(), machine_identifier: "CONTRADICTORY" }, "source_conflict"],
      [{ ...fields(), total: { currency: "EUR", minor_units: "0" } }, "currency_mismatch"],
      [{ ...fields(), starts_at: null }, "missing_interval"],
      [{ ...fields(), ends_at: "2026-10-13T21:59:59Z" }, "interval_mismatch"],
      [{ ...fields(), total: null }, "unreadable_total"],
      [{ ...fields(), coverage_evidence: { ...fields().coverage_evidence, claim: "PARTIAL" as const } }, "partial_machine_coverage"]
    ] as const) {
      const c = await capture(), r = await resolve(c.id, 1, value);
      expect(r.status).toBe("needs_attention"); expect(r.validation_reasons).toContain(reason);
      expect(candidateSchema(r), ajv.errorsText(candidateSchema.errors)).toBe(true);
      const before = await effects();
      await expect(postPncReport(runtime, { ...base(), candidateId: c.id, expectedVersion: r.version, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM409" });
      expect(await effects()).toBe(before);
    }
  });
  it("rejects fractional, signed, numeric, over-bound money and extra authority fields", async () => {
    const c = await capture();
    for (const minor of ["1.5", "-1", "01", "9223372036854775808"]) {
      const before = await effects();
      await expect(resolve(c.id, 1, fields(minor))).rejects.toMatchObject({ code: "BM422" });
      expect(await effects()).toBe(before);
    }
    const before = await effects();
    await expect(resolvePncCandidate(runtime, { ...base(), candidateId: c.id, expectedVersion: 1,
      fields: { ...fields(), tenant_id: randomUUID() } as PncFields, fieldEvidence: refs, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM422" });
    expect(await effects()).toBe(before);
  });
  it("posts exact immutable report revisions with one genuine concurrent replacement winner", async () => {
    const c = await capture(), r = await resolve(c.id);
    const command = { ...base(), candidateId: c.id, expectedVersion: r.version, idempotencyKey: randomUUID() };
    const p = await postPncReport(runtime, command); expect(reportSchema(p), ajv.errorsText(reportSchema.errors)).toBe(true);
    expect(p.machine_total.minor_units).toBe("9223372036854775807");
    const beforeReplay = await effects(); expect(await postPncReport(runtime, command)).toEqual(p); expect(await effects()).toBe(beforeReplay);
    const a = await capture(p), b = await capture(p); await resolve(a.id, 1, fields("0")); await resolve(b.id, 1, fields("1"));
    const before = JSON.parse(await effects()) as unknown[][];
    const outcomes = await Promise.allSettled([a, b].map(item => postPncReport(runtime, { ...base(), candidateId: item.id, expectedVersion: 2, idempotencyKey: randomUUID() })));
    expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1); expect(outcomes.filter(o => o.status === "rejected")).toHaveLength(1);
    const rejected = outcomes.find(o => o.status === "rejected"); expect(rejected).toMatchObject({ reason: { code: "BM409" } });
    const after = JSON.parse(await effects()) as unknown[][];
    expect(after[4]?.length).toBe((before[4]?.length ?? 0) + 1); expect(after[6]?.length).toBe((before[6]?.length ?? 0) + 1);
    expect(after[7]?.length).toBe((before[7]?.length ?? 0) + 1); expect(after[9]?.length).toBe((before[9]?.length ?? 0) + 1);
    expect(await discoverPnc(runtime, { ...base(), collection: "report", recordId: p.id })).toEqual(p);
    const history = await discoverPnc(runtime, { ...base(), collection: "report_history", recordId: p.id }) as PncPage;
    expect(history.items).toHaveLength(2);
    const client = await inspector.connect();
    let ev;
    try { await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_queue_executor");
      ev = await client.query("SELECT payload FROM bm.outbox_events WHERE tenant_id=$1 AND event_type='pnc.report.posted.v1'", [f.tenant]);
    } finally { await client.query("ROLLBACK"); client.release(); }
    for (const row of ev.rows) { expect(payloadSchema(row.payload), ajv.errorsText(payloadSchema.errors)).toBe(true); expect(JSON.stringify(row.payload)).not.toContain("minor_units"); }
  });
  it("bounds discovery, preserves the page snapshot and denies forged location/resources", async () => {
    const first = await discoverPnc(runtime, { ...base(), collection: "candidates", limit: 2 }) as PncPage;
    expect(first.items).toHaveLength(2); expect(first.next_id).not.toBeNull();
    const next = await discoverPnc(runtime, { ...base(), collection: "candidates", limit: 2, afterId: first.next_id ?? undefined, asOf: first.as_of, authority: first.authority }) as PncPage;
    expect(next.items).toHaveLength(2); expect(next.as_of).toBe(first.as_of);
    await expect(discoverPnc(runtime, { ...base(), collection: "candidates", limit: 101 })).rejects.toMatchObject({ code: "BM422" });
    await expect(discoverPnc(runtime, { ...base(), collection: "candidate", recordId: randomUUID() })).rejects.toMatchObject({ code: "BM404" });
    await expect(discoverPnc(runtime, { ...base(), locationId: randomUUID(), collection: "candidates" })).rejects.toMatchObject({ code: "BM404" });
  });
  it("enforces installed forced RLS, immutable history, narrow ACLs, executor ownership and search paths", async () => {
    const tables = await inspector.query("SELECT relname,relrowsecurity,relforcerowsecurity,has_table_privilege('bm_app',oid,'SELECT,INSERT,UPDATE,DELETE') app,has_table_privilege('bm_worker',oid,'SELECT,INSERT,UPDATE,DELETE') worker FROM pg_class WHERE relnamespace='bm'::regnamespace AND relkind='r' AND relname LIKE 'pnc_%' AND relname<>'pnc_machines'");
    expect(tables.rows.map(row=>row.relname).sort()).toEqual(["pnc_comparison_epochs","pnc_comparison_requests","pnc_comparison_runs","pnc_comparison_heads","pnc_candidates","pnc_candidate_revisions","pnc_capture_authorities","pnc_image_extractions","pnc_report_heads","pnc_reports","pnc_site_settings","pnc_source_revisions","pnc_windows","pnc_auto_post_settings","pnc_auto_posts","pnc_receipts","pnc_day_reasons","pnc_cashier_links"].sort()); for (const row of tables.rows) { expect(row.relrowsecurity).toBe(true); expect(row.relforcerowsecurity).toBe(true); expect(row.app).toBe(false); expect(row.worker).toBe(false); }
    const functions = await inspector.query("SELECT proname,pronargs,proowner::regrole::text owner,proconfig,has_function_privilege('bm_app',oid,'EXECUTE') app,has_function_privilege('bm_worker',oid,'EXECUTE') worker,EXISTS(SELECT 1 FROM aclexplode(proacl) a WHERE grantee=0) public FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname LIKE 'pnc_%'");
    // 34 before D-47; migration 117 adds the six executor-only pnc_auto_post_* functions.
    // Migration 155 adds pnc_receipt_drops (executor only) and the dated pnc_receipt_submit overload (bm_app).
    // Migration 196 (audit FIN-E) adds pnc_day_dropped and pnc_reason_fits (executor only) and the pnc_reason_save
    // overload that checks the difference shown (bm_app).
    // Migration 213 (F05/F06) adds pnc_comparison (executor only) and the pnc_reason_save overload that checks the
    // comparison shown; the 6-argument overload is no longer granted to bm_app.
    // Migration 218 (CP19) adds pnc_reason_commit_check, the commit-time check of a saved reason's comparison.
    // Migration 274 (owner, 19 Dec 2026) adds pnc_drop_day, pnc_drop_at, pnc_day_month_guard, pnc_day_likely and
    // pnc_drop_change (executor only) and pnc_receipt_correct (bm_app).
    // Migration 276 (owner, 20 Dec 2026) adds pnc_day_not_used and pnc_day_not_used_undo (bm_app) and the trigger
    // function pnc_not_used_drop_alert (executor only).
    expect(functions.rows).toHaveLength(77);
    for (const row of functions.rows) { expect(row.owner).toBe("bm_queue_executor"); expect(row.proconfig).toContain("search_path=pg_catalog"); expect(row.worker).toBe(["pnc_comparison_claim","pnc_comparison_settle","pnc_claim_next_job","pnc_settle_job","pnc_image_source","pnc_settle_image"].includes(row.proname)); expect(row.public).toBe(false); expect(row.app).toBe(!(row.proname === "pnc_reason_save" && row.pronargs === 6) && ["pnc_comparison_enqueue", "pnc_comparison_read", "pnc_configure", "pnc_capture", "pnc_resolve_candidate", "pnc_post_report", "pnc_discover", "pnc_operation_status", "pnc_candidate_operation", "pnc_site_settings",
      // PNC by day (migration 139).
      "pnc_receipt_submit", "pnc_receipt_read", "pnc_receipt_send", "pnc_receipt_type", "pnc_receipt_correct", "pnc_day_not_used", "pnc_day_not_used_undo", "pnc_reason_save", "pnc_month_read", "pnc_day_read", "pnc_setup_read", "pnc_setup_save"].includes(row.proname)); }
    await expect(runtime.query("SELECT bm.pnc_single_safe($1,$2,clock_timestamp())", [f.tenant, f.location])).rejects.toMatchObject({ code: "42501" });
    await expect(runtime.query("SELECT bm.pnc_worker_context($1)", [randomUUID()])).rejects.toMatchObject({ code: "42501" });
    await expect(worker.query("SELECT bm.pnc_worker_context($1)", [randomUUID()])).rejects.toMatchObject({ code: "42501" });
    await expect(runtime.query("SELECT * FROM bm.pnc_capture_authorities")).rejects.toMatchObject({ code: "42501" });
    await expect(worker.query("SELECT * FROM bm.pnc_capture_authorities")).rejects.toMatchObject({ code: "42501" });
    await expect(runtime.query("SELECT * FROM bm_auth.pnc_capture_invalidations")).rejects.toMatchObject({ code: "42501" });
    await expect(worker.query("SELECT * FROM bm_auth.pnc_capture_invalidations")).rejects.toMatchObject({ code: "42501" });
    const security = await inspector.query("SELECT relrowsecurity,relforcerowsecurity,relowner::regrole::text owner FROM pg_class WHERE oid='bm_auth.pnc_capture_invalidations'::regclass");
    expect(security.rows[0]).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
    const client = await inspector.connect();
    try { await client.query("BEGIN"); await client.query("GRANT UPDATE ON bm.pnc_source_revisions TO bm_queue_executor"); await client.query("SET LOCAL ROLE bm_queue_executor");
      await expect(client.query("UPDATE bm.pnc_source_revisions SET printed_identifier='rewrite' WHERE tenant_id=$1", [f.tenant])).rejects.toMatchObject({ code: "55000" });
    } finally { await client.query("ROLLBACK"); client.release(); }
    const captureClient = await inspector.connect();
    try { await captureClient.query("BEGIN; GRANT UPDATE ON bm.pnc_capture_authorities TO bm_queue_executor; SET LOCAL ROLE bm_queue_executor");
      await expect(captureClient.query("UPDATE bm.pnc_capture_authorities SET actor_id=$2 WHERE tenant_id=$1", [f.tenant, randomUUID()])).rejects.toMatchObject({ code: "55000" });
    } finally { await captureClient.query("ROLLBACK"); captureClient.release(); }
    const securityClient = await inspector.connect();
    try { await securityClient.query("BEGIN; GRANT UPDATE ON bm_auth.pnc_capture_invalidations TO bm_queue_executor; SET LOCAL ROLE bm_queue_executor");
      await expect(securityClient.query("UPDATE bm_auth.pnc_capture_invalidations SET actor_id=$1", [randomUUID()])).rejects.toMatchObject({ code: "55000" });
    } finally { await securityClient.query("ROLLBACK"); securityClient.release(); }
  });
  it("rechecks delegated manager authority on replay after permission revocation without residue", async () => {
    const user = await provisionIdentity(runtime, { email: `mg05-manager-${randomUUID()}@example.test`, name: "Synthetic manager", emailVerified: true });
    const member = await addTenantMembership(runtime, { tenantId: f.tenant, actorUserId: f.actor, subjectUserId: user, role: "manager", idempotencyKey: randomUUID() });
    await assignLocation(runtime, { tenantId: f.tenant, actorUserId: f.actor, membershipId: member, locationId: f.location, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    const grant = await delegatePermission(runtime, { tenantId: f.tenant, actorUserId: f.actor, subjectMembershipId: member,
      grant: { locationId: f.location, feature: "operations", actions: ["view", "approve"], fields: ["operations.*"], canDelegate: false }, idempotencyKey: randomUUID() });
    const input = { ...base(), sessionId: await session(user, f.tenant), evidenceId: await evidence(), evidenceVersion: 1, shiftAssignmentId: null, overrideNote: "Synthetic manager", idempotencyKey: randomUUID() };
    const candidate = await capturePncCandidate(runtime, input);
    await revokePermission(runtime, { tenantId: f.tenant, actorUserId: f.actor, grantId: grant, expectedVersion: 1, idempotencyKey: randomUUID() });
    const before = await effects(); await expect(capturePncCandidate(runtime, input)).rejects.toMatchObject({ code: "BM404" }); expect(await effects()).toBe(before);
    const operation = await getPncOperationStatus(runtime, { ...base(), candidateId: candidate.id });
    const claim = await claimOperation(operation.operation_id);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "quarantined", error_code: "AUTHORITY_UNAVAILABLE" });
    expect(await effects()).toBe(before);
  });
  it.each(["revocation", "expiry"])("limits READ_ONLY/FULL support and rejects grant %s on replay and settlement", async loss => {
    const user = await provisionIdentity(runtime, { email: `mg05-support-${randomUUID()}@example.test`, name: "Synthetic support", emailVerified: true });
    await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)", [user]);
    const supportSession = await session(user, f.tenant);
    await runtime.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL WHERE id=$1", [supportSession]);
    for (const mode of ["READ_ONLY", "FULL"] as const) {
      const startsAt = new Date(Date.now() - 1000).toISOString(), endsAt = new Date(Date.now() + (loss === "expiry" ? 1000 : 3600000)).toISOString();
      const actions = mode === "READ_ONLY" ? ["view"] as const : ["view", "approve"] as const;
      const requested = await requestSupportGrant(runtime, { sessionId: supportSession, administratorId: user, locationIds: [f.location],
        recordTypes: ["operations"], mode, actions, fields: ["operations.*"], startsAt, endsAt, idempotencyKey: randomUUID() });
      const grant = await approveOrExtendSupportGrant(runtime, { sessionId: f.sessionId, grantId: requested.id, expectedVersion: requested.version,
        recordTypes: ["operations"], mode, actions, fields: ["operations.*"], startsAt, endsAt, idempotencyKey: randomUUID() });
      await runtime.query("UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=$3 WHERE id=$1", [supportSession, f.tenant, grant.id]);
      const context = { sessionId: supportSession, supportGrantId: grant.id, locationId: f.location };
      expect((await discoverPnc(runtime, { ...context, collection: "candidates", limit: 1 }) as PncPage).items).toHaveLength(1);
      const input = { ...context, evidenceId: await evidence(), evidenceVersion: 1, shiftAssignmentId: null, overrideNote: "Synthetic scoped support", idempotencyKey: randomUUID() };
      const before = await effects();
      let supportCandidate: string | undefined;
      if (mode === "READ_ONLY") { await expect(capturePncCandidate(runtime, input)).rejects.toMatchObject({ code: "BM404" }); expect(await effects()).toBe(before); }
      else { const candidate = await capturePncCandidate(runtime, input); expect(candidate.submitted_by).toBe(user); supportCandidate = candidate.id; }
      await expect(discoverPnc(runtime, { ...context, locationId: randomUUID(), collection: "candidates" })).rejects.toMatchObject({ code: "BM404" });
      if (loss === "revocation") await revokeSupportGrant(runtime, { sessionId: f.sessionId, grantId: grant.id, expectedVersion: grant.version, idempotencyKey: randomUUID() });
      else await waitForDatabaseCondition("SELECT clock_timestamp()>=ends_at AS ready FROM bm.support_grants WHERE id=$1", [grant.id]);
      const revoked = await effects();
      await expect(capturePncCandidate(runtime, input)).rejects.toMatchObject({ code: "BM404" }); expect(await effects()).toBe(revoked);
      if (mode === "FULL") {
        if (supportCandidate === undefined) throw new Error("Missing accepted support capture");
        const operation = await getPncOperationStatus(runtime, { ...base(), candidateId: supportCandidate });
        const claim = await claimOperation(operation.operation_id);
        expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "quarantined", error_code: "AUTHORITY_UNAVAILABLE" });
        expect(await effects()).toBe(revoked);
      }
      await runtime.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL,selected_support_grant_id=NULL WHERE id=$1", [supportSession]);
    }
  });
  it("uses natural first/later keyset plans on 3000 synthetic evidence-bound identities", async () => {
    const otherLocation = randomUUID(), otherMachine = randomUUID();
    const client = await inspector.connect();
    try {
      await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [f.tenant]);
      await client.query("INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff) SELECT tenant_id,$2,legal_entity_id,'Synthetic other plan location',location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff FROM bm.locations WHERE tenant_id=$1 AND id=$3", [f.tenant, otherLocation, f.location]);
      await client.query("INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,external_reference,active_from) VALUES($1,$2,$3,'Synthetic other safe','SYNTHETIC-OTHER-SAFE','2020-01-01')", [f.tenant, otherMachine, otherLocation]);
      await client.query("COMMIT");
      await configure({ ...f, location: otherLocation, machine: otherMachine },0,"SYNTHETIC-OTHER-SAFE");
      await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [f.tenant]);
      await client.query("CREATE TEMP TABLE mg05_plan_ids ON COMMIT DROP AS SELECT n,gen_random_uuid() AS id,gen_random_uuid() AS evidence,CASE WHEN n<=3000 THEN $1::uuid ELSE $2::uuid END AS location FROM generate_series(1,33000) n", [f.location, otherLocation]);
      await client.query("INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id) SELECT $1,evidence,location,'pnc_report','manual_upload','operational','clean',1,$2 FROM mg05_plan_ids", [f.tenant, f.actor]);
      // Keep all 33,000 constraint-checked evidence versions while bounding each
      // setup statement by the same batch size as the candidate fixture below.
      for (let first = 1; first <= 33000; first += 1000) {
        await client.query("INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id) SELECT $1,evidence,1,'synthetic.pdf','application/pdf',8,$2,'local-test','tenants/'||($1::uuid)::text||'/evidence/'||evidence||'/versions/1/original',$3 FROM mg05_plan_ids WHERE n BETWEEN $4 AND $5", [f.tenant, "a".repeat(64), f.actor, first, first + 999]);
      }
      expect((await client.query("SELECT count(*)::int AS count FROM bm.evidence_object_versions v JOIN mg05_plan_ids i ON i.evidence=v.evidence_id WHERE v.tenant_id=$1 AND v.object_version=1", [f.tenant])).rows[0]?.count).toBe(33000);
      await client.query("GRANT SELECT ON mg05_plan_ids TO bm_queue_executor"); await client.query("SET LOCAL ROLE bm_queue_executor");
      for (let first = 1; first <= 33000; first += 1000) {
        await client.query("INSERT INTO bm.pnc_candidates SELECT $1,id,location,1,evidence,1,$2,$3,clock_timestamp()-interval '1 day',NULL,NULL,NULL,'Synthetic plan fixture' FROM mg05_plan_ids WHERE n BETWEEN $4 AND $5", [f.tenant, "a".repeat(64), f.actor, first, first + 999]);
        await client.query("INSERT INTO bm.pnc_candidate_revisions SELECT $1,i.id,1,r.status,r.fields,r.field_evidence,r.validation_reasons,$2,'user',NULL,r.parser_version,r.schema_version,gen_random_uuid(),NULL,clock_timestamp()-interval '1 day' FROM mg05_plan_ids i CROSS JOIN LATERAL(SELECT * FROM bm.pnc_candidate_revisions WHERE tenant_id=$1 AND version=1 LIMIT 1) r WHERE i.n BETWEEN $3 AND $4", [f.tenant, f.actor, first, first + 999]);
      }
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    await inspector.query("ANALYZE bm.pnc_candidates; ANALYZE bm.pnc_candidate_revisions");
    const reader = await inspector.connect();
    const plans = [];
    try {
      await reader.query("BEGIN"); await reader.query("SET LOCAL ROLE bm_queue_executor");
      const middle = (await reader.query("SELECT id FROM bm.pnc_candidates WHERE tenant_id=$1 AND location_id=$2 ORDER BY id OFFSET 1500 LIMIT 1", [f.tenant, f.location])).rows[0]?.id;
      for (const after of [null, middle]) {
        const plan = (await reader.query("EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) SELECT c.id,r.version FROM bm.pnc_candidates c JOIN LATERAL(SELECT version FROM bm.pnc_candidate_revisions WHERE tenant_id=c.tenant_id AND candidate_id=c.id AND recorded_at<=$4::timestamptz ORDER BY version DESC LIMIT 1) r ON true WHERE c.tenant_id=$1 AND c.location_id=$2 AND c.submitted_at<=$4::timestamptz AND ($3::uuid IS NULL OR c.id>$3) ORDER BY c.id LIMIT 26", [f.tenant, f.location, after, new Date().toISOString()])).rows;
        expect(JSON.stringify(plan)).toContain("pnc_candidates_discovery"); plans.push(plan);
      }
    } finally { await reader.query("ROLLBACK"); reader.release(); }
    writeQueryPlanEvidence({ synthetic: true, fixture_identities: 33000, target_location_identities: 3000, plans });
  });
});
