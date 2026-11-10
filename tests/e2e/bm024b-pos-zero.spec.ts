import { expect, test } from "@playwright/test";
import { mutateSalesCategory, submitPosReport } from "../../packages/database/dist/index.js";
import { actorContext, createCleanEvidence, createHttpTenant, inspectionPool, mutationHeaders, runtimePool } from "./bm013-http-helpers.js";

const headers = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" };
const money = (minor_units: string) => ({ currency: "USD", minor_units });
async function effects(inspector: ReturnType<typeof inspectionPool>, tenantId: string) {
  return (await inspector.query(`SELECT
    (SELECT count(*)::text FROM bm.pos_reports WHERE tenant_id=$1) reports,
    (SELECT count(*)::text FROM bm.evidenced_sales WHERE tenant_id=$1) sales,
    (SELECT count(*)::text FROM bm.idempotency_records WHERE tenant_id=$1 AND operation='sales.record_evidenced') commands,
    (SELECT count(*)::text FROM bm.audit_events WHERE tenant_id=$1 AND record_type='evidenced_sales') audits,
    (SELECT count(*)::text FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_type='evidenced_sales') outbox`, [tenantId])).rows[0];
}

for (const width of [1280, 390]) test(`BM-024B R2 explicit zero Void persists at ${width}px`, async ({ browser }, info) => {
  const pool = runtimePool(), inspector = inspectionPool();
  const target = await createHttpTenant(pool, "Synthetic R2 zero Void");
  const location = target.locations[0], date = new Date().toISOString().slice(0, 10);
  const context = await actorContext(browser, target.owner);
  try {
    const category = await mutateSalesCategory(pool, { sessionId: target.owner.sessionId, locationId: location,
      action: "create", label: "Synthetic R2 category", idempotencyKey: crypto.randomUUID() });
    const page = await context.newPage(); await page.setViewportSize({ width, height: 900 });
    await page.goto(`/operations?location=${location}&date=${date}&module=pos`);
    const form = (name: string) => page.locator("form").filter({ has: page.getByRole("heading", { name, exact: true }) });
    const upload = form("Evidence Upload"), receipt = form("Submit POS Report"), sales = form("Evidenced Sales");
    const requests: unknown[] = [];
    page.on("request", request => { if (request.method() === "POST" && request.url().endsWith("/sales")) requests.push(request.postDataJSON()); });
    const reports: { id: string; version: number; evidence_id: string }[] = [];
    for (const version of [1, 2]) {
      await upload.getByLabel("POS report file").setInputFiles({ name: `synthetic-r2-${version}.csv`, mimeType: "text/csv",
        buffer: Buffer.from("category,amount\ngross,100.01\nvoid,0.00\n") });
      await upload.getByRole("button", { name: "Upload Evidence", exact: true }).click();
      await expect(page.getByText("Evidence content uploaded and queued for verification.", { exact: false })).toBeVisible();
      await expect.poll(async () => {
        await upload.getByRole("button", { name: "Refresh Evidence Status", exact: true }).click();
        return page.locator("p.module-message[role=status]").textContent();
      }, { timeout: 20000 }).toContain("Evidence status is clean.");
      await receipt.getByLabel("Override note").fill("Synthetic R2 source review");
      if (version === 2) await receipt.getByLabel("Replace the currently open report").check();
      const savedReport = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/pos-reports"));
      await receipt.getByRole("button", { name: "Submit Receipt", exact: true }).click();
      const reportResponse = await savedReport; expect(reportResponse.status()).toBe(201);
      const report = await reportResponse.json();
      if (version === 2) expect(report).toMatchObject({ version: 2, supersedes_id: reports[0]?.id });
      reports.push(report);
      await sales.getByLabel("Gross sales", { exact: true }).fill(version === 1 ? "100.01" : "0.00");
      const before = await effects(inspector, target.tenantId), beforeRequests = requests.length;
      for (const invalid of ["-0.01", "abc", "1.001", "10000000000000000.00"]) {
        await sales.getByLabel("Void total", { exact: true }).fill(invalid);
        await sales.getByRole("button", { name: "Record Sales", exact: true }).click();
        await expect(page.getByRole("alert").filter({ hasText: "Enter valid gross and void amounts." })).toBeVisible();
        expect(requests).toHaveLength(beforeRequests);
        expect(await effects(inspector, target.tenantId)).toEqual(before);
      }
      await sales.getByLabel("Void total", { exact: true }).fill("0.00");
      if (version === 2) {
        for (const invalid of ["-1", "bad", "10000000000000000.00"]) {
          await sales.getByLabel("Synthetic R2 category", { exact: true }).fill(invalid);
          await sales.getByRole("button", { name: "Record Sales", exact: true }).click();
          await expect(page.getByRole("alert").filter({ hasText: "Enter a valid amount for Synthetic R2 category." })).toBeVisible();
          expect(requests).toHaveLength(beforeRequests);
          expect(await effects(inspector, target.tenantId)).toEqual(before);
        }
        await sales.getByLabel("Synthetic R2 category", { exact: true }).fill("0.00");
      }
      const savedSales = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/sales"));
      await sales.getByRole("button", { name: "Record Sales", exact: true }).click();
      const response = await savedSales; expect(response.status()).toBe(201);
      await expect(page.getByText("Evidenced sales accepted.", { exact: false })).toBeVisible();
      expect(requests).toHaveLength(version);
      expect(requests[version - 1]).toMatchObject({ gross_sales: money(version === 1 ? "10001" : "0"), void_total: money("0"),
        categories: version === 1 ? [] : [{ category_id: category.id, amount: money("0") }] });
      const after = await effects(inspector, target.tenantId);
      expect(after).toEqual({ reports: String(version), sales: String(version), commands: String(version), audits: String(version), outbox: String(version) });
      const replayKey = response.request().headers()["idempotency-key"];
      if (replayKey === undefined) throw new Error("Sales request must include its idempotency key.");
      const replay = await context.request.post(response.url(), { headers: { ...headers, "content-type": "application/json",
        "idempotency-key": replayKey }, data: requests[version - 1] });
      expect(replay.status()).toBe(201); expect(await replay.json()).toEqual(await response.json());
      expect(await effects(inspector, target.tenantId)).toEqual(after);
      await info.attach(`persisted-zero-v${version}`, { body: JSON.stringify({ request: requests[version - 1], http: response.status(), receipt: await response.json(), before, after,
        stored: (await inspector.query("SELECT report_id,gross_minor_units::text,void_minor_units::text,categories,submitted_by_actor_id FROM bm.evidenced_sales WHERE tenant_id=$1 ORDER BY report_version", [target.tenantId])).rows }), contentType: "application/json" });
    }
    await page.reload();
    const recovery = page.locator("section").filter({ has: page.getByRole("heading", { name: "Uploaded POS reports", exact: true }) });
    for (const [index, report] of reports.entries()) {
      await recovery.getByRole("button", { name: new RegExp(`Version ${index + 1}`) }).click();
      await expect(page.getByRole("heading", { name: "POS report detail" })).toBeVisible();
      await expect(page.getByText("Saved Void total: USD 0.00", { exact: true })).toBeVisible();
      const readback = await context.request.get(`/api/v1/locations/${location}/pos-reports/${report.id}`, { headers });
      expect(readback.status()).toBe(200);
      await info.attach(`authoritative-zero-readback-v${index + 1}`, { body: JSON.stringify({ status: readback.status(), body: await readback.json() }), contentType: "application/json" });
      expect((await inspector.query("SELECT gross_minor_units::text,void_minor_units::text,submitted_by_actor_id FROM bm.evidenced_sales WHERE tenant_id=$1 AND report_id=$2", [target.tenantId, report.id])).rows)
        .toEqual([{ gross_minor_units: index === 0 ? "10001" : "0", void_minor_units: "0", submitted_by_actor_id: target.owner.userId }]);
    }
    expect((await inspector.query("SELECT id,version,is_current,receipt FROM bm.pos_reports WHERE tenant_id=$1 ORDER BY version", [target.tenantId])).rows)
      .toEqual([{ id: reports[0]?.id, version: 1, is_current: false, receipt: "replaced" }, { id: reports[1]?.id, version: 2, is_current: true, receipt: "received" }]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`pos-zero-reopened-${width}.png`), fullPage: true });
  } finally { await context.close(); await pool.end(); await inspector.end(); }
});

for (const width of [1280, 390]) test(`BM-024B R2 positive blank and nullable Void boundaries at ${width}px`, async ({ browser }, info) => {
  const pool = runtimePool(), inspector = inspectionPool(), target = await createHttpTenant(pool, "Synthetic R2 boundaries");
  const location = target.locations[0], context = await actorContext(browser, target.owner);
  try {
    const page = await context.newPage(); await page.setViewportSize({ width, height: 900 });
    for (const [index, input] of ["12.34", ""].entries()) {
      const date = `2026-09-${20 + index}`, evidence = await createCleanEvidence(inspector, target, location, "operational", "pos_report");
      const report = await submitPosReport(pool, { sessionId: target.owner.sessionId, locationId: location, business_date: date,
        shift_assignment_id: null, evidence_id: evidence, evidence_version: 1, override_note: "Synthetic R2 boundaries", idempotencyKey: crypto.randomUUID() });
      await page.goto(`/pos?location=${location}`);
      await page.getByRole("button", { name: new RegExp(date) }).click();
      await expect(page.getByRole("heading", { name: "POS report detail", exact: true })).toBeVisible();
      const sales = page.locator("form").filter({ has: page.getByRole("heading", { name: "Evidenced Sales", exact: true }) });
      await sales.getByLabel("Business date", { exact: true }).fill(date);
      await sales.getByLabel("Void total", { exact: true }).fill(input);
      // Required gross is never silently replaced by zero.
      const before = await effects(inspector, target.tenantId);
      for (const invalid of ["", "-1", "bad", "10000000000000000.00"]) {
        await sales.getByLabel("Gross sales", { exact: true }).fill(invalid);
        await sales.getByRole("button", { name: "Record Sales", exact: true }).click();
        await expect(page.getByRole("alert").filter({ hasText: "Enter valid gross and void amounts." })).toBeVisible();
        expect(await effects(inspector, target.tenantId)).toEqual(before);
      }
      await sales.getByLabel("Gross sales", { exact: true }).fill("90071992547409.93");
      await expect(sales.getByLabel("Business date", { exact: true })).toHaveValue(date);
      await expect(sales.getByLabel("Void total", { exact: true })).toHaveValue(input);
      const saved = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/sales"));
      await sales.getByRole("button", { name: "Record Sales", exact: true }).click();
      const response = await saved; expect(response.status()).toBe(201);
      expect(response.request().postDataJSON()).toMatchObject({ gross_sales: money("9007199254740993"), void_total: money(index === 0 ? "1234" : "0"), categories: [] });
      expect((await inspector.query("SELECT gross_minor_units::text,void_minor_units::text FROM bm.evidenced_sales WHERE tenant_id=$1 AND report_id=$2", [target.tenantId, report.id])).rows)
        .toEqual([{ gross_minor_units: "9007199254740993", void_minor_units: index === 0 ? "1234" : "0" }]);
      await page.reload();
      await page.getByRole("button", { name: new RegExp(date) }).click();
      await expect(page.getByText(`Saved Void total: USD ${index === 0 ? "12.34" : "0.00"}`, { exact: true })).toBeVisible();
      const readback = await context.request.get(`/api/v1/locations/${location}/pos-reports/${report.id}`, { headers });
      expect(readback.status()).toBe(200);
      await info.attach(`authoritative-boundary-readback-${index}`, { body: JSON.stringify(await readback.json()), contentType: "application/json" });
      await page.screenshot({ path: info.outputPath(`saved-void-${index}-${width}.png`), fullPage: true });
    }
    const date = "2026-09-22", evidence = await createCleanEvidence(inspector, target, location, "operational", "pos_report");
    const report = await submitPosReport(pool, { sessionId: target.owner.sessionId, locationId: location, business_date: date,
      shift_assignment_id: null, evidence_id: evidence, evidence_version: 1, override_note: "Synthetic R2 nullable source", idempotencyKey: crypto.randomUUID() });
    const body = { business_date: date, report_id: report.id, report_version: report.version, gross_sales: money("10001"), categories: [], evidence_id: evidence };
    const before = await effects(inspector, target.tenantId);
    await page.reload();
    await page.getByRole("button", { name: new RegExp(date) }).click();
    await expect(page.getByText("Saved Void total: Not recorded", { exact: true })).toBeVisible();
    // Omitted is invalid; explicit null is the contracted missing measurement.
    for (const fields of [{}, { void_total: "" }, ...["-1", "1.1", "9223372036854775808"].map(value => ({ void_total: money(value) })), { void_total: { currency: "CAD", minor_units: "0" } }]) {
      const response = await context.request.post(`/api/v1/locations/${location}/sales`, { headers: { ...headers, ...mutationHeaders(crypto.randomUUID()) }, data: { ...body, ...fields } });
      expect(response.status()).toBe(400);
      expect(await effects(inspector, target.tenantId)).toEqual(before);
    }
    const response = await context.request.post(`/api/v1/locations/${location}/sales`, { headers: { ...headers, ...mutationHeaders(crypto.randomUUID()) }, data: { ...body, void_total: null } });
    expect(response.status()).toBe(201);
    expect((await inspector.query("SELECT void_currency,void_minor_units::text FROM bm.evidenced_sales WHERE tenant_id=$1 AND report_id=$2", [target.tenantId, report.id])).rows)
      .toEqual([{ void_currency: null, void_minor_units: null }]);
    await page.reload();
    await page.getByRole("button", { name: new RegExp(date) }).click();
    await expect(page.getByText("Saved Void total: Not provided", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath(`saved-void-null-${width}.png`), fullPage: true });
    await info.attach("boundary-effects", { body: JSON.stringify({ before, after: await effects(inspector, target.tenantId),
      sales: (await inspector.query("SELECT report_id,gross_minor_units::text,void_minor_units::text FROM bm.evidenced_sales WHERE tenant_id=$1 ORDER BY business_date", [target.tenantId])).rows }), contentType: "application/json" });
  } finally { await context.close(); await pool.end(); await inspector.end(); }
});
