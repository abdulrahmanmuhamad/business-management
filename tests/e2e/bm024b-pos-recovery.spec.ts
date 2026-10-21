import { expect, test } from "@playwright/test";
import { mutateSalesCategory, submitPosReport } from "../../packages/database/dist/index.js";
import { actorContext, createCleanEvidence, createHttpTenant, createTenantActor, grantOperations, inspectionPool, runtimePool } from "./bm013-http-helpers.js";

const headers = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" };

for (const delayed of ["success", "denial"]) test(`BM-024B R1 obsolete report ${delayed} cannot overwrite a new selection`, async ({ browser }) => {
  const pool = runtimePool(), inspector = inspectionPool(), target = await createHttpTenant(pool, "Synthetic R1 reports");
  const location = target.locations[0], context = await actorContext(browser, target.owner);
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), requested = new Promise<void>(resolve => { entered = resolve; });
  try {
    const dates = ["2026-09-12", "2026-09-13"];
    const reports = [];
    for (const date of dates) {
      const evidence = await createCleanEvidence(inspector, target, location, "operational", "pos_report");
      reports.push(await submitPosReport(pool, { sessionId: target.owner.sessionId, locationId: location, business_date: date,
        shift_assignment_id: null, evidence_id: evidence, evidence_version: 1, override_note: "Synthetic R1 report selection", idempotencyKey: crypto.randomUUID() }));
    }
    const page = await context.newPage(); await page.goto(`/pos?location=${location}`);
    await page.getByRole("button", { name: /2026-09-12/ }).click();
    await expect(page.getByRole("heading", { name: "Current POS Report" })).toBeVisible();
    await page.getByLabel("Gross sales", { exact: true }).fill("999.99");
    await page.route(`**/pos-reports/${reports[0]?.id}`, async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } }); expect(response.status()).toBe(200);
      entered(); await held;
      if (delayed === "denial") await route.fulfill({ status: 403, json: { code: "FORBIDDEN" } });
      else await route.fulfill({ response });
    });
    await page.getByRole("button", { name: /2026-09-12/ }).click(); await requested;
    await page.getByRole("button", { name: /2026-09-13/ }).click();
    const detail = page.locator("section").filter({ has: page.getByRole("heading", { name: "Current POS Report", exact: true }) });
    await expect(detail.getByText("2026-09-13", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Gross sales", { exact: true })).toHaveValue("");
    release(); await page.unrouteAll({ behavior: "wait" });
    await expect(detail.getByText("2026-09-13", { exact: true })).toBeVisible();
    await expect(page.getByText(/POS access was denied or the session ended/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Upload Evidence", exact: true })).toBeEnabled();
  } finally { release(); await context.close(); await pool.end(); await inspector.end(); }
});

for (const width of [1280, 390]) test(`BM-024B R1 persisted POS recovery at ${width}px`, async ({ browser }, info) => {
  const pool = runtimePool(), inspector = inspectionPool();
  const target = await createHttpTenant(pool, "Synthetic R1 recovery");
  const location = target.locations[0], date = new Date().toISOString().slice(0, 10);
  const context = await actorContext(browser, target.owner);
  try {
    const evidence = await createCleanEvidence(inspector, target, location, "operational", "pos_report");
    const report = await submitPosReport(pool, { sessionId: target.owner.sessionId, locationId: location,
      business_date: date, shift_assignment_id: null, evidence_id: evidence, evidence_version: 1,
      override_note: "Synthetic R1 persisted source", idempotencyKey: crypto.randomUUID() });
    await mutateSalesCategory(pool, { sessionId: target.owner.sessionId, locationId: location, action: "create", label: "Synthetic category", idempotencyKey: crypto.randomUUID() });
    const page = await context.newPage(); await page.setViewportSize({ width, height: 900 });
    await page.goto(`/operations?location=${location}&date=${date}&module=pos`);
    const recovery = page.locator("section").filter({ has: page.getByRole("heading", { name: "Report Recovery", exact: true }) });
    await recovery.getByRole("button", { name: new RegExp(date) }).click();
    await expect(page.getByRole("heading", { name: "Current POS Report" })).toBeVisible();
    await page.getByLabel("Gross sales", { exact: true }).fill("123.45");
    await page.getByLabel("Synthetic category", { exact: true }).fill("12.34");
    // QA24-F01: forward a genuine authenticated discovery (200), then inject 503.
    await page.route(`**/api/v1/locations/${location}/discovery?*`, async route => {
      if (new URL(route.request().url()).searchParams.get("kind") !== "pos_report") return route.continue();
      const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } });
      expect(response.status()).toBe(200);
      await route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Synthetic discovery outage" } });
    });
    const failed = page.waitForResponse(response => response.status() === 503 && response.url().includes("kind=pos_report"));
    await recovery.getByRole("button", { name: "Search", exact: true }).click(); await failed;
    const independent = await context.request.get(`/api/v1/locations/${location}/pos-reports/${report.id}`, { headers });
    expect(independent.status()).toBe(200); expect(await independent.json()).toMatchObject({ id: report.id });
    await info.attach("independent-report-read", { body: JSON.stringify({ status: independent.status(), reportId: report.id }), contentType: "application/json" });
    await expect(recovery.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Read-only POS access" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Current POS Report" })).toBeVisible();
    await expect(page.getByLabel("Gross sales", { exact: true })).toHaveValue("123.45");
    await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`pos-unavailable-${width}.png`), fullPage: true });
    await recovery.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(recovery.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    await page.unrouteAll({ behavior: "wait" });
    await recovery.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(recovery.getByRole("button", { name: new RegExp(date) })).toBeVisible();
    await expect(page.getByLabel("Gross sales", { exact: true })).toHaveValue("123.45");
    await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toBeEnabled();
    await page.route(`**/api/v1/locations/${location}/discovery?*`, async route => {
      if (new URL(route.request().url()).searchParams.get("kind") !== "sales_category") return route.continue();
      await route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
    });
    const categoryForm = page.locator("form").filter({ has: page.getByRole("heading", { name: "Evidenced Sales", exact: true }) });
    await categoryForm.getByRole("button", { name: "Search", exact: true }).click();
    await expect(categoryForm.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    await expect(page.getByLabel("Synthetic category", { exact: true })).toHaveValue("12.34");
    await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toBeDisabled();
    await page.unrouteAll({ behavior: "wait" });
    await categoryForm.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toBeEnabled();
    await expect(page.getByLabel("Synthetic category", { exact: true })).toHaveValue("12.34");
    expect((await inspector.query("SELECT count(*)::text AS n FROM bm.evidenced_sales WHERE tenant_id=$1", [target.tenantId])).rows[0]?.n).toBe("0");
    await page.getByRole("button", { name: "Record Sales", exact: true }).click();
    await expect(page.getByText("Evidenced sales accepted. Receipt received does not imply reconciliation.", { exact: true })).toBeVisible();
    expect((await inspector.query("SELECT count(*)::text AS n FROM bm.evidenced_sales WHERE tenant_id=$1", [target.tenantId])).rows[0]?.n).toBe("1");
    expect((await inspector.query("SELECT report_id,gross_minor_units::text,categories FROM bm.evidenced_sales WHERE tenant_id=$1", [target.tenantId])).rows[0])
      .toMatchObject({ report_id: report.id, gross_minor_units: "12345", categories: [{ amount: { currency: "USD", minor_units: "1234" } }] });
    await page.screenshot({ path: info.outputPath(`pos-recovered-${width}.png`), fullPage: true });
  } finally { await context.close(); await pool.end(); await inspector.end(); }
});

for (const fault of ["503", "network", "category404"]) test(`BM-024B R1 initial ${fault} retains retry and draft`, async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, "Synthetic R1 initial");
  const context = await actorContext(browser, target.owner), location = target.locations[0];
  try {
    const page = await context.newPage();
    await page.route(`**/api/v1/locations/${location}/discovery?*`, async route => {
      const kind = new URL(route.request().url()).searchParams.get("kind");
      if (kind !== (fault === "category404" ? "sales_category" : "pos_report")) return route.continue();
      if (fault === "network") return route.abort("failed");
      return route.fulfill({ status: fault === "category404" ? 404 : 503, json: { error: "synthetic_fault" } });
    });
    await page.goto(`/operations?location=${location}&module=pos`);
    await expect(page.getByText(/POS discovery is unavailable/)).toBeVisible();
    if (fault === "category404") await expect(page.getByText("No supported sales categories are configured. Gross and void totals remain available.", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Read-only POS access" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Report Recovery" })).toBeVisible();
    await page.getByLabel("Gross sales", { exact: true }).fill("456.78");
    await expect(page.getByRole("button", { name: "Upload Evidence", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    await page.unrouteAll({ behavior: "wait" });
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByText(/POS discovery is unavailable/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Upload Evidence", exact: true })).toBeEnabled();
    await expect(page.getByLabel("Gross sales", { exact: true })).toHaveValue("456.78");
  } finally { await context.close(); await pool.end(); }
});

for (const loss of ["session", "permission", "session-discovery"]) test(`BM-024B R1 ${loss} loss fences delayed success`, async ({ browser }) => {
  const pool = runtimePool(), inspector = inspectionPool(), target = await createHttpTenant(pool, "Synthetic R1 loss");
  const location = target.locations[0], date = new Date().toISOString().slice(0, 10);
  const actor = loss === "permission" ? await createTenantActor(pool, target, "manager", [location], "R1 reader") : target.owner;
  if (loss === "permission") await grantOperations(pool, target, actor, location, ["view"]);
  const context = await actorContext(browser, actor);
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), requested = new Promise<void>(resolve => { entered = resolve; });
  try {
    const evidence = await createCleanEvidence(inspector, target, location, "operational", "pos_report");
    const report = await submitPosReport(pool, { sessionId: target.owner.sessionId, locationId: location, business_date: date,
      shift_assignment_id: null, evidence_id: evidence, evidence_version: 1, override_note: "Synthetic R1 loss source", idempotencyKey: crypto.randomUUID() });
    const page = await context.newPage(); await page.goto(`/operations?location=${location}&module=pos`);
    const recovery = page.locator("section").filter({ has: page.getByRole("heading", { name: "Report Recovery", exact: true }) });
    if (loss === "permission") {
      await expect(page.getByRole("heading", { name: "Read-only POS access" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toHaveCount(0);
    }
    await recovery.getByRole("button", { name: new RegExp(date) }).click();
    await expect(page.getByRole("heading", { name: "Current POS Report" })).toBeVisible();
    await page.route(loss === "session-discovery" ? `**/api/v1/locations/${location}/discovery?*kind=pos_report*` : `**/pos-reports/${report.id}`, async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } }); expect(response.status()).toBe(200);
      entered(); await held; await route.fulfill({ response });
    });
    await recovery.getByRole("button", { name: loss === "session-discovery" ? "Search" : new RegExp(date), exact: loss === "session-discovery" }).click(); await requested;
    if (loss !== "permission") await inspector.query("DELETE FROM bm_auth.sessions WHERE id=$1", [actor.sessionId]);
    else await inspector.query("UPDATE bm.permission_grants SET revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND membership_id=$2 AND feature='operations'", [target.tenantId, actor.membershipId]);
    const denied = page.waitForResponse(response => response.url().includes(loss === "session-discovery" ? "kind=sales_category" : "kind=pos_report") && [401,403,404].includes(response.status()));
    const searchArea = loss === "session-discovery" ? page.locator("form").filter({ has: page.getByRole("heading", { name: "Evidenced Sales", exact: true }) }) : recovery;
    await searchArea.getByRole("button", { name: "Search", exact: true }).click(); await denied;
    await expect(page.getByText(/POS access was denied or the session ended/)).toBeVisible();
    release(); await page.unrouteAll({ behavior: "wait" });
    await expect(page.getByRole("heading", { name: "Current POS Report" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Report Recovery" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Upload Evidence", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toHaveCount(0);
    expect((await context.request.get(`/api/v1/locations/${location}/pos-reports/${report.id}`, { headers })).status()).toBe(loss === "permission" ? 404 : 401);
    expect((await inspector.query("SELECT count(*)::text AS n FROM bm.evidenced_sales WHERE tenant_id=$1", [target.tenantId])).rows[0]?.n).toBe("0");
  } finally { release(); await context.close(); await pool.end(); await inspector.end(); }
});

test("BM-024B R1 report 404 rechecks scope without fabricating read-only access", async ({ browser }) => {
  const pool = runtimePool(), inspector = inspectionPool(), target = await createHttpTenant(pool, "Synthetic R1 missing report");
  const location = target.locations[0], date = new Date().toISOString().slice(0, 10), context = await actorContext(browser, target.owner);
  try {
    const evidence = await createCleanEvidence(inspector, target, location, "operational", "pos_report");
    const report = await submitPosReport(pool, { sessionId: target.owner.sessionId, locationId: location, business_date: date,
      shift_assignment_id: null, evidence_id: evidence, evidence_version: 1, override_note: "Synthetic R1 404 source", idempotencyKey: crypto.randomUUID() });
    const page = await context.newPage(); await page.goto(`/operations?location=${location}&module=pos`);
    await page.route(`**/pos-reports/${report.id}`, route => route.fulfill({ status: 404, json: { code: "NOT_FOUND" } }));
    const recovery = page.locator("section").filter({ has: page.getByRole("heading", { name: "Report Recovery", exact: true }) });
    await recovery.getByRole("button", { name: new RegExp(date) }).click();
    await expect(page.locator("p[role=alert]")).toContainText("Request failed with 404");
    await expect(page.getByRole("heading", { name: "Current POS Report" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Read-only POS access" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Upload Evidence", exact: true })).toBeEnabled();
    await page.unrouteAll({ behavior: "wait" });
    await recovery.getByRole("button", { name: new RegExp(date) }).click();
    await expect(page.getByRole("heading", { name: "Current POS Report" })).toBeVisible();
  } finally { await context.close(); await pool.end(); await inspector.end(); }
});

for (const change of ["location", "date", "actor"]) test(`BM-024B R1 ${change} switch fences delayed report`, async ({ browser }) => {
  const pool = runtimePool(), inspector = inspectionPool(), target = await createHttpTenant(pool, "Synthetic R1 switching");
  const location = target.locations[0], date = new Date().toISOString().slice(0, 10), context = await actorContext(browser, target.owner);
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), requested = new Promise<void>(resolve => { entered = resolve; });
  try {
    const evidence = await createCleanEvidence(inspector, target, location, "operational", "pos_report");
    const report = await submitPosReport(pool, { sessionId: target.owner.sessionId, locationId: location, business_date: date,
      shift_assignment_id: null, evidence_id: evidence, evidence_version: 1, override_note: "Synthetic R1 switch source", idempotencyKey: crypto.randomUUID() });
    const page = await context.newPage(); await page.goto(`/operations?location=${location}&date=${date}&module=pos`);
    await page.route(`**/pos-reports/${report.id}`, async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } }); expect(response.status()).toBe(200);
      entered(); await held; await route.fulfill({ response });
    });
    await page.getByRole("button", { name: new RegExp(date) }).click(); await requested;
    if (change === "location") {
      await page.getByLabel("Location", { exact: true }).selectOption(target.locations[1]);
      await page.getByRole("button", { name: "Apply", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(target.locations[1]));
    } else if (change === "date") {
      await page.getByLabel("Business date", { exact: true }).first().fill("2026-09-13");
      await expect(page).toHaveURL(/date=2026-09-13/);
    } else {
      const reader = await createTenantActor(pool, target, "manager", [location], "R1 switched reader");
      await grantOperations(pool, target, reader, location, ["view"]);
      const other = await actorContext(browser, reader);
      try { await context.clearCookies(); await context.addCookies(await other.cookies()); } finally { await other.close(); }
      await page.reload();
      await expect(page.getByRole("heading", { name: "Read-only POS access" })).toBeVisible();
    }
    release(); await page.unrouteAll({ behavior: "wait" });
    await expect(page.getByRole("heading", { name: "Current POS Report" })).toHaveCount(0);
    if (change === "actor") await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toHaveCount(0);
    else await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toBeDisabled();
  } finally { release(); await context.close(); await pool.end(); await inspector.end(); }
});
