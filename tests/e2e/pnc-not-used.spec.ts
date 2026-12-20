import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import * as db from "@bm/database";
import { pncFixture } from "../support/pnc-ingestion-fixture";
import { actorContext, createTenantActor, inspectionPool, runtimePool, type HttpTenant } from "./bm013-http-helpers";

// Owner, 20 Dec 2026 (canvas "Daily transactions redesign", page "PNC not used"): a day the PNC machine was not used is
// saved as a $0.00 receipt from one button, without a photo, and compared with the drops as usual.
const shots = process.env.PNC_SHOTS;
const shot = async (page: Page, name: string) => { if (shots) { mkdirSync(shots, { recursive: true }); await page.waitForTimeout(250); await page.screenshot({ path: `${shots}/${name}.png` }); } };
const shift = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const label = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const long = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const noSideways = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
const storeDay = () => new Date().toISOString().slice(0, 10);

async function fixture() {
  const pool = runtimePool(), inspect = inspectionPool(), f = await pncFixture(pool, inspect, db, { timezone: "UTC" });
  await db.savePncSetup(pool, { sessionId: f.sessionId, locationId: f.location, expectedVersion: 1, siteName: `N${Date.now()}`, safeSerial: "", cashiers: [] });
  const drop = (cents: number, at: string) => db.createSafeDrop(pool, { ...f.base, occurredAt: at, category: "PNC Safe", pncMachineId: null, amount: { currency: "USD", minorUnits: String(cents) }, idempotencyKey: randomUUID() });
  return { pool, f, drop, close: () => Promise.all([pool.end(), inspect.end()]) };
}
const card = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

for (const width of [1440, 390]) test(`a day is marked not used, matches, is undone, and a day with drops says so first (${width}px)`, async ({ browser }) => {
  test.setTimeout(120_000);
  const { f, drop, close } = await fixture(), today = storeDay(), yesterday = shift(today, -1);
  const context = await actorContext(browser, { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] }, "UTC");
  try {
    await drop(74_000, `${yesterday}T14:05:00Z`);
    const page = await context.newPage(); await page.setViewportSize({ width, height: 900 });
    const photos: string[] = []; page.on("request", (request) => { if (/\/(?:evidence|pnc-receipts)$/u.test(new URL(request.url()).pathname) && request.method() === "POST") photos.push(request.url()); });
    await page.goto(`/operations?location=${f.location}&date=${today}&module=pnc&day=${today}`);
    await expect(card(page, "PNC receipt")).toContainText("—"); await shot(page, `day-${width}`);
    await page.getByRole("button", { name: "Didn’t use PNC today" }).click();
    const panel = page.getByRole("dialog", { name: "Didn’t use PNC" });
    await expect(panel.getByRole("radio", { name: /^Today/u })).toBeChecked();
    await expect(panel).toContainText("It matches: no PNC drops on this day."); await shot(page, `ask-${width}`);
    expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true); await noSideways(page);
    // Yesterday has a drop: the difference is shown before anything is saved.
    await panel.getByRole("radio", { name: /^Yesterday/u }).check();
    await expect(panel).toContainText("1 PNC drop is recorded on this day."); await expect(panel).toContainText("−$740.00");
    await expect(panel.getByRole("link", { name: "See the drop" })).toBeVisible(); await shot(page, `warn-${width}`);
    await panel.getByRole("radio", { name: /^Another day/u }).check();
    await expect(panel.getByRole("button", { name: "Choose a day to continue" })).toBeDisabled();
    await panel.getByRole("radio", { name: /^Today/u }).check();
    await panel.getByRole("button", { name: `Save $0.00 for ${label(today)}` }).click();
    await expect(panel).toHaveCount(0); await expect(page.getByText(`Saved. ${label(today)} is $0.00 and matches the drops.`)).toBeVisible();
    await expect(card(page, "PNC receipt")).toContainText("$0.00"); await expect(card(page, "PNC receipt")).toContainText("Not used · marked by");
    await expect(page.getByText("Matches the receipt")).toBeVisible(); await noSideways(page); await shot(page, `done-${width}`);
    expect(photos).toEqual([]);

    // Daily transactions and the month list say the same.
    await page.goto(`/operations?location=${f.location}&date=${today}&module=cash`);
    await expect(card(page, "PNC report")).toContainText("PNC was not used");
    await page.goto(`/operations?location=${f.location}&module=pnc`);
    const row = page.getByRole("row").filter({ has: page.getByRole("button", { name: `${long(today)}: details` }) });
    await expect(row).toContainText(width === 390 ? "Not used · Drops $0.00" : "Not used"); await expect(row).toContainText("Matched"); await shot(page, `list-${width}`);

    // Money dropped after it: the day is off, Fix PNC offers to take the mark back first.
    await drop(31_000, `${today}T00:00:00Z`);
    await page.goto(`/operations?location=${f.location}&date=${today}&module=pnc&day=${today}`);
    await expect(card(page, "Difference")).toContainText("−$310.00"); await shot(page, `off-${width}`);
    await page.getByRole("button", { name: "Fix this difference" }).click();
    const fix = page.getByRole("dialog");
    await expect(fix).toContainText("The day is marked not used, but $310.00 is recorded as dropped."); await expect(fix).not.toContainText("The receipt was read wrong"); await shot(page, `fix-${width}`);
    await fix.getByRole("button", { name: "Undo “not used”" }).click();
    await expect(fix).toContainText("Undone. This day has no receipt again."); await expect(fix).toContainText("no longer counted");
    await fix.getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("button", { name: "Didn’t use PNC today" })).toBeVisible();
  } finally { await context.close(); await close(); }
});

test("the receipt form offers it for the day picked there, and an earlier day is picked on the calendar", async ({ browser }) => {
  const { f, pool, close } = await fixture(), today = storeDay(), day = shift(today, -6), far = shift(today, -8);
  const context = await actorContext(browser, { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] }, "UTC");
  try {
    const page = await context.newPage(); await page.setViewportSize({ width: 390, height: 900 });
    // A regular day: its page has both buttons, and the first opens the photo form for that day.
    await page.goto(`/operations?location=${f.location}&module=pnc&day=${day}`);
    await expect(page.getByRole("button", { name: "Didn’t use PNC this day" })).toBeVisible(); await shot(page, "regular-390");
    await page.getByRole("button", { name: "Add receipt photo" }).click();
    const form = page.getByRole("region", { name: "Add receipt photo" });
    await expect(form.getByLabel("Receipt day (the date printed as Period Ended)")).toHaveValue(day); await expect(form.getByText("Take photo", { exact: true })).toBeVisible(); await noSideways(page); await shot(page, "upload-390");
    await form.getByRole("button", { name: "Didn’t use PNC" }).click();
    const panel = page.getByRole("dialog", { name: "Didn’t use PNC" });
    await expect(panel.getByRole("button", { name: `Save $0.00 for ${label(day)}` })).toBeEnabled();
    if (far.slice(0, 7) !== day.slice(0, 7)) await panel.getByRole("button", { name: "Previous month" }).click();
    await panel.getByRole("button", { name: label(far), exact: true }).click(); await shot(page, "calendar-390");
    // A failed save keeps the choice and says so.
    await page.route("**/not-used", (route) => route.fulfill({ status: 503, json: { code: "UNAVAILABLE", request_id: randomUUID(), message: "PNC is unavailable right now." } }), { times: 1 });
    await panel.getByRole("button", { name: `Save $0.00 for ${label(far)}` }).click();
    await expect(panel.getByRole("alert")).toContainText("PNC is unavailable right now.");
    await panel.getByRole("button", { name: `Save $0.00 for ${label(far)}` }).click();
    await expect(page.getByText(`Saved. ${label(far)} is $0.00 and matches the drops.`)).toBeVisible();
    expect(await db.readPncDay(pool, { sessionId: f.sessionId, locationId: f.location, date: far })).toMatchObject({ receipt: { not_used: true, total_cents: 0 }, difference_cents: 0 });
    // The same day again: refused before saving.
    await page.getByRole("button", { name: "Didn’t use PNC" }).first().click(); await panel.getByRole("radio", { name: /^Another day/u }).check();
    if (far.slice(0, 7) !== today.slice(0, 7)) await panel.getByRole("button", { name: "Previous month" }).click();
    await expect(panel.getByRole("button", { name: label(far), exact: true })).toBeDisabled();
  } finally { await context.close(); await close(); }
});

test("an employee marks it during the shift that sends the PNC report, sees no amounts, and undoes it", async ({ browser }) => {
  const { f, pool, drop, close } = await fixture(), today = storeDay();
  const target = { tenantId: f.tenant, legalEntityId: "", locations: [f.location, f.location, f.location], owner: { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] } } as unknown as HttpTenant;
  const sara = await createTenantActor(pool, target, "employee", [f.location], "Sara");
  await db.applyLocationOperationsPreset(pool, { ...f.base, membershipId: sara.membershipId ?? "", kind: "employee", includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const start = Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000, iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z"), local = (ms: number) => new Date(ms).toISOString().slice(0, 19);
  const draft = await db.createScheduleVersion(pool, { ...f.base, label: "PNC shift", idempotencyKey: randomUUID() });
  await db.publishScheduleVersion(pool, { sessionId: f.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(), assignments: [{ employeeLocationId: sara.employeeLocationIds[0] ?? "",
    localDate: local(start).slice(0, 10), localStartAt: local(start), localEndAt: local(start + 7_200_000), resolvedStartAt: iso(start), resolvedEndAt: iso(start + 7_200_000), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations", "pnc_report"], overlapApproved: false }] });
  await drop(31_000, `${today}T00:00:00Z`);
  const context = await actorContext(browser, sara, "UTC");
  try {
    const page = await context.newPage(); await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(`/operations?location=${f.location}&module=pnc`);
    await page.getByRole("button", { name: "Didn’t use PNC" }).click();
    const panel = page.getByRole("dialog", { name: "Didn’t use PNC" });
    await expect(panel.getByRole("radio")).toHaveCount(2); await expect(panel).toContainText("is told if PNC money was dropped that day"); await expect(panel).not.toContainText("$310.00"); await shot(page, "employee-390");
    await panel.getByRole("button", { name: `Save $0.00 for ${label(today)}` }).click();
    await expect(page.getByText(/but PNC drops are recorded on it. Your manager was told./u)).toBeVisible();
    const mine = page.getByRole("region", { name: "Your uploads" });
    await expect(mine).toContainText("PNC not used, saved as $0.00"); await noSideways(page); await shot(page, "employee-done-390");
    await mine.getByRole("button", { name: /^Undo/u }).click();
    await expect(mine).toContainText("marked not used, no longer counted");
    expect((await db.readPncDay(pool, { sessionId: f.sessionId, locationId: f.location, date: today })).receipt).toBeNull();
  } finally { await context.close(); await close(); }
});
