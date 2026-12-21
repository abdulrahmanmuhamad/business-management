import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDatabasePool, listenForWorkerWake } from "@bm/database";

// Security and performance review M3 (migration 278): committed outbox or job inserts wake the worker.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const admin = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await admin.end(); });

const until = async (check: () => boolean, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 20));
  return check();
};

describe("worker wake signal", () => {
  it("wakes the worker connection when business work is committed, and not before commit", async () => {
    let wakes = 0;
    const listener = listenForWorkerWake(process.env.TEST_WORKER_DATABASE_URL ?? "", () => { wakes += 1; });
    expect(listener.listening).toBe(false); // it connects only when asked (after a worker check reached the database)
    listener.ensure();
    try {
      expect(await until(() => wakes >= 1)).toBe(true); // the first wake comes on connect
      expect(listener.listening).toBe(true);
      const connected = wakes;
      // A statement-level trigger fires even for an insert of zero rows, so the real triggers are exercised without
      // adding queue rows that other tests would see.
      await admin.query("INSERT INTO bm.outbox_events SELECT * FROM bm.outbox_events WHERE false");
      expect(await until(() => wakes > connected)).toBe(true);
      const afterOutbox = wakes;
      await admin.query("INSERT INTO bm.durable_jobs SELECT * FROM bm.durable_jobs WHERE false");
      expect(await until(() => wakes > afterOutbox)).toBe(true);

      // Rolled back work sends nothing.
      const before = wakes;
      const client = await admin.connect();
      try {
        await client.query("BEGIN");
        await client.query("INSERT INTO bm.outbox_events SELECT * FROM bm.outbox_events WHERE false");
        await client.query("ROLLBACK");
      } finally { client.release(); }
      await new Promise((done) => setTimeout(done, 300));
      expect(wakes).toBe(before);
    } finally {
      await listener.close();
    }
  });

  it("fires once per statement on the outbox and job queue", async () => {
    const triggers = (await admin.query<{ tgname: string; table: string }>(`SELECT t.tgname, c.relname AS table FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname LIKE '%worker_wake' ORDER BY 1`)).rows;
    expect(triggers).toEqual([{ tgname: "durable_jobs_worker_wake", table: "durable_jobs" }, { tgname: "outbox_events_worker_wake", table: "outbox_events" }]);
  });
});
