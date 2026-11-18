import * as db from "@bm/database";
import { existsSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { pncFixture } from "../support/pnc-ingestion-fixture.js";

// Staging, 18 Nov 2026 (migration 156): Crown Belair's day start moved from midnight to 6:00 AM, leaving a day the
// business calendar refuses. The void summary scheduler failed on it on every worker poll. It now skips that day.
if (existsSync(".env")) process.loadEnvFile(".env");
const runtime = db.createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspector = db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const worker = db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([runtime.end(), inspector.end(), worker.end()]); });

describe("void summary calendar around a change of the day start", () => {
  it("skips the day the calendar refuses instead of failing every poll", async () => {
    const f = await pncFixture(runtime, inspector, db, { timezone: "America/New_York" });
    const client = await inspector.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [f.tenant]);
      await client.query("SET LOCAL ROLE bm_queue_executor");
      // Stored history at midnight, then the start moves to 6:00 AM and the day after the gap is stored.
      await client.query("SELECT bm.operations_business_day_for_date($1,$2,'2026-11-06',true)", [f.tenant, f.location]);
      await client.query("RESET ROLE");
      await client.query("UPDATE bm.locations SET business_day_cutoff='06:00', version=version+1 WHERE tenant_id=$1 AND id=$2", [f.tenant, f.location]);
      await client.query("SET LOCAL ROLE bm_queue_executor");
      await client.query("SELECT bm.operations_business_day_for_date($1,$2,'2026-11-08',true)", [f.tenant, f.location]);
      await client.query("RESET ROLE");
      await client.query("DELETE FROM bm.notification_calendars WHERE next_date < '2026-11-07'");
      await client.query(`INSERT INTO bm.notification_calendars VALUES($1,$2,'2026-11-07')
        ON CONFLICT (tenant_id,location_id) DO UPDATE SET next_date=EXCLUDED.next_date`, [f.tenant, f.location]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    // The refused day itself still raises in the calendar...
    await expect(inspector.query("SELECT bm.operations_business_day_for_date($1,$2,'2026-11-07',true)", [f.tenant, f.location]))
      .rejects.toMatchObject({ code: "BM422" });
    // ...but the scheduler moves past it.
    for (let n = 0; n < 50; n++) {
      const next = await inspector.query<{ next_date: string }>("SELECT next_date::text FROM bm.notification_calendars WHERE tenant_id=$1 AND location_id=$2", [f.tenant, f.location]);
      if ((next.rows[0]?.next_date ?? "") > "2026-11-07") break;
      await db.scheduleOneVoidSummary(worker);
    }
    const after = await inspector.query<{ next_date: string }>("SELECT next_date::text FROM bm.notification_calendars WHERE tenant_id=$1 AND location_id=$2", [f.tenant, f.location]);
    expect(after.rows[0]?.next_date > "2026-11-07").toBe(true);
  });
});
