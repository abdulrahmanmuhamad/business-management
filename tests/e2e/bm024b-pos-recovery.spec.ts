import { expect, test, type BrowserContext, type Locator, type Page, type Request, type TestInfo } from "@playwright/test";
import { mutateSalesCategory, submitPosReport } from "../../packages/database/dist/index.js";
import { actorContext, createCleanEvidence, createHttpTenant, createTenantActor, grantOperations, inspectionPool, runtimePool } from "./bm013-http-helpers.js";

const headers = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" };

function discoveryRequest(request: Request, location: string, kind: string): boolean {
  const url = new URL(request.url());
  return request.method() === "GET" && url.pathname === `/api/v1/locations/${location}/discovery` && url.searchParams.get("kind") === kind;
}

async function failDiscovery(page: Page, area: Locator, location: string, kind: string, fault: number | "network",
  trigger: () => Promise<unknown>, info: TestInfo, label: string, forward = false) {
  const order: unknown[] = [];
  let release!: () => void, attempted!: Request;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/v1/locations/${location}/discovery?*`, async route => {
    if (!discoveryRequest(route.request(), location, kind)) return route.continue();
    if (forward) {
      const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } });
      expect(response.status()).toBe(200);
    }
    await held;
    if (fault === "network") await route.abort("failed");
    else await route.fulfill({ status: fault, json: { code: "UNAVAILABLE", message: "Synthetic discovery outage" } });
  });
  const requested = page.waitForRequest(request => {
    if (!discoveryRequest(request, location, kind)) return false;
    attempted = request; order.push({ at: Date.now(), event: "new-request", method: request.method(), url: request.url() }); return true;
  });
  const failed = fault === "network" ? page.waitForEvent("requestfailed", { predicate: request => request === attempted }) : null;
  const responded = fault === "network" ? null : page.waitForResponse(response => response.request() === attempted);
  try {
    await trigger(); await requested;
    // Hold this attempt's outcome until its loading state replaces the old failure.
    await expect(area.getByRole("status")).toHaveText("Loading results...");
    await expect(area.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
    order.push({ at: Date.now(), event: "new-attempt-loading" }); release();
    if (failed !== null) {
      const request = await failed;
      expect(request.failure()).not.toBeNull();
      order.push({ at: Date.now(), event: "injected-request-failed", failure: request.failure() });
    } else if (responded !== null) {
      const response = await responded;
      expect(response.status()).toBe(fault); expect(await response.finished()).toBeNull();
      order.push({ at: Date.now(), event: "injected-response-finished", status: response.status(), url: response.url() });
    }
    await expect(area.getByRole("status")).toHaveText("Results unavailable. Retry the search.");
    await expect(area.getByRole("button", { name: "Search", exact: true })).toBeEnabled();
    await expect(area.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    order.push({ at: Date.now(), event: "new-attempt-settled-failure" });
  } finally {
    release();
    await info.attach(label, { body: JSON.stringify(order), contentType: "application/json" });
  }
}

async function recoverDiscovery(page: Page, area: Locator, location: string, kind: string, info: TestInfo, label: string) {
  const order: unknown[] = [];
  await page.unrouteAll({ behavior: "wait" }); order.push({ at: Date.now(), event: "fault-interception-removed" });
  let attempted!: Request;
  const requested = page.waitForRequest(request => {
    if (!discoveryRequest(request, location, kind)) return false;
    attempted = request; order.push({ at: Date.now(), event: "new-request", method: request.method(), url: request.url() }); return true;
  });
  const responded = page.waitForResponse(response => response.request() === attempted);
  await area.getByRole("button", { name: "Retry", exact: true }).click(); await requested;
  const response = await responded;
  expect(response.status()).toBe(200); expect(await response.finished()).toBeNull();
  order.push({ at: Date.now(), event: "successful-response-finished", status: response.status(), url: response.url() });
  await expect(area.getByRole("status")).toHaveText(/^(All matching results loaded\.|No authorized results\.|More authorized results are available\.)$/);
  await expect(area.getByRole("button", { name: "Search", exact: true })).toBeEnabled();
  await expect(area.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  order.push({ at: Date.now(), event: "settled-recovery" });
  await info.attach(label, { body: JSON.stringify(order), contentType: "application/json" });
}

async function closeOwned(context: BrowserContext, pools: ReturnType<typeof runtimePool>[], originalErrors: unknown[]) {
  const cleanupErrors: unknown[] = [];
  try { await context.close(); } catch (error) { cleanupErrors.push(error); }
  const closed = await Promise.allSettled(pools.map(async pool => { await pool.end(); }));
  for (const result of closed) if (result.status === "rejected") cleanupErrors.push(result.reason);
  if (cleanupErrors.length) throw new AggregateError([...originalErrors, ...cleanupErrors], "POS recovery test cleanup failed.");
}

for (const delayed of ["success", "denial"]) test(`BM-024B R1 obsolete report ${delayed} cannot overwrite a new selection`, async ({ browser }) => {
  const errors: unknown[] = [];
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
    await expect(page.getByRole("heading", { name: "POS report detail" })).toBeVisible();
    await page.getByLabel("Gross sales", { exact: true }).fill("999.99");
    await page.route(`**/pos-reports/${reports[0]?.id}`, async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } }); expect(response.status()).toBe(200);
      entered(); await held;
      if (delayed === "denial") await route.fulfill({ status: 403, json: { code: "FORBIDDEN" } });
      else await route.fulfill({ response });
    });
    await page.getByRole("button", { name: /2026-09-12/ }).click(); await requested;
    await page.getByRole("button", { name: /2026-09-13/ }).click();
    const detail = page.locator("section").filter({ has: page.getByRole("heading", { name: "POS report detail", exact: true }) });
    await expect(detail.getByText("2026-09-13", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Gross sales", { exact: true })).toHaveValue("");
    release(); await page.unrouteAll({ behavior: "wait" });
    await expect(detail.getByText("2026-09-13", { exact: true })).toBeVisible();
    await expect(page.getByText(/POS access was denied or the session ended/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Upload & submit report", exact: true })).toBeEnabled();
  } catch (error) { errors.push(error); throw error; }
  finally { release(); await closeOwned(context, [pool, inspector], errors); }
});

for (const width of [1280, 390]) test(`BM-024B R1 persisted POS recovery at ${width}px`, async ({ browser }, info) => {
  const errors: unknown[] = [];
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
    const recovery = page.locator("section").filter({ has: page.getByRole("heading", { name: "Uploaded POS reports", exact: true }) });
    await recovery.getByRole("button", { name: new RegExp(date) }).click();
    await expect(page.getByRole("heading", { name: "POS report detail" })).toBeVisible();
    await page.getByLabel("Gross sales", { exact: true }).fill("123.45");
    await page.getByLabel("Synthetic category", { exact: true }).fill("12.34");
    // QA24-F01: forward a genuine authenticated discovery (200), then inject 503.
    await failDiscovery(page, recovery, location, "pos_report", 503,
      () => recovery.getByRole("button", { name: "Search", exact: true }).click(), info, "report-search-failure", true);
    const independent = await context.request.get(`/api/v1/locations/${location}/pos-reports/${report.id}`, { headers });
    expect(independent.status()).toBe(200); expect(await independent.json()).toMatchObject({ id: report.id });
    await info.attach("independent-report-read", { body: JSON.stringify({ status: independent.status(), reportId: report.id }), contentType: "application/json" });
    await expect(recovery.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Read-only POS access" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "POS report detail" })).toBeVisible();
    await expect(page.getByLabel("Gross sales", { exact: true })).toHaveValue("123.45");
    await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`pos-unavailable-${width}.png`), fullPage: true });
    await failDiscovery(page, recovery, location, "pos_report", 503,
      () => recovery.getByRole("button", { name: "Retry", exact: true }).click(), info, "report-repeated-failure", true);
    await recoverDiscovery(page, recovery, location, "pos_report", info, "report-successful-retry");
    await expect(recovery.getByRole("button", { name: new RegExp(date) })).toBeVisible();
    await expect(page.getByLabel("Gross sales", { exact: true })).toHaveValue("123.45");
    await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toBeEnabled();
    const categoryForm = page.locator("form").filter({ has: page.getByRole("heading", { name: "Evidenced Sales", exact: true }) });
    await failDiscovery(page, categoryForm, location, "sales_category", 503,
      () => categoryForm.getByRole("button", { name: "Search", exact: true }).click(), info, "category-search-failure");
    await expect(page.getByLabel("Synthetic category", { exact: true })).toHaveValue("12.34");
    await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toBeDisabled();
    await recoverDiscovery(page, categoryForm, location, "sales_category", info, "category-successful-retry");
    await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toBeEnabled();
    await expect(page.getByLabel("Synthetic category", { exact: true })).toHaveValue("12.34");
    expect((await inspector.query("SELECT count(*)::text AS n FROM bm.evidenced_sales WHERE tenant_id=$1", [target.tenantId])).rows[0]?.n).toBe("0");
    await page.getByRole("button", { name: "Record Sales", exact: true }).click();
    await expect(page.getByText("Evidenced sales accepted. Receipt received does not imply reconciliation.", { exact: true })).toBeVisible();
    expect((await inspector.query("SELECT count(*)::text AS n FROM bm.evidenced_sales WHERE tenant_id=$1", [target.tenantId])).rows[0]?.n).toBe("1");
    expect((await inspector.query("SELECT report_id,gross_minor_units::text,categories FROM bm.evidenced_sales WHERE tenant_id=$1", [target.tenantId])).rows[0])
      .toMatchObject({ report_id: report.id, gross_minor_units: "12345", categories: [{ amount: { currency: "USD", minor_units: "1234" } }] });
    await page.screenshot({ path: info.outputPath(`pos-recovered-${width}.png`), fullPage: true });
  } catch (error) { errors.push(error); throw error; }
  finally { await closeOwned(context, [pool, inspector], errors); }
});

for (const fault of ["503", "network", "category404"]) test(`BM-024B R1 initial ${fault} retains retry and draft`, async ({ browser }, info) => {
  const errors: unknown[] = [];
  const pool = runtimePool(), target = await createHttpTenant(pool, "Synthetic R1 initial");
  const context = await actorContext(browser, target.owner), location = target.locations[0];
  try {
    const page = await context.newPage();
    const kind = fault === "category404" ? "sales_category" : "pos_report", outcome = fault === "network" ? "network" : fault === "category404" ? 404 : 503;
    const area = fault === "category404" ? page.locator("form").filter({ has: page.getByRole("heading", { name: "Evidenced Sales", exact: true }) })
      : page.locator("section").filter({ has: page.getByRole("heading", { name: "Uploaded POS reports", exact: true }) });
    await failDiscovery(page, area, location, kind, outcome,
      () => page.goto(`/operations?location=${location}&module=pos`), info, "initial-injected-failure");
    await expect(page.getByText(/POS discovery is unavailable/)).toBeVisible();
    if (fault === "category404") await expect(page.getByText("No supported sales categories are configured. Gross and void totals remain available.", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Read-only POS access" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Uploaded POS reports" })).toBeVisible();
    await page.getByLabel("Gross sales", { exact: true }).fill("456.78");
    await expect(page.getByRole("button", { name: "Upload & submit report", exact: true })).toBeDisabled();
    await failDiscovery(page, area, location, kind, outcome,
      () => area.getByRole("button", { name: "Retry", exact: true }).click(), info, "initial-repeated-failure");
    await recoverDiscovery(page, area, location, kind, info, "initial-successful-retry");
    await expect(page.getByText(/POS discovery is unavailable/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Upload & submit report", exact: true })).toBeEnabled();
    await expect(page.getByLabel("Gross sales", { exact: true })).toHaveValue("456.78");
  } catch (error) { errors.push(error); throw error; }
  finally { await closeOwned(context, [pool], errors); }
});

for (const loss of ["session", "permission", "session-discovery"]) test(`BM-024B R1 ${loss} loss fences delayed success`, async ({ browser }) => {
  const errors: unknown[] = [];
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
    const recovery = page.locator("section").filter({ has: page.getByRole("heading", { name: "Uploaded POS reports", exact: true }) });
    if (loss === "permission") {
      await expect(page.getByRole("heading", { name: "Read-only POS access" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toHaveCount(0);
    }
    await recovery.getByRole("button", { name: new RegExp(date) }).click();
    await expect(page.getByRole("heading", { name: "POS report detail" })).toBeVisible();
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
    await expect(page.getByRole("heading", { name: "POS report detail" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Uploaded POS reports" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Upload & submit report", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toHaveCount(0);
    expect((await context.request.get(`/api/v1/locations/${location}/pos-reports/${report.id}`, { headers })).status()).toBe(loss === "permission" ? 404 : 401);
    expect((await inspector.query("SELECT count(*)::text AS n FROM bm.evidenced_sales WHERE tenant_id=$1", [target.tenantId])).rows[0]?.n).toBe("0");
  } catch (error) { errors.push(error); throw error; }
  finally { release(); await closeOwned(context, [pool, inspector], errors); }
});

test("BM-024B R1 report 404 rechecks scope without fabricating read-only access", async ({ browser }) => {
  const errors: unknown[] = [];
  const pool = runtimePool(), inspector = inspectionPool(), target = await createHttpTenant(pool, "Synthetic R1 missing report");
  const location = target.locations[0], date = new Date().toISOString().slice(0, 10), context = await actorContext(browser, target.owner);
  try {
    const evidence = await createCleanEvidence(inspector, target, location, "operational", "pos_report");
    const report = await submitPosReport(pool, { sessionId: target.owner.sessionId, locationId: location, business_date: date,
      shift_assignment_id: null, evidence_id: evidence, evidence_version: 1, override_note: "Synthetic R1 404 source", idempotencyKey: crypto.randomUUID() });
    const page = await context.newPage(); await page.goto(`/operations?location=${location}&module=pos`);
    await page.route(`**/pos-reports/${report.id}`, route => route.fulfill({ status: 404, json: { code: "NOT_FOUND" } }));
    const recovery = page.locator("section").filter({ has: page.getByRole("heading", { name: "Uploaded POS reports", exact: true }) });
    let attempted: Request | undefined;
    const request = () => {
      attempted = undefined;
      return page.waitForRequest(value => {
        if (value.method() !== "GET" || new URL(value.url()).pathname !== `/api/v1/locations/${location}/pos-reports/${report.id}`) return false;
        attempted = value; return true;
      });
    };
    const failedRequest = request(), failedResponse = page.waitForResponse(response => response.request() === attempted);
    await recovery.getByRole("button", { name: new RegExp(date) }).click(); await failedRequest;
    const missing = await failedResponse; expect(missing.status()).toBe(404); expect(await missing.finished()).toBeNull();
    await expect(page.locator("p[role=alert]")).toContainText("Request failed with 404");
    await expect(page.getByRole("heading", { name: "POS report detail" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Read-only POS access" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Upload & submit report", exact: true })).toBeEnabled();
    await page.unrouteAll({ behavior: "wait" });
    const recoveredRequest = request(), recoveredResponse = page.waitForResponse(response => response.request() === attempted);
    await recovery.getByRole("button", { name: new RegExp(date) }).click(); await recoveredRequest;
    const recovered = await recoveredResponse; expect(recovered.status()).toBe(200); expect(await recovered.finished()).toBeNull();
    await expect(page.getByRole("heading", { name: "POS report detail" })).toBeVisible();
  } catch (error) { errors.push(error); throw error; }
  finally { await closeOwned(context, [pool, inspector], errors); }
});

for (const change of ["location", "date", "actor"]) test(`BM-024B R1 ${change} switch fences delayed report`, async ({ browser }) => {
  const errors: unknown[] = [];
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
    await expect(page.getByRole("heading", { name: "POS report detail" })).toHaveCount(0);
    if (change === "actor") await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toHaveCount(0);
    else await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toBeDisabled();
  } catch (error) { errors.push(error); throw error; }
  finally { release(); await closeOwned(context, [pool, inspector], errors); }
});
