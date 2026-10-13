import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTenantFoundation,
  createTimeLog,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion
} from "../../packages/database/dist/index.js";

async function signIn(page: Page, request: APIRequestContext, email: string) {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send one-time code" }).click();
  await expect(page.getByText("A one-time code was sent")).toBeVisible();
  const captured = await request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` }
  });
  expect(captured.status()).toBe(200);
  const { otp } = await captured.json() as { otp: string };
  await page.getByLabel("One-time code").fill(otp);
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await expect(page).not.toHaveURL(/\/sign-in$/u);
}

test("owner and employee use the exact responsive weekly comparison with stable paging", async ({ browser, request }) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (databaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
  const pool = createDatabasePool(databaseUrl);
  const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
  const ownerEmail = `gap03-browser-owner-${randomUUID()}@example.invalid`;
  const employeeEmail = `gap03-browser-employee-${randomUUID()}@example.invalid`;
  let employeeLocationId: string;
  try {
    await createTenantFoundation(pool, {
      tenantId, legalEntityId, locationId, tenantName: "Synthetic GAP03 browser tenant",
      legalEntityName: "Synthetic GAP03 browser entity", locationName: "Synthetic GAP03 browser location",
      locationType: "gas_station", timezone: "America/New_York", currency: "USD",
      currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
    });
    const ownerId = await provisionIdentity(pool, { email: ownerEmail, name: "GAP03 Browser Owner", emailVerified: true });
    const employeeId = await provisionIdentity(pool, { email: employeeEmail, name: "GAP03 Browser Employee", emailVerified: true });
    await provisionTenantPrimaryOwner(pool, tenantId, ownerId);
    const membershipId = await addTenantMembership(pool, {
      tenantId, actorUserId: ownerId, subjectUserId: employeeId, role: "employee", idempotencyKey: randomUUID()
    });
    employeeLocationId = await assignLocation(pool, {
      tenantId, actorUserId: ownerId, membershipId, locationId, role: "employee",
      activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
    const ownerSessionId = randomUUID();
    await pool.query(
      `INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
       VALUES($1,$2,$3,statement_timestamp()+interval '1 hour','passkey',statement_timestamp(),$4)`,
      [ownerSessionId, ownerId, randomUUID().replaceAll("-", ""), tenantId]
    );
    const assignments = [];
    const segments = [
      ["00:00:00", "04:00:00", "04:00:00", "08:00:00"],
      ["04:00:00", "08:00:00", "08:00:00", "12:00:00"],
      ["08:00:00", "12:00:00", "12:00:00", "16:00:00"],
      ["12:00:00", "16:00:00", "16:00:00", "20:00:00"]
    ];
    for (let day = 5; day <= 11; day += 1) {
      const date = `2026-10-${String(day).padStart(2, "0")}`;
      for (const [localStart, localEnd, utcStart, utcEnd] of segments) assignments.push({
        employeeLocationId, localDate: date, localStartAt: `${date}T${localStart}`,
        localEndAt: `${date}T${localEnd}`, resolvedStartAt: `${date}T${utcStart}Z`,
        resolvedEndAt: `${date}T${utcEnd}Z`, startUtcOffsetSeconds: -14400,
        endUtcOffsetSeconds: -14400, responsibilities: ["operations"], overlapApproved: false
      });
    }
    const draft = await createScheduleVersion(pool, {
      sessionId: ownerSessionId, locationId, label: "GAP03 browser paging", idempotencyKey: randomUUID()
    });
    const published = await publishScheduleVersion(pool, {
      sessionId: ownerSessionId, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version, assignments, idempotencyKey: randomUUID()
    });
    const firstAssignment = published.assignmentIds[0];
    if (firstAssignment === undefined) throw new Error("Browser fixture assignment missing.");
    await createTimeLog(pool, {
      sessionId: ownerSessionId, locationId, employeeLocationId, shiftAssignmentId: firstAssignment,
      startsAt: "2026-10-05T04:15:00Z", endsAt: "2026-10-05T07:45:00Z",
      breaks: [{ startsAt: "2026-10-05T06:00:00Z", endsAt: "2026-10-05T06:15:00Z" }],
      notes: "GAP03 browser exact row", idempotencyKey: randomUUID()
    });
  } finally {
    await pool.end();
  }

  const ownerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const employeeContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const owner = await ownerContext.newPage();
    await signIn(owner, request, ownerEmail);
    await owner.goto(`/workforce?location=${locationId}&workforce_week=2026-10-05`);
    const weekly = owner.getByTestId("weekly-workforce");
    await expect(weekly.getByRole("heading", { name: "Planned versus recorded week" })).toBeVisible();
    await expect(weekly.getByText("America/New_York", { exact: false })).toBeVisible();
    await expect(weekly.getByText("Recorded means submitted time, not verified attendance.")).toBeVisible();
    await expect(weekly.getByText("Complete totals for 28 filtered rows", { exact: false })).toBeVisible();
    await expect(weekly.getByRole("listitem")).toHaveCount(25);
    await weekly.getByRole("button", { name: "Load more rows" }).click();
    await expect(weekly.getByRole("listitem")).toHaveCount(28);
    await weekly.getByLabel("Status").selectOption("recorded");
    await expect(owner).toHaveURL(/workforce_status=recorded/u);
    await expect(weekly.getByText("Recorded gross")).toBeVisible();
    await expect(weekly.getByText("Breaks", { exact: true })).toBeVisible();
    await expect(weekly.getByText("Recorded net")).toBeVisible();
    await weekly.getByRole("button", { name: "Open time log" }).click();
    await expect(owner.getByRole("heading", { name: "Time Log", exact: true })).toBeVisible();

    const employee = await employeeContext.newPage();
    await signIn(employee, request, employeeEmail);
    await employee.goto(`/workforce?location=${locationId}&workforce_week=2026-10-05&workforce_employee=${employeeLocationId}`);
    const personal = employee.getByTestId("weekly-workforce");
    await expect(personal.getByText("Personal comparison")).toBeVisible();
    await expect(employee).not.toHaveURL(/workforce_employee=/u);
    await expect(personal.getByLabel("Employee")).toHaveCount(0);
    await expect(personal.getByText("You", { exact: true }).first()).toBeVisible();
    expect((await employee.request.get(`/api/v1/locations/${locationId}/workforce-week?week=2026-10-05`, {
      headers: { origin: "http://localhost:3100" }
    })).status()).toBe(404);
  } finally {
    await Promise.all([ownerContext.close(), employeeContext.close()]);
  }
});
