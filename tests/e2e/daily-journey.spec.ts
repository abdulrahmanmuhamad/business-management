import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { actorContext, createHttpTenant, createTenantActor, grantOperations, inspectionPool, mutationHeaders, runtimePool } from "./bm013-http-helpers.js";

for (const width of [1280, 390]) test(`BM-024B persisted Fuel, date context and restaurant at ${width}px`, async ({ browser }, info) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, "Synthetic BM-024B daily journey");
  const context = await actorContext(browser, target.owner), location = target.locations[0] ?? "";
  try {
    const page = await context.newPage(); await page.setViewportSize({ width, height: 900 });
    const date = new Date().toISOString().slice(0, 10);
    await page.goto(`/operations?location=${location}&date=${date}&module=fuel`);
    await expect(page.getByRole("heading", { name: /^(Daily Operations|Transactions)$/u })).toBeVisible();
    const card = page.getByRole("region", { name: "Gas readings" });
    const table = card.getByRole("table");
    await expect(table.getByRole("columnheader", { name: "Regular", exact: true })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Premium", exact: true })).toBeVisible();
    await card.getByLabel("Opening · Regular", { exact: true }).fill("8500");
    await card.getByLabel("Delivery · Regular", { exact: true }).fill("5000");
    await card.getByLabel("Closing · Regular", { exact: true }).fill("9250");
    // Sales is calculated as soon as the numbers are typed and cannot be typed itself.
    await expect(card.getByLabel("Sales · Regular", { exact: true })).toHaveText("4,250");
    await expect(card.getByRole("textbox", { name: /Sales/u })).toHaveCount(0);
    await card.getByRole("button", { name: "Save readings", exact: true }).click();
    await expect(card.getByRole("status").filter({ hasText: "Readings saved." })).toBeVisible();
    await expect(card.getByLabel("Sales · Regular", { exact: true })).toHaveText("4,250");
    await expect(card.getByLabel("Difference · Regular", { exact: true })).toHaveText("—");
    // Sales is stored with the day's readings, and the deliveries are confirmed by the closing.
    const root = `/api/v1/locations/${location}/fuel`, headers = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" };
    const configuration = await (await context.request.get(root + "/grades", { headers })).json() as { items: { id: string; kind: string; grade_id: string; label: string }[] };
    const regular = configuration.items.find(item => item.kind === "tank" && item.label === "Regular tank"); if (!regular) throw Error("Missing Regular tank");
    const worksheet = await (await context.request.get(`${root}?business_date=${date}&grade_id=${regular.grade_id}&tank_id=${regular.id}`, { headers })).json() as Record<string, unknown>;
    expect(worksheet).toMatchObject({ opening: "8500", sold: "4250", measured_closing: "9250", status: "complete" });
    // Correcting a saved reading asks for a reason; Sales follows.
    await card.getByLabel("Opening · Regular", { exact: true }).fill("8501");
    await card.getByRole("button", { name: "Save readings", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Reason for the change").fill("Synthetic daily correction");
    await dialog.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(card.getByRole("status").filter({ hasText: "Readings saved." })).toBeVisible();
    await expect(card.getByLabel("Sales · Regular", { exact: true })).toHaveText("4,251");
    const history = card.getByRole("button", { name: "History: Regular", exact: true });
    await history.click();
    await expect(card.getByRole("heading", { name: "Reading history · Regular" })).toBeVisible();
    await expect(card.getByText(/opening: 8,500 gal · revision 1/u)).toBeVisible();
    await expect(card.getByText(/opening: 8,501 gal · revision 2 · active/u)).toBeVisible();
    await page.screenshot({ path: info.outputPath(`daily-fuel-${width}.png`), fullPage: true });
    await card.getByRole("button", { name: "Close history", exact: true }).click();
    await expect(history).toBeFocused();
    // Owners set tank sizes and add fuel types.
    await card.getByText("Fuel types and tank sizes").click();
    const regularRow = card.getByRole("form", { name: "Fuel type Regular" });
    await regularRow.getByLabel("Tank size (gallons)").fill("10,000");
    await regularRow.getByRole("button", { name: "Save", exact: true }).click();
    await expect(card.getByRole("listitem").filter({ hasText: "Regular" })).toContainText("9,250 gal of 10,000 (92%)");
    const add = card.getByRole("form", { name: "Add a fuel type" });
    await add.getByLabel("New fuel type").fill("Diesel"); await add.getByLabel("Tank size (gallons)").fill("6000");
    await add.getByRole("button", { name: "Add fuel type", exact: true }).click();
    await expect(table.getByRole("columnheader", { name: "Diesel", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole("link", { name: "POS & Sales", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`date=${date}.*module=pos`));
    await page.reload();
    await expect(page.getByRole("heading", { name: "POS reports", exact: true })).toBeVisible();
    for (const input of await page.getByLabel("Business date", { exact: true }).all()) await expect(input).toHaveValue(date);
    await page.getByRole("link", { name: "PNC Reports & Comparison", exact: true }).click();
    await expect(page.getByRole("note")).toContainText("does not filter or change period membership");
    await page.getByLabel("Business date", { exact: true }).fill("2026-10-13");
    await expect(page.getByRole("region", { name: "PNC reconciliation" })).toBeVisible();
    await page.getByLabel("Location", { exact: true }).selectOption(target.locations[2] ?? "");
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`location=${target.locations[2]}`));
    await expect(page.getByLabel("Business date", { exact: true })).toHaveValue("2026-10-13");
    await expect(page.getByRole("navigation", { name: "Daily modules" }).getByRole("link", { name: "Fuel", exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "PNC Reports & Comparison", exact: true })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Lottery", exact: true })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "EBT coverage" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "POS & Sales", exact: true })).toBeVisible();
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
    await page.route(url => url.pathname === `/api/v1/locations/${location}/fuel/day`, async route => {
      const response = await route.fetch(); entered(); await held; await route.fulfill({ response });
    });
    await page.goto(`/operations?location=${location}&module=fuel`); await requested;
    await page.getByRole("link", { name: "POS & Sales", exact: true }).click(); release();
    await expect(page.getByRole("heading", { name: "POS reports", exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Gas readings" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save readings" })).toHaveCount(0);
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
  const context = await actorContext(browser, target.owner), location = target.locations[0], root = `/api/v1/locations/${location}/fuel`;
  const headers = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" }, now = new Date().toISOString(), date = now.slice(0, 10);
  let release!: () => void, entered!: () => void, done!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), requested = new Promise<void>(resolve => { entered = resolve; }), finished = new Promise<void>(resolve => { done = resolve; });
  try {
    const configuration = await (await context.request.get(root + "/grades", { headers })).json() as { items: { id: string; kind: string; grade_id: string; label: string }[] };
    const regular = configuration.items.find(item => item.kind === "tank" && item.label === "Regular tank"); if (!regular) throw Error("Missing configured tank");
    const created = await context.request.post(root + "/contributions", { headers: { ...mutationHeaders(randomUUID()), ...headers }, data: { business_date: date, grade_id: regular.grade_id, tank_id: regular.id, shift_assignment_id: null, kind: "opening", gallons: "1234", occurred_at: now, expected_worksheet_version: 0 } });
    expect(created.status()).toBe(201);
    const page = await context.newPage();
    const earlier = "2026-01-05", matchEarlier = (url: URL) => url.pathname === `${root}/day` && url.searchParams.get("business_date") === earlier;
    await page.route(matchEarlier, async route => { const response = await route.fetch(); entered(); await held; await route.fulfill({ response }); done(); });
    await page.goto(`/operations?location=${location}&date=${earlier}&module=fuel`); await requested;
    await page.goto(`/operations?location=${location}&date=${date}&module=fuel`);
    const card = page.getByRole("region", { name: "Gas readings" });
    await expect(card.getByLabel("Opening · Regular", { exact: true })).toHaveValue("1234");
    release(); await finished.catch(() => undefined); await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    await expect(card.getByRole("heading", { name: `Gas readings · ${date}` })).toBeVisible();
    await expect(card.getByLabel("Opening · Regular", { exact: true })).toHaveValue("1234");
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
    const managerPage = await m.newPage(); await managerPage.goto(`/operations?location=${location}&module=fuel`);
    const readings = managerPage.getByRole("region", { name: "Gas readings" });
    await expect(readings.getByRole("columnheader", { name: "Regular", exact: true })).toBeVisible();
    // View-only: values are shown, nothing can be typed, and the fuel settings are hidden.
    await expect(readings.getByRole("textbox")).toHaveCount(0);
    await expect(readings.getByRole("button", { name: "Save readings" })).toHaveCount(0);
    await expect(readings.getByText("Fuel types and tank sizes")).toHaveCount(0);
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
    await managerPage.getByRole("region", { name: "Gas readings" }).getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(managerPage.getByRole("region", { name: "Gas readings" }).getByRole("alert")).toContainText("Fuel access is unavailable");
    await expect(managerPage.getByRole("button", { name: "Save readings" })).toHaveCount(0);
  } finally { await Promise.all(contexts.map(context => context.close())); await Promise.all([pool.end(), inspector.end()]); }
});
