import { expect, test } from "@playwright/test";
import { delegatePermission, recordEvidencedSales, revokePermission, submitPosReport } from "../../packages/database/dist/index.js";
import { actorContext, createCleanEvidence, createHttpTenant, createSupportActor, createTenantActor, grantOperations, inspectionPool, runtimePool } from "./bm013-http-helpers.js";

const headers = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" };
for (const width of [1280, 390]) test(`BM-024B saved Void read authority and privacy ${width}px`, async ({ browser }) => {
  const pool = runtimePool(), inspector = inspectionPool(), target = await createHttpTenant(pool, "Synthetic R2 saved amount authority");
  const location = target.locations[0], other = target.locations[1];
  const owner = await actorContext(browser, target.owner);
  try {
    const evidence = await createCleanEvidence(inspector, target, location, "operational", "pos_report");
    const report = await submitPosReport(pool, { sessionId: target.owner.sessionId, locationId: location, business_date: "2026-10-21",
      shift_assignment_id: null, evidence_id: evidence, evidence_version: 1, override_note: "Private note must stay private", idempotencyKey: crypto.randomUUID() });
    const sale = await recordEvidencedSales(pool, { sessionId: target.owner.sessionId, locationId: location, business_date: report.business_date,
      report_id: report.id, report_version: report.version, evidence_id: evidence, gross_sales: { currency: "USD", minor_units: "10001" },
      void_total: { currency: "USD", minor_units: "1234" }, categories: [], idempotencyKey: crypto.randomUUID() });
    const path = `/api/v1/locations/${location}/pos-reports/${report.id}`;
    const manager = await createTenantActor(pool, target, "manager", [location, other], "R2 read manager");
    await grantOperations(pool, target, manager, location, ["view"]);
    const categoryGrant = async (place: string, fields: readonly string[]) => {
      if (manager.membershipId === undefined) throw new Error("Manager membership required.");
      return delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, subjectMembershipId: manager.membershipId,
        grant: { locationId: place, feature: "sales_categories", actions: ["view"], fields, canDelegate: false }, idempotencyKey: crypto.randomUUID() });
    };
    await categoryGrant(other, ["operations.*"]);
    const ctx = await actorContext(browser, manager);
    try {
      const page = await ctx.newPage(); await page.setViewportSize({ width, height: 900 });
      await page.goto(`/pos?location=${location}`); await page.getByRole("button", { name: /2026-10-21/ }).click();
      await expect(page.getByText("Saved Void total: Unavailable", { exact: true })).toBeVisible();
      const denied = await ctx.request.get(path, { headers }); expect(denied.status()).toBe(200);
      expect((await denied.json()).saved_sales).toEqual({ state: "unavailable" });
      const wrongFields = await categoryGrant(location, ["operations.vendors"]);
      expect((await (await ctx.request.get(path, { headers })).json()).saved_sales).toEqual({ state: "unavailable" });
      await revokePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, grantId: wrongFields, expectedVersion: 1, idempotencyKey: crypto.randomUUID() });
      const grant = await categoryGrant(location, ["operations.*"]);
      await page.reload(); await page.getByRole("button", { name: /2026-10-21/ }).click();
      await expect(page.getByText("Saved Void total: USD 12.34", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Record Sales", exact: true })).toHaveCount(0);
      const before = (await inspector.query("SELECT (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1)::text audits,(SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1)::text outbox,(SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1)::text commands", [target.tenantId])).rows;
      const result = await ctx.request.get(path, { headers }); expect(result.status()).toBe(200);
      const value = await result.json();
      expect(value.saved_sales).toEqual({ state: "recorded", id: sale.id, version: 1, void_total: { currency: "USD", minor_units: "1234" } });
      expect(Object.keys(value.saved_sales).sort()).toEqual(["id", "state", "version", "void_total"]);
      expect(JSON.stringify(value)).not.toMatch(/Private note|storage_key|raw_extraction|gross_sales|categories/u);
      expect((await inspector.query("SELECT (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1)::text audits,(SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1)::text outbox,(SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1)::text commands", [target.tenantId])).rows).toEqual(before);
      await revokePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, grantId: grant, expectedVersion: 1, idempotencyKey: crypto.randomUUID() });
      await page.reload(); await page.getByRole("button", { name: /2026-10-21/ }).click();
      await expect(page.getByText("Saved Void total: Unavailable", { exact: true })).toBeVisible();
      await expect(page.getByText("Saved Void total: USD 12.34", { exact: true })).toHaveCount(0);
    } finally { await ctx.close(); }
    for (const mode of ["READ_ONLY", "FULL"] as const) {
      const support = await createSupportActor(pool, inspector, target, { label: `R2 ${mode}`, mode, locations: [location], actions: ["view"], recordTypes: ["operations"], fields: ["operations.*"] });
      const supportCtx = await actorContext(browser, support);
      try {
        const response = await supportCtx.request.get(path, { headers }); expect(response.status()).toBe(200);
        expect((await response.json()).saved_sales).toEqual({ state: "unavailable" });
      } finally { await supportCtx.close(); }
    }
    const foreign = await createHttpTenant(pool, "Synthetic R2 foreign read");
    const foreignCtx = await actorContext(browser, foreign.owner);
    try { expect((await foreignCtx.request.get(path, { headers })).status()).toBe(404); } finally { await foreignCtx.close(); }
    expect((await owner.request.get(`/api/v1/locations/${other}/pos-reports/${report.id}`, { headers })).status()).toBe(404);
  } finally { await owner.close(); await pool.end(); await inspector.end(); }
});

for (const width of [1280, 390]) test(`BM-024B delayed saved Void cannot cross report context ${width}px`, async ({ browser }) => {
  const pool = runtimePool(), inspector = inspectionPool(), target = await createHttpTenant(pool, "Synthetic R2 readback context");
  const location = target.locations[0], ctx = await actorContext(browser, target.owner);
  let release = () => {}, entered = () => {};
  const held = new Promise<void>(resolve => { release = resolve; }), requested = new Promise<void>(resolve => { entered = resolve; });
  try {
    const reports = [];
    for (const [index, date] of ["2026-09-18", "2026-09-19"].entries()) {
      const evidence = await createCleanEvidence(inspector, target, location, "operational", "pos_report");
      const report = await submitPosReport(pool, { sessionId: target.owner.sessionId, locationId: location, business_date: date,
        shift_assignment_id: null, evidence_id: evidence, evidence_version: 1, override_note: "Synthetic context", idempotencyKey: crypto.randomUUID() });
      await recordEvidencedSales(pool, { sessionId: target.owner.sessionId, locationId: location, business_date: date, report_id: report.id,
        report_version: report.version, evidence_id: evidence, gross_sales: { currency: "USD", minor_units: "10001" },
        void_total: { currency: "USD", minor_units: index === 0 ? "0" : "1234" }, categories: [], idempotencyKey: crypto.randomUUID() });
      reports.push(report);
    }
    const page = await ctx.newPage(); await page.setViewportSize({ width, height: 900 }); await page.goto(`/pos?location=${location}`);
    await page.getByRole("button", { name: /2026-09-18/ }).click();
    await expect(page.getByText("Saved Void total: USD 0.00", { exact: true })).toBeVisible();
    await page.route(`**/pos-reports/${reports[0]?.id}`, async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } }); expect(response.status()).toBe(200);
      entered(); await held; await route.fulfill({ response });
    });
    await page.getByRole("button", { name: /2026-09-18/ }).click(); await requested;
    await expect(page.getByText("Saved Void total: USD 0.00", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: /2026-09-19/ }).click();
    await expect(page.getByText("Saved Void total: USD 12.34", { exact: true })).toBeVisible();
    release(); await page.unrouteAll({ behavior: "wait" });
    await expect(page.getByText("Saved Void total: USD 12.34", { exact: true })).toBeVisible();
    await expect(page.getByText("Saved Void total: USD 0.00", { exact: true })).toHaveCount(0);
  } finally { release(); await ctx.close(); await pool.end(); await inspector.end(); }
});
