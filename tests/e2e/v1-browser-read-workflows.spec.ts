import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import {
  createLocationShiftTemplate,
  createScheduleDraftIntent,
  publishScheduleDraftIntent,
  submitOwnUnscheduledWork
} from "../../packages/database/dist/index.js";
import {
  actorContext,
  createHttpTenant,
  createTenantActor,
  grantOperations,
  grantPermission,
  runtimePool
} from "./bm013-http-helpers.js";

function watchBrowser(page: Page, issues: string[]): void {
  page.on("console", (message) => {
    if (message.type() === "error") {
      const source = message.location().url;
      if (source.endsWith("/favicon.ico")) return;
      issues.push(`console: ${message.text()}${source ? ` (${source})` : ""}`);
    }
  });
  page.on("pageerror", (error) => issues.push(`page: ${error.message}`));
  page.on("requestfailed", (request) => issues.push(
    `network: ${request.method()} ${request.url()} ${request.failure()?.errorText ?? "failed"}`
  ));
  page.on("response", (response) => {
    if (response.url().includes("/api/") && response.status() >= 400) {
      issues.push(`api: ${response.status()} ${response.request().method()} ${response.url()}`);
    }
  });
}

function formWithHeading(page: Page, heading: string) {
  return page.locator("form").filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
}

test("V1 modules hydrate persisted records and complete supported browser workflows", async ({ browser }, testInfo) => {
  const pool = runtimePool();
  const target = await createHttpTenant(pool, "v1-browser-read-workflows");
  const locationId = target.locations[0];
  const employee = await createTenantActor(pool, target, "employee", [locationId], "v1-browser-worker");
  const manager = await createTenantActor(pool, target, "manager", [locationId], "v1-browser-manager");
  const employeeLocationId = employee.employeeLocationIds[0];
  if (employeeLocationId === undefined) throw new Error("V1 browser employee-location fixture is missing.");
  const managerEmployeeLocationId = manager.employeeLocationIds[0];
  if (manager.membershipId === undefined || managerEmployeeLocationId === undefined) {
    throw new Error("V1 browser manager schedule fixture is incomplete.");
  }
  await grantPermission(pool, target, manager, locationId, "schedules", ["view"], ["schedule"]);
  await grantOperations(pool, target, manager, locationId, ["view"]);
  const publishBrowserSchedule = async () => {
    const template = await createLocationShiftTemplate(pool, {
      sessionId: target.owner.sessionId,
      locationId,
      name: "Browser acceptance shift",
      localStartTime: "10:00",
      localEndTime: "11:00",
      endDayOffset: 0,
      graceBeforeMinutes: 15,
      graceAfterMinutes: 15,
      idempotencyKey: randomUUID()
    });
    const draft = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId,
      locationId,
      fromDate: "2026-09-25",
      throughDate: "2026-09-25",
      timezone: "UTC",
      assignments: [{
        subjectMembershipId: manager.membershipId,
        locationShiftTemplateId: template.locationShiftTemplateId,
        weekdays: [5]
      }],
      idempotencyKey: randomUUID()
    });
    await publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId,
      scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [{
        subjectMembershipId: manager.membershipId,
        employeeLocationId: managerEmployeeLocationId,
        locationShiftTemplateId: template.locationShiftTemplateId,
        localDate: "2026-09-25",
        localStartAt: "2026-09-25T10:00:00",
        localEndAt: "2026-09-25T11:00:00",
        resolvedStartAt: "2026-09-25T10:00:00Z",
        resolvedEndAt: "2026-09-25T11:00:00Z",
        startUtcOffsetSeconds: 0,
        endUtcOffsetSeconds: 0,
        overlapApproved: false
      }],
      idempotencyKey: randomUUID()
    });
  };
  await submitOwnUnscheduledWork(pool, {
    sessionId: employee.sessionId,
    employeeLocationId,
    startsAt: "2026-09-24T18:00:00Z",
    endsAt: "2026-09-24T19:00:00Z",
    breaks: [],
    reason: "Persisted browser review fixture",
    idempotencyKey: randomUUID()
  });

  const owner = await actorContext(browser, target.owner);
  const worker = await actorContext(browser, employee);
  const managerContext = await actorContext(browser, manager);
  const browserIssues: string[] = [];
  const ownerPage = await owner.newPage();
  const workerPage = await worker.newPage();
  const managerPage = await managerContext.newPage();
  watchBrowser(ownerPage, browserIssues);
  watchBrowser(workerPage, browserIssues);
  watchBrowser(managerPage, browserIssues);

  try {
    await ownerPage.setViewportSize({ width: 1366, height: 820 });
    const emptyPayoutsPromise = ownerPage.waitForResponse((response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === `/api/v1/locations/${locationId}/payouts`
    );
    const emptySafeDropsPromise = ownerPage.waitForResponse((response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === `/api/v1/locations/${locationId}/safe-drops`
    );
    await ownerPage.goto(`/operations?location=${locationId}`);
    const [emptyPayouts, emptySafeDrops] = await Promise.all([emptyPayoutsPromise, emptySafeDropsPromise]);
    expect(emptyPayouts.status()).toBe(200);
    await expect(emptyPayouts.json()).resolves.toMatchObject({ items: [], next_cursor: null });
    expect(emptySafeDrops.status()).toBe(200);
    await expect(emptySafeDrops.json()).resolves.toMatchObject({
      items: [],
      safe_drop_totals: {
        pnc_safe: { currency: "USD", minor_units: "0" },
        reg_safe: { currency: "USD", minor_units: "0" },
        liquid_cash: { currency: "USD", minor_units: "0" },
        total: { currency: "USD", minor_units: "0" }
      }
    });
    await expect(ownerPage.getByRole("heading", { name: "Operations", exact: true })).toBeVisible();
    await expect(ownerPage.locator(".metric-list")).toBeVisible();
    const payoutForm = formWithHeading(ownerPage, "New Payout");
    await payoutForm.getByLabel("Purpose").selectOption({ label: "Owner Expense" });
    await payoutForm.getByLabel("Method").selectOption({ label: "Cash" });
    await payoutForm.getByLabel("Amount").fill("27.45");
    await payoutForm.getByLabel("Occurred at").fill("2026-09-25T09:15");
    await payoutForm.getByLabel("Notes").fill("Persisted browser payout");
    await payoutForm.getByRole("button", { name: "Save Payout" }).click();
    const payoutPanel = ownerPage.locator("section.record-panel").filter({
      has: ownerPage.getByRole("heading", { name: "Payouts", exact: true })
    });
    await expect(payoutPanel.getByText("USD 27.45", { exact: true })).toBeVisible();
    await payoutPanel.getByRole("button").filter({ hasText: "USD 27.45" }).click();
    await expect(ownerPage.getByRole("heading", { name: "Payout", exact: true })).toBeVisible();
    await expect(ownerPage.getByRole("definition").filter({ hasText: "Persisted browser payout" })).toBeVisible();
    await expect(ownerPage.getByRole("heading", { name: "Revision History", exact: true })).toBeVisible();
    await ownerPage.screenshot({ path: testInfo.outputPath("v1-operations-persisted-desktop.png"), fullPage: true });

    await publishBrowserSchedule();
    await managerPage.goto(`/schedule?location=${locationId}`);
    const assignments = managerPage.locator("section.record-panel").filter({
      has: managerPage.getByRole("heading", { name: "Location Assignments", exact: true })
    });
    await expect(assignments.locator(".record-row--static")).toHaveCount(1);
    await expect(assignments.getByText("published", { exact: true })).toBeVisible();

    await ownerPage.goto(`/workforce?location=${locationId}`);
    const reviewQueue = ownerPage.locator("section.record-panel").filter({
      has: ownerPage.getByRole("heading", { name: "Review Queue", exact: true })
    });
    await expect(reviewQueue.locator(".record-row")).toHaveCount(1);
    await reviewQueue.getByRole("button").click();
    await expect(ownerPage.getByRole("definition").filter({ hasText: "Persisted browser review fixture" })).toBeVisible();
    const decisionForm = formWithHeading(ownerPage, "Review Decision");
    await decisionForm.getByLabel("Decision").selectOption("approve");
    await decisionForm.getByLabel("Notes").fill("Approved in browser acceptance");
    await decisionForm.getByRole("button", { name: "Save Decision" }).click();
    await expect(reviewQueue.getByText("approved", { exact: true })).toBeVisible();
    const locationLogs = ownerPage.locator("section.record-panel").filter({
      has: ownerPage.getByRole("heading", { name: "Location Time Logs", exact: true })
    });
    await expect(locationLogs.locator(".record-row")).toHaveCount(1);

    await workerPage.setViewportSize({ width: 390, height: 844 });
    await workerPage.goto(`/pay?location=${locationId}`);
    await expect(workerPage.getByRole("heading", { name: "Own Pay", exact: true })).toBeVisible();
    const advanceForm = formWithHeading(workerPage, "Own Advance Request");
    await expect(advanceForm.getByLabel("Work location").locator("option")).toHaveCount(1);
    await advanceForm.getByLabel("Amount").fill("45.67");
    await advanceForm.getByLabel("Notes").fill("Persisted employee advance");
    await advanceForm.getByRole("button", { name: "Request Advance" }).click();
    const ownAdvances = workerPage.locator("section.record-panel").filter({
      has: workerPage.getByRole("heading", { name: "Own Advances", exact: true })
    });
    await expect(ownAdvances.getByText("USD 45.67", { exact: true })).toBeVisible();
    await expect(ownAdvances.getByText(/requested/u)).toBeVisible();
    await expect(workerPage.getByRole("heading", { name: "Manager-Recorded Advance", exact: true })).toHaveCount(0);
    await expect(workerPage.getByRole("heading", { name: "Authorized Advance Queue", exact: true })).toHaveCount(0);
    await workerPage.screenshot({ path: testInfo.outputPath("v1-pay-persisted-phone.png"), fullPage: true });

    await ownerPage.goto(`/pos?location=${locationId}`);
    const evidenceForm = formWithHeading(ownerPage, "Evidence Upload");
    await evidenceForm.getByLabel("POS report file").setInputFiles({
      name: "pos-browser-acceptance.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("category,amount\ngross,100.00\nvoid,1.00\n")
    });
    await evidenceForm.getByRole("button", { name: "Upload Evidence" }).click();
    await expect(ownerPage.getByText("Evidence content uploaded and queued for verification.", { exact: false })).toBeVisible();
    await expect.poll(async () => {
      await evidenceForm.getByRole("button", { name: "Refresh Evidence Status" }).click();
      return ownerPage.getByRole("status").textContent();
    }, { timeout: 20_000 }).toContain("Evidence status is clean.");
    const reportForm = formWithHeading(ownerPage, "Submit POS Report");
    await reportForm.getByLabel("Override note").fill("Owner browser acceptance override");
    const reportResponsePromise = ownerPage.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === `/api/v1/locations/${locationId}/pos-reports`
    );
    await reportForm.getByRole("button", { name: "Submit Receipt" }).click();
    const reportResponse = await reportResponsePromise;
    const reportPayload = await reportResponse.json() as { id: string };
    await expect(ownerPage.getByRole("heading", { name: "Current POS Report", exact: true })).toBeVisible();
    await expect(ownerPage.getByText("clean", { exact: true })).toBeVisible();
    const reportRead = await ownerPage.evaluate(async (path) => {
      const response = await fetch(path);
      return { status: response.status, body: await response.json() as unknown };
    }, `/api/v1/locations/${locationId}/pos-reports/${reportPayload.id}`);
    expect(reportRead.status).toBe(200);
    expect(reportRead.body).toMatchObject({ id: reportPayload.id });
    const salesForm = formWithHeading(ownerPage, "Evidenced Sales");
    await salesForm.getByLabel("Gross sales").fill("100.00");
    await salesForm.getByLabel("Void total").fill("1.00");
    await salesForm.getByRole("button", { name: "Record Sales" }).click();
    await expect(ownerPage.getByText("Evidenced sales accepted.", { exact: false })).toBeVisible();
    await ownerPage.screenshot({ path: testInfo.outputPath("v1-pos-persisted-desktop.png"), fullPage: true });

    await ownerPage.goto(`/administration?location=${locationId}`);
    await expect(ownerPage.getByText("Raw identifiers are intentionally not accepted here.", { exact: false })).toBeVisible();
    await expect(ownerPage.getByRole("heading", { name: "Membership and location access", exact: true })).toBeVisible();
    await expect(ownerPage.getByRole("heading", { name: "Support grants", exact: true })).toBeVisible();
    await expect(ownerPage.getByText("Request origin is not authorized.", { exact: true })).toHaveCount(0);
    expect(browserIssues).toEqual([]);
  } finally {
    await owner.close();
    await worker.close();
    await managerContext.close();
    await pool.end();
  }
});
