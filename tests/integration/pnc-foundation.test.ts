import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeQueryPlanEvidence } from "../support/test-evidence";
import { capturePncCandidate, configurePncSource, createDatabasePool, createTenantFoundation, discoverPnc,
  claimPncFoundationJob, settlePncFoundationJob, getPncOperationStatus, processOnePncFoundationJob, createSafeDrop, correctSafeDrop, listSafeDropRevisions,
  postPncReport, provisionIdentity, provisionTenantPrimaryOwner, resolvePncCandidate,
  addTenantMembership, assignLocation, delegatePermission, revokePermission,
  requestSupportGrant, approveOrExtendSupportGrant, revokeSupportGrant,
  type PncFields, type PncPage } from "@bm/database";

if (existsSync(".env")) process.loadEnvFile(".env");
const runtime = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspector = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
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
async function configure(target = f, expected = 0) {
  return configurePncSource(runtime, { sessionId: target.sessionId, locationId: target.location, expectedVersion: expected, machineId: target.machine,
    printedIdentifier: "SYNTHETIC-SAFE", allowMissingIdentifier: true, mappingEvidenceId: await evidence(target), mappingEvidenceVersion: 1,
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
  const tables = ["pnc_source_revisions", "pnc_candidates", "pnc_candidate_revisions", "pnc_windows", "pnc_reports", "pnc_report_heads", "audit_events", "outbox_events", "outbox_deliveries", "idempotency_records", "job_enqueue_receipts", "consumer_effects", "operation_records", "operation_record_revisions", "safe_drop_revisions", "economic_events", "business_days"];
  const result = [];
  const client = await inspector.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_queue_executor");
    for (const table of tables) result.push((await client.query(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS data FROM bm.${table} t WHERE tenant_id=$1`, [target.tenant])).rows[0]?.data);
  } finally { await client.query("ROLLBACK"); client.release(); }
  return JSON.stringify(result);
}
describe("MG-05 Foundation — synthetic persistence, never genuine extraction", () => {
  beforeAll(async () => { f = await fixture(); await configure(); });
  afterAll(async () => {
    // Complete this suite's synthetic pending work before the browser worker
    // starts; no integration and browser workers share a running test fixture.
    try { while ((await processOnePncFoundationJob(worker)).status !== "idle") { /* drain */ } }
    finally { await Promise.all([runtime.end(), inspector.end(), worker.end()]); }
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
    await new Promise(resolve => setTimeout(resolve, 1100));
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
    await new Promise(resolve => setTimeout(resolve, 1100));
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
    const before = await effects(t);
    expect(await settlePncFoundationJob(worker, claim, "synthetic_attention")).toMatchObject({ status: "quarantined", error_code: "AUTHORITY_UNAVAILABLE" });
    expect(await effects(t)).toBe(before);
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
  it("rolls back all success effects if capture authority expires during settlement, then recovers the lease safely", async () => {
    const t = await fixture(); await configure(t);
    const candidate = await capturePncCandidate(runtime, { sessionId: t.sessionId, locationId: t.location,
      evidenceId: await evidence(t), evidenceVersion: 1, shiftAssignmentId: null, overrideNote: "Synthetic clock race", idempotencyKey: randomUUID() });
    const op = await getPncOperationStatus(runtime, { sessionId: t.sessionId, locationId: t.location, candidateId: candidate.id });
    const claim = await claimPncFoundationJob(worker, 1);
    expect(claim).toMatchObject({ status: "claimed", job_id: op.operation_id });
    const name = `mg05_clock_expiry_${t.tenant.replaceAll("-", "")}`;
    // A tenant-bound privileged test trigger holds the effect path across the
    // real database expiry boundary; no production timeout or retry is changed.
    await inspector.query(`CREATE FUNCTION bm.${name}() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
      BEGIN IF NEW.tenant_id='${t.tenant}'::uuid AND NEW.action='internal.pnc.synthetic.handoff.v1' THEN PERFORM pg_sleep(0.4); END IF; RETURN NEW; END $$;
      CREATE TRIGGER ${name} BEFORE INSERT ON bm.audit_events FOR EACH ROW EXECUTE FUNCTION bm.${name}()`);
    try {
      const before = await effects(t);
      await inspector.query("UPDATE bm_auth.sessions SET expires_at=clock_timestamp()+interval '0.2 seconds' WHERE id=$1", [t.sessionId]);
      await expect(settlePncFoundationJob(worker, claim, "synthetic_attention")).rejects.toMatchObject({ code: "BM404" });
      expect(await effects(t)).toBe(before);
      const currentSession = await session(t.actor, t.tenant);
      expect((await getPncOperationStatus(runtime, { sessionId: currentSession, locationId: t.location, candidateId: candidate.id })).state).toBe("running");
      await new Promise(resolve => setTimeout(resolve, 1100));
      const recovered = await claimPncFoundationJob(worker);
      expect(recovered).toMatchObject({ status: "claimed", job_id: op.operation_id, attempt_number: 2 });
      expect(await settlePncFoundationJob(worker, recovered, "synthetic_attention")).toMatchObject({ status: "quarantined", error_code: "AUTHORITY_UNAVAILABLE" });
      expect(await effects(t)).toBe(before);
      expect((await getPncOperationStatus(runtime, { sessionId: currentSession, locationId: t.location, candidateId: candidate.id })).state).toBe("failed");
    } finally {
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
    expect(tables.rows).toHaveLength(6); for (const row of tables.rows) { expect(row.relrowsecurity).toBe(true); expect(row.relforcerowsecurity).toBe(true); expect(row.app).toBe(false); expect(row.worker).toBe(["pnc_claim_next_job","pnc_settle_job"].includes(row.proname)); }
    const functions = await inspector.query("SELECT proname,proowner::regrole::text owner,proconfig,has_function_privilege('bm_app',oid,'EXECUTE') app,has_function_privilege('bm_worker',oid,'EXECUTE') worker,EXISTS(SELECT 1 FROM aclexplode(proacl) a WHERE grantee=0) public FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname LIKE 'pnc_%'");
    for (const row of functions.rows) { expect(row.owner).toBe("bm_queue_executor"); expect(row.proconfig).toContain("search_path=pg_catalog"); expect(row.worker).toBe(["pnc_claim_next_job","pnc_settle_job"].includes(row.proname)); expect(row.public).toBe(false); expect(row.app).toBe(["pnc_configure", "pnc_capture", "pnc_resolve_candidate", "pnc_post_report", "pnc_discover", "pnc_operation_status", "pnc_candidate_operation"].includes(row.proname)); }
    await expect(runtime.query("SELECT bm.pnc_single_safe($1,$2,clock_timestamp())", [f.tenant, f.location])).rejects.toMatchObject({ code: "42501" });
    const client = await inspector.connect();
    try { await client.query("BEGIN"); await client.query("GRANT UPDATE ON bm.pnc_source_revisions TO bm_queue_executor"); await client.query("SET LOCAL ROLE bm_queue_executor");
      await expect(client.query("UPDATE bm.pnc_source_revisions SET printed_identifier='rewrite' WHERE tenant_id=$1", [f.tenant])).rejects.toMatchObject({ code: "55000" });
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
  it("rechecks delegated manager authority on replay after permission revocation without residue", async () => {
    const user = await provisionIdentity(runtime, { email: `mg05-manager-${randomUUID()}@example.test`, name: "Synthetic manager", emailVerified: true });
    const member = await addTenantMembership(runtime, { tenantId: f.tenant, actorUserId: f.actor, subjectUserId: user, role: "manager", idempotencyKey: randomUUID() });
    await assignLocation(runtime, { tenantId: f.tenant, actorUserId: f.actor, membershipId: member, locationId: f.location, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    const grant = await delegatePermission(runtime, { tenantId: f.tenant, actorUserId: f.actor, subjectMembershipId: member,
      grant: { locationId: f.location, feature: "operations", actions: ["view", "approve"], fields: ["operations.*"], canDelegate: false }, idempotencyKey: randomUUID() });
    const input = { ...base(), sessionId: await session(user, f.tenant), evidenceId: await evidence(), evidenceVersion: 1, shiftAssignmentId: null, overrideNote: "Synthetic manager", idempotencyKey: randomUUID() };
    await capturePncCandidate(runtime, input);
    await revokePermission(runtime, { tenantId: f.tenant, actorUserId: f.actor, grantId: grant, expectedVersion: 1, idempotencyKey: randomUUID() });
    const before = await effects(); await expect(capturePncCandidate(runtime, input)).rejects.toMatchObject({ code: "BM404" }); expect(await effects()).toBe(before);
  });
  it("limits READ_ONLY/FULL support and rejects grant revocation on command replay", async () => {
    const user = await provisionIdentity(runtime, { email: `mg05-support-${randomUUID()}@example.test`, name: "Synthetic support", emailVerified: true });
    await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)", [user]);
    const supportSession = await session(user, f.tenant);
    await runtime.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL WHERE id=$1", [supportSession]);
    for (const mode of ["READ_ONLY", "FULL"] as const) {
      const startsAt = new Date(Date.now() - 1000).toISOString(), endsAt = new Date(Date.now() + 3600000).toISOString();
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
      if (mode === "READ_ONLY") { await expect(capturePncCandidate(runtime, input)).rejects.toMatchObject({ code: "BM404" }); expect(await effects()).toBe(before); }
      else expect((await capturePncCandidate(runtime, input)).submitted_by).toBe(user);
      await expect(discoverPnc(runtime, { ...context, locationId: randomUUID(), collection: "candidates" })).rejects.toMatchObject({ code: "BM404" });
      await revokeSupportGrant(runtime, { sessionId: f.sessionId, grantId: grant.id, expectedVersion: grant.version, idempotencyKey: randomUUID() });
      const revoked = await effects();
      await expect(capturePncCandidate(runtime, input)).rejects.toMatchObject({ code: "BM404" }); expect(await effects()).toBe(revoked);
      await runtime.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL,selected_support_grant_id=NULL WHERE id=$1", [supportSession]);
    }
  });
  it("uses natural first/later keyset plans on 3000 synthetic evidence-bound identities", async () => {
    const otherLocation = randomUUID(), otherMachine = randomUUID();
    const client = await inspector.connect();
    try {
      await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [f.tenant]);
      await client.query("INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff) SELECT tenant_id,$2,legal_entity_id,'Synthetic other plan location',location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff FROM bm.locations WHERE tenant_id=$1 AND id=$3", [f.tenant, otherLocation, f.location]);
      await client.query("INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,external_reference,active_from) VALUES($1,$2,$3,'Synthetic other safe','SYNTHETIC-SAFE','2020-01-01')", [f.tenant, otherMachine, otherLocation]);
      await client.query("COMMIT");
      await configure({ ...f, location: otherLocation, machine: otherMachine });
      await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [f.tenant]);
      await client.query("CREATE TEMP TABLE mg05_plan_ids ON COMMIT DROP AS SELECT n,gen_random_uuid() AS id,gen_random_uuid() AS evidence,CASE WHEN n<=3000 THEN $1::uuid ELSE $2::uuid END AS location FROM generate_series(1,33000) n", [f.location, otherLocation]);
      await client.query("INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id) SELECT $1,evidence,location,'pnc_report','manual_upload','operational','clean',1,$2 FROM mg05_plan_ids", [f.tenant, f.actor]);
      await client.query("INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id) SELECT $1,evidence,1,'synthetic.pdf','application/pdf',8,$2,'local-test','tenants/'||($1::uuid)::text||'/evidence/'||evidence||'/versions/1/original',$3 FROM mg05_plan_ids", [f.tenant, "a".repeat(64), f.actor]);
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
