import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, it, onTestFinished } from "vitest";
import { createDatabasePool, getPosReport, recordEvidencedSales, submitPosReport } from "@bm/database";
import { createPosMigrationEvidence, createPosMigrationTenant } from "../support/pos-migration-fixture.js";
import { createOwnedDatabasePool, endOwnedDatabasePool } from "../support/owned-database-pool.js";
import { cleanupDisposableDatabase } from "../support/disposable-database.mjs";

if (existsSync(".env")) process.loadEnvFile(".env");
const head = "076_bm024b_pos_sales_readback.sql", migrations = "packages/database/migrations";

async function fixture() {
  const admin = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
  const name = `mg05_${randomUUID().replaceAll("-", "")}_test`;
  const url = new URL(process.env.TEST_MIGRATION_DATABASE_URL ?? ""); url.pathname = `/${name}`;
  const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? ""); runtimeUrl.pathname = `/${name}`;
  const owner = createOwnedDatabasePool(url.toString()), runtime = createOwnedDatabasePool(runtimeUrl.toString());
  mkdirSync(".local", { recursive: true });
  const directory = mkdtempSync(resolve(".local/pos-readback-migration-"));
  const scripts = resolve(directory, "packages/database/scripts"), copied = resolve(directory, migrations);
  mkdirSync(scripts, { recursive: true }); mkdirSync(copied, { recursive: true });
  symlinkSync(resolve("packages/database/node_modules"), resolve(directory, "packages/database/node_modules"), "junction");
  for (const file of ["migrate.mjs", "migration-checksum.mjs"]) copyFileSync(resolve("packages/database/scripts", file), resolve(scripts, file));
  for (const file of readdirSync(migrations).filter(n => /^\d{3}_.*\.sql$/u.test(n) && n < "076_").sort()) copyFileSync(resolve(migrations, file), resolve(copied, file));
  await admin.query(`CREATE DATABASE "${name}"`);
  onTestFinished(async () => {
    try { await cleanupDisposableDatabase({ admin, name, owned: true, closeClients: async () => {
      const closed = await Promise.allSettled([endOwnedDatabasePool(runtime), endOwnedDatabasePool(owner)]);
      const errors = closed.filter(result => result.status === "rejected").map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, "POS migration fixture close failed.");
    } }); } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 60_000);
  const run = () => {
    const result = spawnSync(process.execPath, [resolve(scripts, "migrate.mjs")], { encoding: "utf8", env: { ...process.env, MIGRATION_DATABASE_URL: url.toString() } });
    if (result.error) throw result.error;
    return result;
  };
  const add = (fault = false) => writeFileSync(resolve(copied, head), Buffer.concat([readFileSync(resolve(migrations, head)), Buffer.from(fault ? "\nSELECT 1/0;\n" : "")]));
  const fingerprint = async () => {
    const tables = await owner.query("SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('bm','bm_auth','bm_migrations') ORDER BY 1,2");
    const rows: Record<string, unknown> = {};
    for (const table of tables.rows) {
      const relation = `"${String(table.schemaname)}"."${String(table.tablename)}"`;
      rows[relation] = (await owner.query(`SELECT to_jsonb(t) row FROM ${relation} t ORDER BY to_jsonb(t)::text`)).rows;
    }
    return rows;
  };
  return { owner, runtime, run, add, fingerprint };
}

it("BM-024B 076 applies cleanly and unchanged replay preserves the complete ledger", async () => {
  const f = await fixture(); f.add();
  expect(f.run().status).toBe(0);
  const before = await f.fingerprint(); expect(before['"bm_migrations"."applied"']).toHaveLength(76);
  expect(f.run().status).toBe(0); expect(await f.fingerprint()).toEqual(before);
});

it("BM-024B populated 075 facts survive 076 and transactional runner failure; read ACLs remain narrow", async () => {
  const f = await fixture(); expect(f.run().status).toBe(0);
  const target = await createPosMigrationTenant(f.runtime, "Synthetic populated 075 POS");
  const locationId = target.locations[0], evidence = await createPosMigrationEvidence(f.owner, target, locationId);
  const base = { sessionId: target.owner.sessionId, locationId };
  const report = await submitPosReport(f.runtime, { ...base, business_date: "2026-10-21", shift_assignment_id: null,
    evidence_id: evidence, evidence_version: 1, override_note: "Synthetic 075 original", idempotencyKey: randomUUID() });
  const sale = await recordEvidencedSales(f.runtime, { ...base, business_date: report.business_date, report_id: report.id,
    report_version: report.version, evidence_id: evidence, gross_sales: { currency: "USD", minor_units: "10001" },
    void_total: { currency: "USD", minor_units: "0" }, categories: [], idempotencyKey: randomUUID() });
  expect((await getPosReport(f.runtime, { ...base, reportId: report.id }))?.saved_sales).toBeUndefined();
  const before = await f.fingerprint();
  const definition = async () => (await f.owner.query("SELECT pg_get_functiondef('bm.get_pos_report(uuid,uuid,uuid,uuid)'::regprocedure) definition")).rows[0]?.definition;
  const oldDefinition = await definition();
  f.add(true); const fault = f.run(); expect(fault.status).not.toBe(0); expect(fault.stderr).toContain("division by zero");
  expect(await f.fingerprint()).toEqual(before); expect(await definition()).toBe(oldDefinition);
  f.add(); expect(f.run().status).toBe(0);
  const after = await f.fingerprint(); expect(after['"bm_migrations"."applied"']).toHaveLength(76);
  expect((after['"bm_migrations"."applied"'] as unknown[]).slice(0, 75)).toEqual(before['"bm_migrations"."applied"']);
  Reflect.deleteProperty(before, '"bm_migrations"."applied"'); Reflect.deleteProperty(after, '"bm_migrations"."applied"');
  expect(after).toEqual(before);
  const readBefore = await f.fingerprint();
  expect((await getPosReport(f.runtime, { ...base, reportId: report.id }))?.saved_sales)
    .toEqual({ state: "recorded", id: sale.id, version: 1, void_total: { currency: "USD", minor_units: "0" } });
  expect(await f.fingerprint()).toEqual(readBefore);
  expect((await f.owner.query(`SELECT pg_get_userbyid(proowner) owner,prosecdef,provolatile,proconfig,
    has_function_privilege('bm_app',oid,'EXECUTE') app,has_function_privilege('bm_worker',oid,'EXECUTE') worker,
    has_table_privilege('bm_app','bm.evidenced_sales','SELECT') direct_read,
    has_table_privilege('bm_worker','bm.evidenced_sales','SELECT') worker_read,
    NOT EXISTS (SELECT 1 FROM aclexplode(proacl) acl WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') public_denied
    FROM pg_proc WHERE oid='bm.get_pos_report(uuid,uuid,uuid,uuid)'::regprocedure`)).rows[0])
    .toEqual({ owner: "bm_queue_executor", prosecdef: true, provolatile: "s", proconfig: ["search_path=pg_catalog"], app: true, worker: false, direct_read: false, worker_read: false, public_denied: true });
  expect((await f.owner.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='bm.evidenced_sales'::regclass")).rows[0])
    .toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  expect(f.run().status).toBe(0); expect(await f.fingerprint()).toEqual(readBefore);
});
