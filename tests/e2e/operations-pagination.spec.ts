import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import {
  createPayout,
  createPermanentVendor,
  createSafeDrop,
  withTenantTransaction
} from "../../packages/database/dist/index.js";
import { actorContext, createHttpTenant, inspectionPool, runtimePool, withInspectionTenant } from "./bm013-http-helpers.js";

function formWithHeading(page: Page, heading: string): Locator {
  return page.locator("form").filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
}

function panelWithHeading(page: Page, heading: string): Locator {
  return page.locator("section.record-panel").filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
}

async function optionValues(select: Locator): Promise<readonly string[]> {
  return select.evaluate((element) => {
    if (!(element instanceof HTMLSelectElement)) throw new Error("Expected a select element.");
    return [...element.options].map((option) => option.value).filter(Boolean);
  });
}

test("Operations lists paginate independently and selector-free PNC configuration recovers without losing drafts", async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool();
  const inspector = inspectionPool();
  const target = await createHttpTenant(pool, "operations-pagination");
  const locationId = target.locations[0];
  const machineId = randomUUID();
  await withTenantTransaction(pool, target.tenantId, (client) => client.query(
    `INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,active_from)
     VALUES($1,$2,$3,'Pagination PNC machine','2026-09-26T00:00:00Z')`,
    [target.tenantId, machineId, locationId]
  ));
  const seeded = { safeIds: [] as string[], payoutIds: [] as string[], vendorIds: [] as string[] };
  for (let index = 1; index <= 51; index += 1) {
    const minute = String(index - 1).padStart(2, "0");
    const safe = await createSafeDrop(pool, {
      sessionId: target.owner.sessionId,
      locationId,
      occurredAt: `2026-09-25T08:${minute}:00.000Z`,
      shiftAssignmentId: null,
      category: "Reg Safe",
      amount: { currency: "USD", minorUnits: String(10000 + index) },
      pncMachineId: null,
      idempotencyKey: `safe-page-${randomUUID()}`
    });
    const payout = await createPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId,
      occurredAt: `2026-09-25T09:${minute}:00.000Z`,
      shiftAssignmentId: null,
      method: "Cash",
      purpose: "Owner Expense",
      amount: { currency: "USD", minorUnits: String(20000 + index) },
      notes: `Payout page seed ${String(index).padStart(2, "0")}`,
      evidenceIds: [],
      idempotencyKey: `payout-page-${randomUUID()}`
    });
    const vendor = await createPermanentVendor(pool, {
      sessionId: target.owner.sessionId,
      pathLocationId: locationId,
      name: `Pagination Vendor ${String(index).padStart(2, "0")}`,
      locationIds: [locationId],
      idempotencyKey: `vendor-page-${randomUUID()}`
    });
    seeded.safeIds.push(safe.id);
    seeded.payoutIds.push(payout.id);
    seeded.vendorIds.push(vendor.id);
  }

  const context = await actorContext(browser, target.owner);
  const page = await context.newPage();
  const apiIssues: string[] = [];
  page.on("response", (response) => {
    if (response.url().includes("/api/") && response.status() >= 400) {
      apiIssues.push(`${response.status()} ${response.request().method()} ${response.url()}`);
    }
  });

  try {
    const laterVendor = await inspector.query<{ id: string; name: string }>(
      `SELECT vendor.id::text,name
         FROM bm.permanent_vendors AS vendor
         JOIN bm.permanent_vendor_locations AS link
           ON link.tenant_id=vendor.tenant_id AND link.vendor_id=vendor.id
        WHERE vendor.tenant_id=$1 AND link.location_id=$2
        ORDER BY vendor.id DESC LIMIT 1`,
      [target.tenantId, locationId]
    );
    const laterVendorRow = laterVendor.rows[0];
    if (laterVendorRow === undefined) throw new Error("Later-page vendor fixture was not created.");
    expect(seeded.safeIds).toHaveLength(51);
    expect(seeded.payoutIds).toHaveLength(51);
    expect(seeded.vendorIds).toHaveLength(51);

    await page.goto(`/operations?location=${locationId}`);
    await expect(page.getByRole("heading", { name: /^(Daily Operations|Transactions)$/u })).toBeVisible();
    await page.getByLabel("Business date").fill("2026-09-25");
    const safePanel = panelWithHeading(page, "Safe Drops");
    const payoutPanel = panelWithHeading(page, "Payouts");
    await expect(safePanel.locator(".record-row")).toHaveCount(50);
    await expect(payoutPanel.locator(".record-row")).toHaveCount(50);
    const safeDropHttpPage = await page.evaluate(async ({ location }) => {
      const response = await fetch(`/api/v1/locations/${location}/safe-drops?business_date=2026-09-25&limit=50`);
      return await response.json() as { next_cursor: string | null; items: unknown[] };
    }, { location: locationId });
    expect(safeDropHttpPage.items).toHaveLength(50);
    expect(safeDropHttpPage.next_cursor).toEqual(expect.any(String));
    await expect(safePanel.getByRole("button", { name: "Load more safe drops" })).toBeVisible();
    await expect(payoutPanel.getByRole("button", { name: "Load more payouts" })).toBeVisible();

    await safePanel.getByRole("button", { name: "Load more safe drops" }).click();
    await expect(safePanel.locator(".record-row")).toHaveCount(51);
    await expect(safePanel.getByText("USD 100.51", { exact: true })).toBeVisible();
    await safePanel.getByRole("button").filter({ hasText: "USD 100.51" }).click();
    await expect(page.getByRole("heading", { name: "Safe Drop", exact: true })).toBeVisible();
    await expect(page.getByRole("definition").filter({ hasText: "Weekend Safe Drop" })).toBeVisible();
    await page.getByRole("button", { name: "Close" }).click();

    let failedContinuation = false;
    await page.route(`**/api/v1/locations/${locationId}/payouts?**`, async (route) => {
      const url = new URL(route.request().url());
      if (!failedContinuation && url.searchParams.has("cursor")) {
        failedContinuation = true;
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ code: "STATE_CONFLICT", request_id: randomUUID(), message: "Payout authority changed. Restart pagination." })
        });
        return;
      }
      await route.fallback();
    });
    await payoutPanel.getByRole("button", { name: "Load more payouts" }).click();
    await expect(payoutPanel.locator(".record-row")).toHaveCount(50);
    await expect(payoutPanel.getByRole("alert")).toContainText("Restart pagination.");
    await payoutPanel.getByRole("button", { name: "Refresh payouts" }).click();
    await expect(payoutPanel.locator(".record-row")).toHaveCount(50);
    await payoutPanel.getByRole("button", { name: "Load more payouts" }).click();
    await expect(payoutPanel.locator(".record-row")).toHaveCount(51);
    await expect(payoutPanel.getByText("USD 200.51", { exact: true })).toBeVisible();
    await payoutPanel.getByRole("button").filter({ hasText: "USD 200.51" }).click();
    await expect(page.getByRole("heading", { name: "Payout", exact: true })).toBeVisible();
    await expect(page.getByRole("definition").filter({ hasText: "Payout page seed 51" })).toBeVisible();
    await page.getByRole("button", { name: "Close" }).click();

    const payoutForm = formWithHeading(page, "New Payout");
    const vendorSelect = payoutForm.getByLabel("Permanent vendor");
    await expect.poll(async () => (await optionValues(vendorSelect)).length).toBe(50);
    await payoutForm.getByRole("button", { name: "Load more vendors" }).click();
    await expect.poll(async () => (await optionValues(vendorSelect)).length).toBe(51);
    await expect(vendorSelect.locator(`option[value="${laterVendorRow.id}"]`)).toHaveText(laterVendorRow.name);
    const vendorValues = await optionValues(vendorSelect);
    expect(new Set(vendorValues).size).toBe(vendorValues.length);
    await vendorSelect.selectOption(laterVendorRow.id);
    await payoutForm.getByLabel("Purpose").selectOption({ label: "Vendor" });
    await payoutForm.getByLabel("Method").selectOption({ label: "Cash" });
    await payoutForm.getByLabel("Amount").fill("77.77");
    await payoutForm.getByLabel("Occurred at").fill("2026-09-25T03:45");
    await payoutForm.getByLabel("Invoice number").fill("LATER-PAGE-VENDOR");
    const vendorPayoutResponse = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === `/api/v1/locations/${locationId}/payouts`
    );
    await payoutForm.getByRole("button", { name: "Save Payout" }).click();
    expect((await vendorPayoutResponse).status()).toBe(201);
    await expect(payoutPanel.getByText("USD 77.77", { exact: true })).toBeVisible();

    await page.getByLabel("Business date").fill("2026-09-26");
    await expect(safePanel.locator(".record-row")).toHaveCount(0);
    await expect(payoutPanel.locator(".record-row")).toHaveCount(0);
    await expect(safePanel.getByText("USD 100.51", { exact: true })).toHaveCount(0);

    await page.getByLabel("Business date").fill("2026-09-25");
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(safePanel.getByText("USD 100.51", { exact: true })).toHaveCount(0);
    await expect(payoutPanel.getByText("USD 200.51", { exact: true })).toHaveCount(0);
    await expect(safePanel.getByRole("button", { name: "Load more safe drops" })).toBeVisible();
    await expect(payoutPanel.getByRole("button", { name: "Load more payouts" })).toBeVisible();

    const safeDropForm = formWithHeading(page, "New Safe Drop");
    await safeDropForm.getByLabel("Category").selectOption({ label: "PNC Safe" });
    await safeDropForm.getByLabel("Amount").fill("12.34");
    await safeDropForm.getByLabel("Occurred at").fill("2026-09-25T03:34");
    await safeDropForm.getByLabel("Notes").fill("PNC validation keeps these notes");
    const mutationAttempts: string[] = [];
    const mutationListener = (request: Request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === `/api/v1/locations/${locationId}/safe-drops`) {
        mutationAttempts.push(request.url());
      }
    };
    page.on("request", mutationListener);
    await expect(safeDropForm.locator('select[name="pnc_machine_id"]')).toHaveCount(0);
    const deniedResponse=page.waitForResponse(response=>response.request().method()==="POST"&&new URL(response.url()).pathname===`/api/v1/locations/${locationId}/safe-drops`);
    await safeDropForm.getByRole("button", { name: "Save Safe Drop" }).click();
    expect((await deniedResponse).status()).toBe(422);
    await expect(page.getByText("Safe Drop fields are not semantically valid.", { exact: true })).toBeVisible();
    await expect(safeDropForm.getByRole("button", { name: "Save Safe Drop" })).toBeEnabled();
    await expect(safeDropForm.getByLabel("Amount")).toHaveValue("12.34");
    await expect(safeDropForm.getByLabel("Notes")).toHaveValue("PNC validation keeps these notes");
    expect(mutationAttempts).toHaveLength(1);
    await withInspectionTenant(inspector,target.tenantId,client=>client.query("UPDATE bm.pnc_machines SET active_from='2020-01-01',version=version+1 WHERE tenant_id=$1 AND id=$2",[target.tenantId,machineId]));
    const pncResponse = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === `/api/v1/locations/${locationId}/safe-drops`
    );
    await safeDropForm.getByRole("button", { name: "Save Safe Drop" }).click();
    const pncResult = await pncResponse;
    const pncResultBody = await pncResult.json() as unknown;
    expect(pncResult.status(), JSON.stringify(pncResultBody)).toBe(201);
    await expect(safePanel.getByText("USD 12.34", { exact: true })).toBeVisible();
    page.off("request", mutationListener);

    await page.setViewportSize({ width: 320, height: 820 });
    await expect(safePanel.getByRole("button", { name: "Load more safe drops" })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(payoutForm.getByLabel("Permanent vendor")).toBeVisible();
    await page.setViewportSize({ width: 1366, height: 820 });
    await expect(page.getByRole("heading", { name: /^(Daily Operations|Transactions)$/u })).toBeVisible();

    const expectedConflict = apiIssues.findIndex((issue) => issue.startsWith("409 GET "));
    if (expectedConflict >= 0) apiIssues.splice(expectedConflict, 1);
    const configurationFailure=apiIssues.findIndex(issue=>issue===`422 POST http://127.0.0.1:3100/api/v1/locations/${locationId}/safe-drops`||issue.endsWith(`/api/v1/locations/${locationId}/safe-drops`)&&issue.startsWith("422 POST "));
    expect(configurationFailure).toBeGreaterThanOrEqual(0);
    apiIssues.splice(configurationFailure,1);
    expect(apiIssues).toEqual([]);
  } finally {
    await context.close();
    await pool.end();
    await inspector.end();
  }
});
