import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import * as db from "@bm/database";
import { pncFixture } from "../support/pnc-ingestion-fixture";
import { actorContext, createCleanEvidence, createTenantActor, inspectionPool, runtimePool, withInspectionTenant, type HttpActor, type HttpTenant } from "./bm013-http-helpers";
import { card, choose, entries, openEntry, openPayout, openSafeDrop } from "./transactions-helpers";

// Owner, 19 Dec 2026: the Daily transactions page, matched to the canvas "Daily transactions redesign" on phone and computer.
const shots = process.env.TX_SHOTS;
const shot = async (page: Page, name: string, full = false) => { if (shots) { mkdirSync(shots, { recursive: true }); await page.waitForTimeout(250); await page.screenshot({ path: `${shots}/${name}.png`, fullPage: full }); } };
const shift = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const label = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const noSideways = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
const jpeg = async (page: Page) => Buffer.from(await page.evaluate(async () => {
  const canvas = document.createElement("canvas"); canvas.width = 300; canvas.height = 400;
  const paint = canvas.getContext("2d"); if (paint === null) throw new Error("No canvas");
  paint.fillStyle = "#fbfbf8"; paint.fillRect(0, 0, 300, 400); paint.fillStyle = "#222"; paint.font = "24px sans-serif"; paint.fillText("DROP SLIP", 40, 80);
  const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, "image/jpeg", 0.8); }); if (blob === null) throw new Error("No JPEG");
  return Array.from(new Uint8Array(await blob.arrayBuffer()));
}));

/** The canvas's day, at a store on UTC: six drops, four payouts, one cancelled, EBT for two of three shifts, a receipt $500 above the drops. */
async function canvasDay() {
  const pool = runtimePool(), inspect = inspectionPool(), f = await pncFixture(pool, inspect, db, { timezone: "UTC" }), base = f.base;
  const target = { tenantId: f.tenant, legalEntityId: "", locations: [f.location, f.location, f.location], owner: { userId: f.actor, sessionId: f.sessionId, sessionToken: f.sessionToken, employeeLocationIds: [] } } as unknown as HttpTenant;
  const setup = await db.readPncSetup(pool, base);
  await db.savePncSetup(pool, { ...base, expectedVersion: setup.version, siteName: `TX${randomUUID().slice(0, 8)}`, safeSerial: "TX1", cashiers: [] });
  const join = async (name: string, role: "manager" | "employee") => {
    const actor = await createTenantActor(pool, target, role, [f.location], name);
    await db.applyLocationOperationsPreset(pool, { ...base, membershipId: actor.membershipId ?? "", kind: role, includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
    return actor;
  };
  const sara = await join("Sara", "employee"), omar = await join("Omar", "employee"), mohamed = await join("Mohamed", "manager");
  const today = (await db.readPncMonth(pool, { ...base, month: new Date().toISOString().slice(0, 7) })).today, day = shift(new Date().toISOString().slice(0, 10), -1);
  const money = (cents: number) => ({ currency: "USD", minorUnits: String(cents) });
  const drop = async (who: HttpActor, category: db.SafeDropCategory, cents: number, at: string, photo = true, notes = "") => db.createSafeDrop(pool, { sessionId: who.sessionId, locationId: f.location, occurredAt: at, category, pncMachineId: null, amount: money(cents), notes,
    ...(photo ? { evidenceIds: [await createCleanEvidence(inspect, target, f.location)] } : {}), idempotencyKey: randomUUID() });
  const pay = async (who: HttpActor, input: Pick<db.CreatePayoutInput, "method" | "purpose"> & Partial<db.CreatePayoutInput>, cents: number, at: string, photo = true) => db.createPayout(pool, { sessionId: who.sessionId, locationId: f.location, occurredAt: at, amount: money(cents),
    ...(photo ? { evidenceIds: [await createCleanEvidence(inspect, target, f.location)] } : {}), ...input, idempotencyKey: randomUUID() });
  const owner = { ...target.owner } as HttpActor, other = (otherName: string) => ({ kind: "other" as const, otherName });
  await drop(omar, "PNC Safe", 28_000, `${shift(day, -1)}T22:40:00Z`);
  await drop(owner, "PNC Safe", 60_000, `${day}T07:40:00Z`); await drop(mohamed, "PNC Safe", 74_000, `${day}T14:05:00Z`); await drop(owner, "PNC Safe", 52_000, `${day}T18:30:00Z`); await drop(owner, "PNC Safe", 31_000, `${day}T22:25:00Z`);
  await drop(mohamed, "Liquid Cash", 8_500, `${day}T11:15:00Z`);
  const weekend = await drop(mohamed, "Reg Safe", 50_000, `${day}T16:20:00Z`, false);
  const twice = await drop(mohamed, "Liquid Cash", 5_800, `${day}T12:00:00Z`);
  await db.cancelSafeDrop(pool, { sessionId: mohamed.sessionId, locationId: f.location, recordId: twice.id, expectedVersion: 1, cancellationReason: "typed twice", idempotencyKey: randomUUID() });
  await pay(mohamed, { method: "Check", purpose: "Vendor", vendor: other("Harbor Beverage"), invoiceNumber: "HB2207", checkNumber: "1043" }, 41_275, `${day}T13:30:00Z`);
  await pay(owner, { method: "Cash", purpose: "Vendor", vendor: other("Capital Snacks"), invoiceNumber: "48213" }, 18_640, `${day}T09:10:00Z`);
  await pay(mohamed, { method: "Cash", purpose: "Owner Expense", notes: "Light bulbs" }, 6_000, `${day}T17:45:00Z`, false);
  await db.configureEbt(pool, { ...base, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
  await db.setCalendarPattern(pool, { ...base, effectiveFrom: shift(day, 1), expectedVersion: 0, shifts: [{ label: "Morning", start: "00:00", end: "08:00", staff_needed: 1, duties: [] }, { label: "Evening", start: "08:00", end: "16:00", staff_needed: 1, duties: [] }, { label: "Night", start: "16:00", end: "00:00", staff_needed: 1, duties: [] }] });
  await withInspectionTenant(inspect, f.tenant, (client) => client.query("UPDATE bm.calendar_patterns SET effective_from=$3::date WHERE tenant_id=$1 AND location_id=$2", [f.tenant, f.location, shift(day, -3)]));
  const slip = async () => {
    const id = await createCleanEvidence(inspect, target, f.location);
    await withInspectionTenant(inspect, f.tenant, (client) => client.query("INSERT INTO bm.entry_photo_drafts(tenant_id,evidence_id,location_id,created_by_actor_id,actor_membership_id) SELECT $1,$2,$3,$4,m.id FROM bm.tenant_memberships m WHERE m.tenant_id=$1 AND m.user_id=$4", [f.tenant, id, f.location, f.actor]));
    return id;
  };
  for (const [position, cents] of [[1, 21_430], [2, 16_890]] as const) await db.createEbtEntry(pool, { ...base, businessDate: day, position, amountCents: cents, note: "", photos: [await slip()] });
  const evidence = await f.evidence(), receipt = randomUUID();
  await withInspectionTenant(inspect, f.tenant, async (client) => {
    await client.query("INSERT INTO bm.pnc_candidates(tenant_id,id,location_id,source_version,evidence_id,evidence_version,checksum_sha256,submitted_by,override_note) VALUES($1,$2,$3,1,$4,1,$5,$6,'Synthetic PNC day fixture')", [f.tenant, receipt, f.location, evidence, "a".repeat(64), f.actor]);
    await client.query("INSERT INTO bm.pnc_receipts(tenant_id,id,location_id,candidate_id,evidence_id,evidence_version,submitted_by,submitted_manager,state,problem,chosen_date,sent_at) VALUES($1,$2,$3,$2,$4,1,$5,true,'sent','unreadable',$6,clock_timestamp())", [f.tenant, receipt, f.location, evidence, omar.userId, day]);
  });
  await db.typePncReceipt(pool, { ...base, receiptId: receipt, expectedVersion: 1, date: day, cents: 264_000 });
  return { pool, f, day, today, sara, omar, mohamed, owner, weekend, drop, close: () => Promise.all([pool.end(), inspect.end()]) };
}
const open = async (browser: Browser, actor: HttpActor, width: number, zone = "UTC") => {
  const context = await actorContext(browser, actor, zone), page = await context.newPage();
  await page.setViewportSize({ width, height: width < 500 ? 844 : 1000 });
  return { context, page };
};

for (const width of [1440, 390]) test(`the day: totals, what is left to do, one list, filters and search (${width}px)`, async ({ browser }) => {
  test.setTimeout(180_000);
  const d = await canvasDay(), { context, page } = await open(browser, d.owner, width), url = `/operations?location=${d.f.location}&date=${d.day}&module=cash`, phone = width < 500;
  try {
    await page.goto(url);
    await expect(page.getByRole("heading", { level: 1, name: "Daily transactions" })).toBeVisible();
    await expect(card(page, "Safe drops")).toContainText("$2,755.00"); await expect(card(page, "Safe drops")).toContainText("6 entries"); await expect(card(page, "Safe drops")).toContainText("$2,170.00");
    await expect(card(page, "Payouts")).toContainText("$1,042.35"); await expect(card(page, "Payouts")).toContainText("3 + EBT"); await expect(card(page, "Payouts")).toContainText("$383.20");
    const pnc = card(page, "PNC report");
    for (const text of [`PNC report · ${label(d.day)}`, "Needs a reason", "+$500.00", "Receipt above drops", "$2,640.00", "$2,140.00"]) await expect(pnc).toContainText(text);
    const todo = card(page, "Still to do");
    for (const text of ["2 entries have no photo", "Owner expense $60.00, Weekend Safe Drop $500.00", "Night shift EBT not entered", "Morning $214.30 · Evening $168.90", "PNC is off by $500.00"]) await expect(todo).toContainText(text);
    await expect(entries(page)).toHaveCount(9);
    await expect(entries(page).first()).toContainText("10:25 PM"); await expect(entries(page).first()).toContainText("After 10 PM, so it counts for"); await expect(entries(page).last()).toContainText("7:40 AM");
    await expect(entries(page).filter({ hasText: "Harbor Beverage" })).toContainText("Vendor · Check 1043 · Invoice HB2207");
    await expect(page.getByText(/EBT of \$383\.20 is entered on the EBT tab/u)).toBeVisible();
    await noSideways(page); await shot(page, `day-${width}`, true);

    // Filters and search cover the whole day.
    if (phone) await page.getByRole("button", { name: "Filter", exact: true }).click();
    const scope = phone ? page.getByRole("dialog", { name: "Filter entries" }) : page.locator("main");
    await scope.getByRole("button", { name: "No photo 2", exact: true }).click();
    if (phone) { await shot(page, `filter-${width}`); await scope.getByRole("button", { name: "Show 2 entries" }).click(); }
    await expect(entries(page)).toHaveCount(2);
    await page.reload(); await expect(entries(page)).toHaveCount(2);
    if (phone) await page.getByRole("button", { name: "Filter", exact: true }).click();
    await scope.getByRole("button", { name: "Cancelled 1", exact: true }).click();
    if (phone) await scope.getByRole("button", { name: "Show 1 entry" }).click();
    await expect(entries(page)).toHaveCount(1); await expect(entries(page)).toContainText("typed twice"); await shot(page, `cancelled-${width}`);
    if (phone) await page.getByRole("button", { name: "Filter", exact: true }).click();
    await scope.getByRole("button", { name: "All 9", exact: true }).click(); await scope.getByRole("searchbox").fill("hb2207 412.75");
    if (phone) await scope.getByRole("button", { name: "Show 1 entry" }).click();
    await expect(entries(page)).toHaveCount(1); await expect(entries(page)).toContainText("Harbor Beverage");
    if (phone) await page.getByRole("button", { name: "Filter", exact: true }).click();
    await scope.getByRole("searchbox").fill("Pepsi");
    if (phone) await scope.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByText("No entries match “Pepsi”")).toBeVisible(); await shot(page, `nomatch-${width}`);
    await page.getByRole("button", { name: "Clear search" }).click(); await expect(entries(page)).toHaveCount(9);

    // Another day has nothing yet, and says so.
    await page.getByRole("button", { name: "Next day" }).click(); await page.getByRole("button", { name: "Next day" }).click();
    await expect(page.getByText(`No safe drops or payouts on ${label(shift(d.day, 2))} yet`)).toBeVisible(); await expect(card(page, "Safe drops")).toContainText("$0.00"); await shot(page, `empty-${width}`);
    await page.getByLabel("Business date").fill(d.day); await expect(entries(page)).toHaveCount(9);

    // A part that can't load leaves its total blank, never $0.00.
    await page.route("**/transactions-day?*part=payouts", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "UNAVAILABLE", message: "no" }) }));
    await page.reload();
    await expect(page.getByText("Payouts didn’t load", { exact: true })).toBeVisible(); await expect(card(page, "Payouts")).not.toContainText("$0.00"); await expect(card(page, "Safe drops")).toContainText("$2,755.00"); await shot(page, `failed-${width}`);
    await page.unroute("**/transactions-day?*part=payouts"); await page.getByRole("button", { name: "Try again" }).click(); await expect(card(page, "Payouts")).toContainText("$1,042.35");
  } finally { await context.close(); await d.close(); }
});

for (const width of [1440, 390]) test(`an entry: add its photo, change it, see its history, cancel it (${width}px)`, async ({ browser }) => {
  test.setTimeout(180_000);
  const d = await canvasDay(), { context, page } = await open(browser, d.owner, width), url = `/operations?location=${d.f.location}&date=${d.day}&module=cash`;
  try {
    await page.goto(url);
    const panel = await openEntry(page, "Weekend Safe Drop");
    for (const text of ["$500.00", "Active", "Did this money go in the PNC safe?", `${label(d.day)}, 4:20 PM`, "Mohamed", "Not on PNC", "None yet", "recorded Weekend Safe Drop, $500.00", "36 hours after it was saved"]) await expect(panel).toContainText(text);
    await shot(page, `detail-${width}`); await noSideways(page);
    // The photo is saved on the entry by itself.
    await panel.getByRole("button", { name: "Add photo" }).click();
    await panel.getByLabel("Photo of the drop slip: choose photo or file").setInputFiles({ name: "slip.jpg", mimeType: "image/jpeg", buffer: await jpeg(page) });
    await expect(panel.getByText("Photo saved.", { exact: true })).toBeVisible({ timeout: 60_000 }); await expect(panel).toContainText("added a photo");
    const read = () => db.getSafeDrop(d.pool, { ...d.f.base, recordId: d.weekend.id });
    expect(await read()).toMatchObject({ version: 2, category: "Reg Safe", amount: { minorUnits: "50000" } });
    // Changing the amount and the note keeps the photo.
    await panel.getByRole("button", { name: "Change details" }).click();
    const edit = page.getByRole("dialog", { name: "Change entry" });
    await expect(edit.getByRole("radio", { name: "Weekend Safe Drop" })).toBeChecked(); await shot(page, `edit-${width}`);
    await edit.getByLabel("Amount", { exact: true }).fill("480.00"); await edit.getByLabel("Note", { exact: true }).fill("Counted again");
    await edit.getByRole("button", { name: "Save changes" }).click();
    await expect(panel).toContainText("Changes saved."); await expect(panel).toContainText("changed the amount from $500.00 to $480.00 and the note");
    const changed = await read(); expect(changed).toMatchObject({ version: 3, notes: "Counted again" }); expect(changed?.evidenceIds).toHaveLength(1);
    // Cancelling asks why and keeps the entry.
    await panel.getByRole("button", { name: "Cancel entry" }).click();
    const cancel = page.getByRole("dialog", { name: "Cancel entry" }); await expect(cancel).toContainText("It leaves the totals and the Weekend Safe Drop balance."); await shot(page, `cancel-${width}`);
    await cancel.getByLabel("Why are you cancelling it?").fill("Recorded at the other store"); await cancel.getByRole("button", { name: "Cancel this entry" }).click();
    await expect(page.getByRole("dialog")).toContainText("“Recorded at the other store”"); expect(await read()).toMatchObject({ status: "cancelled" });
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    await expect(entries(page)).toHaveCount(8); await expect(card(page, "Safe drops")).toContainText("$2,255.00");
  } finally { await context.close(); await d.close(); }
});

for (const width of [1440, 390]) test(`still to do: photos, Fix PNC, and the PNC report after it (${width}px)`, async ({ browser }) => {
  test.setTimeout(180_000);
  const d = await canvasDay(), { context, page } = await open(browser, d.owner, width);
  try {
    await page.goto(`/operations?location=${d.f.location}&date=${d.day}&module=cash`);
    const todo = card(page, "Still to do");
    await todo.getByRole("button", { name: "Show: 2 entries have no photo" }).click();
    const photos = page.getByRole("dialog", { name: "2 entries with no photo" }); await shot(page, `photos-${width}`);
    await photos.getByLabel("Photo for Owner expense $60.00: choose photo or file").setInputFiles({ name: "receipt.jpg", mimeType: "image/jpeg", buffer: await jpeg(page) });
    const left = page.getByRole("dialog", { name: "1 entry with no photo" }); await expect(left).toBeVisible({ timeout: 60_000 }); await left.getByRole("button", { name: "Close", exact: true }).click();
    await expect(todo).toContainText("1 entry has no photo");
    expect(await todo.getByRole("link", { name: "Enter: Night shift EBT not entered" }).getAttribute("href")).toContain("module=ebt");
    await todo.getByRole("button", { name: "Fix: PNC is off by $500.00" }).click();
    const fix = page.getByRole("dialog", { name: `Fix PNC · ${label(d.day)}` }); await expect(fix.getByRole("region", { name: "Likely cause" })).toContainText("Weekend Safe Drop, $500.00"); await shot(page, `fix-${width}`);
    await fix.getByRole("button", { name: "Change to PNC" }).click();
    const ask = page.getByRole("dialog", { name: "Change to PNC" }); await ask.getByRole("radio", { name: new RegExp(label(d.day), "u") }).check();
    await ask.getByRole("button", { name: `Change to PNC for ${label(d.day)}` }).click(); await expect(ask).toHaveCount(0);
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    await expect(card(page, "PNC report")).toContainText("Matches the receipt"); await expect(todo).not.toContainText("PNC is off");
    await card(page, "PNC report").getByRole("link", { name: "Open PNC report" }).click();
    await expect(page.getByRole("heading", { level: 1, name: `PNC report · ${label(d.day)}` })).toBeVisible();
    await expect(card(page, "PNC drops")).toContainText("Was $2,140.00 before the change"); await expect(card(page, "Difference")).toContainText("Was +$500.00");
    await expect(page.getByRole("row").filter({ hasText: "Changed to PNC" })).toContainText("Was Weekend Safe Drop. Changed to PNC for this day by");
    await expect(page.getByText("5 drops")).toBeVisible(); await noSideways(page); await shot(page, `pnc-${width}`, true);
    await page.getByRole("button", { name: "All PNC days" }).click(); await expect(page.getByRole("heading", { level: 2, name: "PNC", exact: true })).toBeVisible();
    await page.goBack(); await expect(page.getByRole("heading", { level: 1, name: `PNC report · ${label(d.day)}` })).toBeVisible();
  } finally { await context.close(); await d.close(); }
});

for (const width of [1440, 390]) test(`new entries and names and alerts (${width}px)`, async ({ browser }) => {
  test.setTimeout(180_000);
  const d = await canvasDay(), { context, page } = await open(browser, d.owner, width);
  try {
    await page.goto(`/operations?location=${d.f.location}&date=${d.day}&module=cash`); await expect(entries(page)).toHaveCount(9);
    const drop = await openSafeDrop(page);
    await expect(drop.getByRole("radio", { name: "PNC Safe" })).toBeChecked(); await expect(drop).toContainText(`You are adding this to ${label(d.day)}.`);
    await drop.getByLabel("Amount", { exact: true }).fill("120.00"); await drop.getByLabel("Date and time dropped").fill(`${d.day}T22:30`);
    await expect(drop).toContainText(`It is after 10 PM, so this counts on the ${label(shift(d.day, 1))} PNC report. It stays on ${label(d.day)} in Daily transactions.`); await shot(page, `drop-${width}`);
    await drop.getByRole("button", { name: "Save safe drop" }).click(); await expect(page.getByText("Safe Drop saved.", { exact: true })).toBeVisible(); await expect(entries(page)).toHaveCount(10); await expect(entries(page).first()).toContainText("$120.00");

    const payout = await openPayout(page); await payout.getByLabel("Vendor", { exact: true }).last().selectOption({ label: "Vendor not listed" });
    await payout.getByLabel("Vendor name").fill("Corner Ice"); await payout.getByLabel("Invoice number").fill("C-9"); await payout.getByLabel("Amount", { exact: true }).fill("25.00"); await choose(payout, "Check"); await payout.getByLabel("Check number").fill("88");
    await payout.getByLabel("Date and time paid").fill(`${d.day}T23:10`); await shot(page, `vendor-${width}`);
    await payout.getByRole("button", { name: "Save payout" }).click(); await expect(page.getByText("Payout saved.", { exact: true })).toBeVisible(); await expect(entries(page).first()).toContainText("Corner Ice"); await expect(entries(page).first()).toContainText("Check 88 · Invoice C-9");

    const people = await openPayout(page); await choose(people, "Employee payment"); await people.getByRole("combobox", { name: "Employee" }).selectOption({ label: "Omar employee" }); await expect(people.getByText("Same as paying from the Pay page.")).toBeVisible(); await shot(page, `employee-${width}`);
    await choose(people, "Owner expense"); await shot(page, `owner-${width}`); await people.getByRole("button", { name: "Close", exact: true }).click();

    await page.getByRole("button", { name: "Names and alerts" }).click();
    const names = page.getByRole("dialog", { name: "Names and alerts" }); await names.getByLabel("Tell us about large safe drops and payouts").check(); await names.getByLabel("Tell us when it is more than").fill("1,000.00"); await shot(page, `settings-${width}`);
    await names.getByRole("button", { name: "Save", exact: true }).click(); await expect(names.getByText("Saved.", { exact: true })).toBeVisible();
    // Owner, 31 Dec 2026: each category is renamed by itself.
    await names.getByRole("button", { name: "Rename Weekend Safe Drop", exact: true }).click(); const rename = page.getByRole("dialog", { name: "Rename Weekend Safe Drop", exact: true });
    await rename.getByLabel("Name").fill("Weekend box"); await rename.getByRole("button", { name: "Save", exact: true }).click(); await expect(names.getByText("Weekend Safe Drop is now Weekend box.")).toBeVisible(); await names.getByRole("button", { name: "Close", exact: true }).click();
    await expect(entries(page).filter({ hasText: "Weekend box" })).toHaveCount(1); await noSideways(page);
  } finally { await context.close(); await d.close(); }
});

for (const width of [1440, 390]) test(`an employee sees their own entries first, and no PNC amounts or pay (${width}px)`, async ({ browser }) => {
  test.setTimeout(180_000);
  const d = await canvasDay(), now = new Date(Date.now() - 60_000).toISOString(), day = now.slice(0, 10);
  await d.drop(d.sara, "Liquid Cash", 8_500, now); await d.drop(d.omar, "PNC Safe", 60_000, now);
  await db.createPayout(d.pool, { ...d.f.base, occurredAt: new Date().toISOString(), method: "Cash", purpose: "Payroll", paySubjectId: d.omar.employeeLocationIds[0] ?? "", amount: { currency: "USD", minorUnits: "30000" }, idempotencyKey: randomUUID() });
  const { context, page } = await open(browser, d.sara, width);
  try {
    await page.goto(`/operations?location=${d.f.location}&date=${day}&module=cash`);
    await expect(page.getByRole("heading", { level: 1, name: "Transactions" })).toBeVisible();
    // The day's total for everyone, with the employee's own share under it; the private payment adds no amount.
    await expect(card(page, "Safe drops")).toContainText("Safe drops today"); await expect(card(page, "Safe drops")).toContainText("$685.00");
    await expect(card(page, "Safe drops")).toContainText("2 entries"); await expect(card(page, "Safe drops")).toContainText("Mine$85.00");
    await expect(card(page, "Payouts")).toContainText("$0.00"); await expect(card(page, "Payouts")).toContainText("Mine$0.00");
    await expect(card(page, "Payouts")).toContainText("1 entry, 1 private"); await expect(card(page, "Payouts")).not.toContainText("$300.00");
    await expect(entries(page)).toHaveCount(1);
    await expect(card(page, "Still to do")).toHaveCount(0); await expect(page.getByRole("button", { name: "Names and alerts" })).toHaveCount(0); await shot(page, `mine-${width}`, true);
    await page.getByRole("button", { name: "Everyone today" }).click(); await expect(entries(page)).toHaveCount(3);
    const hidden = entries(page).filter({ hasText: "Employee payment · Private" }); await expect(hidden).toHaveCount(1); await expect(hidden).not.toContainText("$300.00"); await expect(hidden).not.toContainText("Omar"); await shot(page, `everyone-${width}`);
    const theirs = await openEntry(page, "$600.00"); await expect(theirs.getByRole("button", { name: "Change details" })).toHaveCount(0); await theirs.getByRole("button", { name: "Close", exact: true }).click();
    const own = await openEntry(page, "$85.00"); await expect(own.getByRole("button", { name: "Change to PNC" })).toBeVisible(); await expect(own.getByRole("button", { name: "Cancel entry" })).toBeVisible(); await noSideways(page);
  } finally { await context.close(); await d.close(); }
});

test("a change someone else made first is shown, and nothing typed is lost; money already moved gets its own screen", async ({ browser }) => {
  test.setTimeout(180_000);
  const d = await canvasDay(), { context, page } = await open(browser, d.owner, 390);
  try {
    await page.goto(`/operations?location=${d.f.location}&date=${d.day}&module=cash`);
    const panel = await openEntry(page, "Weekend Safe Drop"); await panel.getByRole("button", { name: "Change details" }).click();
    const edit = page.getByRole("dialog", { name: "Change entry" }); await edit.getByLabel("Note", { exact: true }).fill("My note");
    await db.correctSafeDrop(d.pool, { sessionId: d.mohamed.sessionId, locationId: d.f.location, recordId: d.weekend.id, expectedVersion: 1, occurredAt: d.weekend.occurredAt, category: "Reg Safe", pncMachineId: null, amount: { currency: "USD", minorUnits: "48000" }, idempotencyKey: randomUUID() });
    await edit.getByRole("button", { name: "Save changes" }).click();
    await expect(edit).toContainText("Someone changed this entry first"); await expect(edit).toContainText("changed the amount from $500.00 to $480.00"); await expect(edit.getByLabel("Note", { exact: true })).toHaveValue("My note"); await shot(page, "conflict-390");
    await edit.getByRole("button", { name: "Show the new version" }).click(); await expect(page.getByRole("dialog")).toContainText("$480.00");
    await page.route("**/corrections", (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ code: "STATE_CONFLICT", message: "This money is already on the PNC report for Mon, Dec 14: it was moved there from Cash reconciliation. Changing the entry too would count it twice." }) }));
    await page.getByRole("button", { name: "Change to PNC", exact: true }).click(); await page.getByRole("radio").first().check(); await page.getByRole("button", { name: /^Change to PNC for/u }).click();
    const blocked = page.getByRole("dialog", { name: "Can’t change to PNC" }); await expect(blocked).toContainText("This money is already on a PNC report"); await expect(blocked.getByRole("link", { name: "Open Cash reconciliation" })).toBeVisible(); await shot(page, "blocked-390");
  } finally { await context.close(); await d.close(); }
});

test("the page and its panels fit every screen size, in light and dark", async ({ browser }) => {
  test.setTimeout(180_000);
  const d = await canvasDay(), { context, page } = await open(browser, d.owner, 1440);
  try {
    for (const [width, scheme] of [[320, "light"], [768, "light"], [1024, "light"], [1180, "light"], [390, "dark"], [1440, "dark"]] as const) {
      await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`/operations?location=${d.f.location}&date=${d.day}&module=cash`); await expect(entries(page)).toHaveCount(9);
      if (scheme === "dark") await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      await shot(page, `fit-${width}-${scheme}`);
      expect(await page.evaluate(() => [...document.querySelectorAll('main *')].filter((node) => node.getBoundingClientRect().right > window.innerWidth + 1 && node.closest('.tx-tabs') === null).map((node) => node.className).slice(0, 5)), `${width}`).toEqual([]); await noSideways(page);
      const panel = await openEntry(page, "Weekend Safe Drop"); expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true); await shot(page, `fit-panel-${width}-${scheme}`);
      await page.keyboard.press("Escape"); await expect(page.getByRole("dialog")).toHaveCount(0);
      // Closing gives the focus back to the entry that was opened.
      await expect(entries(page).filter({ hasText: "Weekend Safe Drop" }).getByRole("button").first()).toBeFocused();
    }
  } finally { await context.close(); await d.close(); }
});
