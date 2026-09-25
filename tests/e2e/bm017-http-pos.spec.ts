import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  createScheduleVersion,
  delegatePermission,
  publishScheduleVersion,
  submitPosReport
} from "../../packages/database/dist/index.js";
import {
  actorContext,
  createCleanEvidence,
  createHttpTenant,
  createTenantActor,
  expectErrorEnvelope,
  inspectionPool,
  mutationHeaders,
  runtimePool
} from "./bm013-http-helpers.js";

const ORIGIN = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" } as const;
const idempotent = (key = `bm017-${randomUUID()}`) => ({ ...mutationHeaders(key), "sec-fetch-site": "same-origin" });
const routeId = "10000000-0000-4000-8000-000000000001";
const HTTP_OPERATIONS = [
  ["POST", `/api/v1/locations/${routeId}/pos-reports`],
  ["GET", `/api/v1/locations/${routeId}/pos-reports/${routeId}`],
  ["POST", `/api/v1/locations/${routeId}/sales`]
] as const;
const money = (minorUnits: string) => ({ currency: "USD", minor_units: minorUnits });
const maxMoney = "9223372036854775807";

async function posAssignment(
  pool: ReturnType<typeof runtimePool>,
  sessionId: string,
  locationId: string,
  employeeLocationId: string
): Promise<string> {
  const created = await createScheduleVersion(pool, {
    sessionId, locationId, label: "BM-017 HTTP POS assignment", idempotencyKey: randomUUID()
  });
  const published = await publishScheduleVersion(pool, {
    sessionId,
    scheduleVersionId: created.scheduleVersionId,
    expectedScheduleVersion: created.version,
    assignments: [{
      employeeLocationId,
      localDate: "2026-09-14",
      localStartAt: "2026-09-14T06:00:00",
      localEndAt: "2026-09-14T18:00:00",
      resolvedStartAt: "2026-09-14T06:00:00Z",
      resolvedEndAt: "2026-09-14T18:00:00Z",
      startUtcOffsetSeconds: 0,
      endUtcOffsetSeconds: 0,
      responsibilities: ["pos_report"],
      overlapApproved: false
    }],
    idempotencyKey: randomUUID()
  });
  const assignmentId = published.assignmentIds[0];
  if (assignmentId === undefined) throw new Error("BM-017 HTTP assignment missing.");
  return assignmentId;
}

async function counts(inspector: ReturnType<typeof inspectionPool>, tenantId: string) {
  return (await inspector.query<{
    reports: string; sales: string; commands: string; audits: string; outbox: string;
  }>(
    `SELECT
       (SELECT count(*)::text FROM bm.pos_reports WHERE tenant_id=$1) AS reports,
       (SELECT count(*)::text FROM bm.evidenced_sales WHERE tenant_id=$1) AS sales,
       (SELECT count(*)::text FROM bm.idempotency_records WHERE tenant_id=$1
         AND operation IN ('pos_report.submit','sales.record_evidenced')) AS commands,
       (SELECT count(*)::text FROM bm.audit_events WHERE tenant_id=$1
         AND record_type IN ('pos_report','evidenced_sales')) AS audits,
       (SELECT count(*)::text FROM bm.outbox_events WHERE tenant_id=$1
         AND aggregate_type IN ('pos_report','evidenced_sales')) AS outbox`,
    [tenantId]
  )).rows[0];
}

test("BM-017 honors contracted POS idempotency header parsing over authenticated HTTP", async ({ browser }) => {
  const pool = runtimePool();
  const inspector = inspectionPool();
  const target = await createHttpTenant(pool, "bm017-idempotency-headers");
  const owner = await actorContext(browser, target.owner);
  const locationId = target.locations[0];
  let day = 14;
  const nextDate = () => `2026-10-${String(day++).padStart(2, "0")}`;
  const reportBody = async (businessDate: string, note: string) => ({
    business_date: businessDate,
    shift_assignment_id: null,
    evidence_id: await createCleanEvidence(inspector, target, locationId, "operational", "pos_report"),
    evidence_version: 1,
    replaces_report_id: null,
    override_note: note
  });
  const createReportForSales = async (businessDate: string) => {
    const evidenceId = await createCleanEvidence(inspector, target, locationId, "operational", "pos_report");
    const report = await submitPosReport(pool, {
      sessionId: target.owner.sessionId,
      locationId,
      business_date: businessDate,
      shift_assignment_id: null,
      evidence_id: evidenceId,
      evidence_version: 1,
      replaces_report_id: null,
      override_note: `Sales fixture ${businessDate}`,
      idempotencyKey: randomUUID()
    });
    return {
      business_date: businessDate,
      report_id: report.id,
      report_version: report.version,
      gross_sales: money("1000"),
      void_total: null,
      categories: [],
      evidence_id: evidenceId
    };
  };
  try {
    for (const key of ["p", "r".repeat(128), "report key + punctuation!"]) {
      const response = await owner.request.post(`/api/v1/locations/${locationId}/pos-reports`, {
        headers: idempotent(key),
        data: await reportBody(nextDate(), `Report key ${key.length}`)
      });
      expect(response.status(), `POS report key length ${key.length}`).toBe(201);
      expect(await response.json()).toMatchObject({
        id: expect.any(String),
        version: 1,
        receipt: "received",
        review: "not_reviewed"
      });
    }

    const replayBody = await reportBody(nextDate(), "Replay preserves POS report result");
    const replayKey = "report replay + punctuation!";
    const firstReportReplay = await owner.request.post(`/api/v1/locations/${locationId}/pos-reports`, {
      headers: idempotent(replayKey),
      data: replayBody
    });
    expect(firstReportReplay.status()).toBe(201);
    const firstReportReplayBody = await firstReportReplay.json();
    const beforeReportReplay = await counts(inspector, target.tenantId);
    const secondReportReplay = await owner.request.post(`/api/v1/locations/${locationId}/pos-reports`, {
      headers: idempotent(replayKey),
      data: replayBody
    });
    expect(secondReportReplay.status()).toBe(201);
    expect(await secondReportReplay.json()).toEqual(firstReportReplayBody);
    expect(await counts(inspector, target.tenantId)).toEqual(beforeReportReplay);
    const changedReportReplay = await owner.request.post(`/api/v1/locations/${locationId}/pos-reports`, {
      headers: idempotent(replayKey),
      data: { ...replayBody, override_note: "Changed payload must conflict" }
    });
    await expectErrorEnvelope(changedReportReplay, 409, "IDEMPOTENCY_CONFLICT");
    expect(await counts(inspector, target.tenantId)).toEqual(beforeReportReplay);

    for (const [label, headers] of [
      ["missing", { origin: ORIGIN.origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }],
      ["empty", idempotent("")],
      ["overlength", idempotent("x".repeat(129))]
    ] as const) {
      const beforeInvalid = await counts(inspector, target.tenantId);
      const response = await owner.request.post(`/api/v1/locations/${locationId}/pos-reports`, {
        headers,
        data: await reportBody(nextDate(), `Invalid report key ${label}`)
      });
      await expectErrorEnvelope(response, 400, "INVALID_REQUEST");
      expect(await counts(inspector, target.tenantId), `POS report invalid key ${label}`).toEqual(beforeInvalid);
    }

    for (const key of ["s", "s".repeat(128), "sales key + punctuation!"]) {
      const response = await owner.request.post(`/api/v1/locations/${locationId}/sales`, {
        headers: idempotent(key),
        data: await createReportForSales(nextDate())
      });
      expect(response.status(), `sales key length ${key.length}`).toBe(201);
      expect(await response.json()).toMatchObject({
        id: expect.any(String),
        version: 1,
        status: "accepted",
        request_id: expect.any(String)
      });
    }

    const salesReplayBody = await createReportForSales(nextDate());
    const salesReplayKey = "sales replay + punctuation!";
    const firstSalesReplay = await owner.request.post(`/api/v1/locations/${locationId}/sales`, {
      headers: idempotent(salesReplayKey),
      data: salesReplayBody
    });
    expect(firstSalesReplay.status()).toBe(201);
    const firstSalesReplayBody = await firstSalesReplay.json();
    const beforeSalesReplay = await counts(inspector, target.tenantId);
    const secondSalesReplay = await owner.request.post(`/api/v1/locations/${locationId}/sales`, {
      headers: idempotent(salesReplayKey),
      data: salesReplayBody
    });
    expect(secondSalesReplay.status()).toBe(201);
    expect(await secondSalesReplay.json()).toEqual(firstSalesReplayBody);
    expect(await counts(inspector, target.tenantId)).toEqual(beforeSalesReplay);
    const changedSalesReplay = await owner.request.post(`/api/v1/locations/${locationId}/sales`, {
      headers: idempotent(salesReplayKey),
      data: { ...salesReplayBody, gross_sales: money("1001") }
    });
    await expectErrorEnvelope(changedSalesReplay, 409, "IDEMPOTENCY_CONFLICT");
    expect(await counts(inspector, target.tenantId)).toEqual(beforeSalesReplay);

    for (const [label, headers] of [
      ["missing", { origin: ORIGIN.origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }],
      ["empty", idempotent("")],
      ["overlength", idempotent("x".repeat(129))]
    ] as const) {
      const salesInvalidBody = await createReportForSales(nextDate());
      const beforeInvalid = await counts(inspector, target.tenantId);
      const response = await owner.request.post(`/api/v1/locations/${locationId}/sales`, {
        headers,
        data: salesInvalidBody
      });
      await expectErrorEnvelope(response, 400, "INVALID_REQUEST");
      expect(await counts(inspector, target.tenantId), `sales invalid key ${label}`).toEqual(beforeInvalid);
    }
  } finally {
    await owner.close(); await pool.end(); await inspector.end();
  }
});

test("BM-017 exposes POS reports and evidenced sales over authenticated HTTP", async ({ browser }) => {
  const pool = runtimePool();
  const inspector = inspectionPool();
  const target = await createHttpTenant(pool, "bm017-http");
  const employee = await createTenantActor(pool, target, "employee", [target.locations[0]], "bm017-worker");
  const owner = await actorContext(browser, target.owner);
  const worker = await actorContext(browser, employee);
  try {
    const locationId = target.locations[0];
    const employeeLocationId = employee.employeeLocationIds[0];
    if (employeeLocationId === undefined) throw new Error("BM-017 employee location missing.");
    await inspector.query(
      "UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z', updated_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, employee.membershipId]
    );
    if (employee.membershipId === undefined) throw new Error("BM-017 employee membership missing.");
    await delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId,
      subjectMembershipId: employee.membershipId, grant: { locationId,
        feature: "operations", actions: ["view", "create"], fields: ["operations.*"], canDelegate: false },
      idempotencyKey: randomUUID() });
    const assignmentId = await posAssignment(pool, target.owner.sessionId, locationId, employeeLocationId);
    const evidenceId = await createCleanEvidence(inspector, target, locationId, "operational", "pos_report");
    const submitKey = `pos-report-${randomUUID()}`;
    const created = await worker.request.post(`/api/v1/locations/${locationId}/pos-reports`, {
      headers: idempotent(submitKey),
      data: {
        business_date: "2026-09-14",
        shift_assignment_id: assignmentId,
        evidence_id: evidenceId,
        evidence_version: 1,
        replaces_report_id: null
      }
    });
    expect(created.status()).toBe(201);
    const report = await created.json() as { id: string; version: number; submitted_by: string; evidence_id: string };
    expect(report).toMatchObject({
      version: 1,
      submitted_by: employee.userId,
      evidence_id: evidenceId,
      receipt: "received",
      review: "not_reviewed"
    });
    expect((await worker.request.post(`/api/v1/locations/${locationId}/pos-reports`, {
      headers: idempotent(submitKey),
      data: {
        business_date: "2026-09-14",
        shift_assignment_id: assignmentId,
        evidence_id: evidenceId,
        evidence_version: 1,
        replaces_report_id: null
      }
    })).status()).toBe(201);
    const read = await owner.request.get(`/api/v1/locations/${locationId}/pos-reports/${report.id}`, { headers: ORIGIN });
    expect(read.status()).toBe(200);
    expect(await read.json()).toMatchObject({ id: report.id, submitted_by: employee.userId });

    const replacementEvidenceId = await createCleanEvidence(inspector, target, locationId, "operational", "pos_report");
    const replacement = await owner.request.post(`/api/v1/locations/${locationId}/pos-reports`, {
      headers: idempotent(),
      data: {
        business_date: "2026-09-14",
        shift_assignment_id: null,
        evidence_id: replacementEvidenceId,
        evidence_version: 1,
        replaces_report_id: report.id,
        expected_replaced_version: report.version,
        override_note: "Manager override after corrected source"
      }
    });
    expect(replacement.status()).toBe(201);
    const replacementReport = await replacement.json() as { id: string; version: number; submitted_by: string; supersedes_id: string };
    expect(replacementReport).toMatchObject({
      version: 2,
      submitted_by: target.owner.userId,
      supersedes_id: report.id
    });
    expect(await (await owner.request.get(`/api/v1/locations/${locationId}/pos-reports/${report.id}`, { headers: ORIGIN })).json())
      .toMatchObject({ id: report.id, receipt: "replaced" });
    const stale = await owner.request.post(`/api/v1/locations/${locationId}/pos-reports`, {
      headers: idempotent(),
      data: {
        business_date: "2026-09-14",
        shift_assignment_id: null,
        evidence_id: evidenceId,
        evidence_version: 1,
        replaces_report_id: report.id,
        expected_replaced_version: report.version,
        override_note: "Stale head"
      }
    });
    expect(stale.status()).toBe(409);

    const salesKey = "s".repeat(128);
    const salesBody = {
      business_date: "2026-09-14",
      report_id: replacementReport.id,
      report_version: replacementReport.version,
      gross_sales: money(maxMoney),
      void_total: null,
      categories: [],
      evidence_id: replacementEvidenceId
    };
    const sales = await owner.request.post(`/api/v1/locations/${locationId}/sales`, {
      headers: idempotent(salesKey), data: salesBody
    });
    expect(sales.status()).toBe(201);
    const receipt = await sales.json() as { id: string; request_id: string; status: string };
    expect(receipt).toMatchObject({ status: "accepted", request_id: expect.any(String) });
    expect(receipt.request_id).not.toBe(salesKey);
    expect((await owner.request.post(`/api/v1/locations/${locationId}/sales`, {
      headers: idempotent(`same-source-${randomUUID()}`), data: salesBody
    })).status()).toBe(201);
    const conflict = await owner.request.post(`/api/v1/locations/${locationId}/sales`, {
      headers: idempotent(), data: { ...salesBody, gross_sales: money("1") }
    });
    await expectErrorEnvelope(conflict, 409, "STATE_CONFLICT");
    const overMax = await owner.request.post(`/api/v1/locations/${locationId}/sales`, {
      headers: idempotent(), data: { ...salesBody, gross_sales: money("9223372036854775808") }
    });
    await expectErrorEnvelope(overMax, 400, "INVALID_REQUEST");
    expect(await counts(inspector, target.tenantId)).toMatchObject({
      reports: "2", sales: "1", commands: "4", audits: "3", outbox: "3"
    });

    await inspector.query("DELETE FROM bm_auth.sessions WHERE id=$1", [target.owner.sessionId]);
    const authorityLostReplay = await owner.request.post(`/api/v1/locations/${locationId}/sales`, {
      headers: idempotent(salesKey), data: salesBody
    });
    expect(authorityLostReplay.status()).toBe(401);
    expect(await counts(inspector, target.tenantId)).toMatchObject({ sales: "1" });
  } finally {
    await owner.close(); await worker.close(); await pool.end(); await inspector.end();
  }
});

test("BM-017 exact POS report reads conceal inaccessible reports like nonexistent reports", async ({ browser }) => {
  const pool = runtimePool();
  const inspector = inspectionPool();
  const target = await createHttpTenant(pool, "bm017-nondisclosure-target");
  const foreign = await createHttpTenant(pool, "bm017-nondisclosure-foreign");
  const owner = await actorContext(browser, target.owner);
  try {
    const foreignEvidenceId = await createCleanEvidence(inspector, foreign, foreign.locations[0], "operational", "pos_report");
    const foreignReport = await submitPosReport(pool, {
      sessionId: foreign.owner.sessionId,
      locationId: foreign.locations[0],
      business_date: "2026-09-14",
      shift_assignment_id: null,
      evidence_id: foreignEvidenceId,
      evidence_version: 1,
      replaces_report_id: null,
      override_note: "Foreign owner override fixture",
      idempotencyKey: randomUUID()
    });
    const inaccessible = await owner.request.get(
      `/api/v1/locations/${foreign.locations[0]}/pos-reports/${foreignReport.id}`, { headers: ORIGIN });
    const nonexistent = await owner.request.get(
      `/api/v1/locations/${foreign.locations[0]}/pos-reports/${randomUUID()}`, { headers: ORIGIN });
    await expectErrorEnvelope(inaccessible, 404, "NOT_FOUND");
    const inaccessibleBody = await inaccessible.json().catch(() => undefined);
    await expectErrorEnvelope(nonexistent, 404, "NOT_FOUND");
    const nonexistentBody = await nonexistent.json().catch(() => undefined);
    expect(JSON.stringify([inaccessibleBody, nonexistentBody])).not.toMatch(/BM403|tenant|foreign|permission|sql/iu);
  } finally { await owner.close(); await pool.end(); await inspector.end(); }
});

test("BM-017 rejects unauthenticated, cross-site, and uncontracted query requests", async ({ browser, request }) => {
  const pool = runtimePool();
  const target = await createHttpTenant(pool, "bm017-controls");
  const owner = await actorContext(browser, target.owner);
  try {
    for (const [method, path] of HTTP_OPERATIONS) {
      expect((await request.fetch(path, { method, headers: ORIGIN })).status(), `${method} ${path} unauthenticated`).toBe(401);
      expect((await owner.request.fetch(path, { method,
        headers: { origin: "https://hostile.example", "sec-fetch-site": "cross-site" } })).status(),
      `${method} ${path} hostile`).toBe(403);
      const uncontracted = await owner.request.fetch(`${path}?unexpected=1`, { method, headers: ORIGIN });
      expect(uncontracted.status(), `${method} ${path} query`).toBe(400);
      const duplicate = await owner.request.fetch(`${path}?unexpected=1&unexpected=2`, { method, headers: ORIGIN });
      expect(duplicate.status(), `${method} ${path} duplicate query`).toBe(400);
    }
  } finally { await owner.close(); await pool.end(); }
});

test("BM-017 bounded JSON failures and rate limits are enforced before Foundation execution", async ({ browser }) => {
  const pool = runtimePool();
  const target = await createHttpTenant(pool, "bm017-json-rate");
  const owner = await actorContext(browser, target.owner);
  try {
    const path = `/api/v1/locations/${target.locations[0]}/pos-reports`;
    expect((await owner.request.post(path, { headers: idempotent(), data: { unexpected: true } })).status()).toBe(400);
    expect((await owner.request.post(path, { headers: idempotent(), data: "{" })).status()).toBe(400);
    expect((await owner.request.post(path, { headers: { ...idempotent(), "content-type": "text/plain" }, data: "{}" })).status()).toBe(400);
    expect((await owner.request.post(path, { headers: idempotent(), data: { notes: "x".repeat(70_000) } })).status()).toBe(400);
    for (let attempt = 1; attempt <= 26; attempt += 1) {
      expect((await owner.request.post(path, { headers: idempotent(), data: {} })).status()).toBe(400);
    }
    const exhausted = await owner.request.post(path, { headers: idempotent(), data: {} });
    await expectErrorEnvelope(exhausted, 429, "RATE_LIMITED");
    const isolated = await owner.request.post(`/api/v1/locations/${target.locations[0]}/sales`, {
      headers: idempotent(), data: {}
    });
    expect(isolated.status()).toBe(400);
  } finally { await owner.close(); await pool.end(); }
});

test("BM-017 unexpected database permission failure is bounded", async ({ browser }) => {
  const pool = runtimePool();
  const inspector = inspectionPool();
  const target = await createHttpTenant(pool, "bm017-internal-error");
  const owner = await actorContext(browser, target.owner);
  let revoked = false;
  try {
    await inspector.query(
      "REVOKE EXECUTE ON FUNCTION bm.submit_pos_report(uuid,uuid,uuid,date,uuid,uuid,integer,uuid,text,integer,text) FROM bm_app"
    );
    revoked = true;
    const evidenceId = await createCleanEvidence(inspector, target, target.locations[0], "operational", "pos_report");
    const response = await owner.request.post(`/api/v1/locations/${target.locations[0]}/pos-reports`, {
      headers: idempotent(),
      data: {
        business_date: "2026-09-14",
        shift_assignment_id: null,
        evidence_id: evidenceId,
        evidence_version: 1,
        replaces_report_id: null,
        override_note: "Permission failure fixture"
      }
    });
    expect(response.status()).toBe(503);
    const payload = await response.json();
    expect(JSON.stringify(payload)).not.toMatch(/42501|submit_pos_report|permission|sql/iu);
  } finally {
    if (revoked) {
      await inspector.query(
        "GRANT EXECUTE ON FUNCTION bm.submit_pos_report(uuid,uuid,uuid,date,uuid,uuid,integer,uuid,text,integer,text) TO bm_app"
      );
    }
    await owner.close(); await pool.end(); await inspector.end();
  }
});
