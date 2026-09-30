import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  applyLocationOperationsPreset,
  createLocationShiftTemplate,
  createScheduleDraftIntent,
  publishScheduleDraftIntent
} from "../../packages/database/dist/index.js";
import {
  businessDateForLocationLocal,
  locationLocalDateTimeToInstant
} from "../../apps/web/lib/location-local-time.js";
import {
  actorContext,
  createHttpTenant,
  createTenantActor,
  inspectionPool,
  runtimePool
} from "./bm013-http-helpers.js";

function formWithHeading(page: Page, heading: string): Locator {
  return page.locator("form").filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
}

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

test("Operations datetime-local uses the selected location timezone, not the browser timezone", async ({ browser }) => {
  test.setTimeout(90_000);
  const runtime = runtimePool();
  const inspector = inspectionPool();
  const target = await createHttpTenant(runtime, "operations-location-timezone");
  const locationId = target.locations[0], otherLocationId = target.locations[1];
  await inspector.query(
    `UPDATE bm.locations SET timezone=CASE WHEN id=$2 THEN 'America/New_York' ELSE 'America/Los_Angeles' END,
       business_day_cutoff='04:00' WHERE tenant_id=$1 AND id=ANY($3::uuid[])`,
    [target.tenantId, locationId, [locationId, otherLocationId]]
  );
  const employee = await createTenantActor(runtime, target, "employee", [locationId], "timezone-worker");
  const assignmentId = employee.employeeLocationIds[0];
  if (!employee.membershipId || !assignmentId) throw new Error("Timezone browser fixture is incomplete.");
  await applyLocationOperationsPreset(runtime, {
    sessionId: target.owner.sessionId, locationId, membershipId: employee.membershipId,
    kind: "employee", includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID()
  });

  const now = new Date();
  const localParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(now);
  const part = (name: string) => localParts.find((item) => item.type === name)?.value ?? "";
  const localDate = `${part("year")}-${part("month")}-${part("day")}`;
  const localTime = `${localDate}T${part("hour")}:${part("minute")}`;
  const nextDate = addDays(localDate, 1);
  const start = locationLocalDateTimeToInstant(`${localDate}T00:00`, "America/New_York");
  const end = locationLocalDateTimeToInstant(`${nextDate}T00:00`, "America/New_York");
  const expected = locationLocalDateTimeToInstant(localTime, "America/New_York");
  const expectedBusinessDate = businessDateForLocationLocal(localTime, "04:00:00");
  if (!start.ok || !end.ok || !expected.ok || expectedBusinessDate === null) {
    throw new Error("Timezone browser fixture resolved an unsupported local time.");
  }
  const offsetSeconds = Math.round((Date.parse(`${localDate}T00:00:00Z`) - Date.parse(start.instant)) / 1000);
  const nextOffsetSeconds = Math.round((Date.parse(`${nextDate}T00:00:00Z`) - Date.parse(end.instant)) / 1000);
  const weekday = new Date(`${localDate}T12:00:00Z`).getUTCDay() || 7;
  const template = await createLocationShiftTemplate(runtime, {
    sessionId: target.owner.sessionId, locationId, name: "Timezone all-day shift",
    localStartTime: "00:00", localEndTime: "00:00", endDayOffset: 1,
    graceBeforeMinutes: 0, graceAfterMinutes: 0, idempotencyKey: randomUUID()
  });
  const draft = await createScheduleDraftIntent(runtime, {
    sessionId: target.owner.sessionId, locationId, fromDate: localDate, throughDate: localDate,
    timezone: "America/New_York", assignments: [{
      subjectMembershipId: employee.membershipId,
      locationShiftTemplateId: template.locationShiftTemplateId,
      weekdays: [weekday]
    }], idempotencyKey: randomUUID()
  });
  await publishScheduleDraftIntent(runtime, {
    sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
    expectedScheduleVersion: draft.version, assignments: [{
      subjectMembershipId: employee.membershipId, employeeLocationId: assignmentId,
      locationShiftTemplateId: template.locationShiftTemplateId, localDate,
      localStartAt: `${localDate}T00:00:00`, localEndAt: `${nextDate}T00:00:00`,
      resolvedStartAt: start.instant, resolvedEndAt: end.instant,
      startUtcOffsetSeconds: offsetSeconds, endUtcOffsetSeconds: nextOffsetSeconds,
      overlapApproved: false
    }], idempotencyKey: randomUUID()
  });

  const employeeContext = await actorContext(browser, employee, "UTC");
  const ownerContext = await actorContext(browser, target.owner, "America/Los_Angeles");
  const employeePage = await employeeContext.newPage(), ownerPage = await ownerContext.newPage();
  try {
    await employeePage.goto(`/operations?location=${locationId}`);
    await expect(employeePage.getByRole("heading", { name: "Operations", exact: true })).toBeVisible();
    expect(await employeePage.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe("UTC");
    const safeForm = formWithHeading(employeePage, "New Safe Drop");
    await safeForm.getByLabel("Category").selectOption({ label: "Reg Safe" });
    await safeForm.getByLabel("Amount").fill("12.34");
    await safeForm.getByLabel("Occurred at").fill(localTime);
    const safeResponse = employeePage.waitForResponse((response) => response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/v1/locations/${locationId}/safe-drops`);
    await safeForm.getByRole("button", { name: "Save Safe Drop" }).click();
    const safe = await safeResponse;
    const safeBody = await safe.json() as { id?: string; error?: string };
    expect(safe.status(), JSON.stringify(safeBody)).toBe(201);
    const safeId = String(safeBody.id);

    const payoutForm = formWithHeading(employeePage, "New Payout");
    await payoutForm.getByLabel("Purpose").selectOption({ label: "Owner Expense" });
    await payoutForm.getByLabel("Method").selectOption({ label: "Cash" });
    await payoutForm.getByLabel("Amount").fill("6.54");
    await payoutForm.getByLabel("Occurred at").fill(localTime);
    const payoutResponse = employeePage.waitForResponse((response) => response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/v1/locations/${locationId}/payouts`);
    await payoutForm.getByRole("button", { name: "Save Payout" }).click();
    const payout = await payoutResponse;
    const payoutBody = await payout.json() as { id?: string; error?: string };
    expect(payout.status(), JSON.stringify(payoutBody)).toBe(201);
    const payoutId = String(payoutBody.id);

    const stored = await inspector.query<{ id: string; occurred_at: Date; business_date: string }>(
      `SELECT record.id,revision.occurred_at,to_char(day.business_date,'YYYY-MM-DD') AS business_date
         FROM bm.operation_records AS record
         JOIN bm.operation_record_revisions AS revision
           ON revision.tenant_id=record.tenant_id AND revision.id=record.current_revision_id
         JOIN bm.business_days AS day
           ON day.tenant_id=revision.tenant_id AND day.id=revision.business_day_id
        WHERE record.tenant_id=$1 AND record.id=ANY($2::uuid[]) ORDER BY record.id`,
      [target.tenantId, [safeId, payoutId]]
    );
    expect(stored.rows).toHaveLength(2);
    expect(stored.rows.every((row) => row.occurred_at.toISOString() === expected.instant)).toBe(true);
    expect(stored.rows.every((row) => row.business_date === expectedBusinessDate)).toBe(true);

    await ownerPage.goto(`/operations?location=${locationId}`);
    await ownerPage.getByLabel("Business date").fill(expectedBusinessDate);
    const safeDropRecords = ownerPage.locator("section.record-panel").filter({
      has: ownerPage.getByRole("heading", { name: "Safe Drops", exact: true })
    });
    const payoutRecords = ownerPage.locator("section.record-panel").filter({
      has: ownerPage.getByRole("heading", { name: "Payouts", exact: true })
    });
    await expect(safeDropRecords.getByText("USD 12.34", { exact: true })).toBeVisible();
    await expect(payoutRecords.getByText("USD 6.54", { exact: true })).toBeVisible();
    const newSafe = formWithHeading(ownerPage, "New Safe Drop");
    const easternDefault = await newSafe.getByLabel("Occurred at").inputValue();
    await newSafe.getByLabel("Amount").fill("1.00");
    await newSafe.getByLabel("Occurred at").fill("2026-03-08T02:30");
    await newSafe.getByRole("button", { name: "Save Safe Drop" }).click();
    await expect(ownerPage.getByText(/does not exist in America\/New_York/u)).toBeVisible();
    await newSafe.getByLabel("Occurred at").fill("2026-11-01T01:30");
    await newSafe.getByRole("button", { name: "Save Safe Drop" }).click();
    await expect(ownerPage.getByText(/occurs twice in America\/New_York/u)).toBeVisible();

    await ownerPage.goto(`/operations?location=${otherLocationId}`);
    const pacificDefault = await formWithHeading(ownerPage, "New Safe Drop").getByLabel("Occurred at").inputValue();
    expect(pacificDefault).not.toBe(easternDefault);
    await ownerPage.getByLabel("Business date").fill(addDays(expectedBusinessDate, -1));
    await expect(ownerPage.getByLabel("Business date")).toHaveValue(addDays(expectedBusinessDate, -1));
  } finally {
    await Promise.all([employeeContext.close(), ownerContext.close()]);
    await Promise.all([runtime.end(), inspector.end()]);
  }
});
