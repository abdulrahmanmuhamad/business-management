import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { actorContext, createHttpTenant, createTenantActor, grantOperations, inspectionPool, mutationHeaders, runtimePool } from "./bm013-http-helpers.js";

for (const width of [1280, 390]) test(`BM-024B persisted Fuel, date context and restaurant at ${width}px`, async ({ browser }, info) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, "Synthetic BM-024B daily journey");
  const context = await actorContext(browser, target.owner), location = target.locations[0] ?? "";
  try {
    const page = await context.newPage(); await page.setViewportSize({ width, height: 900 });
    const headers = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" }, root = `/api/v1/locations/${location}/fuel-ledger`;
    const date = (await (await context.request.get(`${root}?through=2026-01-01`, { headers })).json() as { today: string }).today;
    await page.goto(`/operations?location=${location}&date=${date}&module=fuel`);
    await expect(page.getByRole("heading", { name: /^(Daily Operations|Transactions)$/u })).toBeVisible();
    const card = page.getByRole("region", { name: "Fuel", exact: true });
    // First use: the owner sets the starting inventory once.
    const start = card.getByRole("region", { name: "Starting inventory" });
    await start.getByLabel("Start date", { exact: true }).fill(date);
    await start.getByLabel("Regular opening (gal)", { exact: true }).fill("8,500");
    await start.getByLabel("Premium opening (gal)", { exact: true }).fill("3,000");
    await start.getByRole("button", { name: "Save starting inventory", exact: true }).click();
    await expect(card.getByRole("region", { name: "Tanks now" })).toContainText("8,500");
    // A delivery: net counts, gross is kept.
    await card.getByRole("button", { name: "Record delivery", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Record delivery" });
    await dialog.getByLabel("Regular gross gallons", { exact: true }).fill("5,040");
    await dialog.getByLabel("Regular net gallons", { exact: true }).fill("5,000");
    // The invoice photos are required; the date can be moved to a missed day.
    await expect(dialog.getByLabel("Delivery date", { exact: true })).toHaveValue(date);
    await expect(dialog.getByRole("button", { name: "Submit delivery", exact: true })).toBeDisabled();
    const jpeg = async (text: string) => Buffer.from(await page.evaluate(async (label) => {
      const canvas = document.createElement("canvas"); canvas.width = 300; canvas.height = 400;
      const paint = canvas.getContext("2d"); if (paint === null) throw new Error("No canvas");
      paint.fillStyle = "#fbfbf8"; paint.fillRect(0, 0, 300, 400); paint.fillStyle = "#222"; paint.font = "24px sans-serif"; paint.fillText(label, 20, 60);
      const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, "image/jpeg", 0.8); });
      if (blob === null) throw new Error("No JPEG");
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    }, text));
    await dialog.getByLabel("Invoice: choose photos", { exact: true }).setInputFiles([
      { name: "invoice-1.jpg", mimeType: "image/jpeg", buffer: await jpeg("INVOICE page 1") }, { name: "invoice-2.jpg", mimeType: "image/jpeg", buffer: await jpeg("INVOICE page 2") }]);
    await expect(dialog.getByRole("status").filter({ hasText: "✓ Ready" })).toHaveCount(2, { timeout: 60_000 });
    await dialog.getByRole("button", { name: "Submit delivery", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(card.getByRole("region", { name: "Tanks now" })).toContainText("13,500");
    // The day's sales and closing.
    const day = card.getByRole("region", { name: /sales and closing/u });
    await day.getByRole("group", { name: "Gallons sold" }).getByLabel("Regular", { exact: true }).fill("4,250");
    await day.getByRole("group", { name: /Closing inventory/u }).getByLabel("Regular", { exact: true }).fill("9,250");
    await day.getByRole("button", { name: "Save today's numbers", exact: true }).click();
    await expect(page.getByText("Saved. The table is updated.")).toBeVisible();
    const table = card.getByRole("region", { name: "Monthly inventory reconciliation" }).getByRole("table");
    const row = table.getByRole("row").filter({ hasText: "today" });
    await expect(row).toContainText("8,500"); await expect(row).toContainText("5,000"); await expect(row).toContainText("4,250");
    await expect(row.getByRole("cell").nth(3)).toHaveText("9,250");
    // Owners edit any cell with Edit table; the formulas follow.
    const reconciliation = card.getByRole("region", { name: "Monthly inventory reconciliation" });
    await reconciliation.getByRole("button", { name: "Edit table", exact: true }).click();
    await table.getByRole("row").filter({ hasText: "today" }).getByLabel(/ water$/u).fill("2");
    await table.getByRole("row").filter({ hasText: "today" }).getByLabel(/ closing$/u).fill("9,240");
    await reconciliation.getByRole("button", { name: "Save table changes", exact: true }).click();
    await expect(page.getByText("Table saved. Later days were recalculated.")).toBeVisible();
    await expect(table.getByRole("row").filter({ hasText: "today" })).toContainText("−10");
    // Pressing the delivery number shows its invoice photos.
    await table.getByRole("row").filter({ hasText: "today" }).getByRole("button", { name: /delivered 5,000.*show the invoice/u }).click();
    const invoice = page.getByRole("dialog", { name: /Delivery invoice · Regular/u });
    await expect(invoice.getByRole("button", { name: /Open photo/u })).toHaveCount(2, { timeout: 30_000 });
    await expect(invoice).toContainText("Net on the invoice"); await expect(invoice).not.toContainText("Edited by");
    await invoice.getByRole("button", { name: "Close", exact: true }).click();
    // A hand-edited delivery is shown in red with what it was, and the invoice stays.
    await reconciliation.getByRole("button", { name: "Edit table", exact: true }).click();
    await table.getByRole("row").filter({ hasText: "today" }).getByLabel(/ delivered$/u).fill("5,040");
    await reconciliation.getByRole("button", { name: "Save table changes", exact: true }).click();
    await expect(page.getByText("Table saved. Later days were recalculated.")).toBeVisible();
    const edited = table.getByRole("row").filter({ hasText: "today" }).getByRole("button", { name: /delivered 5,040, edited/u });
    await expect(edited).toBeVisible();
    await edited.click();
    await expect(invoice).toContainText("Entered 5,000, changed to 5,040");
    await expect(invoice.getByRole("button", { name: /Open photo/u })).toHaveCount(2);
    await invoice.getByRole("button", { name: "Close", exact: true }).click();
    await page.screenshot({ path: info.outputPath(`daily-fuel-${width}.png`), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole("navigation", { name: "Daily modules" }).getByRole("link", { name: "POS reports", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`date=${date}.*module=pos`));
    await page.reload();
    await expect(page.getByRole("heading", { name: /^Day report · /u })).toBeVisible();
    for (const input of await page.getByLabel("Business date", { exact: true }).all()) await expect(input).toHaveValue(date);
    await page.getByRole("navigation", { name: "Daily modules" }).getByRole("link", { name: "PNC", exact: true }).click();
    await expect(page.getByRole("region", { name: "PNC", exact: true })).toContainText("Each PNC day runs from 10:00 PM the night before");
    await page.getByLabel("Business date", { exact: true }).fill("2026-10-13");
    await expect(page.getByRole("region", { name: "PNC", exact: true })).toBeVisible();
    await page.getByLabel("Location", { exact: true }).selectOption(target.locations[2] ?? "");
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`location=${target.locations[2]}`));
    await expect(page.getByLabel("Business date", { exact: true })).toHaveValue("2026-10-13");
    await expect(page.getByRole("navigation", { name: "Daily modules" }).getByRole("link", { name: "Fuel", exact: true })).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "Daily modules" }).getByRole("link", { name: "PNC", exact: true })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Lottery", exact: true })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "EBT coverage" })).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "Daily modules" }).getByRole("link", { name: "POS reports", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`daily-restaurant-${width}.png`), fullPage: true });
  } finally { await context.close(); await pool.end(); }
});

test("BM-024B delayed persisted Fuel response cannot restore a closed module", async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, "Synthetic BM-024B delayed response");
  const context = await actorContext(browser, target.owner);
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), requested = new Promise<void>(resolve => { entered = resolve; });
  try {
    const page = await context.newPage(), location = target.locations[0];
    await page.route(url => url.pathname === `/api/v1/locations/${location}/fuel-ledger`, async route => {
      const response = await route.fetch(); entered(); await held; await route.fulfill({ response });
    });
    await page.goto(`/operations?location=${location}&module=fuel`); await requested;
    await page.getByRole("navigation", { name: "Daily modules" }).getByRole("link", { name: "POS reports", exact: true }).click(); release();
    await expect(page.getByRole("heading", { name: /^Day report · /u })).toBeVisible();
    await expect(page.getByRole("region", { name: "Fuel", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save today's numbers" })).toHaveCount(0);
  } finally { release(); await context.close(); await pool.end(); }
});

test("BM-024B cancellation conflict retains the proposal and refreshes authorized history", async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, "Synthetic BM-024B cancellation conflict");
  const context = await actorContext(browser, target.owner), location = target.locations[0];
  const root = `/api/v1/locations/${location}`, now = new Date().toISOString(), date = now.slice(0, 10);
  const headers = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" };
  const body = { occurred_at: now, shift_assignment_id: null, category: "Reg Safe", amount: { currency: "USD", minor_units: "100" }, pnc_machine_id: null, notes: "", evidence_ids: [] };
  try {
    const created = await context.request.post(root + "/safe-drops", { headers: { ...mutationHeaders(randomUUID()), ...headers }, data: body });
    expect(created.status()).toBe(201);
    const listed = await (await context.request.get(`${root}/safe-drops?business_date=${date}&limit=50`, { headers })).json() as { items: { id: string }[] };
    const id = listed.items[0]?.id; if (!id) throw Error("Missing persisted Safe Drop");
    const page = await context.newPage(); await page.goto(`/operations?location=${location}&date=${date}&module=cash`);
    const panel = page.locator("section.record-panel").filter({ has: page.getByRole("heading", { name: "Safe Drops", exact: true }) });
    await panel.getByRole("button").filter({ hasText: "USD 1.00" }).click();
    const reason = page.getByLabel("Reason", { exact: true }); await reason.fill("Synthetic retained cancellation proposal");
    const corrected = await context.request.post(`${root}/safe-drops/${id}/corrections`, { headers: { ...mutationHeaders(randomUUID()), ...headers }, data: { occurred_at: now, category: "Reg Safe", pnc_machine_id: null, notes: "", evidence_ids: [], expected_version: 1, amount: { currency: "USD", minor_units: "101" } } });
    expect(corrected.status()).toBe(200);
    await page.getByRole("button", { name: "Cancel Safe Drop", exact: true }).click(); await page.getByRole("dialog").getByRole("button", { name: "Cancel Safe Drop", exact: true }).click();
    await expect(page.getByText(/This record changed\. Your editable proposal is retained/)).toBeVisible();
    await expect(reason).toHaveValue("Synthetic retained cancellation proposal");
    await expect(panel.getByRole("button").filter({ hasText: "USD 1.01" })).toBeVisible();
    await expect(page.locator(".revision-item")).toHaveCount(2);
    await page.getByRole("button", { name: "Cancel Safe Drop", exact: true }).click(); await page.getByRole("dialog").getByRole("button", { name: "Cancel Safe Drop", exact: true }).click();
    await expect(page.getByText(/Safe Drop cancelled and retained in history/)).toBeVisible();
    await expect(page.locator(".revision-item")).toHaveCount(3);
    const retained = await (await context.request.get(`${root}/safe-drops/${id}`, { headers })).json();
    expect(retained).toMatchObject({ version: 3, status: "cancelled" });
  } finally { await context.close(); await pool.end(); }
});

test("BM-024B delayed readings response from an earlier date cannot replace the current one", async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, "Synthetic BM-024B Fuel response fences");
  const context = await actorContext(browser, target.owner), location = target.locations[0], root = `/api/v1/locations/${location}/fuel-ledger`;
  const headers = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" };
  let release!: () => void, entered!: () => void, done!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), requested = new Promise<void>(resolve => { entered = resolve; }), finished = new Promise<void>(resolve => { done = resolve; });
  try {
    const date = (await (await context.request.get(`${root}?through=2026-01-01`, { headers })).json() as { today: string }).today;
    expect((await context.request.post(`${root}/start`, { headers: { ...mutationHeaders(randomUUID()), ...headers },
      data: { starts: [{ product: "regular", start_date: date, opening: 5000 }, { product: "premium", start_date: date, opening: 3000 }] } })).status()).toBe(200);
    expect((await context.request.post(`${root}/day`, { headers: { ...mutationHeaders(randomUUID()), ...headers },
      data: { business_date: date, entries: [{ product: "regular", field: "sold", value: 1234 }] } })).status()).toBe(200);
    const page = await context.newPage();
    const earlier = "2026-01-05", matchEarlier = (url: URL) => url.pathname === root && url.searchParams.get("through") === "2026-01-31";
    await page.route(matchEarlier, async route => { const response = await route.fetch(); entered(); await held; await route.fulfill({ response }); done(); });
    await page.goto(`/operations?location=${location}&date=${earlier}&module=fuel`); await requested;
    await page.goto(`/operations?location=${location}&date=${date}&module=fuel`);
    const sold = page.getByRole("region", { name: "Fuel", exact: true }).getByRole("group", { name: "Gallons sold" }).getByLabel("Regular", { exact: true });
    await expect(sold).toHaveValue("1,234");
    release(); await finished.catch(() => undefined); await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    await expect(page.getByRole("heading", { name: /^Today's sales and closing/u })).toBeVisible();
    await expect(sold).toHaveValue("1,234");
  } finally { release(); await context.close(); await pool.end(); }
});

test("BM-024B assignment-only reads, exact manager delegation and revoked Fuel recovery", async ({ browser }) => {
  const pool = runtimePool(), inspector = inspectionPool(), target = await createHttpTenant(pool, "Synthetic BM-024B authority");
  const location = target.locations[0] ?? "";
  const employee = await createTenantActor(pool, target, "employee", [location], "daily-employee");
  const manager = await createTenantActor(pool, target, "manager", [location], "daily-manager");
  await grantOperations(pool, target, manager, location, ["view"]);
  const contexts = await Promise.all([employee, manager, target.owner].map(actor => actorContext(browser, actor)));
  const [a, m, owner] = contexts; if (!a || !m || !owner) throw Error("Missing fixture contexts");
  try {
    const employeePage = await a.newPage(); await employeePage.goto(`/operations?location=${location}`);
    await expect(employeePage.getByRole("heading", { name: "Safe Drop Totals" })).toBeVisible();
    await expect(employeePage.getByRole("link", { name: "My entries and corrections" })).toBeVisible();
    const ownerHeaders = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" }, ledger = `/api/v1/locations/${location}/fuel-ledger`;
    const today = (await (await owner.request.get(`${ledger}?through=2026-01-01`, { headers: ownerHeaders })).json() as { today: string }).today;
    expect((await owner.request.post(`${ledger}/start`, { headers: { ...mutationHeaders(randomUUID()), ...ownerHeaders },
      data: { starts: [{ product: "regular", start_date: today, opening: 5000 }, { product: "premium", start_date: today, opening: 3000 }] } })).status()).toBe(200);
    const managerPage = await m.newPage(); await managerPage.goto(`/operations?location=${location}&module=fuel`);
    const readings = managerPage.getByRole("region", { name: "Fuel", exact: true });
    await expect(readings.getByRole("columnheader", { name: "A · Opening", exact: true })).toBeVisible();
    // View-only: values are shown, nothing can be typed, no delivery, no table editing.
    await expect(readings.getByRole("textbox")).toHaveCount(0);
    await expect(readings.getByRole("button", { name: "Save today's numbers" })).toHaveCount(0);
    await expect(readings.getByRole("button", { name: "Record delivery" })).toHaveCount(0);
    await expect(readings.getByRole("button", { name: "Edit table" })).toHaveCount(0);
    expect((await m.request.post(`${ledger}/day`, { headers: mutationHeaders(randomUUID()),
      data: { business_date: today, entries: [{ product: "regular", field: "sold", value: 1 }] } })).status()).toBe(404);
    const response = await m.request.post(`/api/v1/locations/${location}/fuel/contributions`, { headers: mutationHeaders(randomUUID()), data: {} });
    expect(response.status()).toBe(400);
    const configuration = await (await m.request.get(`/api/v1/locations/${location}/fuel/grades`, { headers: { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" } })).json() as { items: { id: string; kind: string; grade_id: string }[] };
    const configuredTank = configuration.items.find(item => item.kind === "tank"); if (!configuredTank) throw Error("Missing tank");
    const now = new Date().toISOString();
    const forbidden = await m.request.post(`/api/v1/locations/${location}/fuel/contributions`, { headers: mutationHeaders(randomUUID()), data: {
      business_date: now.slice(0, 10), grade_id: configuredTank.grade_id, tank_id: configuredTank.id,
      shift_assignment_id: null, kind: "opening", gallons: "1", occurred_at: now, expected_worksheet_version: 0
    } });
    expect(forbidden.status()).toBe(404);
    await inspector.query("UPDATE bm_auth.sessions SET expires_at=statement_timestamp()-interval '1 second' WHERE id=$1", [manager.sessionId]);
    await managerPage.getByRole("button", { name: "Previous day", exact: true }).click();
    await expect(managerPage.getByRole("alert").filter({ hasText: "Fuel access is unavailable" })).toBeVisible();
    await expect(managerPage.getByRole("button", { name: "Save today's numbers" })).toHaveCount(0);
  } finally { await Promise.all(contexts.map(context => context.close())); await Promise.all([pool.end(), inspector.end()]); }
});
