import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { addTenantMembership } from "../../packages/database/dist/index.js";
import { actorContext, createHttpTenant, runtimePool } from "./bm013-http-helpers";

// FX-04 / UX-05: businesses are chosen by name, and switching in one tab clears the old business from the other tabs.
test("two businesses are selectable by name; a switch closes the old business in the other tab", async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool();
  try {
    const tag = randomUUID().slice(0, 6);
    const first = await createHttpTenant(pool, `Harbor ${tag}`), second = await createHttpTenant(pool, `Maple ${tag}`);
    // The first business's owner is also an employee of the second.
    await addTenantMembership(pool, { tenantId: second.tenantId, actorUserId: second.owner.userId, subjectUserId: first.owner.userId, role: "employee", idempotencyKey: randomUUID() });
    const context = await actorContext(browser, first.owner, "UTC");
    const page = await context.newPage(), other = await context.newPage();
    await page.goto("/"); await other.goto(`/administration?location=${first.locations[0]}&view=modules`);
    await page.getByRole("button", { name: /Account menu for/u }).click();
    const picker = page.getByLabel("Business", { exact: true }).filter({ visible: true });
    const labels = await picker.locator("option").allTextContents();
    expect(labels).toEqual([`Harbor ${tag} tenant · Primary Owner (open now)`, `Maple ${tag} tenant · Employee`]);
    expect(labels.join(" ")).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/u);
    await expect(page.getByRole("button", { name: /Account menu for/u })).toContainText(`Harbor ${tag} tenant`);
    await picker.selectOption(second.tenantId);
    await page.getByRole("button", { name: "Switch business" }).click();
    await page.waitForURL((url) => url.pathname === "/");
    // The other tab leaves its old-business screen without any action from the person.
    await other.waitForURL((url) => url.pathname === "/", { timeout: 10_000 });
    await expect(other.getByRole("status").filter({ hasText: "switched in another tab" })).toBeVisible();
    await expect(other.getByText("Operational setup")).toHaveCount(0);
    await page.getByRole("button", { name: /Account menu for/u }).click();
    await expect(page.getByRole("button", { name: /Account menu for/u })).toContainText(`Maple ${tag} tenant`);
    await context.close();
  } finally { await pool.end(); }
});
