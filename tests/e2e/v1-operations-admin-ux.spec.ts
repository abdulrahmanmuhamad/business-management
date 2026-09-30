import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { changeLocationAssignment, revokePermission } from "../../packages/database/dist/index.js";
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

async function selectRemountingOption(select: Locator, label: string): Promise<void> {
  await expect(select.locator("option").filter({ hasText: label })).toHaveCount(1);
  await select.evaluate((element, optionLabel) => {
    const control = element as HTMLSelectElement;
    const option = [...control.options].find((candidate) => candidate.text === optionLabel);
    if (!option) throw new Error(`Option ${optionLabel} is unavailable.`);
    control.value = option.value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  }, label);
}

function dateAtOffset(offset: number): string {
  const value = new Date();
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

test("owner delegates bounded setup and manager completes an overnight recurring schedule", async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const runtime = runtimePool();
  const inspector = inspectionPool();
  const target = await createHttpTenant(runtime, "v1-operations-admin-ux");
  const locationId = target.locations[0];
  const otherLocationId = target.locations[1];
  const ownerEmployee = await createTenantActor(runtime, target, "employee", [locationId], "ux-owner-employee");
  const managerEmployee = await createTenantActor(runtime, target, "employee", [locationId], "ux-manager-employee");
  const manager = await createTenantActor(runtime, target, "manager", [locationId], "ux-bounded-manager");
  const ownerEmployeeAssignment = ownerEmployee.employeeLocationIds[0];
  const managerEmployeeAssignment = managerEmployee.employeeLocationIds[0];
  if (!ownerEmployeeAssignment || !managerEmployeeAssignment || !ownerEmployee.membershipId ||
      !managerEmployee.membershipId || !manager.membershipId) {
    throw new Error("Operations administration browser fixture is incomplete.");
  }

  for (const membershipId of [ownerEmployee.membershipId, managerEmployee.membershipId]) {
    const defaults = await inspector.query<{ id: string; version: number }>(
      `SELECT id,version FROM bm.permission_grants
        WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3
          AND feature IN ('operations','schedules') AND revoked_at IS NULL`,
      [target.tenantId, membershipId, locationId]
    );
    for (const grant of defaults.rows) {
      await revokePermission(runtime, {
        tenantId: target.tenantId,
        actorUserId: target.owner.userId,
        grantId: grant.id,
        expectedVersion: grant.version,
        idempotencyKey: randomUUID()
      });
    }
  }
  await changeLocationAssignment(runtime, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    assignmentId: ownerEmployeeAssignment, role: "employee", status: "inactive",
    activeFrom: "2026-01-01", expectedVersion: 1, idempotencyKey: randomUUID()
  });
  await changeLocationAssignment(runtime, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    assignmentId: managerEmployeeAssignment, role: "employee", status: "inactive",
    activeFrom: "2026-01-01", expectedVersion: 1, idempotencyKey: randomUUID()
  });

  const ownerContext = await actorContext(browser, target.owner, "UTC");
  const managerContext = await actorContext(browser, manager, "UTC");
  const ownerPage = await ownerContext.newPage();
  const managerPage = await managerContext.newPage();
  try {
    await managerPage.goto(`/administration?location=${locationId}`);
    await expect(managerPage.getByRole("heading", { name: "Owner authority required", exact: true })).toBeVisible();
    await expect(managerPage.getByRole("heading", { name: "Location Assignment", exact: true })).toHaveCount(0);

    await ownerPage.setViewportSize({ width: 1366, height: 820 });
    await ownerPage.goto(`/administration?location=${locationId}`);
    const assignmentForm = ownerPage.locator("section.module-card").filter({
      has: ownerPage.getByRole("heading", { name: "Location Assignment", exact: true })
    });
    await selectRemountingOption(
      ownerPage.getByLabel("Employee or manager"),
      "ux-owner-employee employee · employee"
    );
    await expect(assignmentForm.getByRole("definition").filter({ hasText: "inactive" })).toBeVisible();
    await expect(assignmentForm.getByRole("definition").filter({ hasText: /^2$/u })).toBeVisible();
    await assignmentForm.getByLabel("Status").selectOption("active");
    await assignmentForm.getByLabel("Active until (optional)").fill(dateAtOffset(30));
    await assignmentForm.getByRole("button", { name: "Save Assignment Changes" }).click();
    await expect(ownerPage.getByText("Location assignment updated.", { exact: true })).toBeVisible();

    const employeePreset = formWithHeading(ownerPage, "Employee Operations Access");
    await employeePreset.getByLabel("Active employee assignment").selectOption({
      label: "ux-owner-employee employee"
    });
    await employeePreset.getByText("Add explicit cancellation authority", { exact: true }).click();
    await employeePreset.getByRole("button", { name: "Apply Employee Preset" }).click();
    await expect(ownerPage.getByText(
      "Employee Operations Access applied with explicit cancellation.", { exact: true }
    )).toBeVisible();

    const managerPreset = formWithHeading(ownerPage, "Authorized Manager Setup");
    await managerPreset.getByLabel("Active manager assignment").selectOption({
      label: "ux-bounded-manager manager"
    });
    await managerPreset.getByRole("button", { name: "Authorize Manager" }).click();
    await expect(ownerPage.getByText(
      "Authorized Manager Setup applied without cancellation.", { exact: true }
    )).toBeVisible();
    await ownerPage.screenshot({ path: testInfo.outputPath("operations-admin-owner-desktop.png"), fullPage: true });

    await managerPage.reload();
    const managerAssignment = managerPage.locator("section.module-card").filter({
      has: managerPage.getByRole("heading", { name: "Location Assignment", exact: true })
    });
    await expect(managerAssignment).toBeVisible();
    await selectRemountingOption(
      managerPage.getByLabel("Employee or manager"),
      "ux-manager-employee employee · employee"
    );
    await expect(managerAssignment.getByRole("definition").filter({ hasText: "inactive" })).toBeVisible();
    await managerAssignment.getByLabel("Status").selectOption("active");
    await managerAssignment.getByRole("button", { name: "Save Assignment Changes" }).click();
    await expect(managerPage.getByText("Location assignment updated.", { exact: true })).toBeVisible();

    const managerEmployeePreset = formWithHeading(managerPage, "Employee Operations Access");
    await managerEmployeePreset.getByLabel("Active employee assignment").selectOption({
      label: "ux-manager-employee employee"
    });
    await managerEmployeePreset.getByRole("button", { name: "Apply Employee Preset" }).click();
    await expect(managerPage.getByText(
      "Employee Operations Access applied without cancellation.", { exact: true }
    )).toBeVisible();
    expect((await managerPage.request.get(`/api/v1/locations/${otherLocationId}/access-setup`)).status()).toBe(403);

    await managerPage.goto(`/schedule?location=${locationId}`);
    const templateForm = formWithHeading(managerPage, "Shift Template");
    await templateForm.getByLabel("Name").fill("Overnight every day");
    await templateForm.getByLabel("Local start").fill("18:00");
    await templateForm.getByLabel("Local end").fill("06:00");
    await templateForm.getByLabel("End day offset").selectOption("1");
    await templateForm.getByLabel("Grace before minutes").fill("15");
    await templateForm.getByLabel("Grace after minutes").fill("30");
    await templateForm.getByRole("button", { name: "Save Template" }).click();
    await expect(managerPage.getByText(/Shift template accepted/u)).toBeVisible();

    await managerPage.reload();
    const reloadedDraftForm = formWithHeading(managerPage, "Schedule Draft");
    await expect(reloadedDraftForm.getByLabel("Shift template").getByRole("option", {
      name: /Overnight every day/u
    })).toBeAttached();
    await reloadedDraftForm.getByLabel("Shift template").selectOption({
      label: "Overnight every day · 18:00–06:00 next day"
    });

    const draftForm = reloadedDraftForm;
    await draftForm.getByLabel("Search employees").fill("ux-manager-employee");
    await draftForm.getByRole("button", { name: "Search" }).click();
    await draftForm.locator('select[name="employee_location_id"]').selectOption({
      label: "ux-manager-employee employee"
    });
    await draftForm.getByLabel("From date").fill(dateAtOffset(1));
    await draftForm.getByLabel("Through date").fill(dateAtOffset(7));
    await draftForm.getByText("Every day", { exact: true }).click();
    await draftForm.getByText("Every day", { exact: true }).click();
    await draftForm.getByRole("button", { name: "Create Draft" }).click();
    await expect(managerPage.getByRole("heading", { name: "Schedule Remains Draft", exact: true })).toBeVisible();
    await expect(managerPage.getByText("This draft is not active authorization.", { exact: false })).toBeVisible();
    await expect(managerPage.getByRole("definition").filter({ hasText: "18:00 to 06:00 next day" })).toBeVisible();
    await expect(managerPage.getByRole("definition").filter({ hasText: "Monday, Tuesday, Wednesday" })).toBeVisible();
    await draftForm.getByRole("button", { name: "Publish Current Draft" }).click();
    await expect(managerPage.getByRole("heading", { name: "Published Schedule", exact: true })).toBeVisible();
    await expect(draftForm.getByRole("button", { name: "Published" })).toBeDisabled();
    await managerPage.setViewportSize({ width: 390, height: 844 });
    expect(await managerPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await managerPage.screenshot({ path: testInfo.outputPath("operations-schedule-manager-mobile.png"), fullPage: true });

    await ownerPage.goto(`/administration?location=${locationId}`);
    const managerOperationsRow = ownerPage.locator(".record-row--static").filter({
      hasText: "ux-bounded-manager manager · operations"
    });
    await managerOperationsRow.getByRole("button", { name: "Revoke" }).click();
    await expect(ownerPage.getByText("Permission revoked.", { exact: true })).toBeVisible();
    await managerPage.goto(`/administration?location=${locationId}`);
    await expect(managerPage.getByRole("heading", { name: "Owner authority required", exact: true })).toBeVisible();
    expect((await managerPage.request.get(`/api/v1/locations/${locationId}/access-setup`)).status()).toBe(403);
  } finally {
    await Promise.all([ownerContext.close(), managerContext.close()]);
    await Promise.all([runtime.end(), inspector.end()]);
  }
});
