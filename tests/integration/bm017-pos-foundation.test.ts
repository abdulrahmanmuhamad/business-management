import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import Ajv2020 from "../../packages/contracts/node_modules/ajv/dist/2020.js";
import addFormats from "../../packages/contracts/node_modules/ajv-formats/dist/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTenantFoundation,
  delegatePermission,
  getPosReport,
  mutateSalesCategory,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  putShiftTemplate,
  recordEvidencedSales,
  revokePermission,
  submitPosReport,
  type PosReport,
  type PublishedAssignmentInput,
  type RecordEvidencedSalesInput,
  type SalesMutationReceipt,
  type TenantClient
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) {
  throw new Error("BM-017 tests require isolated test database URLs.");
}

const pool = createDatabasePool(runtimeUrl);
const inspector = createDatabasePool(migrationUrl);
const schemaPath = resolve(process.cwd(), "docs/m0/contracts/schemas.json");
const schemaDocument = JSON.parse(readFileSync(schemaPath, "utf8")) as object;
const schemaUri = "https://business-management.local/schemas.json";
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, strictTypes: false });
addFormats(ajv);
ajv.addSchema(schemaDocument, schemaUri);
const validatePosReport = ajv.compile({ $ref: `${schemaUri}#/$defs/PosReport` });
const validateMutationReceipt = ajv.compile({ $ref: `${schemaUri}#/$defs/MutationReceipt` });

interface Actor {
  readonly userId: string;
  readonly membershipId: string;
  readonly sessionId: string;
  readonly employeeLocationId?: string;
}

interface Fixture {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly locationId: string;
  readonly otherLocationId: string;
  readonly owner: Actor;
  readonly employee: Actor;
  readonly employeeOperationsGrantId: string;
  readonly assignmentId: string;
}

type Outcome<T> = { readonly status: "fulfilled"; readonly value: T } |
  { readonly status: "rejected"; readonly reason: unknown };
type SalesPayload = Pick<RecordEvidencedSalesInput, "gross_sales" | "void_total" | "categories">;
const maxMoney = "9223372036854775807";
const overMaxMoney = "9223372036854775808";
const configuredSalesCategories = [
  "00000000-0000-5000-8000-000000000101",
  "00000000-0000-5000-8000-000000000102",
  "00000000-0000-5000-8000-000000000103",
  "00000000-0000-5000-8000-000000000121",
  "00000000-0000-5000-8000-000000000122"
] as const;

function observed<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason: unknown) => ({ status: "rejected" as const, reason })
  );
}

function expectSchema(value: unknown, validate: ReturnType<typeof ajv.compile>, label: string): void {
  expect(validate(value), `${label}: ${ajv.errorsText(validate.errors)}`).toBe(true);
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`,
    name: `Synthetic ${label}`,
    emailVerified: true
  });
}

async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenantId]
  );
  return id;
}

async function actor(
  target: { tenantId: string; locationId: string; owner: Actor },
  role: "manager" | "employee",
  label: string
): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role,
    idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    membershipId,
    locationId: target.locationId,
    role,
    activeFrom: "2020-01-01",
    idempotencyKey: randomUUID()
  });
  return { userId, membershipId, employeeLocationId, sessionId: await session(userId, target.tenantId) };
}

async function grantOperations(
  target: { tenantId: string; locationId: string; owner: Actor },
  subjectMembershipId: string,
  actions: readonly ("view" | "create" | "approve")[]
): Promise<string> {
  return delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: { locationId: target.locationId, feature: "operations", actions, fields: ["operations.*"], canDelegate: false },
    idempotencyKey: randomUUID()
  });
}

async function fixture(label: string, responsibility: "pos_report" | "safe_drops" = "pos_report"): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const otherLocationId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    legalEntityId,
    locationId,
    tenantName: `Synthetic BM-017 ${label} tenant`,
    legalEntityName: `Synthetic BM-017 ${label} entity`,
    locationName: `Synthetic BM-017 ${label} location`,
    locationType: "gas_station",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  await inspector.query(
    `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
        currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$3,$4,'restaurant','America/New_York','USD',2,'22:00','04:00')`,
    [tenantId, otherLocationId, legalEntityId, `Synthetic BM-017 ${label} other location`]
  );
  const ownerUserId = await identity(`${label}-owner`);
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  const owner = { userId: ownerUserId, membershipId: ownerMembershipId, sessionId: await session(ownerUserId, tenantId) };
  for (const [index, categoryId] of configuredSalesCategories.entries()) {
    await mutateSalesCategory(pool, {
      sessionId: owner.sessionId,
      locationId,
      categoryId,
      action: "create",
      label: `BM-017 category ${index + 1}`,
      idempotencyKey: randomUUID()
    });
  }
  const employee = await actor({ tenantId, locationId, owner }, "employee", `${label}-employee`);
  const employeeOperationsGrantId = await grantOperations({ tenantId, locationId, owner }, employee.membershipId, ["view", "create"]);
  const assignmentId = await publishAssignment({ tenantId, locationId, owner }, employee, responsibility);
  return { tenantId, legalEntityId, locationId, otherLocationId, owner, employee, employeeOperationsGrantId, assignmentId };
}

async function publishAssignment(
  target: { tenantId: string; locationId: string; owner: Actor },
  employee: Actor,
  responsibility: "pos_report" | "safe_drops"
): Promise<string> {
  if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
  const created = await createScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    locationId: target.locationId,
    label: "BM-017 dated week",
    idempotencyKey: randomUUID()
  });
  const template = await putShiftTemplate(pool, {
    sessionId: target.owner.sessionId,
    scheduleVersionId: created.scheduleVersionId,
    expectedScheduleVersion: created.version,
    expectedTemplateVersion: 0,
    label: "POS shift",
    roleLabel: "Cashier",
    localStartTime: "06:00",
    localEndTime: "18:00",
    endDayOffset: 0,
    recurrenceDays: [1],
    recurrenceStartDate: "2026-09-14",
    recurrenceEndDate: "2026-09-14",
    responsibilities: [responsibility],
    idempotencyKey: randomUUID()
  });
  const assignment: PublishedAssignmentInput = {
    employeeLocationId: employee.employeeLocationId,
    shiftTemplateId: template.shiftTemplateId,
    localDate: "2026-09-14",
    localStartAt: "2026-09-14T06:00:00",
    localEndAt: "2026-09-14T18:00:00",
    resolvedStartAt: "2026-09-14T10:00:00Z",
    resolvedEndAt: "2026-09-14T22:00:00Z",
    startUtcOffsetSeconds: -14400,
    endUtcOffsetSeconds: -14400,
    responsibilities: [responsibility],
    overlapApproved: false
  };
  const published = await publishScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    scheduleVersionId: created.scheduleVersionId,
    expectedScheduleVersion: template.scheduleVersion,
    assignments: [assignment],
    idempotencyKey: randomUUID()
  });
  const assignmentId = published.assignmentIds[0];
  if (assignmentId === undefined) throw new Error("Published assignment missing.");
  return assignmentId;
}

async function evidence(
  target: { tenantId: string; locationId: string; owner: Actor },
  overrides: Partial<{ purpose: string; status: string; objectVersion: number; locationId: string }> = {}
): Promise<{ id: string; version: number }> {
  const id = randomUUID();
  const objectVersion = overrides.objectVersion ?? 1;
  await inspector.query("BEGIN");
  try {
    await inspector.query("SELECT set_config('app.tenant_id',$1,true)", [target.tenantId]);
    await inspector.query(
      `INSERT INTO bm.evidence_objects
        (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)
       VALUES ($1,$2,$3,$4,'manual_upload','operational',$5,$6,$7)`,
      [target.tenantId, id, overrides.locationId ?? target.locationId, overrides.purpose ?? "pos_report",
        overrides.status ?? "clean", objectVersion, target.owner.userId]
    );
    await inspector.query(
      `INSERT INTO bm.evidence_object_versions
        (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,
         checksum_sha256,storage_provider,storage_key,created_by_actor_id)
       VALUES ($1,$2,$3,'pos.pdf','application/pdf',8,$4,'local-test',$5,$6)`,
      [target.tenantId, id, objectVersion, "a".repeat(64),
        `tenants/${target.tenantId}/evidence/${id}/versions/${objectVersion}/original`, target.owner.userId]
    );
    await inspector.query("COMMIT");
  } catch (error) {
    await inspector.query("ROLLBACK");
    throw error;
  }
  return { id, version: objectVersion };
}

async function submit(target: Fixture, ev = evidence(target)): Promise<PosReport> {
  const clean = await ev;
  const report = await submitPosReport(pool, {
    sessionId: target.employee.sessionId,
    locationId: target.locationId,
    business_date: "2026-09-14",
    shift_assignment_id: target.assignmentId,
    evidence_id: clean.id,
    evidence_version: clean.version,
    replaces_report_id: null,
    idempotencyKey: randomUUID()
  });
  expectSchema(report, validatePosReport, "PosReport");
  return report;
}

function salesPayload(): SalesPayload {
  return {
    gross_sales: { currency: "USD", minor_units: "9007199254740993" },
    void_total: { currency: "USD", minor_units: "25" },
    categories: [
      { category_id: "00000000-0000-5000-8000-000000000101", amount: { currency: "USD", minor_units: "9007199254740968" } },
      { category_id: "00000000-0000-5000-8000-000000000102", amount: { currency: "USD", minor_units: "0" } }
    ]
  };
}

function salesInput(
  target: Fixture,
  report: PosReport,
  payload: SalesPayload,
  key = randomUUID()
): RecordEvidencedSalesInput {
  return {
    sessionId: target.owner.sessionId,
    locationId: target.locationId,
    business_date: report.business_date,
    report_id: report.id,
    report_version: report.version,
    ...payload,
    evidence_id: report.evidence_id,
    idempotencyKey: key
  };
}

async function sales(
  target: Fixture,
  report: PosReport,
  key = randomUUID(),
  payload = salesPayload()
): Promise<SalesMutationReceipt> {
  const receipt = await recordEvidencedSales(pool, {
    ...salesInput(target, report, payload, key)
  });
  expectSchema(receipt, validateMutationReceipt, "MutationReceipt");
  return receipt;
}

async function salesSnapshot(target: Fixture, report: PosReport) {
  return (await inspector.query<{
    rows: unknown; sales: string; commands: string; audits: string; outbox: string; reports: string; current_heads: string;
  }>(
    `SELECT
       COALESCE(jsonb_agg(jsonb_build_object(
         'id', id,
         'gross_currency', gross_currency,
         'gross_minor_units', gross_minor_units::text,
         'void_currency', void_currency,
         'void_minor_units', void_minor_units::text,
         'categories', categories
       ) ORDER BY id), '[]'::jsonb) AS rows,
       count(*)::text AS sales,
       (SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1
          AND operation='sales.record_evidenced')::text AS commands,
       (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1
          AND record_type='evidenced_sales')::text AS audits,
       (SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1
          AND aggregate_type='evidenced_sales')::text AS outbox,
       (SELECT count(*) FROM bm.pos_reports WHERE tenant_id=$1)::text AS reports,
       (SELECT count(*) FROM bm.pos_reports WHERE tenant_id=$1 AND is_current)::text AS current_heads
     FROM bm.evidenced_sales
     WHERE tenant_id=$1 AND location_id=$2 AND report_id=$3 AND report_version=$4`,
    [target.tenantId, target.locationId, report.id, report.version]
  )).rows[0];
}

async function commandCount(target: Fixture, key: string): Promise<string> {
  return (await inspector.query<{ count: string }>(
    `SELECT count(*)::text AS count
       FROM bm.idempotency_records
      WHERE tenant_id=$1 AND operation='sales.record_evidenced' AND idempotency_key=$2`,
    [target.tenantId, key]
  )).rows[0]?.count ?? "0";
}

async function counts(target: { tenantId: string }) {
  return (await inspector.query<{
    reports: string; current_heads: string; sales: string; audits: string; outbox: string; commands: string;
  }>(
    `SELECT
       (SELECT count(*) FROM bm.pos_reports WHERE tenant_id=$1)::text AS reports,
       (SELECT count(*) FROM bm.pos_reports WHERE tenant_id=$1 AND is_current)::text AS current_heads,
       (SELECT count(*) FROM bm.evidenced_sales WHERE tenant_id=$1)::text AS sales,
       (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1 AND record_type IN ('pos_report','evidenced_sales'))::text AS audits,
       (SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_type IN ('pos_report','evidenced_sales'))::text AS outbox,
       (SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1
          AND operation IN ('pos_report.submit','sales.record_evidenced'))::text AS commands`,
    [target.tenantId]
  )).rows[0];
}

async function beginApp(client: TenantClient): Promise<number> {
  await client.query("BEGIN");
  await client.query("SET LOCAL ROLE bm_app");
  const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
  if (pid === undefined) throw new Error("Backend PID missing.");
  return pid;
}

async function expectBlocked(waitingPid: number, blockerPid: number, label: string): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const row = (await inspector.query<{ blockers: number[] }>(
      "SELECT pg_blocking_pids($1) AS blockers", [waitingPid]
    )).rows[0];
    last = row;
    if (row?.blockers.includes(blockerPid) === true) return;
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
  }
  throw new Error(`${label}: backend ${waitingPid} did not block behind ${blockerPid}: ${JSON.stringify(last)}`);
}

async function withClients(
  action: (first: TenantClient, second: TenantClient, firstPid: number, secondPid: number) => Promise<void>
): Promise<void> {
  const first = await pool.connect();
  const second = await pool.connect();
  try {
    const firstPid = await beginApp(first);
    const secondPid = await beginApp(second);
    await action(first, second, firstPid, secondPid);
  } finally {
    await first.query("ROLLBACK").catch(() => undefined);
    await second.query("ROLLBACK").catch(() => undefined);
    first.release();
    second.release();
  }
}

async function submitSql(
  client: TenantClient,
  target: Fixture,
  clean: { id: string; version: number },
  key: string,
  replacesReportId: string | null = null,
  expectedVersion: number | null = null
) {
  return (await client.query<{ result: PosReport }>(
    "SELECT bm.submit_pos_report($1,NULL,$2,$3::date,$4,$5,$6,$7,$10,$8,$9) AS result",
    [replacesReportId === null ? target.employee.sessionId : target.owner.sessionId, target.locationId, "2026-09-14", replacesReportId === null ? target.assignmentId : null,
      clean.id, clean.version, replacesReportId, expectedVersion, key, replacesReportId === null ? null : "Owner replacement"]
  )).rows[0]?.result;
}

async function salesSql(
  client: TenantClient,
  target: Fixture,
  report: PosReport,
  key: string,
  payload: SalesPayload = { gross_sales: { currency: "USD", minor_units: "100" }, void_total: null, categories: [] }
) {
  return (await client.query<{ result: SalesMutationReceipt }>(
    `SELECT bm.record_evidenced_sales($1,NULL,$2,$3::date,$4,$5,$6,$7,$8,$9,
       $10::jsonb,$11,$12) AS result`,
    [target.owner.sessionId, target.locationId, report.business_date, report.id, report.version,
      payload.gross_sales.currency, payload.gross_sales.minor_units,
      payload.void_total?.currency ?? null, payload.void_total?.minor_units ?? null,
      JSON.stringify(payload.categories), report.evidence_id, key]
  )).rows[0]?.result;
}

beforeAll(async () => {
  expect((await inspector.query<{ server_version: string }>("SHOW server_version")).rows[0]?.server_version)
    .toContain("18.6");
});

afterAll(async () => {
  await Promise.all([pool.end(), inspector.end()]);
});

describe("BM-017 POS report Foundation behavior", () => {
  it("submits, reads, replays, replaces and records sales through exported boundaries", async () => {
    const target = await fixture("happy-path");
    const clean = await evidence(target);
    const key = randomUUID();
    const first = await submitPosReport(pool, {
      sessionId: target.employee.sessionId,
      locationId: target.locationId,
      business_date: "2026-09-14",
      shift_assignment_id: target.assignmentId,
      evidence_id: clean.id,
      evidence_version: clean.version,
      replaces_report_id: null,
      idempotencyKey: key
    });
    expectSchema(first, validatePosReport, "submit response");
    expect(first).toMatchObject({
      version: 1,
      business_date: "2026-09-14",
      evidence_id: clean.id,
      evidence_version: 1,
      submitted_by: target.employee.userId,
      shift_assignment_id: target.assignmentId,
      receipt: "received",
      review: "not_reviewed",
      supersedes_id: null
    });
    expect(await submitPosReport(pool, {
      sessionId: target.employee.sessionId,
      locationId: target.locationId,
      business_date: "2026-09-14",
      shift_assignment_id: target.assignmentId,
      evidence_id: clean.id,
      evidence_version: clean.version,
      replaces_report_id: null,
      idempotencyKey: key
    })).toEqual(first);
    await expect(submitPosReport(pool, {
      sessionId: target.employee.sessionId,
      locationId: target.locationId,
      business_date: "2026-09-14",
      shift_assignment_id: target.assignmentId,
      evidence_id: (await evidence(target)).id,
      evidence_version: 1,
      replaces_report_id: null,
      idempotencyKey: key
    })).rejects.toMatchObject({ code: "BM409" });
    expect(await getPosReport(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, reportId: first.id
    })).toEqual({ ...first, saved_sales: { state: "not_recorded" } });

    const replacementEvidence = await evidence(target);
    // Employees replace only while on duty (D-44); this fixture is not a live shift, so the owner replaces.
    const replacement = await submitPosReport(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      business_date: "2026-09-14",
      shift_assignment_id: null,
      override_note: "Owner replacement",
      evidence_id: replacementEvidence.id,
      evidence_version: replacementEvidence.version,
      replaces_report_id: first.id,
      expected_replaced_version: first.version,
      idempotencyKey: randomUUID()
    });
    expect(replacement).toMatchObject({ version: 2, supersedes_id: first.id, receipt: "received" });
    const historical = await getPosReport(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, reportId: first.id
    });
    expect(historical).toMatchObject({ id: first.id, evidence_id: clean.id, evidence_version: 1, receipt: "replaced" });
    const receipt = await sales(target, replacement);
    expect(receipt).toMatchObject({ version: 1, status: "accepted" });
    expect(await counts(target)).toMatchObject({ reports: "2", current_heads: "1", sales: "1", audits: "3", outbox: "3" });
  });

  it("enforces authority, nondisclosure and evidence binding", async () => {
    const target = await fixture("authority");
    const wrongResponsibility = await fixture("wrong-responsibility", "safe_drops");
    const clean = await evidence(target);
    await expect(submitPosReport(pool, {
      sessionId: wrongResponsibility.employee.sessionId,
      locationId: wrongResponsibility.locationId,
      business_date: "2026-09-14",
      shift_assignment_id: wrongResponsibility.assignmentId,
      evidence_id: (await evidence(wrongResponsibility)).id,
      evidence_version: 1,
      replaces_report_id: null,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    const managerWithoutGrant = await actor(target, "manager", "bm017-manager-no-grant");
    await expect(submitPosReport(pool, {
      sessionId: managerWithoutGrant.sessionId,
      locationId: target.locationId,
      business_date: "2026-09-14",
      shift_assignment_id: null,
      evidence_id: clean.id,
      evidence_version: clean.version,
      replaces_report_id: null,
      override_note: "Manager role alone is not enough",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    const manager = await actor(target, "manager", "bm017-manager");
    await grantOperations(target, manager.membershipId, ["view", "create", "approve"]);
    const overrideEvidence = await evidence(target);
    const override = await submitPosReport(pool, {
      sessionId: manager.sessionId,
      locationId: target.locationId,
      business_date: "2026-09-14",
      shift_assignment_id: null,
      evidence_id: overrideEvidence.id,
      evidence_version: overrideEvidence.version,
      replaces_report_id: null,
      override_note: "Responsible employee unavailable",
      idempotencyKey: randomUUID()
    });
    expect(override).toMatchObject({ submitted_by: manager.userId, shift_assignment_id: null });

    const foreign = await fixture("foreign");
    expect(await getPosReport(pool, {
      sessionId: foreign.owner.sessionId, locationId: target.locationId, reportId: override.id
    })).toBeNull();
    expect(await getPosReport(pool, {
      sessionId: target.owner.sessionId, locationId: target.otherLocationId, reportId: override.id
    })).toBeNull();
  });

  it("rejects wrong evidence purpose, version, state and location without partial effects", async () => {
    const target = await fixture("evidence-denials");
    const before = await counts(target);
    const cases = [
      () => evidence(target, { purpose: "entry_attachment" }),
      () => evidence(target, { objectVersion: 2 }),
      () => evidence(target, { status: "rejected" }),
      () => evidence(target, { status: "quarantined" }),
      () => evidence(target, { locationId: target.otherLocationId })
    ];
    for (const evFactory of cases) {
      const ev = await evFactory();
      await expect(submitPosReport(pool, {
        sessionId: target.employee.sessionId,
        locationId: target.locationId,
        business_date: "2026-09-14",
        shift_assignment_id: target.assignmentId,
        evidence_id: ev.id,
        evidence_version: ev.version === 2 ? 1 : ev.version,
        replaces_report_id: null,
        idempotencyKey: randomUUID()
      })).rejects.toMatchObject({ code: expect.stringMatching(/^(BM404|42501)$/u) });
    }
    expect(await counts(target)).toEqual(before);
  });

  it("validates sales relationships, source deduplication, nulls and category rules", async () => {
    const target = await fixture("sales-rules");
    const report = await submit(target);
    const payload = salesPayload();
    const first = await sales(target, report, randomUUID(), payload);
    const duplicate = await sales(target, report, randomUUID(), payload);
    expect(duplicate.id).toBe(first.id);
    expect(await counts(target)).toMatchObject({ sales: "1", audits: "2", outbox: "2" });
    expect(() => recordEvidencedSales(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      business_date: report.business_date,
      report_id: report.id,
      report_version: report.version,
      gross_sales: { currency: "USD", minor_units: "100" },
      void_total: { currency: "USD", minor_units: "0" },
      categories: [
        { category_id: "00000000-0000-5000-8000-000000000111", amount: { currency: "USD", minor_units: "10" } },
        { category_id: "00000000-0000-5000-8000-000000000111", amount: { currency: "USD", minor_units: "20" } }
      ],
      evidence_id: report.evidence_id,
      idempotencyKey: randomUUID()
    })).toThrow("categories.category_id values must be unique");
    await expect(recordEvidencedSales(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      business_date: report.business_date,
      report_id: report.id,
      report_version: 99,
      gross_sales: { currency: "USD", minor_units: "100" },
      void_total: null,
      categories: [],
      evidence_id: report.evidence_id,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM409" });
  });

  it("rejects conflicting values for an existing sales source without side effects", async () => {
    const target = await fixture("sales-source-conflicts");
    const report = await submit(target);
    const payload = salesPayload();
    const firstKey = randomUUID();
    const first = await sales(target, report, firstKey, payload);
    const equivalentKeyOrder = {
      gross_sales: payload.gross_sales,
      void_total: payload.void_total,
      categories: payload.categories.map((category) => ({
        amount: { minor_units: category.amount.minor_units, currency: category.amount.currency },
        category_id: category.category_id
      }))
    };
    expect((await sales(target, report, randomUUID(), equivalentKeyOrder)).id).toBe(first.id);
    const before = await salesSnapshot(target, report);

    const conflicts: readonly SalesPayload[] = [
      { ...payload, gross_sales: { currency: "USD", minor_units: "9007199254740994" } },
      { ...payload, void_total: { currency: "USD", minor_units: "26" } },
      {
        ...payload,
        categories: [
          { ...payload.categories[0], amount: { currency: "USD", minor_units: "9007199254740969" } },
          payload.categories[1]
        ]
      },
      {
        ...payload,
        categories: [
          payload.categories[0],
          { category_id: "00000000-0000-5000-8000-000000000103", amount: { currency: "USD", minor_units: "0" } }
        ]
      }
    ];
    for (const changed of conflicts) {
      await expect(recordEvidencedSales(pool, salesInput(target, report, changed)))
        .rejects.toMatchObject({ code: "BM409", conflictKind: "STATE_CONFLICT" });
      expect(await salesSnapshot(target, report)).toEqual(before);
    }
    await expect(recordEvidencedSales(pool, {
      ...salesInput(target, report, { ...payload, gross_sales: { currency: "USD", minor_units: "9007199254740995" } }),
      idempotencyKey: firstKey
    })).rejects.toMatchObject({ code: "BM409", conflictKind: "IDEMPOTENCY_CONFLICT" });
    expect(await salesSnapshot(target, report)).toEqual(before);
  });

  it("enforces canonical sales money bounds through the exported wrapper", async () => {
    const zeroTarget = await fixture("sales-money-zero");
    const zero = await submit(zeroTarget);
    expectSchema(await sales(zeroTarget, zero, randomUUID(), {
      gross_sales: { currency: "USD", minor_units: "0" },
      void_total: { currency: "USD", minor_units: "0" },
      categories: [
        { category_id: "00000000-0000-5000-8000-000000000121", amount: { currency: "USD", minor_units: "0" } }
      ]
    }), validateMutationReceipt, "zero money receipt");

    const maxTarget = await fixture("sales-money-max");
    const maxReport = await submit(maxTarget);
    expectSchema(await sales(maxTarget, maxReport, randomUUID(), {
      gross_sales: { currency: "USD", minor_units: maxMoney },
      void_total: { currency: "USD", minor_units: maxMoney },
      categories: [
        { category_id: "00000000-0000-5000-8000-000000000122", amount: { currency: "USD", minor_units: maxMoney } }
      ]
    }), validateMutationReceipt, "max money receipt");

    const exactTarget = await fixture("sales-money-exact");
    const exactReport = await submit(exactTarget);
    await sales(exactTarget, exactReport, randomUUID(), salesPayload());
    const exactRows = (await salesSnapshot(exactTarget, exactReport)).rows;
    expect(exactRows).toEqual([expect.objectContaining({
      gross_minor_units: "9007199254740993",
      categories: [
        { category_id: "00000000-0000-5000-8000-000000000101", amount: { currency: "USD", minor_units: "9007199254740968" } },
        { category_id: "00000000-0000-5000-8000-000000000102", amount: { currency: "USD", minor_units: "0" } }
      ]
    })]);

    const rejects: readonly SalesPayload[] = [
      { gross_sales: { currency: "USD", minor_units: overMaxMoney }, void_total: null, categories: [] },
      { gross_sales: { currency: "USD", minor_units: "100" }, void_total: { currency: "USD", minor_units: overMaxMoney }, categories: [] },
      {
        gross_sales: { currency: "USD", minor_units: "100" },
        void_total: null,
        categories: [
          { category_id: "00000000-0000-5000-8000-000000000123", amount: { currency: "USD", minor_units: overMaxMoney } }
        ]
      },
      { gross_sales: { currency: "USD", minor_units: "9999999999999999999" }, void_total: null, categories: [] }
    ];
    for (const [index, payload] of rejects.entries()) {
      const target = await fixture(`sales-money-reject-${index}`);
      const report = await submit(target);
      const key = randomUUID();
      const before = await salesSnapshot(target, report);
      expect(() => recordEvidencedSales(pool, salesInput(target, report, payload, key)))
        .toThrow("minor_units exceeds the canonical money bound");
      expect(await salesSnapshot(target, report)).toEqual(before);
      expect(await commandCount(target, key)).toBe("0");
    }
  });

  it("enforces SQL money bounds when the wrapper is bypassed through restricted execution", async () => {
    const cases: readonly SalesPayload[] = [
      { gross_sales: { currency: "USD", minor_units: overMaxMoney }, void_total: null, categories: [] },
      { gross_sales: { currency: "USD", minor_units: "100" }, void_total: { currency: "USD", minor_units: overMaxMoney }, categories: [] },
      {
        gross_sales: { currency: "USD", minor_units: "100" },
        void_total: null,
        categories: [
          { category_id: "00000000-0000-5000-8000-000000000124", amount: { currency: "USD", minor_units: overMaxMoney } }
        ]
      }
    ];
    for (const [index, payload] of cases.entries()) {
      const target = await fixture(`sales-sql-money-bounds-${index}`);
      const report = await submit(target);
      const key = randomUUID();
      const before = await salesSnapshot(target, report);
      const client = await pool.connect();
      try {
        await beginApp(client);
        await expect(salesSql(client, target, report, key, payload)).rejects.toMatchObject({ code: "BM422" });
        await client.query("ROLLBACK");
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
      expect(await salesSnapshot(target, report)).toEqual(before);
      expect(await commandCount(target, key)).toBe("0");
    }
  });

  it("uses schema-valid receipt identities without shortening idempotency keys", async () => {
    const target = await fixture("receipt-identity");
    const report = await submit(target);
    const payload = { gross_sales: { currency: "USD", minor_units: "100" }, void_total: null, categories: [] };
    const prefix = "k".repeat(100);
    const key100 = prefix;
    const key101 = `${prefix}A`;
    const first = await sales(target, report, key100, payload);
    expectSchema(first, validateMutationReceipt, "100-char key receipt");
    expect(first.request_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu);
    expect(await sales(target, report, key100, payload)).toEqual(first);
    await expect(recordEvidencedSales(pool, salesInput(target, report, {
      ...payload,
      gross_sales: { currency: "USD", minor_units: "101" }
    }, key100))).rejects.toMatchObject({ code: "BM409", conflictKind: "IDEMPOTENCY_CONFLICT" });

    const sameSource = await sales(target, report, key101, payload);
    expect(sameSource).toEqual(first);
    expect(await commandCount(target, key100)).toBe("1");
    expect(await commandCount(target, key101)).toBe("1");
    await expect(recordEvidencedSales(pool, salesInput(target, report, {
      ...payload,
      gross_sales: { currency: "USD", minor_units: "102" }
    }, `${prefix}B`))).rejects.toMatchObject({ code: "BM409", conflictKind: "STATE_CONFLICT" });

    const maxTarget = await fixture("receipt-identity-max");
    const maxKey = "m".repeat(200);
    const maxReport = await submit(maxTarget);
    const maxReceipt = await sales(maxTarget, maxReport, maxKey, {
      gross_sales: { currency: "USD", minor_units: "200" },
      void_total: null,
      categories: []
    });
    expectSchema(maxReceipt, validateMutationReceipt, "200-char key receipt");
    expect(await commandCount(maxTarget, maxKey)).toBe("1");

    const invalidTarget = await fixture("receipt-identity-invalid");
    const invalidKey = "x".repeat(201);
    const invalidReport = await submit(invalidTarget);
    const before = await salesSnapshot(invalidTarget, invalidReport);
    expect(() => recordEvidencedSales(pool, salesInput(invalidTarget, invalidReport, payload, invalidKey)))
      .toThrow("idempotencyKey must contain 1 to 200 characters");
    expect(await salesSnapshot(invalidTarget, invalidReport)).toEqual(before);
    expect(await commandCount(invalidTarget, invalidKey)).toBe("0");
  });
});

describe("BM-017 deterministic concurrency", () => {
  it("serializes competing replacements to one current head and no loser effects", async () => {
    const target = await fixture("replace-race");
    const base = await submit(target);
    const ev1 = await evidence(target);
    const ev2 = await evidence(target);
    await withClients(async (first, second, firstPid, secondPid) => {
      const winner = await submitSql(first, target, ev1, randomUUID(), base.id, base.version);
      expect(winner).toMatchObject({ version: 2 });
      const waiting = observed(submitSql(second, target, ev2, randomUUID(), base.id, base.version));
      await expectBlocked(secondPid, firstPid, "competing replacements");
      await first.query("COMMIT");
      expect((await waiting).status).toBe("rejected");
      await second.query("ROLLBACK");
    });
    expect(await counts(target)).toMatchObject({ reports: "2", current_heads: "1" });
  });

  it("serializes competing sales for one canonical source to one economic record", async () => {
    const target = await fixture("sales-race");
    const report = await submit(target);
    const payload = { gross_sales: { currency: "USD", minor_units: "100" }, void_total: null, categories: [] };
    await withClients(async (first, second, firstPid, secondPid) => {
      const winner = await salesSql(first, target, report, randomUUID(), payload);
      expect(winner).toMatchObject({ status: "accepted" });
      const waiting = observed(salesSql(second, target, report, randomUUID(), payload));
      await expectBlocked(secondPid, firstPid, "competing sales");
      await first.query("COMMIT");
      const loser = await waiting;
      expect(loser.status).toBe("fulfilled");
      if (loser.status === "fulfilled") expect(loser.value.id).toBe(winner?.id);
      await second.query("ROLLBACK");
    });
    expect(await counts(target)).toMatchObject({ sales: "1", audits: "2", outbox: "2" });
  });

  it("serializes conflicting sales for one source to one winner and one state conflict", async () => {
    const payloads: readonly SalesPayload[] = [
      { gross_sales: { currency: "USD", minor_units: "100" }, void_total: null, categories: [] },
      { gross_sales: { currency: "USD", minor_units: "101" }, void_total: null, categories: [] }
    ];
    for (const firstIndex of [0, 1] as const) {
      const target = await fixture(`sales-conflict-race-${firstIndex}`);
      const report = await submit(target);
      const winnerPayload = payloads[firstIndex];
      const loserPayload = payloads[1 - firstIndex];
      await withClients(async (first, second, firstPid, secondPid) => {
        const winner = await salesSql(first, target, report, randomUUID(), winnerPayload);
        expect(winner).toMatchObject({ status: "accepted" });
        const waiting = observed(salesSql(second, target, report, randomUUID(), loserPayload));
        await expectBlocked(secondPid, firstPid, "conflicting sales");
        await first.query("COMMIT");
        const loser = await waiting;
        expect(loser).toMatchObject({
          status: "rejected",
          reason: { code: "BM409", constraint: "evidenced_sales_source_state_conflict" }
        });
        await second.query("ROLLBACK");
      });
      const after = await salesSnapshot(target, report);
      expect(after).toMatchObject({ sales: "1", commands: "1", audits: "1", outbox: "1" });
      expect(after.rows).toEqual([{
        id: expect.any(String),
        gross_currency: winnerPayload.gross_sales.currency,
        gross_minor_units: winnerPayload.gross_sales.minor_units,
        void_currency: null,
        void_minor_units: null,
        categories: []
      }]);
    }
  });

  it("serializes sales versus replacement in both operation orders", async () => {
    for (const firstKind of ["sales", "replacement"] as const) {
      const target = await fixture(`sales-replacement-${firstKind}`);
      const report = await submit(target);
      const replacementEvidence = await evidence(target);
      await withClients(async (first, second, firstPid, secondPid) => {
        if (firstKind === "sales") {
          await salesSql(first, target, report, randomUUID());
          const waiting = observed(submitSql(second, target, replacementEvidence, randomUUID(), report.id, report.version));
          await expectBlocked(secondPid, firstPid, "sales before replacement");
          await first.query("COMMIT");
          expect((await waiting).status).toBe("fulfilled");
          await second.query("COMMIT");
        } else {
          await submitSql(first, target, replacementEvidence, randomUUID(), report.id, report.version);
          const waiting = observed(salesSql(second, target, report, randomUUID()));
          await expectBlocked(secondPid, firstPid, "replacement before sales");
          await first.query("COMMIT");
          expect((await waiting).status).toBe("rejected");
        }
        await second.query("ROLLBACK");
      });
      expect(await counts(target)).toMatchObject({
        reports: "2",
        current_heads: "1",
        sales: firstKind === "sales" ? "1" : "0"
      });
    }
  });

  it("rechecks revoked authority and evidence state on replay and while blocked", async () => {
    const target = await fixture("invalidation");
    const clean = await evidence(target);
    const key = randomUUID();
    const first = await submitPosReport(pool, {
      sessionId: target.employee.sessionId,
      locationId: target.locationId,
      business_date: "2026-09-14",
      shift_assignment_id: target.assignmentId,
      evidence_id: clean.id,
      evidence_version: clean.version,
      replaces_report_id: null,
      idempotencyKey: key
    });
    await revokePermission(pool, {
      tenantId: target.tenantId,
      actorUserId: target.owner.userId,
      grantId: target.employeeOperationsGrantId,
      expectedVersion: 1,
      idempotencyKey: randomUUID()
    });
    await expect(submitPosReport(pool, {
      sessionId: target.employee.sessionId,
      locationId: target.locationId,
      business_date: "2026-09-14",
      shift_assignment_id: target.assignmentId,
      evidence_id: clean.id,
      evidence_version: clean.version,
      replaces_report_id: null,
      idempotencyKey: key
    })).rejects.toMatchObject({ code: "42501" });
    expect(await getPosReport(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, reportId: first.id
    })).not.toBeNull();

    const race = await fixture("evidence-race");
    const ev = await evidence(race);
    const locker = await inspector.connect();
    const app = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SET LOCAL ROLE bm_queue_executor");
      const lockerPid = (await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
      if (lockerPid === undefined) throw new Error("Locker PID missing.");
      await locker.query(
        "SELECT * FROM bm.evidence_objects WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
        [race.tenantId, ev.id]
      );
      const appPid = await beginApp(app);
      const waiting = observed(submitSql(app, race, ev, randomUUID()));
      await expectBlocked(appPid, lockerPid, "evidence invalidation");
      await locker.query(
        "UPDATE bm.evidence_objects SET status='rejected', version=version+1 WHERE tenant_id=$1 AND id=$2",
        [race.tenantId, ev.id]
      );
      await locker.query("COMMIT");
      expect((await waiting).status).toBe("rejected");
      await app.query("ROLLBACK");
    } finally {
      await locker.query("ROLLBACK").catch(() => undefined);
      await app.query("ROLLBACK").catch(() => undefined);
      locker.release();
      app.release();
    }
    expect(await counts(race)).toMatchObject({ reports: "0", sales: "0", audits: "0", outbox: "0" });
  });

  it("keeps table security and function ownership constrained", async () => {
    const target = await fixture("security");
    await expect(pool.query("INSERT INTO bm.pos_reports (tenant_id,id,location_id,business_day_id,business_date,version,evidence_id,evidence_object_version,submitted_by_actor_id,submitted_at,receipt,is_current,command_id) VALUES ($1,$2,$3,$4,'2026-09-14',1,$5,1,$6,statement_timestamp(),'received',true,$7)", [
      target.tenantId, randomUUID(), target.locationId, randomUUID(), randomUUID(), target.owner.userId, randomUUID()
    ])).rejects.toMatchObject({ code: "42501" });
    const rows = (await inspector.query<{
      name: string; owner: string; prosecdef: boolean; proconfig: string[]; app: boolean; public: boolean;
    }>(
      `SELECT p.proname AS name, pg_get_userbyid(p.proowner) AS owner, p.prosecdef,
              p.proconfig, has_function_privilege('bm_app',p.oid,'EXECUTE') AS app,
              EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public
         FROM pg_proc p
        WHERE p.proname IN ('submit_pos_report','get_pos_report','record_evidenced_sales')
        ORDER BY p.proname`
    )).rows;
    expect(rows).toEqual([
      { name: "get_pos_report", owner: "bm_queue_executor", prosecdef: true, proconfig: ["search_path=pg_catalog"], app: true, public: false },
      { name: "record_evidenced_sales", owner: "bm_queue_executor", prosecdef: true, proconfig: ["search_path=pg_catalog"], app: true, public: false },
      { name: "submit_pos_report", owner: "bm_queue_executor", prosecdef: true, proconfig: ["search_path=pg_catalog"], app: true, public: false }
    ]);
  });
});
