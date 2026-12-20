import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import * as db from "@bm/database";
import { pncFixture } from "../support/pnc-ingestion-fixture";
import { actorContext, inspectionPool, runtimePool } from "./bm013-http-helpers";

// Owner, 20 Dec 2026: the PNC tab has the date picker again. Picking a day opens that day's PNC report.
const shots = process.env.PNC_SHOTS;
const shot = async (page: Page, name: string) => { if (shots) { mkdirSync(shots, { recursive: true }); await page.waitForTimeout(250); await page.screenshot({ path: `${shots}/${name}.png` }); } };
const shift = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const storeDay = () => new Date().toISOString().slice(0, 10);
const noSideways = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

for (const width of [1440, 390]) test(`the PNC tab's date picker opens the chosen day's PNC report (${width}px)`, async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), inspect = inspectionPool(), f = await pncFixture(pool, inspect, db, { timezone: "UTC" });
  const context = await actorContext(browser, { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] }, "UTC");
  const today = storeDay(), yesterday = shift(today, -1), earlier = shift(today, -9);
  try {
    const page = await context.newPage(); await page.setViewportSize({ width, height: 900 });
    await page.goto(`/operations?location=${f.location}&date=${today}&module=pnc`);
    const picker = page.getByLabel("Business date");
    await expect(picker).toHaveValue(today); await expect(picker).toHaveAttribute("max", today);
    await expect(page.getByRole("button", { name: "Next day" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Previous month" })).toBeVisible(); await noSideways(page); await shot(page, `list-${width}`);

    // The arrow opens yesterday's report; the address keeps the day so Back and reload work.
    await page.getByRole("button", { name: "Previous day" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("PNC report ·");
    await expect(page).toHaveURL(new RegExp(`module=pnc.*day=${yesterday}`, "u"));
    await expect(picker).toHaveValue(yesterday);
    await expect(page.getByRole("button", { name: "Add receipt photo" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Didn’t use PNC this day" })).toBeVisible(); await shot(page, `day-${width}`);

    // A day picked on the calendar opens its report too.
    await picker.fill(earlier);
    await expect(page).toHaveURL(new RegExp(`day=${earlier}`, "u")); await expect(picker).toHaveValue(earlier);
    await expect(page.getByRole("button", { name: "Add receipt photo" })).toBeVisible();
    // A future day cannot be picked.
    await picker.fill(shift(today, 3));
    await expect(page).toHaveURL(new RegExp(`day=${earlier}`, "u"));
    await page.goBack(); await expect(picker).toHaveValue(yesterday);
    await page.getByRole("button", { name: "All PNC days" }).click();
    await expect(page.getByRole("button", { name: "Previous month" })).toBeVisible(); await noSideways(page);
  } finally { await context.close(); await Promise.all([pool.end(), inspect.end()]); }
});
