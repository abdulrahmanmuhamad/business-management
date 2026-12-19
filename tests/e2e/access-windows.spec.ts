import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTenantFoundation,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion
} from "../../packages/database/dist/index.js";

async function signInWithOtp(page: Page, request: APIRequestContext, email: string): Promise<void> {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send one-time code" }).click();
  await expect(page.getByText("A one-time code was sent")).toBeVisible();
  const captured = await request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` }
  });
  expect(captured.status()).toBe(200);
  const payload = await captured.json() as { otp: string };
  await page.getByLabel("One-time code").fill(payload.otp);
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await expect(page).not.toHaveURL(/\/sign-in$/u);
}

function mutationHeaders(key: string) {
  return {
    origin: "http://localhost:3100",
    "content-type": "application/json",
    "idempotency-key": key
  };
}

function utcDateAtOffset(anchor: Date, offsetDays: number): string {
  return new Date(Date.UTC(
    anchor.getUTCFullYear(),
    anchor.getUTCMonth(),
    anchor.getUTCDate() + offsetDays
  )).toISOString().slice(0, 10);
}

async function commandSession(
  databaseUrl: string,
  userId: string,
  tenantId: string
): Promise<string> {
  const pool = createDatabasePool(databaseUrl);
  try {
    const sessionId = randomUUID();
    await pool.query(
      `INSERT INTO bm_auth.sessions
         (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
       VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
      [sessionId, userId, randomUUID().replaceAll("-", ""), tenantId]
    );
    return sessionId;
  } finally {
    await pool.end();
  }
}

test("BM-010 coverage mutation and personal schedule API journey is private, strict, and revocable", async ({
  browser,
  request
}) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  const migrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
  if (databaseUrl === undefined || migrationDatabaseUrl === undefined) {
    throw new Error("TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL are required.");
  }
  const scheduleDateAnchor = new Date();
  const firstScheduleDate = utcDateAtOffset(scheduleDateAnchor, -7);
  const secondScheduleDate = utcDateAtOffset(scheduleDateAnchor, 7);
  const changedProjectionDate = utcDateAtOffset(scheduleDateAnchor, 14);
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const ownerEmail = `e2e-bm010-owner-${randomUUID()}@example.invalid`;
  const employeeEmail = `e2e-bm010-employee-${randomUUID()}@example.invalid`;
  const pool = createDatabasePool(databaseUrl);
  let ownerUserId: string;
  let ownerMembershipId: string;
  let ownerCommandSessionId: string;
  let employeeMembershipId: string;
  let employeeLocationId: string;
  try {
    await createTenantFoundation(pool, {
      tenantId,
      tenantName: "Synthetic BM-010 browser tenant",
      legalEntityId,
      legalEntityName: "Synthetic BM-010 browser entity",
      locationId,
      locationName: "Synthetic BM-010 browser location",
      locationType: "gas_station",
      timezone: "UTC",
      currency: "USD",
      currencyPrecision: 2,
      pncWindowCutoff: "22:00:00",
      businessDayCutoff: "04:00:00"
    });
    ownerUserId = await provisionIdentity(pool, {
      email: ownerEmail,
      name: "Synthetic BM-010 browser owner",
      emailVerified: true
    });
    ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
    const employeeUserId = await provisionIdentity(pool, {
      email: employeeEmail,
      name: "Synthetic BM-010 browser employee",
      emailVerified: true
    });
    employeeMembershipId = await addTenantMembership(pool, {
      tenantId,
      actorUserId: ownerUserId,
      subjectUserId: employeeUserId,
      role: "employee",
      idempotencyKey: randomUUID()
    });
    employeeLocationId = await assignLocation(pool, {
      tenantId,
      actorUserId: ownerUserId,
      membershipId: employeeMembershipId,
      locationId,
      role: "employee",
      activeFrom: "2020-01-01",
      idempotencyKey: randomUUID()
    });
    ownerCommandSessionId = await commandSession(databaseUrl, ownerUserId, tenantId);
    const draft = await createScheduleVersion(pool, {
      sessionId: ownerCommandSessionId,
      locationId,
      label: "BM-010 browser personal history",
      idempotencyKey: randomUUID()
    });
    await publishScheduleVersion(pool, {
      sessionId: ownerCommandSessionId,
      scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [
        {
          employeeLocationId,
          localDate: firstScheduleDate,
          localStartAt: `${firstScheduleDate}T06:00:00`,
          localEndAt: `${firstScheduleDate}T14:00:00`,
          resolvedStartAt: `${firstScheduleDate}T06:00:00Z`,
          resolvedEndAt: `${firstScheduleDate}T14:00:00Z`,
          startUtcOffsetSeconds: 0,
          endUtcOffsetSeconds: 0,
          responsibilities: ["operations"],
          overlapApproved: false
        },
        {
          employeeLocationId,
          localDate: secondScheduleDate,
          localStartAt: `${secondScheduleDate}T06:00:00`,
          localEndAt: `${secondScheduleDate}T14:00:00`,
          resolvedStartAt: `${secondScheduleDate}T06:00:00Z`,
          resolvedEndAt: `${secondScheduleDate}T14:00:00Z`,
          startUtcOffsetSeconds: 0,
          endUtcOffsetSeconds: 0,
          responsibilities: [],
          overlapApproved: false
        }
      ],
      idempotencyKey: randomUUID()
    });
  } finally {
    await pool.end();
  }

  const ownerContext = await browser.newContext();
  const employeeContext = await browser.newContext();
  try {
    const ownerPage = await ownerContext.newPage();
    const employeePage = await employeeContext.newPage();
    await signInWithOtp(ownerPage, request, ownerEmail);
    await signInWithOtp(employeePage, request, employeeEmail);

    const now = new Date();
    const coverageBody = {
      subject_membership_id: employeeMembershipId,
      starts_at: new Date(now.getTime() - 5 * 60_000).toISOString(),
      ends_at: new Date(now.getTime() + 30 * 60_000).toISOString(),
      actions: ["view"],
      fields: ["notes"]
    };
    const createKey = `e2e-bm010-create-${randomUUID()}`;
    const missingCsrf = await ownerPage.request.post(
      `/api/v1/locations/${locationId}/coverage-grants`,
      {
        headers: { "content-type": "application/json", "idempotency-key": createKey },
        data: coverageBody
      }
    );
    expect(missingCsrf.status()).toBe(403);
    const injected = await ownerPage.request.post(
      `/api/v1/locations/${locationId}/coverage-grants`,
      {
        headers: mutationHeaders(`e2e-bm010-injected-${randomUUID()}`),
        data: { ...coverageBody, actor_id: ownerUserId }
      }
    );
    expect(injected.status()).toBe(400);

    const createdResponse = await ownerPage.request.post(
      `/api/v1/locations/${locationId}/coverage-grants`,
      { headers: mutationHeaders(createKey), data: coverageBody }
    );
    expect(createdResponse.status()).toBe(200);
    expect(createdResponse.headers()["cache-control"]).toContain("no-store");
    const created = await createdResponse.json() as {
      id: string;
      version: number;
      status: string;
      request_id: string;
    };
    expect(Object.keys(created).sort()).toEqual(["id", "request_id", "status", "version"]);
    expect(created).toMatchObject({ version: 1, status: "active" });

    const managementList = await ownerPage.request.get(
      `/api/v1/locations/${locationId}/coverage-grants?status=active&limit=1`
    );
    expect(managementList.status()).toBe(200);
    expect(managementList.headers()["cache-control"]).toContain("no-store");
    expect(await managementList.json()).toMatchObject({
      items: [{
        id: created.id,
        subject_membership_id: employeeMembershipId,
        location_id: locationId,
        status: "active",
        can_revoke: true,
        scope_semantics: "separate_record_no_implicit_union",
        responsibility_semantics: "descriptive_labels_only"
      }],
      next_cursor: null
    });
    expect((await employeePage.request.get(
      `/api/v1/locations/${locationId}/coverage-grants?status=active`
    )).status()).toBe(404);
    const ownCoverage = await employeePage.request.get("/api/v1/me/coverage-grants?limit=1");
    expect(ownCoverage.status()).toBe(200);
    expect(await ownCoverage.json()).toMatchObject({
      items: [{
        id: created.id,
        subject_membership_id: employeeMembershipId,
        location_id: locationId,
        status: "active"
      }],
      next_cursor: null
    });

    const replay = await ownerPage.request.post(
      `/api/v1/locations/${locationId}/coverage-grants`,
      { headers: mutationHeaders(createKey), data: coverageBody }
    );
    expect(replay.status()).toBe(200);
    expect(await replay.json()).toMatchObject({ id: created.id, version: 1, status: "active" });
    const changedReplay = await ownerPage.request.post(
      `/api/v1/locations/${locationId}/coverage-grants`,
      { headers: mutationHeaders(createKey), data: { ...coverageBody, fields: ["amount"] } }
    );
    expect(changedReplay.status()).toBe(409);

    const firstSchedule = await employeePage.request.get("/api/v1/me/schedule?limit=1");
    expect(firstSchedule.status()).toBe(200);
    expect(firstSchedule.headers()["cache-control"]).toContain("private");
    expect(firstSchedule.headers()["cache-control"]).toContain("no-store");
    const firstPage = await firstSchedule.json() as {
      items: Record<string, unknown>[];
      next_cursor: string | null;
    };
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.next_cursor).not.toBeNull();
    expect(firstPage.items[0]).toMatchObject({
      subject_membership_id: employeeMembershipId,
      location_id: locationId,
      location_label: "Synthetic BM-010 browser location"
    });
    expect(firstPage.items[0]).not.toHaveProperty("employee_location_id");
    expect(firstPage.items[0]).not.toHaveProperty("snapshot");

    const secondSchedule = await employeePage.request.get(
      `/api/v1/me/schedule?cursor=${encodeURIComponent(firstPage.next_cursor ?? "")}`
    );
    expect(secondSchedule.status()).toBe(200);
    const secondPage = await secondSchedule.json() as {
      items: { id: string }[];
      next_cursor: string | null;
    };
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.items[0]?.id).not.toBe(firstPage.items[0]?.id);
    expect(secondPage.next_cursor).toBeNull();

    const projectionPool = createDatabasePool(databaseUrl);
    try {
      const changedDraft = await createScheduleVersion(projectionPool, {
        sessionId: ownerCommandSessionId,
        locationId,
        label: "BM-010 browser changed projection",
        idempotencyKey: randomUUID()
      });
      await publishScheduleVersion(projectionPool, {
        sessionId: ownerCommandSessionId,
        scheduleVersionId: changedDraft.scheduleVersionId,
        expectedScheduleVersion: changedDraft.version,
        assignments: [{
          employeeLocationId,
          localDate: changedProjectionDate,
          localStartAt: `${changedProjectionDate}T06:00:00`,
          localEndAt: `${changedProjectionDate}T14:00:00`,
          resolvedStartAt: `${changedProjectionDate}T06:00:00Z`,
          resolvedEndAt: `${changedProjectionDate}T14:00:00Z`,
          startUtcOffsetSeconds: 0,
          endUtcOffsetSeconds: 0,
          responsibilities: [],
          overlapApproved: false
        }],
        idempotencyKey: randomUUID()
      });
    } finally {
      await projectionPool.end();
    }
    const changedSnapshot = await employeePage.request.get(
      `/api/v1/me/schedule?cursor=${encodeURIComponent(firstPage.next_cursor ?? "")}`
    );
    expect(changedSnapshot.status()).toBe(409);
    expect(await changedSnapshot.json()).toMatchObject({ code: "STATE_CONFLICT" });

    const cursor = firstPage.next_cursor ?? "";
    const tamperedCursor = `${cursor.slice(0, -1)}${cursor.endsWith("A") ? "B" : "A"}`;
    expect((await employeePage.request.get(
      `/api/v1/me/schedule?cursor=${encodeURIComponent(tamperedCursor)}`
    )).status()).toBe(400);
    expect((await employeePage.request.get("/api/v1/me/schedule?from=2026-09-01")).status()).toBe(400);
    expect((await ownerPage.request.get(
      `/api/v1/me/schedule?cursor=${encodeURIComponent(cursor)}`
    )).status()).toBe(400);

    const revokeKey = `e2e-bm010-revoke-${randomUUID()}`;
    const revokeResponse = await ownerPage.request.post(
      `/api/v1/locations/${locationId}/coverage-grants/${created.id}/revoke`,
      {
        headers: mutationHeaders(revokeKey),
        data: { expected_version: created.version, notes: "Browser revocation" }
      }
    );
    expect(revokeResponse.status()).toBe(200);
    const revoked = await revokeResponse.json() as Record<string, unknown>;
    expect(Object.keys(revoked).sort()).toEqual(["id", "request_id", "status", "version"]);
    expect(revoked).toMatchObject({ id: created.id, version: 2, status: "cancelled" });
    const ownRevokedCoverage = await employeePage.request.get("/api/v1/me/coverage-grants");
    expect(ownRevokedCoverage.status()).toBe(200);
    expect(await ownRevokedCoverage.json()).toMatchObject({
      items: [{ id: created.id, version: 2, status: "revoked" }]
    });
    const revokeReplay = await ownerPage.request.post(
      `/api/v1/locations/${locationId}/coverage-grants/${created.id}/revoke`,
      {
        headers: mutationHeaders(revokeKey),
        data: { expected_version: created.version, notes: "Browser revocation" }
      }
    );
    expect(revokeReplay.status()).toBe(200);
    expect(await revokeReplay.json()).toMatchObject({ id: created.id, version: 2, status: "cancelled" });

    await ownerPage.goto(`/schedule?location=${locationId}&builder=legacy`);
    await expect(ownerPage.getByText("Builder details are unavailable for this older publication", { exact: false })).toBeVisible();
    await expect(ownerPage.getByRole("heading", { name: "Location Assignments", exact: true })).toBeVisible();
    await expect(ownerPage.getByRole("heading", { name: "Schedule Draft", exact: true })).toHaveCount(0);
    await expect(ownerPage.getByRole('heading', { name: 'Shift Template', exact: true })).toBeVisible();
    // Owner, 18 Dec 2026: extra help (temporary coverage) is added on the schedule's Coverage tab.
    await ownerPage.getByRole("navigation", { name: "Schedule sections" }).getByRole("link", { name: "Coverage" }).click();
    const coverageForm = ownerPage.getByRole("complementary", { name: "Grant temporary coverage" });
    await expect(coverageForm.getByRole("heading", { name: "Add extra help" })).toBeVisible();
    await coverageForm.getByRole("combobox", { name: "Who", exact: true })
      .selectOption({ label: "Synthetic BM-010 browser employee" });
    const uiCoverageStart = new Date(Date.now() - 2 * 60_000).toISOString().slice(0, 16);
    const uiCoverageEnd = new Date(Date.now() + 45 * 60_000).toISOString().slice(0, 16);
    await coverageForm.getByLabel("Starts", { exact: true }).fill(uiCoverageStart);
    await coverageForm.getByLabel("Ends", { exact: true }).fill(uiCoverageEnd);
    await coverageForm.getByLabel("Why").fill("Rendered desktop-to-mobile coverage journey");
    await coverageForm.getByRole("button", { name: "Check before saving" }).click();
    await expect(coverageForm.getByLabel("Temporary coverage confirmation")).toContainText("Synthetic BM-010 browser employee");
    await coverageForm.getByRole("button", { name: "Add extra help" }).click();
    await expect(ownerPage.getByText("Temporary coverage was granted and persisted.")).toBeVisible();
    const activeCoverageRow = ownerPage.getByRole("region", { name: "Coverage" }).getByRole("row").filter({ hasText: "Synthetic BM-010 browser employee" }).filter({ has: ownerPage.getByRole("button", { name: "Revoke" }) });
    await expect(activeCoverageRow).toHaveCount(1);

    await employeePage.setViewportSize({ width: 390, height: 844 });
    await employeePage.goto(`/schedule?location=${locationId}`);
    const ownCoveragePanel = employeePage.locator("details").filter({ has: employeePage.getByText("My temporary coverage", { exact: true }) });
    await ownCoveragePanel.locator("summary").click();
    await expect(ownCoveragePanel.getByText("Synthetic BM-010 browser location")).toHaveCount(2);
    await expect(ownCoveragePanel.locator("p").filter({ hasText: / · active$/u })).toBeVisible();

    await activeCoverageRow.getByRole("button", { name: "Revoke" }).click();
    const revokePanel = ownerPage.getByRole("region", { name: "Confirm coverage revocation" });
    await revokePanel.getByLabel("Reason").fill("Rendered coverage revocation proof");
    await revokePanel.getByRole("button", { name: "Confirm Revocation" }).click();
    await expect(ownerPage.getByText(
      "The selected coverage grant was revoked. Other valid authority may still apply."
    )).toBeVisible();
    await employeePage.reload();
    await ownCoveragePanel.locator("summary").click();
    await expect(ownCoveragePanel.locator("p").filter({ hasText: / · revoked$/u }).last()).toBeVisible();

    const inspector = createDatabasePool(migrationDatabaseUrl);
    try {
      await inspector.query(
        `UPDATE bm.tenant_memberships
            SET status='revoked',revoked_at=transaction_timestamp(),version=version+1,
                updated_at=transaction_timestamp()
          WHERE tenant_id=$1 AND id=$2`,
        [tenantId, employeeMembershipId]
      );
    } finally {
      await inspector.end();
    }
    expect((await employeePage.request.get(
      `/api/v1/me/schedule?cursor=${encodeURIComponent(cursor)}`
    )).status()).toBe(401);

    expect(ownerMembershipId).toMatch(/^[0-9a-f-]{36}$/u);
  } finally {
    await Promise.all([ownerContext.close(), employeeContext.close()]);
  }
});
