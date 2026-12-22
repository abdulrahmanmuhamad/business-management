import { openOwnerPerson, saveOwnerReview } from './owner-access-helpers';
import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { changeLocationAssignment, revokePermission } from "@bm/database";
import { managerStartsNarrow,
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

function mutationHeaders(key: string) {
  return {
    origin: "http://localhost:3100",
    "content-type": "application/json; charset=utf-8",
    "idempotency-key": key
  };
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
  await createTenantActor(runtime, target, "employee", [otherLocationId], "ux-location-b-only");
  const manager = await createTenantActor(runtime, target, "manager", [locationId], "ux-bounded-manager");
  await managerStartsNarrow(target, manager);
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
  const employeeContext = await actorContext(browser, ownerEmployee, "UTC");
  const ownerPage = await ownerContext.newPage();
  const managerPage = await managerContext.newPage();
  const employeePage = await employeeContext.newPage();
  try {
    await managerPage.goto(`/administration?location=${locationId}`);
    await expect(managerPage.getByRole("heading", { name: "Owner authority required", exact: true })).toBeVisible();
    await expect(managerPage.getByRole("heading", { name: "Location Assignment", exact: true })).toHaveCount(0);
    await managerPage.goto(`/schedule?location=${locationId}`);
    await expect(managerPage.getByRole("heading", { name: "Schedule Draft", exact: true })).toHaveCount(0);

    await ownerPage.goto(`/schedule?location=${locationId}&builder=legacy`);
    await expect(ownerPage.getByRole("heading", { name: "Schedule Draft", exact: true })).toBeVisible();

    await ownerPage.setViewportSize({ width: 1366, height: 820 });
    await ownerPage.goto(`/administration?location=${locationId}&view=people`);
    await expect(ownerPage.locator('.people__row').filter({ hasText: 'ux-location-b-only' })).toHaveCount(1);
    let ownerPanel = await openOwnerPerson(ownerPage, locationId, 'ux-owner-employee');
    await expect(ownerPanel.getByRole('combobox', { name: 'Assignment state', exact: true })).toHaveValue('inactive');
    expect((await inspector.query('SELECT version FROM bm.employee_location_assignments WHERE id=$1', [ownerEmployeeAssignment])).rows).toEqual([{ version: 2 }]);
    await ownerPanel.getByRole('combobox', { name: 'Assignment state', exact: true }).selectOption('active');
    await ownerPanel.getByLabel('Active until (optional)', { exact: true }).fill(dateAtOffset(30));
    await saveOwnerReview(ownerPage, 'Review assignment');
    await expect(ownerPanel.getByRole('combobox', { name: 'Assignment state', exact: true })).toHaveValue('active');
    await ownerPanel.getByText('Advanced delegation', { exact: true }).click();
    await expect(ownerPanel.getByRole('heading', { name: 'Restore Employee Defaults', exact: true })).toBeVisible();
    await saveOwnerReview(ownerPage, 'Review preset');
    ownerPanel = await openOwnerPerson(ownerPage, locationId, 'ux-bounded-manager');
    await ownerPanel.getByText('Advanced delegation', { exact: true }).click();
    await expect(ownerPanel.getByRole('heading', { name: 'Authorized Manager Setup', exact: true })).toBeVisible();
    await expect(ownerPanel.getByLabel('Include cancellation use and delegation')).not.toBeChecked();
    await saveOwnerReview(ownerPage, 'Review preset');
    await ownerPage.setViewportSize({ width: 320, height: 568 });
    expect(await ownerPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await ownerPage.setViewportSize({ width: 1366, height: 820 });
    await ownerPage.screenshot({ path: testInfo.outputPath("operations-admin-owner-desktop.png"), fullPage: true });

    await managerPage.goto(`/administration?location=${locationId}`);
    const managerAssignment = managerPage.locator("section.module-card").filter({
      has: managerPage.getByRole("heading", { name: "Location Assignment", exact: true })
    });
    await expect(managerAssignment).toBeVisible();
    await expect(managerPage.getByText("ux-location-b-only", { exact: false })).toHaveCount(0);
    await selectRemountingOption(
      managerPage.getByLabel("Employee or manager"),
      "ux-manager-employee employee · employee"
    );
    await expect(managerAssignment.getByRole("definition").filter({ hasText: "inactive" })).toBeVisible();
    await managerAssignment.getByLabel("Status").selectOption("active");
    await managerAssignment.getByRole("button", { name: "Save Assignment Changes" }).click();
    await expect(managerPage.getByText("Location assignment updated.", { exact: true })).toBeVisible();

    const managerEmployeePreset = formWithHeading(managerPage, "Restore Employee Defaults");
    await managerEmployeePreset.getByLabel("Active employee assignment").selectOption({
      label: "ux-manager-employee employee"
    });
    await managerEmployeePreset.getByRole("button", { name: "Restore Employee Defaults" }).click();
    await expect(managerPage.getByText(
      "Employee Operations defaults restored atomically.", { exact: true }
    )).toBeVisible();
    expect(await managerPage.evaluate(async (url) => (await fetch(url)).status,
      `/api/v1/locations/${otherLocationId}/access-setup`)).toBe(404);

    const sameNameEmployee = await createTenantActor(
      runtime, target, "employee", [locationId], "ux-owner-employee"
    );
    if (!sameNameEmployee.membershipId) throw new Error("Same-name schedule fixture is incomplete.");
    await managerPage.goto(`/schedule?location=${locationId}&builder=legacy`);
    const templateForm = formWithHeading(managerPage, "Shift Template");
    await templateForm.getByLabel("Name").fill("Overnight every day");
    await templateForm.getByLabel("Local start").fill("18:00");
    await templateForm.getByLabel("Local end").fill("06:00");
    await templateForm.getByLabel("End day offset").selectOption("1");
    await templateForm.getByLabel("Grace before minutes").fill("15");
    await templateForm.getByLabel("Grace after minutes").fill("30");
    await templateForm.getByRole("button", { name: "Save Template" }).click();
    await expect(managerPage.getByText(/Shift template accepted/u)).toBeVisible();

    await templateForm.getByLabel("Name").fill("Day opening");
    await templateForm.getByLabel("Local start").fill("08:00");
    await templateForm.getByLabel("Local end").fill("16:00");
    await templateForm.getByLabel("End day offset").selectOption("0");
    await templateForm.getByLabel("Grace before minutes").fill("10");
    await templateForm.getByLabel("Grace after minutes").fill("20");
    await templateForm.getByRole("button", { name: "Save Template" }).click();
    await expect(managerPage.getByText(/Shift template accepted/u)).toBeVisible();

    await managerPage.reload();
    const reloadedDraftForm = formWithHeading(managerPage, "Schedule Draft");
    await expect(reloadedDraftForm.getByLabel("Shift template").getByRole("option", {
      name: /Overnight every day/u
    })).toBeAttached();
    const firstPattern = reloadedDraftForm.getByRole("group", { name: "Employee Pattern 1" });
    await firstPattern.getByLabel("Shift template").selectOption({
      label: "Overnight every day · 18:00–06:00 next day"
    });

    const draftForm = reloadedDraftForm;
    await draftForm.getByLabel("Search employees").fill("ux-");
    await draftForm.getByRole("button", { name: "Search" }).click();
    await firstPattern.getByLabel("Employee").selectOption({
      label: "ux-manager-employee employee"
    });
    await draftForm.getByRole("button", { name: "Add Employee/Pattern" }).click();
    const secondPattern = draftForm.getByRole("group", { name: "Employee Pattern 2" });
    await secondPattern.getByLabel("Employee").selectOption({ label: "ux-manager-employee employee" });
    await secondPattern.getByLabel("Shift template").selectOption({
      label: "Overnight every day · 18:00–06:00 next day"
    });
    await draftForm.getByRole("button", { name: "Add Employee/Pattern" }).click();
    const thirdPattern = draftForm.getByRole("group", { name: "Employee Pattern 3" });
    const sameNameOptions = thirdPattern.getByLabel("Employee").locator("option").filter({
      hasText: "ux-owner-employee employee"
    });
    await expect(sameNameOptions).toHaveCount(2);
    const sameNameLabels = await sameNameOptions.allTextContents();
    expect(new Set(sameNameLabels).size).toBe(2);
    expect(sameNameLabels.every((label) => / · [0-9a-f]{8}$/u.test(label))).toBe(true);
    await thirdPattern.getByLabel("Employee").selectOption(ownerEmployee.membershipId);
    await thirdPattern.getByLabel("Shift template").selectOption({ label: "Day opening · 08:00–16:00" });
    await thirdPattern.getByText("Every day", { exact: true }).click();
    await thirdPattern.getByText("Tuesday", { exact: true }).click();
    await expect(draftForm.getByRole("group", { name: /Employee Pattern/u })).toHaveCount(3);
    await draftForm.getByLabel("From date").fill(dateAtOffset(1));
    await draftForm.getByLabel("Through date").fill(dateAtOffset(7));
    await draftForm.getByRole("button", { name: "Review Replacement" }).click();
    await expect(managerPage.locator(".module-message--error")).toContainText("exact duplicates");
    await expect(secondPattern).toBeVisible();

    await secondPattern.getByLabel("Shift template").selectOption({ label: "Day opening · 08:00–16:00" });
    await secondPattern.getByText("Every day", { exact: true }).click();
    for (const day of ["Monday", "Wednesday", "Friday"]) {
      await secondPattern.getByText(day, { exact: true }).click();
    }
    await managerPage.setViewportSize({ width: 390, height: 844 });
    expect(await managerPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await managerPage.screenshot({ path: testInfo.outputPath("operations-schedule-manager-mobile-multiple-patterns.png"), fullPage: true });

    let failedOnce = false;
    await managerPage.route(`**/api/v1/locations/${locationId}/schedules`, async (route) => {
      if (!failedOnce && route.request().method() === "POST") {
        failedOnce = true;
        await route.abort("failed");
      } else {
        await route.continue();
      }
    });
    await draftForm.getByRole("button", { name: "Review Replacement" }).click();
    await expect(draftForm.getByRole("heading", { name: "Final Replacement Confirmation" })).toBeVisible();
    await draftForm.getByRole("button", { name: "Confirm And Create Draft" }).click();
    await expect(managerPage.locator(".module-message--error")).toBeVisible();
    await expect(secondPattern.getByLabel("Employee").locator("option:checked"))
      .toHaveText("ux-manager-employee employee");
    await managerPage.unroute(`**/api/v1/locations/${locationId}/schedules`);

    await draftForm.getByRole("button", { name: "Confirm And Create Draft" }).click();
    await expect(managerPage.getByRole("heading", { name: "Schedule Remains Draft", exact: true })).toBeVisible();
    await expect(managerPage.getByText("This draft is not active authorization.", { exact: false })).toBeVisible();
    await expect(managerPage.getByText("Pattern 1 · ux-manager-employee employee", { exact: true })).toBeVisible();
    await expect(managerPage.getByText("Pattern 2 · ux-manager-employee employee", { exact: true })).toBeVisible();
    await expect(managerPage.getByText(
      /^Pattern 3 · ux-owner-employee employee · [0-9a-f]{8}$/u
    )).toBeVisible();
    await expect(managerPage.getByText(/Monday, Tuesday, Wednesday, Thursday, Friday, Saturday, Sunday/u)).toBeVisible();
    await expect(managerPage.getByText(/Monday, Wednesday, Friday/u)).toBeVisible();
    await expect(managerPage.getByText(/Existing draft patterns cannot be edited/u)).toBeVisible();

    const crossLocationDraft = await managerPage.request.post(`/api/v1/locations/${otherLocationId}/schedules`, {
      headers: mutationHeaders(`cross-location-draft-${randomUUID()}`),
      data: {
        from_date: dateAtOffset(1), through_date: dateAtOffset(7), timezone: "America/New_York",
        assignments: [{
          subject_membership_id: managerEmployee.membershipId,
          shift_template_id: randomUUID(), weekdays: [1]
        }]
      }
    });
    expect(crossLocationDraft.status()).toBe(404);
    const employeeDraft = await employeePage.request.post(`/api/v1/locations/${locationId}/schedules`, {
      headers: mutationHeaders(`employee-draft-${randomUUID()}`),
      data: {
        from_date: dateAtOffset(1), through_date: dateAtOffset(7), timezone: "America/New_York",
        assignments: [{
          subject_membership_id: ownerEmployee.membershipId,
          shift_template_id: randomUUID(), weekdays: [1]
        }]
      }
    });
    expect(employeeDraft.status()).toBe(404);
    await employeePage.goto(`/schedule?location=${locationId}`);
    await expect(employeePage.getByRole("heading", { name: "Schedule Draft", exact: true })).toHaveCount(0);

    await draftForm.getByRole("button", { name: "Publish Current Draft" }).click();
    await expect(managerPage.getByRole("heading", { name: "Published Schedule", exact: true })).toBeVisible();
    await expect(draftForm.getByRole("button", { name: "Published" })).toBeDisabled();
    await managerPage.reload();
    const locationAssignments = managerPage.locator("section.record-panel").filter({
      has: managerPage.getByRole("heading", { name: "Location Assignments", exact: true })
    });
    await expect(locationAssignments.locator(".record-row--static")).toHaveCount(11);
    const replacementForm = formWithHeading(managerPage, "Schedule Draft");
    await expect(replacementForm.getByRole("group", { name: /Employee Pattern/u })).toHaveCount(3);
    const ownerEmployeePattern = replacementForm.getByRole("group", { name: /Employee Pattern/u }).filter({
      has: managerPage.locator(`option:checked[value="${ownerEmployee.membershipId}"]`)
    });
    await expect(ownerEmployeePattern).toHaveCount(1);
    await ownerEmployeePattern.getByRole("button", { name: "Remove Pattern" }).click();
    await replacementForm.getByRole("button", { name: "Review Replacement" }).click();
    const confirmation = replacementForm.getByRole("region", { name: "Replacement confirmation" });
    await expect(confirmation.getByText("Removed employees")).toBeVisible();
    await expect(confirmation.getByRole("button", { name: "Confirm And Create Draft" })).toBeDisabled();
    await confirmation.getByText(/I deliberately remove:/u).click();
    await expect(confirmation.getByRole("button", { name: "Confirm And Create Draft" })).toBeEnabled();

    ownerPanel = await openOwnerPerson(ownerPage, locationId, 'ux-bounded-manager');
    for (const label of ['Operations', 'Scheduling']) {
      const group = ownerPanel.locator('details:not(.access-advanced)').filter({ has: ownerPage.locator('summary').filter({ hasText: new RegExp(`^${label}$`, 'u') }) });
      await group.locator('summary').click();
      const grant = label === 'Scheduling' ? group.locator('.owner-grant').filter({ hasText: 'Approve' }) : group.locator('.owner-grant');
      await grant.getByRole('button', { name: 'Review revocation' }).click();
      await expect(ownerPanel.getByRole('region', { name: 'Review changes' })).toContainText(label);
      await ownerPanel.getByRole('button', { name: 'Save reviewed change' }).click();
      await expect(grant).toContainText('Revoked');
      await expect(ownerPanel.getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled();
    }
    await managerPage.goto(`/administration?location=${locationId}`);
    await expect(managerPage.getByRole("heading", { name: "Owner authority required", exact: true })).toBeVisible();
    expect(await managerPage.evaluate(async (url) => (await fetch(url)).status,
      `/api/v1/locations/${locationId}/access-setup`)).toBe(404);
    await managerPage.goto(`/schedule?location=${locationId}&builder=legacy`);
    await expect(managerPage.getByRole("heading", { name: "Schedule Draft", exact: true })).toHaveCount(0);
  } finally {
    await Promise.all([ownerContext.close(), managerContext.close(), employeeContext.close()]);
    await Promise.all([runtime.end(), inspector.end()]);
  }
});
