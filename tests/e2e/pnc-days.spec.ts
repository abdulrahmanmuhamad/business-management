import * as db from "@bm/database";
import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { pncFixture } from "../support/pnc-ingestion-fixture.js";
import { syntheticPncImage } from "../support/pnc-image-fixture.js";
import { actorContext } from "./bm013-http-helpers.js";

// Owner, 14 Nov 2026: PNC by day. The receipt photo is read by the worker's photo reader and saved automatically;
// the month list compares it with the PNC Safe drops; the details pop-up takes the reason for a difference.
const blank = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==", "base64");

async function fixture() {
  const runtime = db.createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspector = db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
  const f = await pncFixture(runtime, inspector, db, { timezone: "America/New_York" });
  return { runtime, inspector, f, close: () => Promise.all([runtime.end(), inspector.end()]) };
}
async function upload(page: Page, buffer: Buffer, day?: string) {
  const section = page.getByRole("region", { name: "Add receipt photo" });
  if (await section.count() === 0) await page.getByRole("button", { name: "Add receipt photo" }).click();
  // 18 Nov 2026: the uploader picks the receipt day (the date printed as Period Ended).
  if (day !== undefined) await page.getByLabel("Receipt day (the date printed as Period Ended)").fill(day);
  await page.getByLabel("PNC receipt photo", { exact: true }).setInputFiles({ name: "receipt.jpg", mimeType: "image/jpeg", buffer });
  await expect(page.getByRole("img", { name: "The receipt photo you picked" })).toBeVisible();
  await page.getByRole("button", { name: "Submit receipt" }).click();
}

// The receipts here are for October 2026; go back month by month until October shows (the page opens at the current month).
async function toOctober(page: Page) {
  for (let step = 0; step < 24 && !(await page.getByText("October 2026", { exact: true }).isVisible()); step += 1) {
    await page.getByRole("button", { name: "Previous month" }).click();
    await page.waitForTimeout(150);
  }
}
for (const width of [1280, 390]) test(`PNC: owner sets up the safe, the receipt is read and saved, the difference gets a reason (${width}px)`, async ({ browser }) => {
  test.setTimeout(240_000);
  const { runtime, f, close } = await fixture();
  const context = await actorContext(browser, { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] });
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/settings?location=${f.location}#pnc-source`);
    const setup = page.getByRole("region", { name: "PNC safe" });
    await setup.getByLabel("Site Name", { exact: true }).fill("test_site");
    await setup.getByRole("button", { name: "Save PNC setup" }).click();
    await expect(setup.getByText("PNC setup saved.")).toBeVisible();
    await expect(setup.getByLabel("Site Name", { exact: true })).toHaveValue("TEST_SITE");

    // The synthetic receipt covers Tue 13 Oct 10 PM to Wed 14 Oct 10 PM (New York) with a Day Totals total of 1,234.56.
    for (const [at, cents] of [["2026-10-14T03:00:00Z", "100000"], ["2026-10-14T20:00:00Z", "23416"], ["2026-10-15T02:30:00Z", "5000"]] as const) {
      await db.createSafeDrop(runtime, { ...f.base, occurredAt: at, category: "PNC Safe", pncMachineId: null, amount: { currency: "USD", minorUnits: cents }, idempotencyKey: randomUUID() });
    }
    await page.goto(`/operations?location=${f.location}&module=pnc`);
    await expect(page.getByRole("heading", { level: 2, name: "PNC", exact: true })).toBeVisible();
    await upload(page, await syntheticPncImage("TEST_SITE", "D000012", "1234.56", "jpeg"), "2026-10-14");
    await expect(page.getByText("Saved for Wednesday, October 14, 2026")).toBeVisible({ timeout: 120_000 });
    // What was read, and the comparison with the drops (owners and managers see the amounts).
    const result = page.getByRole("region", { name: "Add receipt photo" });
    await expect(result.getByText("D000012", { exact: true })).toBeVisible();
    await expect(result.getByText("$1,234.56", { exact: true })).toBeVisible();
    await expect(result.getByText(/PNC Safe drops \$1,234\.16 · difference \+\$0\.40/u)).toBeVisible();

    await toOctober(page);
    await expect(page.getByText("October 2026", { exact: true })).toBeVisible();
    const stats = page.getByLabel("October 2026 so far");
    await expect(stats).toContainText("$1,234.56");
    await expect(stats).toContainText("$1,234.16");
    await expect(stats).toContainText("+$0.40");
    const row = page.getByRole("row").filter({ has: page.getByRole("button", { name: "Wednesday, October 14, 2026: details" }) });
    await expect(row).toContainText("D000012");
    await expect(row).toContainText("Needs a reason");
    await expect(page.getByRole("row").filter({ has: page.getByRole("button", { name: "Thursday, October 15, 2026: details" }) })).toContainText("No receipt");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await page.getByRole("button", { name: "Wednesday, October 14, 2026: details" }).click();
    // Owner, 19 Dec 2026: a day with a difference opens on what to check first; the reason is the last step.
    const fix = page.getByRole("dialog", { name: "Fix PNC · Wed, Oct 14" });
    await expect(fix).toContainText("The PNC safe received $0.40 more than the drops recorded.");
    expect(await fix.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await fix.getByRole("button", { name: "Check the 2 drops" }).click();
    const dialog = page.getByRole("dialog", { name: "Wednesday, October 14, 2026" });
    await expect(dialog).toContainText("Tue 10:00 PM → Wed 10:00 PM · Report D000012");
    await expect(dialog.getByText("+$0.40", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("region", { name: "PNC Safe drops in this day" }).getByRole("listitem")).toHaveCount(2);
    await expect(dialog.getByRole("img", { name: "PNC receipt" })).toBeVisible();
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await dialog.getByRole("button", { name: "Write a reason" }).click();
    const reason = page.getByRole("dialog", { name: "Write a reason" });
    await reason.getByLabel("Reason for the difference").fill("Forty cents were not entered");
    await reason.getByRole("button", { name: "Save reason" }).click();
    await expect(page.getByText("Reason saved.")).toBeVisible();
    await expect(row).toContainText("Forty cents were not entered");
    await expect(row).not.toContainText("Needs a reason");

    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download CSV" }).click();
    const file = await download;
    const text = await (await file.createReadStream()).toArray().then((chunks) => Buffer.concat(chunks as Buffer[]).toString("utf8"));
    // Text cells are always quoted (audit SEC209-01); amounts stay plain numbers.
    expect(text).toContain('2026-10-14,"D000012",1234.56,1234.16,0.40,"Explained","Forty cents were not entered"');
    expect(text).toContain("Month to date,,1234.56,1234.16,0.40");
  } finally { await context.close(); await close(); }
});

test("PNC: after two photos that can't be read, the receipt goes to the managers, who type the total", async ({ browser }) => {
  test.setTimeout(240_000);
  const { runtime, f, close } = await fixture();
  await db.savePncSetup(runtime, { sessionId: f.sessionId, locationId: f.location, expectedVersion: 1, siteName: `S${Date.now()}`, safeSerial: "", cashiers: [] });
  await db.createSafeDrop(runtime, { ...f.base, occurredAt: "2026-10-14T15:00:00Z", category: "PNC Safe", pncMachineId: null, amount: { currency: "USD", minorUnits: "50000" }, idempotencyKey: randomUUID() });
  const context = await actorContext(browser, { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] });
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(`/operations?location=${f.location}&module=pnc`);
    await upload(page, blank);
    await expect(page.getByText("We couldn't read the receipt (try 1 of 2)")).toBeVisible({ timeout: 120_000 });
    await expect(page.getByRole("button", { name: "Send to manager to check" })).toHaveCount(0);
    await page.getByRole("button", { name: "Retake photo" }).click();
    await upload(page, Buffer.concat([blank]));
    await expect(page.getByText("We couldn't read the receipt (try 2 of 2)")).toBeVisible({ timeout: 120_000 });
    const sent = page.waitForResponse((response) => response.request().method() === "POST" && /\/pnc-receipts\/[0-9a-f-]{36}\/send$/u.test(new URL(response.url()).pathname));
    await page.getByRole("button", { name: "Send to manager to check" }).click();
    const receipt = await (await sent).json() as { id: string };
    await expect(page.getByText("Sent to the managers", { exact: true })).toBeVisible();

    // The notice opens the PNC page with the receipt: the manager sees the photo and types what it says.
    await page.goto(`/operations?location=${f.location}&module=pnc&receipt=${receipt.id}`);
    const dialog = page.getByRole("dialog", { name: "Type the receipt total" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("img", { name: "PNC receipt" })).toBeVisible();
    await dialog.getByLabel("Day (the date printed as Period Ended)").fill("2026-10-14");
    await dialog.getByLabel("Day Totals total").fill("500.00");
    await dialog.getByRole("button", { name: "Save total" }).click();
    await expect(page.getByText("Receipt saved for Wed, Oct 14.")).toBeVisible();
    await expect(page.getByRole("region", { name: "Receipts waiting for a total" })).toHaveCount(0);
    await toOctober(page);
    const row = page.getByRole("row").filter({ has: page.getByRole("button", { name: "Wednesday, October 14, 2026: details" }) });
    await expect(row).toContainText("Matched");
    await expect(row).toContainText("(typed)");
  } finally { await context.close(); await close(); }
});
