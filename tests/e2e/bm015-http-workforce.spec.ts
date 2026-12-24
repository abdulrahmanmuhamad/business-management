import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createScheduleVersion, delegatePermission, publishScheduleVersion } from "../../packages/database/dist/index.js";
import { clockedWhole } from '../support/own-clock.js';
import {
  actorContext, createHttpTenant, createTenantActor, inspectionPool, mutationHeaders, runtimePool
} from "./bm013-http-helpers.js";

const ORIGIN = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" } as const;
const idempotent = (key = `bm015-${randomUUID()}`) => ({ ...mutationHeaders(key), "sec-fetch-site": "same-origin" });
const routeId = "10000000-0000-4000-8000-000000000001";
const HTTP_OPERATIONS = [
  ["POST", "/api/v1/me/time-logs"], ["GET", "/api/v1/me/time-logs"],
  ["POST", `/api/v1/me/time-logs/${routeId}/corrections`],
  ["GET", `/api/v1/locations/${routeId}/time-logs`], ["POST", `/api/v1/locations/${routeId}/time-logs`],
  ["POST", `/api/v1/locations/${routeId}/time-logs/${routeId}/corrections`],
  ["POST", `/api/v1/locations/${routeId}/employee-locations`],
  ["GET", `/api/v1/locations/${routeId}/employee-locations`],
  ["PATCH", `/api/v1/locations/${routeId}/employee-locations/${routeId}`],
  ["GET", "/api/v1/me/employee-locations"], ["POST", `/api/v1/locations/${routeId}/rates`],
  ["POST", `/api/v1/locations/${routeId}/paydays`], ["POST", "/api/v1/me/unscheduled-work"],
  ["GET", "/api/v1/me/unscheduled-work"], ["GET", `/api/v1/me/unscheduled-work/${routeId}`],
  ["POST", `/api/v1/me/unscheduled-work/${routeId}/corrections`],
  ["POST", `/api/v1/me/unscheduled-work/${routeId}/cancellation`],
  ["POST", `/api/v1/locations/${routeId}/unscheduled-work`], ["GET", "/api/v1/unscheduled-work"],
  ["GET", `/api/v1/unscheduled-work/${routeId}`],
  ["POST", `/api/v1/unscheduled-work/${routeId}/decision`],
  ["POST", `/api/v1/unscheduled-work/${routeId}/corrections`]
] as const;

test("BM-015 exposes all 22 contracted workforce operations over authenticated HTTP", async ({ browser }) => {
  const pool = runtimePool();
  const inspector = inspectionPool();
  const target = await createHttpTenant(pool, "bm015-http");
  const employee = await createTenantActor(pool, target, "employee", [target.locations[0]], "bm015-worker");
  const blockedCreateSubject = await createTenantActor(pool, target, "employee", [], "bm015-create-blocked");
  await delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId,
    subjectMembershipId: employee.membershipId ?? "", grant: { locationId: target.locations[0],
      feature: "operations", actions: ["view", "create", "edit", "cancel"],
      fields: ["operations.*", "payroll"], canDelegate: false }, idempotencyKey: randomUUID() });
  await delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId,
    subjectMembershipId: employee.membershipId ?? "", grant: { locationId: target.locations[0],
      feature: "schedules", actions: ["create"], fields: ["operations.*"], canDelegate: false },
    idempotencyKey: randomUUID() });
  const owner = await actorContext(browser, target.owner);
  const worker = await actorContext(browser, employee);
  try {
    const locationId = target.locations[0];
    const relationshipKey = `bm015-relationship-${randomUUID()}`;
    const beforeRelationship = await inspector.query<{ relationships: number; commands: number; audit: number; outbox: number }>(
      `SELECT
        (SELECT count(*)::int FROM bm.employee_location_assignments WHERE tenant_id=$1) relationships,
        (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1
          AND operation='timekeeping.employee_location.create') commands,
        (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) audit,
        (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) outbox`, [target.tenantId]);
    const createRelationship = await owner.request.post(`/api/v1/locations/${locationId}/employee-locations`, {
      headers: idempotent(relationshipKey), data: {
        subject_membership_id: blockedCreateSubject.membershipId, effective_from: "2020-01-01"
      }
    });
    expect(createRelationship.status()).toBe(200);
    const createdRelationship = await createRelationship.json() as Record<string, unknown>;
    expect(createdRelationship).toEqual({ id: expect.any(String), tenant_id: target.tenantId,
      location_id: locationId, subject_membership_id: blockedCreateSubject.membershipId,
      version: 1, status: "active", payroll_state: "configuration_required",
      employer_workweek_group_id: null });
    const storedRelationship = await inspector.query(
      `SELECT id,tenant_id,location_id,employee_membership_id AS subject_membership_id,version,status,payroll_state,
              employer_workweek_group_id
         FROM bm.employee_location_assignments WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, createdRelationship.id]);
    expect(storedRelationship.rows).toEqual([createdRelationship]);
    const afterRelationship = await inspector.query<{ relationships: number; commands: number; audit: number; outbox: number }>(
      `SELECT
        (SELECT count(*)::int FROM bm.employee_location_assignments WHERE tenant_id=$1) relationships,
        (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1
          AND operation='timekeeping.employee_location.create') commands,
        (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) audit,
        (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) outbox`, [target.tenantId]);
    expect(afterRelationship.rows[0]).toEqual({
      relationships: (beforeRelationship.rows[0]?.relationships ?? 0) + 1,
      commands: (beforeRelationship.rows[0]?.commands ?? 0) + 1,
      audit: beforeRelationship.rows[0]?.audit, outbox: beforeRelationship.rows[0]?.outbox
    });
    const relationshipReplay = await owner.request.post(`/api/v1/locations/${locationId}/employee-locations`, {
      headers: idempotent(relationshipKey), data: {
        subject_membership_id: blockedCreateSubject.membershipId, effective_from: "2020-01-01"
      }
    });
    expect(relationshipReplay.status()).toBe(200);
    expect(await relationshipReplay.json()).toEqual(createdRelationship);
    const changedRelationshipReplay = await owner.request.post(`/api/v1/locations/${locationId}/employee-locations`, {
      headers: idempotent(relationshipKey), data: {
        subject_membership_id: blockedCreateSubject.membershipId, effective_from: "2020-01-02"
      }
    });
    expect(changedRelationshipReplay.status()).toBe(409);
    const relationship = { id: employee.employeeLocationIds[0] ?? "", version: 1 };
    expect(relationship.id).not.toBe("");

    const locationRelationships = await owner.request.get(`/api/v1/locations/${locationId}/employee-locations?limit=1`, { headers: ORIGIN });
    expect(locationRelationships.status()).toBe(200);
    const firstRelationshipPage = await locationRelationships.json() as { items: unknown[]; next_cursor: string | null };
    expect(firstRelationshipPage.items).toHaveLength(1);
    expect(firstRelationshipPage.next_cursor).not.toBeNull();
    const secondRelationshipPage = await owner.request.get(
      `/api/v1/locations/${locationId}/employee-locations?cursor=${encodeURIComponent(firstRelationshipPage.next_cursor ?? "")}`,
      { headers: ORIGIN });
    expect(secondRelationshipPage.status()).toBe(200);
    expect((await secondRelationshipPage.json() as { items: unknown[] }).items).toHaveLength(1);
    const cursorText = firstRelationshipPage.next_cursor ?? "";
    const tamperedCursor = `${cursorText.slice(0, -1)}${cursorText.endsWith("A") ? "B" : "A"}`;
    expect((await owner.request.get(`/api/v1/locations/${locationId}/employee-locations?cursor=${encodeURIComponent(tamperedCursor)}`,
      { headers: ORIGIN })).status()).toBe(400);
    expect((await owner.request.get(
      `/api/v1/locations/${locationId}/employee-locations?limit=2&cursor=${encodeURIComponent(firstRelationshipPage.next_cursor ?? "")}`,
      { headers: ORIGIN })).status()).toBe(400);
    expect((await owner.request.get(
      `/api/v1/locations/${target.locations[1]}/employee-locations?cursor=${encodeURIComponent(firstRelationshipPage.next_cursor ?? "")}`,
      { headers: ORIGIN })).status()).toBe(400);
    expect((await worker.request.get(
      `/api/v1/locations/${locationId}/employee-locations?cursor=${encodeURIComponent(firstRelationshipPage.next_cursor ?? "")}`,
      { headers: ORIGIN })).status()).toBe(400);

    const updateRelationship = await owner.request.patch(
      `/api/v1/locations/${locationId}/employee-locations/${relationship.id}`,
      { headers: idempotent(), data: { expected_version: relationship.version, status: "active",
        payroll_state: "configured", employer_workweek_group_id: null } }
    );
    expect(updateRelationship.status()).toBe(200);
    const staleUpdate = await owner.request.patch(
      `/api/v1/locations/${locationId}/employee-locations/${relationship.id}`,
      { headers: idempotent(), data: { expected_version: relationship.version, status: "active",
        payroll_state: "configured", employer_workweek_group_id: null } }
    );
    expect(staleUpdate.status()).toBe(409);

    const ownRelationships = await worker.request.get("/api/v1/me/employee-locations?limit=1", { headers: ORIGIN });
    expect(ownRelationships.status()).toBe(200);
    expect(await ownRelationships.json()).toMatchObject({ items: [{ id: relationship.id, location_id: locationId }] });

    const today = new Date().toISOString().slice(0, 10);
    const schedule = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId,
      label: "BM-015 HTTP scheduled coverage", idempotencyKey: randomUUID() });
    const published = await publishScheduleVersion(pool, { sessionId: target.owner.sessionId,
      scheduleVersionId: schedule.scheduleVersionId, expectedScheduleVersion: schedule.version,
      assignments: [{ employeeLocationId: relationship.id, localDate: today,
        localStartAt: `${today}T08:00:00`, localEndAt: `${today}T16:00:00`,
        resolvedStartAt: `${today}T08:00:00Z`, resolvedEndAt: `${today}T16:00:00Z`,
        startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: [], overlapApproved: false }],
      idempotencyKey: randomUUID() });
    const shiftAssignmentId = published.assignmentIds[0];
    if (shiftAssignmentId === undefined) throw new Error("BM-015 schedule fixture did not create an assignment.");

    const timeBody = { employee_location_id: relationship.id, shift_assignment_id: shiftAssignmentId,
      starts_at: `${today}T08:00:00Z`, ends_at: `${today}T10:00:00Z`, breaks: [] };
    const ownerPersonalSubstitution = await owner.request.post("/api/v1/me/time-logs", {
      headers: idempotent(), data: timeBody });
    expect(ownerPersonalSubstitution.status()).toBe(403);
    const unauthorizedManager = await createTenantActor(pool, target, "manager", [locationId], "bm015-unauthorized-manager");
    const unauthorizedManagerContext = await actorContext(browser, unauthorizedManager);
    try {
      const deniedManagerCreate = await unauthorizedManagerContext.request.post(
        `/api/v1/locations/${locationId}/time-logs`, { headers: idempotent(), data: timeBody });
      expect(deniedManagerCreate.status()).toBe(403);
    } finally { await unauthorizedManagerContext.close(); }
    const wrongLocationCreate = await owner.request.post(`/api/v1/locations/${target.locations[1]}/time-logs`, {
      headers: idempotent(), data: timeBody });
    expect(wrongLocationCreate.status()).toBe(403);
    // Owner, 23 Dec 2026: a person's own time has to be on their own clock; without one it is refused, not saved.
    const unclocked = await worker.request.post("/api/v1/me/time-logs", { headers: idempotent(), data: timeBody });
    expect(unclocked.status()).toBe(422);
    expect((await unclocked.json() as { message: string }).message).toContain("a manager or the owner has to approve it");
    const clockPool = inspectionPool();
    try { await clockedWhole(clockPool, shiftAssignmentId); } finally { await clockPool.end(); }
    const ownCreate = await worker.request.post("/api/v1/me/time-logs", { headers: idempotent(), data: timeBody });
    const ownCreatePayload = await ownCreate.json();
    expect(ownCreate.status(), JSON.stringify(ownCreatePayload)).toBe(201);
    const ownLog = ownCreatePayload as { id: string; version: number };
    const ownList = await worker.request.get("/api/v1/me/time-logs?limit=1", { headers: ORIGIN });
    expect(ownList.status()).toBe(200);
    expect(await ownList.json()).toMatchObject({ items: [{ id: ownLog.id }] });
    const ownCorrection = await worker.request.post(`/api/v1/me/time-logs/${ownLog.id}/corrections`, {
      headers: idempotent(), data: { expected_version: ownLog.version, starts_at: `${today}T08:00:00Z`,
        ends_at: `${today}T10:00:00Z`, breaks: [{ starts_at: `${today}T09:00:00Z`, ends_at: `${today}T09:05:00Z` }] }
    });
    expect(ownCorrection.status()).toBe(200);
    expect(await ownCorrection.json()).toMatchObject({ id: ownLog.id, status: "active" });

    const managerCreate = await owner.request.post(`/api/v1/locations/${locationId}/time-logs`, {
      headers: idempotent(), data: { ...timeBody, starts_at: `${today}T10:00:00Z`, ends_at: `${today}T12:00:00Z` }
    });
    expect(managerCreate.status()).toBe(201);
    const managerLog = await managerCreate.json() as { id: string; version: number };
    const managerList = await owner.request.get(`/api/v1/locations/${locationId}/time-logs?limit=2`, { headers: ORIGIN });
    expect(managerList.status()).toBe(200);
    const managerItems = (await managerList.json() as { items: Record<string, unknown>[] }).items;
    expect(managerItems).toHaveLength(2);
    expect(managerItems.every((item) => !("hourly_rate" in item) && !("payroll_state" in item))).toBe(true);
    const managerCorrection = await owner.request.post(
      `/api/v1/locations/${locationId}/time-logs/${managerLog.id}/corrections`,
      { headers: idempotent(), data: { expected_version: managerLog.version, starts_at: `${today}T10:00:00Z`,
        ends_at: `${today}T12:00:00Z`, breaks: [] } }
    );
    expect(managerCorrection.status()).toBe(200);

    const rate = await owner.request.post(`/api/v1/locations/${locationId}/rates`, { headers: idempotent(), data: {
      employee_location_id: relationship.id, hourly_rate: "18.125000", currency: "USD",
      effective_from: `${today}T00:00:00Z`, effective_until: null
    } });
    expect(rate.status()).toBe(200);
    expect(await rate.json()).toMatchObject({ status: "accepted" });
    const payday = await owner.request.post(`/api/v1/locations/${locationId}/paydays`, { headers: idempotent(), data: {
      employee_location_id: relationship.id, period_start: today, period_end: today, pay_date: today,
      workweek_policy_id: null, schedule_label: "Synthetic same-day payday"
    } });
    expect(payday.status()).toBe(200);

    const exceptionBody = { employee_location_id: relationship.id, starts_at: `${today}T17:00:00Z`,
      ends_at: `${today}T18:00:00Z`, breaks: [], reason: "Synthetic unscheduled closeout" };
    const ownSubmit = await worker.request.post("/api/v1/me/unscheduled-work", { headers: idempotent(), data: exceptionBody });
    expect(ownSubmit.status()).toBe(201);
    const ownException = await ownSubmit.json() as { id: string; version: number };
    const ownExceptionList = await worker.request.get("/api/v1/me/unscheduled-work?limit=1", { headers: ORIGIN });
    expect(ownExceptionList.status()).toBe(200);
    const ownDetail = await worker.request.get(`/api/v1/me/unscheduled-work/${ownException.id}`, { headers: ORIGIN });
    expect(ownDetail.status()).toBe(200);
    const ownExceptionCorrection = await worker.request.post(
      `/api/v1/me/unscheduled-work/${ownException.id}/corrections`, { headers: idempotent(), data: {
        expected_version: ownException.version, starts_at: exceptionBody.starts_at, ends_at: exceptionBody.ends_at,
        breaks: [], reason: "Synthetic corrected unscheduled closeout" } }
    );
    expect(ownExceptionCorrection.status()).toBe(200);
    const correctedOwn = await ownExceptionCorrection.json() as { version: number };
    const ownCancellation = await worker.request.post(
      `/api/v1/me/unscheduled-work/${ownException.id}/cancellation`,
      { headers: idempotent(), data: { expected_version: correctedOwn.version, notes: "Submitted in error" } }
    );
    expect(ownCancellation.status()).toBe(200);

    const managerSubmit = await owner.request.post(`/api/v1/locations/${locationId}/unscheduled-work`, {
      headers: idempotent(), data: { ...exceptionBody, starts_at: `${today}T18:00:00Z`, ends_at: `${today}T19:00:00Z` }
    });
    expect(managerSubmit.status()).toBe(201);
    const reviewException = await managerSubmit.json() as { id: string; version: number };
    const reviewList = await owner.request.get("/api/v1/unscheduled-work?limit=10", { headers: ORIGIN });
    expect(reviewList.status()).toBe(200);
    const reviewDetail = await owner.request.get(`/api/v1/unscheduled-work/${reviewException.id}`, { headers: ORIGIN });
    expect(reviewDetail.status()).toBe(200);
    const reviewedCorrection = await owner.request.post(`/api/v1/unscheduled-work/${reviewException.id}/corrections`, {
      headers: idempotent(), data: { expected_version: reviewException.version, starts_at: `${today}T18:00:00Z`,
        ends_at: `${today}T19:15:00Z`, breaks: [], reason: "Manager verified closing interval" }
    });
    expect(reviewedCorrection.status()).toBe(200);
    const correctedReview = await reviewedCorrection.json() as { version: number };
    const decision = await owner.request.post(`/api/v1/unscheduled-work/${reviewException.id}/decision`, {
      headers: idempotent(), data: { expected_version: correctedReview.version, decision: "approve", notes: "Verified" }
    });
    expect(decision.status()).toBe(200);
    const approved = await decision.json() as { version: number; approved_time_log_id: string; state: string };
    expect(approved).toMatchObject({ state: "approved", grants_live_access: false,
      approved_time_log_id: expect.any(String) });
    const correctedAfterApproval = await owner.request.post(`/api/v1/unscheduled-work/${reviewException.id}/corrections`, {
      headers: idempotent(), data: { expected_version: approved.version, starts_at: `${today}T18:00:00Z`,
        ends_at: `${today}T19:20:00Z`, breaks: [], reason: "Manager verified revised closing interval" }
    });
    expect(correctedAfterApproval.status()).toBe(200);
    const pendingAgain = await correctedAfterApproval.json() as { version: number; state: string };
    expect(pendingAgain.state).toBe("pending");
    const reapproval = await owner.request.post(`/api/v1/unscheduled-work/${reviewException.id}/decision`, {
      headers: idempotent(), data: { expected_version: pendingAgain.version, decision: "approve", notes: "Re-verified" }
    });
    expect(reapproval.status()).toBe(200);
    expect(await reapproval.json()).toMatchObject({ state: "approved",
      approved_time_log_id: approved.approved_time_log_id, grants_live_access: false });

    await inspector.query("DELETE FROM bm_auth.sessions WHERE id=$1", [target.owner.sessionId]);
    const authorityLostReplay = await owner.request.post(`/api/v1/locations/${locationId}/employee-locations`, {
      headers: idempotent(relationshipKey), data: {
        subject_membership_id: blockedCreateSubject.membershipId, effective_from: "2020-01-01"
      }
    });
    expect(authorityLostReplay.status()).toBe(401);
  } finally {
    await owner.close(); await worker.close(); await pool.end(); await inspector.end();
  }
});

test("all 22 workforce operations reject unauthenticated, cross-site, and uncontracted query requests", async ({
  browser, request
}) => {
  const pool = runtimePool();
  const target = await createHttpTenant(pool, "bm015-controls");
  const owner = await actorContext(browser, target.owner);
  try {
    for (const [method, path] of HTTP_OPERATIONS) {
      const unauthenticated = await request.fetch(path, { method, headers: ORIGIN });
      expect(unauthenticated.status(), `${method} ${path} unauthenticated`).toBe(401);
      expect(unauthenticated.headers()["cache-control"]).toContain("no-store");

      const hostile = await owner.request.fetch(path, { method,
        headers: { origin: "https://hostile.example", "sec-fetch-site": "cross-site" } });
      expect(hostile.status(), `${method} ${path} hostile origin`).toBe(403);
      expect(hostile.headers()["cache-control"]).toContain("no-store");

      const separator = path.includes("?") ? "&" : "?";
      const uncontracted = await owner.request.fetch(`${path}${separator}unexpected=1`, { method, headers: ORIGIN });
      expect(uncontracted.status(), `${method} ${path} query rejection`).toBe(400);
      expect(uncontracted.headers()["cache-control"]).toContain("no-store");
    }
  } finally { await owner.close(); await pool.end(); }
});

test("unexpected PostgreSQL privilege failure stays a bounded internal HTTP error", async ({ browser }) => {
  const pool = runtimePool(), inspector = inspectionPool();
  const target = await createHttpTenant(pool, "bm015-internal-error");
  const subject = await createTenantActor(pool, target, "employee", [], "bm015-internal-subject");
  const owner = await actorContext(browser, target.owner);
  let revoked = false;
  try {
    await inspector.query("REVOKE INSERT ON bm.employee_location_assignments FROM bm_queue_executor");
    revoked = true;
    const response = await owner.request.post(
      `/api/v1/locations/${target.locations[0]}/employee-locations`, {
        headers: idempotent(), data: { subject_membership_id: subject.membershipId, effective_from: "2020-01-01" }
      });
    expect(response.status()).toBe(503);
    expect(response.headers()["cache-control"]).toContain("no-store");
    const payload = await response.json();
    expect(payload).toEqual({ code: "UNAVAILABLE", request_id: expect.any(String),
      message: "Workforce is temporarily unavailable." });
    expect(JSON.stringify(payload)).not.toMatch(/42501|postgres|employee_location_assignments|permission denied|sql/iu);
  } finally {
    if (revoked) await inspector.query("GRANT INSERT ON bm.employee_location_assignments TO bm_queue_executor");
    await owner.close(); await pool.end(); await inspector.end();
  }
});

test("workforce mutations reject unknown fields and bounded JSON failures before Foundation execution", async ({ browser }) => {
  const pool = runtimePool();
  const target = await createHttpTenant(pool, "bm015-json-controls");
  const owner = await actorContext(browser, target.owner);
  try {
    for (const [method, path] of HTTP_OPERATIONS.filter(([candidate]) => candidate !== "GET")) {
      const response = await owner.request.fetch(path, { method, headers: idempotent(), data: { unexpected: true } });
      expect(response.status(), `${method} ${path} unknown field`).toBe(400);
      expect(response.headers()["cache-control"]).toContain("no-store");
    }
    const targetPath = "/api/v1/me/time-logs";
    const malformed = await owner.request.post(targetPath, { headers: idempotent(), data: "{" });
    expect(malformed.status()).toBe(400);
    const wrongType = await owner.request.post(targetPath, {
      headers: { ...idempotent(), "content-type": "text/plain" }, data: "{}"
    });
    expect(wrongType.status()).toBe(400);
    const oversized = await owner.request.post(targetPath, {
      headers: idempotent(), data: { notes: "x".repeat(70_000) }
    });
    expect(oversized.status()).toBe(400);
  } finally { await owner.close(); await pool.end(); }
});

test("workforce mutation rate limit has exact allowance and operation/actor isolation", async ({ browser }) => {
  const pool = runtimePool();
  const target = await createHttpTenant(pool, "bm015-rate-controls");
  const second = await createTenantActor(pool, target, "partner", [], "bm015-rate-partner");
  const owner = await actorContext(browser, target.owner), partner = await actorContext(browser, second);
  const path = `/api/v1/locations/${target.locations[0]}/rates`;
  try {
    for (let attempt = 1; attempt <= 30; attempt += 1) {
      const response = await owner.request.post(path, { headers: idempotent(), data: {} });
      expect(response.status(), `allowed attempt ${attempt}`).toBe(400);
    }
    const exhausted = await owner.request.post(path, { headers: idempotent(), data: {} });
    expect(exhausted.status()).toBe(429);
    expect(Number(exhausted.headers()["retry-after"])).toBeGreaterThan(0);
    expect(await exhausted.json()).toMatchObject({ code: "RATE_LIMITED" });
    const isolatedActor = await partner.request.post(path, { headers: idempotent(), data: {} });
    expect(isolatedActor.status()).toBe(400);
    const isolatedOperation = await owner.request.post(`/api/v1/locations/${target.locations[0]}/paydays`, {
      headers: idempotent(), data: {}
    });
    expect(isolatedOperation.status()).toBe(400);
  } finally { await owner.close(); await partner.close(); await pool.end(); }
});
