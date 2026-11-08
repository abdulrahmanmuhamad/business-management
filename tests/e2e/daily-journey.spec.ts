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
    await expect(page.getByRole("heading", { name: "Daily Operations", exact: true })).toBeVisible();
    const tank = page.getByLabel("Fuel tank", { exact: true });
    await expect(tank.locator("option")).toHaveCount(3);
    await tank.selectOption({ index: 1 });
    const card = page.getByRole("region", { name: "Fuel worksheet" });
    await expect(card.getByText(/Enabled with no worksheet/)).toBeVisible();
    const form = card.locator("form");
    for (const [kind, gallons] of [["opening", "8500"], ["delivery", "3000"], ["delivery", "2000"], ["sold", "4200"], ["closing", "9250"]]) {
      await form.getByLabel("Reading type").selectOption(kind ?? "");
      await form.getByLabel("Gallons", { exact: true }).fill(gallons ?? "");
      await form.getByLabel("Fuel occurred at").fill(`${date}T${new Date().getUTCHours()>=13?"12:00":"00:00"}`);
      await form.getByRole("button", { name: "Save Fuel contribution", exact: true }).click();
      await expect(card.getByRole("status")).toHaveText("Fuel contribution saved. History retained.");
    }
    await expect(card.getByText("Incomplete", { exact: true })).not.toHaveCount(0);
    await card.getByRole("button", { name: "Confirm complete delivery list", exact: true }).click();
    await expect(card.getByText("9300 gal", { exact: true })).toBeVisible();
    await expect(card.getByText("-50 gal", { exact: true })).toBeVisible();
    await card.getByRole("button", { name: "Fuel history: opening", exact: true }).click();
    await expect(card.getByRole("heading", { name: "Fuel revision history" })).toBeVisible();
    await card.getByLabel("Correct Fuel gallons").fill("8501");
    await card.getByLabel("Fuel correction reason").fill("Synthetic daily correction");
    await card.getByRole("button", { name: "Save Fuel correction", exact: true }).click();
    await expect(card.getByText("9301 gal", { exact: true })).toBeVisible();
    await expect(card.getByText("-51 gal", { exact: true })).toBeVisible();
    await card.getByRole("button", { name: "Fuel history: opening", exact: true }).click();
    await expect(card.getByText("Revision 1 · 8500 gal · active", { exact: true })).toBeVisible();
    await expect(card.getByText("Revision 2 · 8501 gal · active", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath(`daily-fuel-${width}.png`), fullPage: true });
    await card.getByRole("button", { name: "Close Fuel history", exact: true }).click();
    await expect(card.getByRole("button", { name: "Fuel history: opening", exact: true })).toBeFocused();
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
    await page.route(`**/api/v1/locations/${location}/fuel/grades`, async route => {
      const response = await route.fetch(); entered(); await held; await route.fulfill({ response });
    });
    await page.goto(`/operations?location=${location}&module=fuel`); await requested;
    await page.getByRole("link", { name: "POS & Sales", exact: true }).click(); release();
    await expect(page.getByRole("heading", { name: "POS reports", exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Fuel worksheet" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save Fuel contribution" })).toHaveCount(0);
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

test("BM-024B delayed Fuel worksheet and history responses respect tank switches and close", async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, "Synthetic BM-024B Fuel response fences");
  const context = await actorContext(browser, target.owner), location = target.locations[0], root = `/api/v1/locations/${location}/fuel`;
  const headers = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" }, now = new Date().toISOString(), date = now.slice(0, 10);
  let releaseWorksheet!: () => void, worksheetEntered!: () => void, worksheetDone!: () => void;
  let releaseHistory!: () => void, historyEntered!: () => void, historyDone!: () => void;
  const worksheetHeld = new Promise<void>(resolve => { releaseWorksheet = resolve; }), worksheetRequested = new Promise<void>(resolve => { worksheetEntered = resolve; }), worksheetFinished = new Promise<void>(resolve => { worksheetDone = resolve; });
  const historyHeld = new Promise<void>(resolve => { releaseHistory = resolve; }), historyRequested = new Promise<void>(resolve => { historyEntered = resolve; }), historyFinished = new Promise<void>(resolve => { historyDone = resolve; });
  try {
    const configuration = await (await context.request.get(root + "/grades", { headers })).json() as { items: { id: string; kind: string; grade_id: string; label: string }[] };
    const regular = configuration.items.find(item => item.kind === "tank" && item.label === "Regular tank"), premium = configuration.items.find(item => item.kind === "tank" && item.label === "Premium tank");
    if (!regular || !premium) throw Error("Missing configured tanks");
    const created = await context.request.post(root + "/contributions", { headers: { ...mutationHeaders(randomUUID()), ...headers }, data: { business_date: date, grade_id: regular.grade_id, tank_id: regular.id, shift_assignment_id: null, kind: "opening", gallons: "1234", occurred_at: now, expected_worksheet_version: 0 } });
    expect(created.status()).toBe(201); const record = await created.json() as { id: string };
    const page = await context.newPage(), matchWorksheet = (url: URL) => url.pathname === root && url.searchParams.get("tank_id") === regular.id;
    await page.route(matchWorksheet, async route => { const response = await route.fetch(); worksheetEntered(); await worksheetHeld; await route.fulfill({ response }); worksheetDone(); });
    await page.goto(`/operations?location=${location}&date=${date}&module=fuel`);
    const tank = page.getByLabel("Fuel tank", { exact: true }), card = page.getByRole("region", { name: "Fuel worksheet" });
    await expect(tank.locator("option")).toHaveCount(3); await tank.selectOption(regular.id); await worksheetRequested;
    await tank.selectOption(premium.id); await expect(card.getByText(/Enabled with no worksheet/)).toBeVisible();
    releaseWorksheet(); await worksheetFinished; await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    await expect(tank).toHaveValue(premium.id); await expect(card.getByText(/Enabled with no worksheet/)).toBeVisible(); await expect(card.getByText("1234 gal", { exact: true })).toHaveCount(0);
    await page.unroute(matchWorksheet); await tank.selectOption(regular.id); await expect(card.getByText("1234 gal", { exact: true })).toBeVisible();
    const open = card.getByRole("button", { name: "Fuel history: opening", exact: true }); await open.click(); await expect(card.getByRole("heading", { name: "Fuel revision history" })).toBeVisible();
    await page.route(url => url.pathname === `${root}/contributions/${record.id}/revisions`, async route => { const response = await route.fetch(); historyEntered(); await historyHeld; await route.fulfill({ response }); historyDone(); });
    await open.click(); await historyRequested; await card.getByRole("button", { name: "Close Fuel history", exact: true }).click();
    releaseHistory(); await historyFinished; await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    await expect(card.getByRole("heading", { name: "Fuel revision history" })).toHaveCount(0); await expect(card.getByRole("button", { name: "Save Fuel correction", exact: true })).toHaveCount(0);
    await expect(open).toBeFocused(); await expect(card.getByRole("button", { name: "Refresh tank", exact: true })).toBeEnabled();
  } finally { releaseWorksheet(); releaseHistory(); await context.close(); await pool.end(); }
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
    await expect(managerPage.getByLabel("Fuel tank", { exact: true }).locator("option")).toHaveCount(3);
    await managerPage.getByLabel("Fuel tank", { exact: true }).selectOption({ index: 1 });
    await expect(managerPage.getByRole("button", { name: "Save Fuel contribution" })).toHaveCount(0);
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
    await managerPage.getByRole("button", { name: "Refresh tank", exact: true }).click();
    await expect(managerPage.getByRole("region", { name: "Fuel worksheet" }).getByRole("alert")).toContainText("Fuel access is unavailable");
    await expect(managerPage.getByLabel("Fuel tank", { exact: true })).toBeDisabled();
    await expect(managerPage.getByRole("button", { name: "Save Fuel contribution" })).toHaveCount(0);
  } finally { await Promise.all(contexts.map(context => context.close())); await Promise.all([pool.end(), inspector.end()]); }
});
