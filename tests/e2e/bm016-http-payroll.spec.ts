import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createPayout, reviewUnscheduledWork, setEffectiveRate, setPayday, submitUnscheduledWork } from "../../packages/database/dist/index.js";
import {
  actorContext, createHttpTenant, createTenantActor, expectErrorEnvelope, inspectionPool, mutationHeaders, runtimePool
} from "./bm013-http-helpers.js";

const ORIGIN = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" } as const;
const idempotent = (key = `bm016-${randomUUID()}`) => ({ ...mutationHeaders(key), "sec-fetch-site": "same-origin" });
const money = (minorUnits: string) => ({ currency: "USD", minor_units: minorUnits });
const routeId = "10000000-0000-4000-8000-000000000001";
const HTTP_OPERATIONS = [
  ["GET", "/api/v1/me/pay"], ["POST", "/api/v1/me/advances"], ["GET", "/api/v1/me/advances"],
  ["POST", `/api/v1/advances/${routeId}/decision`], ["POST", `/api/v1/locations/${routeId}/manager-advances`],
  ["POST", `/api/v1/locations/${routeId}/pay-allocations`], ["GET", "/api/v1/advances"],
  ["GET", `/api/v1/advances/${routeId}`], ["POST", `/api/v1/me/advances/${routeId}/cancellation`],
  ["POST", `/api/v1/advances/${routeId}/repayments`], ["POST", `/api/v1/repayments/${routeId}/reversal`],
  ["GET", `/api/v1/advances/${routeId}/repayments`]
] as const;

test("BM-016 exposes the contracted payroll and advance operations over authenticated HTTP", async ({ browser }) => {
  const pool = runtimePool();
  const inspector = inspectionPool();
  const target = await createHttpTenant(pool, "bm016-http");
  const employee = await createTenantActor(pool, target, "employee", [target.locations[0]], "bm016-worker");
  const owner = await actorContext(browser, target.owner);
  const worker = await actorContext(browser, employee);
  try {
    const locationId = target.locations[0];
    const employeeLocationId = employee.employeeLocationIds[0];
    if (employeeLocationId === undefined) throw new Error("BM-016 employee fixture missing employee-location.");
    await inspector.query(
      "UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z', updated_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, employee.membershipId]
    );
    const today = "2026-09-24";
    await setEffectiveRate(pool, { sessionId: target.owner.sessionId, locationId, employeeLocationId,
      hourlyRate: "10.00", currency: "USD", effectiveFrom: `${today}T00:00:00Z`, effectiveUntil: null,
      calculationPolicyId: randomUUID(), idempotencyKey: randomUUID() });
    await setPayday(pool, { sessionId: target.owner.sessionId, locationId, employeeLocationId,
      periodStart: today, periodEnd: "2026-09-30", payDate: "2026-10-02", workweekPolicyId: null,
      scheduleLabel: "BM-016 same-day payroll", idempotencyKey: randomUUID() });
    await inspector.query(
      "UPDATE bm.employee_location_assignments SET payroll_state='configured', updated_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, employeeLocationId]
    );
    const exception = await submitUnscheduledWork(pool, { sessionId: employee.sessionId, employeeLocationId,
      startsAt: `${today}T08:00:00Z`, endsAt: `${today}T12:00:00Z`, breaks: [],
      reason: "BM-016 payroll fixture", idempotencyKey: randomUUID() });
    await reviewUnscheduledWork(pool, { sessionId: target.owner.sessionId, exceptionId: exception.id,
      expectedVersion: exception.version, decision: "approve", idempotencyKey: randomUUID() });
    const payBefore = await worker.request.get("/api/v1/me/pay?limit=10", { headers: ORIGIN });
    expect(payBefore.status()).toBe(200);
    expect(await payBefore.json()).toMatchObject({ items: [{ employee_location_id: employeeLocationId,
      paid: money("0") }] });

    const requestKey = `own-advance-${randomUUID()}`;
    const requested = await worker.request.post("/api/v1/me/advances", { headers: idempotent(requestKey),
      data: { employee_location_id: employeeLocationId, requested_amount: money("20000"),
        requested_date: today, notes: "Private advance request" } });
    expect(requested.status()).toBe(201);
    const advance = await requested.json() as { id: string; version: number };
    expect(advance).toMatchObject({ employee_location_id: employeeLocationId, source: "employee_request",
      state: "requested", payment_status: "unpaid", amount: money("20000"), payment_event_ids: [] });
    const replay = await worker.request.post("/api/v1/me/advances", { headers: idempotent(requestKey),
      data: { employee_location_id: employeeLocationId, requested_amount: money("20000"), requested_date: today,
        notes: "Private advance request" } });
    expect(replay.status()).toBe(201);
    expect(await replay.json()).toMatchObject({ id: advance.id });
    const changedReplay = await worker.request.post("/api/v1/me/advances", { headers: idempotent(requestKey),
      data: { employee_location_id: employeeLocationId, requested_amount: money("21000"), requested_date: today } });
    expect(changedReplay.status()).toBe(409);
    expect((await worker.request.get("/api/v1/me/advances?limit=1", { headers: ORIGIN })).status()).toBe(200);

    const approvedResponse = await owner.request.post(`/api/v1/advances/${advance.id}/decision`, {
      headers: idempotent(), data: { expected_version: advance.version, decision: "approve", notes: "Approved" }
    });
    expect(approvedResponse.status()).toBe(200);
    const approved = await approvedResponse.json() as { id: string; version: number };
    expect(approved).toMatchObject({ id: advance.id, state: "approved", payment_status: "unpaid" });
    const staleDecision = await owner.request.post(`/api/v1/advances/${advance.id}/decision`, {
      headers: idempotent(), data: { expected_version: advance.version, decision: "reject" }
    });
    expect(staleDecision.status()).toBe(409);

    const managerCreated = await owner.request.post(`/api/v1/locations/${locationId}/manager-advances`, {
      headers: idempotent(), data: { employee_location_id: employeeLocationId, amount: money("5000"),
        notes: "Manager recorded advance" }
    });
    expect(managerCreated.status()).toBe(201);
    expect(await managerCreated.json()).toMatchObject({ source: "manager_recorded", state: "approved",
      requested_date: expect.any(String), payment_status: "unpaid" });
    expect((await owner.request.get("/api/v1/advances?limit=2", { headers: ORIGIN })).status()).toBe(200);
    expect((await owner.request.get(`/api/v1/advances/${advance.id}`, { headers: ORIGIN })).status()).toBe(200);

    const payout = await createPayout(pool, { sessionId: target.owner.sessionId, locationId,
      occurredAt: `${today}T13:00:00Z`, method: "Cash", purpose: "Payroll",
      amount: { currency: "USD", minorUnits: "10000" }, paySubjectId: employeeLocationId,
      idempotencyKey: randomUUID() });
    if (!("economicEventId" in payout) || payout.economicEventId === null) throw new Error("Missing payroll payment event.");
    const allocation = await owner.request.post(`/api/v1/locations/${locationId}/pay-allocations`, {
      headers: idempotent(), data: { employee_location_id: employeeLocationId,
        payment_event_id: payout.economicEventId, expected_payment_version: payout.version,
        pay_period_id: null, advance_id: advance.id, amount: money("10000") }
    });
    expect(allocation.status()).toBe(201);
    expect(await allocation.json()).toMatchObject({ status: "accepted" });
    const afterAllocation = await owner.request.get(`/api/v1/advances/${advance.id}`, { headers: ORIGIN });
    expect(await afterAllocation.json()).toMatchObject({ payment_status: "partly_recorded",
      payment_event_id: payout.economicEventId, payment_event_ids: [payout.economicEventId] });

    const repayment = await owner.request.post(`/api/v1/advances/${advance.id}/repayments`, {
      headers: idempotent(), data: { amount: money("4000"), actual_repayment_at: `${today}T15:00:00Z` }
    });
    expect(repayment.status()).toBe(201);
    const history = await owner.request.get(`/api/v1/advances/${advance.id}/repayments?limit=10`, { headers: ORIGIN });
    expect(history.status()).toBe(200);
    const repaymentId = ((await history.json()) as { items: { id: string }[] }).items[0]?.id;
    expect(repaymentId).toEqual(expect.any(String));
    const reversal = await owner.request.post(`/api/v1/repayments/${repaymentId}/reversal`, {
      headers: idempotent(), data: { reason: "Cash repayment entered against wrong day" }
    });
    expect(reversal.status()).toBe(200);
    const duplicateReversal = await owner.request.post(`/api/v1/repayments/${repaymentId}/reversal`, {
      headers: idempotent(), data: { reason: "Duplicate reversal" }
    });
    expect(duplicateReversal.status()).toBe(409);
  } finally {
    await owner.close(); await worker.close(); await pool.end(); await inspector.end();
  }
});

test("BM-016 payroll operations reject unauthenticated, cross-site, and uncontracted query requests", async ({
  browser, request
}) => {
  const pool = runtimePool();
  const target = await createHttpTenant(pool, "bm016-controls");
  const owner = await actorContext(browser, target.owner);
  try {
    for (const [method, path] of HTTP_OPERATIONS) {
      expect((await request.fetch(path, { method, headers: ORIGIN })).status(), `${method} ${path} unauthenticated`).toBe(401);
      expect((await owner.request.fetch(path, { method,
        headers: { origin: "https://hostile.example", "sec-fetch-site": "cross-site" } })).status(),
      `${method} ${path} hostile`).toBe(403);
      const separator = path.includes("?") ? "&" : "?";
      const uncontracted = await owner.request.fetch(`${path}${separator}unexpected=1`, { method, headers: ORIGIN });
      expect(uncontracted.status(), `${method} ${path} query`).toBe(400);
    }
  } finally { await owner.close(); await pool.end(); }
});

test("BM-016 payroll bounded JSON failures and mutation rate limiting are enforced before Foundation execution", async ({
  browser
}) => {
  const pool = runtimePool();
  const target = await createHttpTenant(pool, "bm016-json-rate");
  const owner = await actorContext(browser, target.owner);
  try {
    const path = "/api/v1/me/advances";
    expect((await owner.request.post(path, { headers: idempotent(), data: { unexpected: true } })).status()).toBe(400);
    expect((await owner.request.post(path, { headers: idempotent(), data: "{" })).status()).toBe(400);
    expect((await owner.request.post(path, { headers: { ...idempotent(), "content-type": "text/plain" }, data: "{}" })).status()).toBe(400);
    for (let attempt = 1; attempt <= 27; attempt += 1) {
      expect((await owner.request.post(path, { headers: idempotent(), data: {} })).status()).toBe(400);
    }
    await expectErrorEnvelope(await owner.request.post(path, { headers: idempotent(), data: {} }), 429, "RATE_LIMITED");
    expect((await owner.request.post(`/api/v1/locations/${target.locations[0]}/manager-advances`, {
      headers: idempotent(), data: {}
    })).status()).toBe(400);
  } finally { await owner.close(); await pool.end(); }
});
