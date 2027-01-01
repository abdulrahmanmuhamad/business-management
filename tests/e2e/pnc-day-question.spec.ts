import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import * as db from "@bm/database";
import { pncFixture } from "../support/pnc-ingestion-fixture";
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool, withInspectionTenant } from "./bm013-http-helpers";

// Owner, 19 Dec 2026 (canvas "Daily transactions redesign"): money changed to PNC asks which day's PNC report it goes
// on, and a PNC difference leads to its likely cause, the receipt check, and a reason last.
const shots = process.env.PNC_SHOTS;
const shot = async (page: Page, name: string) => { if (shots) { mkdirSync(shots, { recursive: true }); await page.waitForTimeout(200); await page.screenshot({ path: `${shots}/${name}.png` }); } };
const shift = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const label = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const long = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const noSideways = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

async function fixture() {
  const pool = runtimePool(), inspect = inspectionPool(), f = await pncFixture(pool, inspect, db, { timezone: "UTC" });
  const today = (await db.readPncMonth(pool, { sessionId: f.sessionId, locationId: f.location, month: new Date().toISOString().slice(0, 7) })).today;
  const drop = (category: db.SafeDropCategory, cents: number, at: string) => db.createSafeDrop(pool, { ...f.base, occurredAt: at, category, pncMachineId: null,
    amount: { currency: "USD", minorUnits: String(cents) }, idempotencyKey: randomUUID() });
  async function receipt(date: string, cents: number) {
    const evidence = await f.evidence(), id = randomUUID();
    await withInspectionTenant(inspect, f.tenant, async (client) => {
      await client.query("INSERT INTO bm.pnc_candidates(tenant_id,id,location_id,source_version,evidence_id,evidence_version,checksum_sha256,submitted_by,override_note) VALUES($1,$2,$3,1,$4,1,$5,$6,'Synthetic PNC day fixture')", [f.tenant, id, f.location, evidence, "a".repeat(64), f.actor]);
      await client.query("INSERT INTO bm.pnc_receipts(tenant_id,id,location_id,candidate_id,evidence_id,evidence_version,submitted_by,submitted_manager,state,problem,chosen_date,sent_at) VALUES($1,$2,$3,$2,$4,1,$5,true,'sent','unreadable',$6,clock_timestamp())", [f.tenant, id, f.location, evidence, f.actor, date]);
    });
    await db.typePncReceipt(pool, { sessionId: f.sessionId, locationId: f.location, receiptId: id, expectedVersion: 1, date, cents });
  }
  return { pool, f, today, drop, receipt, close: () => Promise.all([pool.end(), inspect.end()]) };
}

for (const width of [1440, 390]) test(`a Weekend Safe Drop changed to PNC asks for the day and shows what it does (${width}px)`, async ({ browser }) => {
  test.setTimeout(120_000);
  const { pool, f, today, drop, receipt, close } = await fixture(), day = shift(today, -3), other = shift(today, -4);
  const context = await actorContext(browser, { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] }, "UTC");
  try {
    await drop("PNC Safe", 214_000, `${day}T14:05:00Z`); await receipt(day, 264_000);
    await drop("PNC Safe", 198_000, `${other}T14:05:00Z`); await receipt(other, 198_000);
    const weekend = await drop("Reg Safe", 50_000, `${day}T16:20:00Z`);
    const page = await context.newPage(); await page.setViewportSize({ width, height: 950 });
    await page.goto(`/operations?location=${f.location}&date=${day}&module=cash&open=safe_drop:${weekend.id}`);
    const detail = page.getByRole("dialog").first();
    await expect(detail).toContainText("Not on PNC");
    await detail.getByRole("button", { name: "Change to PNC", exact: true }).click();
    const ask = page.getByRole("dialog", { name: "Change to PNC" });
    await expect(ask.getByText("Which day’s PNC report should this $500.00 be added to?")).toBeVisible();
    for (const option of await ask.getByRole("radio").all()) await expect(option).not.toBeChecked();
    await expect(ask.getByRole("button", { name: "Choose a day to continue" })).toBeDisabled();
    await shot(page, `ask-${width}`);
    // Another day: the calendar, and a warning that the day would no longer match.
    await ask.getByRole("radio", { name: /Another day/u }).check();
    if (other.slice(0, 7) !== today.slice(0, 7)) await ask.getByRole("button", { name: "Previous month" }).click();
    await ask.getByRole("button", { name: label(other), exact: true }).click();
    await expect(ask).toContainText("This day will be off by $500.00");
    await shot(page, `ask-other-${width}`);
    if (shift(today, 1).slice(0, 7) === today.slice(0, 7) && other.slice(0, 7) === today.slice(0, 7)) await expect(ask.getByRole("button", { name: label(shift(today, 1)), exact: true })).toBeDisabled();
    // The day it was dropped: it fixes the difference.
    await ask.getByRole("radio", { name: new RegExp(label(day), "u") }).check();
    await expect(ask.getByRole("region", { name: `PNC report for ${label(day)}` })).toContainText("This day will match its receipt.");
    expect(await ask.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true); await noSideways(page);
    await shot(page, `ask-match-${width}`);
    await ask.getByRole("button", { name: `Change to PNC for ${label(day)}` }).click();
    await expect(ask).toHaveCount(0);
    await expect(detail).toContainText(`This money is on the PNC report for ${label(day)}.`);
    expect(await db.readPncDay(pool, { ...f.base, date: day })).toMatchObject({ difference_cents: 0, drops_cents: 264_000 });
  } finally { await context.close(); await close(); }
});

for (const width of [1440, 390]) test(`Fix PNC finds the entry, and the receipt total can be corrected (${width}px)`, async ({ browser }) => {
  test.setTimeout(120_000);
  const { pool, f, today, drop, receipt, close } = await fixture(), day = shift(today, -2), low = shift(today, -5);
  const context = await actorContext(browser, { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] }, "UTC");
  try {
    await drop("PNC Safe", 214_000, `${day}T14:05:00Z`); await drop("Reg Safe", 50_000, `${day}T16:20:00Z`); await receipt(day, 264_000);
    await drop("PNC Safe", 22_000, `${low}T14:02:00Z`); await drop("PNC Safe", 22_000, `${low}T14:05:00Z`); await receipt(low, 22_000);
    const page = await context.newPage(); await page.setViewportSize({ width, height: 950 });
    await page.goto(`/operations?location=${f.location}&module=pnc`);
    const open = async (date: string) => {
      if (date.slice(0, 7) !== today.slice(0, 7)) await page.getByRole("button", { name: "Previous month" }).click();
      await page.getByRole("button", { name: `${long(date)}: details` }).click();
      if (date.slice(0, 7) !== today.slice(0, 7)) return async () => page.getByRole("button", { name: "Next month" }).click();
      return async () => undefined;
    };
    const back = await open(day);
    const fix = page.getByRole("dialog", { name: `Fix PNC · ${label(day)}` });
    await expect(fix.getByRole("region", { name: "Likely cause" })).toContainText("Weekend Safe Drop, $500.00");
    await shot(page, `fix-${width}`);
    await fix.getByRole("button", { name: "Change to PNC" }).click();
    const ask = page.getByRole("dialog", { name: "Change to PNC" });
    await ask.getByRole("radio", { name: new RegExp(label(day), "u") }).check();
    await ask.getByRole("button", { name: `Change to PNC for ${label(day)}` }).click();
    const details = page.getByRole("dialog", { name: long(day) });
    await expect(details).toContainText(`The money is on the PNC report for ${label(day)}.`);
    await expect(details).toContainText("Was Weekend Safe Drop.");
    await shot(page, `fixed-${width}`);
    await details.getByRole("button", { name: "Close" }).click();
    // Checked on the day's own month, before going back to this one.
    await expect(page.getByRole("row").filter({ has: page.getByRole("button", { name: `${long(day)}: details` }) })).toContainText("Matched"); await back();

    await open(low);
    const lower = page.getByRole("dialog", { name: `Fix PNC · ${label(low)}` });
    await expect(lower).toContainText("The drops recorded are $220.00 more than the PNC safe received.");
    await expect(lower.getByRole("link", { name: "Open this entry" })).toHaveCount(2);
    await shot(page, `fix-low-${width}`);
    await lower.getByRole("button", { name: "Check the receipt" }).click();
    const check = page.getByRole("dialog", { name: "Check the receipt" });
    await expect(check.getByRole("button", { name: "Save total" })).toBeDisabled();
    await check.getByLabel("Total on the photo (Day Totals)").fill("440.00");
    await shot(page, `receipt-${width}`);
    await check.getByRole("button", { name: "Save total" }).click();
    await expect(page.getByRole("dialog", { name: long(low) })).toContainText("Total changed from $220.00 to $440.00");
    expect(await db.readPncDay(pool, { ...f.base, date: low })).toMatchObject({ difference_cents: 0 }); await noSideways(page);
  } finally { await context.close(); await close(); }
});

test("an employee changes their own entry through the correction form: the same question, without report amounts", async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, "PNC question employee"), location = target.locations[0];
  const actor = await createTenantActor(pool, target, "employee", [location], "PNC question cashier");
  await db.applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: actor.membershipId, kind: "employee",
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const entry = await db.createSafeDrop(pool, { sessionId: actor.sessionId, locationId: location, occurredAt: new Date(Date.now() - 120_000).toISOString(), category: "Liquid Cash",
    pncMachineId: null, amount: { currency: "USD", minorUnits: "4200" }, idempotencyKey: randomUUID() });
  const context = await actorContext(browser, actor, "UTC");
  try {
    const page = await context.newPage(); await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/operations?location=${location}&date=${entry.businessDate}&module=cash&open=safe_drop:${entry.id}`);
    await page.getByRole("dialog").getByRole("button", { name: "Change details", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Change entry", exact: true });
    await form.getByRole("radio", { name: "PNC Safe", exact: true }).check(); await form.getByLabel("Amount", { exact: true }).fill("45.00");
    await form.getByRole("button", { name: "Save changes" }).click();
    const ask = page.getByRole("dialog", { name: "Change to PNC" });
    await expect(ask).toContainText("should this $45.00 be added to?");
    // Nothing is saved while the question is open.
    expect(await db.getSafeDrop(pool, { sessionId: actor.sessionId, locationId: location, recordId: entry.id })).toMatchObject({ version: 1, category: "Liquid Cash" });
    await ask.getByRole("radio").first().check();
    await expect(ask).toContainText("Your manager will see that you changed it.");
    await expect(ask).not.toContainText("Receipt"); await expect(ask).not.toContainText("balance");
    await ask.getByRole("button", { name: /^Change to PNC for/u }).click(); await expect(ask).toHaveCount(0);
    expect(await db.getSafeDrop(pool, { sessionId: actor.sessionId, locationId: location, recordId: entry.id })).toMatchObject({ version: 2, category: "PNC Safe", pncDayChosen: true, amount: { minorUnits: "4500" } });
  } finally { await context.close(); await pool.end(); }
});
