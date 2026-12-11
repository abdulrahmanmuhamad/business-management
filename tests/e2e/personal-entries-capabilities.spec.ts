import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import {
  changeLocationAssignment,
  correctSafeDrop,
  createPayout,
  createSafeDrop,
  revokePermission
} from "../../packages/database/dist/index.js";
import { validPdfBytes } from "../fixtures/evidence-formats.js";
import {
  actorContext,
  createHttpTenant,
  createTenantActor,
  grantPermission,
  inspectionPool,
  withInspectionTenant,
  runtimePool
} from "./bm013-http-helpers.js";

function watchBrowser(page: Page, issues: string[], expectedHttpErrors: Set<string>): void {
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource") &&
        !message.location().url.endsWith("/favicon.ico")) {
      issues.push(`console: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => issues.push(`page: ${error.message}`));
  page.on("requestfailed", (request) => issues.push(
    `network: ${request.method()} ${request.url()} ${request.failure()?.errorText ?? "failed"}`
  ));
  page.on("response", (response) => {
    if (response.status() >= 400 && !new URL(response.url()).pathname.endsWith("/favicon.ico")) {
      const key=`${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`;
      if(expectedHttpErrors.delete(key))return;
      issues.push(`http: ${response.status()} ${response.request().method()} ${response.url()}`);
    }
  });
}

test("employee My Entries and capability-aware manager controls work on desktop and mobile", async ({ browser }) => {
  test.setTimeout(90_000);
  const runtime = runtimePool();
  const inspector = inspectionPool();
  const target = await createHttpTenant(runtime, "personal-entry-browser");
  const foreign = await createHttpTenant(runtime, "personal-entry-browser-foreign");
  const locationId = target.locations[0];
  const employee = await createTenantActor(runtime, target, "employee", [locationId], "personal-entry-worker");
  const manager = await createTenantActor(runtime, target, "manager", [locationId], "capability-manager");
  const employeeAssignmentId = employee.employeeLocationIds[0];
  if (employeeAssignmentId === undefined || employee.membershipId === undefined || manager.membershipId === undefined) {
    throw new Error("Personal-entry browser fixture is incomplete.");
  }
  const occurredAt = new Date().toISOString();
  const machineId = randomUUID();
  await withInspectionTenant(inspector, target.tenantId, client => client.query(
    "INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,active_from) VALUES($1,$2,$3,'Synthetic personal PNC Safe','2020-01-01')",
    [target.tenantId, machineId, locationId]
  ));
  const safeDrop=await createSafeDrop(runtime, {
    sessionId: employee.sessionId, locationId, occurredAt, shiftAssignmentId: null,
    category: "Reg Safe", amount: { currency: "USD", minorUnits: "123456" },
    pncMachineId: null, evidenceIds: [], notes: "Browser personal correction",
    idempotencyKey: randomUUID()
  });
  const staleSafeDrop=await createSafeDrop(runtime, {
    sessionId: employee.sessionId, locationId, occurredAt, shiftAssignmentId: null,
    category: "PNC Safe", amount: { currency: "USD", minorUnits: "8765" },
    pncMachineId: null, evidenceIds: [], notes: "Preserve this stale form",
    idempotencyKey: randomUUID()
  });
  expect(staleSafeDrop.pncMachineId).toBe(machineId);
  const foreignSafeDrop=await createSafeDrop(runtime, {
    sessionId: foreign.owner.sessionId, locationId: foreign.locations[0] as string,
    occurredAt, shiftAssignmentId: null, category: "Reg Safe",
    amount: { currency: "USD", minorUnits: "9999" }, pncMachineId: null,
    evidenceIds: [], notes: "Foreign record", idempotencyKey: randomUUID()
  });
  const payout = await createPayout(runtime, {
    sessionId: employee.sessionId, locationId, occurredAt, shiftAssignmentId: null,
    method: "Cash", purpose: "Owner Expense", amount: { currency: "USD", minorUnits: "4250" },
    evidenceIds: [], notes: "Browser personal cancellation", idempotencyKey: randomUUID()
  });
  await changeLocationAssignment(runtime, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    assignmentId: employeeAssignmentId, role: "employee", status: "inactive",
    activeFrom: "2020-01-01", expectedVersion: 1, idempotencyKey: randomUUID()
  });
  const managerOperationsGrant = await grantPermission(
    runtime, target, manager, locationId, "operations", ["view", "edit"], ["operations.*"]
  );
  await grantPermission(runtime, target, manager, locationId, "schedules", ["view"], ["schedule"]);

  const employeeContext = await actorContext(browser, employee, "UTC");
  const ownerContext = await actorContext(browser, target.owner, "UTC");
  const managerContext = await actorContext(browser, manager, "UTC");
  const employeePage = await employeeContext.newPage();
  const ownerPage = await ownerContext.newPage();
  const managerPage = await managerContext.newPage();
  const browserIssues: string[] = [];
  const expectedHttpErrors=new Set<string>();
  for (const page of [employeePage, ownerPage, managerPage]) watchBrowser(page,browserIssues,expectedHttpErrors);
  try {
    await employeePage.setViewportSize({ width: 1366, height: 820 });
    await employeePage.goto("/my-entries");
    await expect(employeePage.getByRole("heading", { name: "My Entries", exact: true })).toBeVisible();
    // The fixture has lost its location assignment; only its personal history is authorized.
    await expect(employeePage.getByRole("link", { name: "Transactions", exact: true })).toHaveCount(0);
    await expect(employeePage.getByRole("link", { name: "My entries", exact: true })).toBeVisible();
    await expect(employeePage.getByText("personal-entry-browser location A", { exact: false }).first()).toBeVisible();
    const readHeaders={origin:"http://localhost:3100","sec-fetch-site":"same-origin"};
    const firstPageResponse=await employeeContext.request.get(
      "/api/v1/me/entries?status=all&type=all&limit=1",{headers:readHeaders});
    expect(firstPageResponse.status()).toBe(200);
    const firstPage=await firstPageResponse.json() as {next_cursor:string};
    expect((await employeeContext.request.get(`/api/v1/me/entries?status=all&type=all&limit=1&cursor=${encodeURIComponent(`${firstPage.next_cursor}x`)}`,
      {headers:readHeaders})).status()).toBe(400);
    expect((await employeeContext.request.get(`/api/v1/me/entries?status=active&type=all&limit=1&cursor=${encodeURIComponent(firstPage.next_cursor)}`,
      {headers:readHeaders})).status()).toBe(400);
    expect((await ownerContext.request.get(`/api/v1/me/entries?status=all&type=all&limit=1&cursor=${encodeURIComponent(firstPage.next_cursor)}`,
      {headers:readHeaders})).status()).toBe(400);
    expect((await employeeContext.request.get(`/api/v1/me/entries/${foreignSafeDrop.id}`,
      {headers:readHeaders})).status()).toBe(404);
    expect((await employeeContext.request.get(`/api/v1/me/entries/${randomUUID()}`,
      {headers:readHeaders})).status()).toBe(404);
    const foreignList = await employeeContext.request.get(
      `/api/v1/locations/${foreign.locations[0]}/safe-drops?business_date=${foreignSafeDrop.businessDate}`,
      {headers:readHeaders});
    expect(foreignList.status()).toBe(404);
    expect(await foreignList.json()).toEqual({
      code: "NOT_FOUND", message: "The requested Safe Drop scope was not found.", request_id: expect.any(String)
    });
    // A known location in this employee's own tenant still requires current location authority.
    expect((await employeeContext.request.get(
      `/api/v1/locations/${locationId}/safe-drops?business_date=${safeDrop.businessDate}`,
      {headers:readHeaders})).status()).toBe(403);

    await employeePage.getByRole("button", { name: /Safe Drop · USD 87\.65/u }).click();
    await employeePage.getByLabel("Amount").fill("88.88");
    await employeePage.getByLabel("Notes").fill("These stale values must survive");
    await correctSafeDrop(runtime,{sessionId:employee.sessionId,locationId,recordId:staleSafeDrop.id,
      expectedVersion:1,occurredAt,category:"PNC Safe",amount:{currency:"USD",minorUnits:"8770"},
      pncMachineId:null,evidenceIds:[],notes:"Competing correction",idempotencyKey:randomUUID()});
    expectedHttpErrors.add(`409 POST /api/v1/me/entries/${staleSafeDrop.id}/corrections`);
    await employeePage.getByRole("button",{name:"Save correction",exact:true}).click();
    await expect(employeePage.getByRole("alert").filter({hasText:"Your form values are preserved"}))
      .toBeVisible();
    await expect(employeePage.getByLabel("Amount")).toHaveValue("88.88");
    await expect(employeePage.getByLabel("Notes")).toHaveValue("These stale values must survive");
    await employeePage.getByRole("button",{name:"Close",exact:true}).click();
    await employeePage.getByRole("button", { name: /Safe Drop · USD 1,234\.56/u }).click();
    await expect(employeePage.getByRole("heading", { name: "Revision history", exact: true })).toBeVisible();
    await expect(employeePage.getByText("Revision 1", { exact: false })).toBeVisible();
    await employeePage.getByLabel("Add attachment").setInputFiles({
      name: "personal-entry-proof.pdf", mimeType: "application/pdf", buffer: Buffer.from(validPdfBytes)
    });
    const intakeResponse = employeePage.waitForResponse((response) =>
      response.request().method() === "POST" && /\/api\/v1\/me\/entries\/[^/]+\/evidence$/u.test(response.url())
    );
    await employeePage.getByRole("button", { name: "Upload for verification", exact: true }).click();
    await expect(employeePage.getByText("Attachment uploaded for private verification.", { exact: false }))
      .toBeVisible();
    const uploaded = await (await intakeResponse).json() as { id: string };
    await expect.poll(async () => {
      const response = await employeeContext.request.get(`/api/v1/evidence/${uploaded.id}`);
      return response.ok() ? (await response.json() as { status: string }).status : response.status();
    }).toBe("clean");
    expect((await managerContext.request.get(`/api/v1/evidence/${uploaded.id}`)).status()).toBe(404);
    await employeePage.getByRole("button", { name: "Check attachment status", exact: true }).click();
    await expect(employeePage.getByText("Attachment verified and ready to link", { exact: false })).toBeVisible();
    await employeePage.getByLabel("Amount").fill("1234.57");
    await employeePage.getByLabel("Notes").fill("Corrected from personal history");
    await employeePage.getByRole("button", { name: "Save correction", exact: true }).click();
    await expect(employeePage.getByText("Correction saved. The original revision remains in history.", { exact: true }))
      .toBeVisible();
    await expect(employeePage.getByText("Revision 2", { exact: false })).toBeVisible();
    // Attachments open in the in-app viewer (12 Nov 2026), with Download inside it.
    await expect(employeePage.getByRole("button", { name: /Open (photo|attachment) 1/u })).toBeVisible();
    expect((await employeeContext.request.get(`/api/v1/evidence/${uploaded.id}/download`)).status()).toBe(200);
    await employeePage.getByRole("button", { name: "Close", exact: true }).click();
    await employeePage.getByRole("button", { name: /Payout · USD 42\.50/u }).click();
    await employeePage.getByLabel("Reason").fill("Cancelled during synthetic review");
    await employeePage.getByRole("button", { name: "Cancel entry", exact: true }).click();
    await expect(employeePage.getByText("Entry cancelled. Its revision and evidence links remain in history.", { exact: true }))
      .toBeVisible();
    await expect(employeePage.getByRole("definition").filter({ hasText: "cancelled" })).toBeVisible();

    await employeePage.setViewportSize({ width: 390, height: 844 });
    await employeePage.reload();
    await expect(employeePage.getByRole("heading", { name: "My Entries", exact: true })).toBeVisible();
    await expect(employeePage.getByRole("button", { name: /Safe Drop · USD 1,234\.57/u })).toBeVisible();
    await employeePage.getByRole("button", { name: /Safe Drop · USD 87\.70/u }).click();
    await expect(employeePage.locator('select[name="pnc_machine_id"]')).toHaveCount(0);
    await employeePage.getByLabel("Amount").fill("88.88");
    await employeePage.getByLabel("Notes").fill("Mobile PNC own correction after stale recovery");
    await employeePage.getByRole("button", { name: "Save correction", exact: true }).click();
    await expect(employeePage.getByText("Correction saved. The original revision remains in history.", { exact: true })).toBeVisible();
    await employeePage.getByRole("button", { name: "Close", exact: true }).click();
    await expect(employeePage.getByRole("button", { name: /Safe Drop · USD 88\.88/u })).toBeVisible();

    await ownerPage.goto(`/operations?location=${locationId}`);
    await expect(ownerPage.getByRole("heading", { name: /^(Daily Operations|Transactions)$/u })).toBeVisible();
    await expect(ownerPage.getByRole("button", { name: /Weekend Safe Drop.*USD 1,234\.57/u })).toBeVisible();
    await ownerPage.getByLabel("Payouts status").selectOption("all");
    await expect(ownerPage.getByRole("button", { name: /Owner Expense.*cancelled.*USD 42\.50/u })).toBeVisible();

    await managerPage.goto(`/workforce?location=${locationId}`);
    await expect(managerPage.getByRole("heading", { name: "Hours", exact: true })).toBeVisible();
    await managerPage.getByRole("navigation", { name: "Hours sections" }).getByRole("button", { name: "Exact times", exact: true }).click();
    await expect(managerPage.getByRole("heading", { name: "Location Time Logs", exact: true })).toBeVisible();
    await expect(managerPage.getByRole("heading", { name: "Manager Time Entry", exact: true })).toHaveCount(0);
    await expect(managerPage.getByRole("heading", { name: "Effective Hourly Rate", exact: true })).toHaveCount(0);
    await expect(managerPage.getByRole("heading", { name: "Payday Configuration", exact: true })).toHaveCount(0);
    await expect(managerPage.getByRole("heading", { name: "Review Queue", exact: true })).toHaveCount(0);
    await managerPage.goto(`/pos?location=${locationId}`);
    // A manager with Daily operations off at the store cannot send or fix POS reports.
    await expect(managerPage.getByText("Nothing for you to send today.", { exact: true })).toBeVisible();
    await expect(managerPage.getByRole("button", { name: "Read the report" })).toHaveCount(0);
    const bypass = await managerContext.request.post(`/api/v1/locations/${locationId}/sales`, {
      headers: { origin: "http://localhost:3100", "content-type": "application/json", "idempotency-key": randomUUID() },
      data: { business_date: payout.businessDate, evidence_id: randomUUID(), lines: [] }
    });
    expect(bypass.status()).toBe(403);

    await revokePermission(runtime, {
      tenantId: target.tenantId, actorUserId: target.owner.userId,
      grantId: managerOperationsGrant, expectedVersion: 1, idempotencyKey: randomUUID()
    });
    await managerPage.goto(`/workforce?location=${locationId}`);
    await expect(managerPage.getByRole("heading", { name: "Location Time Logs", exact: true })).toHaveCount(0);
    expect(expectedHttpErrors.size).toBe(0);
    expect(safeDrop.id).toBeTruthy();
    expect(browserIssues).toEqual([]);
  } finally {
    await Promise.all([employeeContext.close(), ownerContext.close(), managerContext.close()]);
    await Promise.all([runtime.end(), inspector.end()]);
  }
});
