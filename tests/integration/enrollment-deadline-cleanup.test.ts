import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createDatabasePool, withApplicationTransaction, type DatabasePool } from "@bm/database";

if (existsSync(".env")) process.loadEnvFile(".env");
if (process.env.TEST_DATABASE_URL === undefined || process.env.TEST_MIGRATION_DATABASE_URL === undefined) {
  throw new Error("TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL are required.");
}
const inspector = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL);

afterAll(async () => { await inspector.end(); });

function deadlinePool(label: string, maximum = 1): DatabasePool {
  const url = new URL(process.env.TEST_DATABASE_URL as string);
  url.searchParams.set("application_name", label);
  const pool = createDatabasePool(url.toString());
  pool.options.max = maximum;
  pool.options.connectionTimeoutMillis = 40;
  return pool;
}

function delayPhase(pool: DatabasePool, phase: "BEGIN" | "ROLLBACK"): DatabasePool {
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property !== "connect") return Reflect.get(target, property, receiver) as unknown;
      return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(clientTarget, clientProperty, clientReceiver) {
            if (clientProperty !== "query") return Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
            return (config: string | { text: string; values?: unknown[]; query_timeout?: number }, values?: unknown[]) => {
              const text = typeof config === "string" ? config : config.text;
              if (text === phase) {
                const replacement = `SELECT pg_sleep(1); ${phase}`;
                return typeof config === "string"
                  ? clientTarget.query(replacement, values)
                  : clientTarget.query({ ...config, text: replacement } as never);
              }
              return typeof config === "string" ? clientTarget.query(config, values) : clientTarget.query(config);
            };
          }
        });
      };
    }
  }) as unknown as DatabasePool;
}

async function expectNoSession(label: string): Promise<void> {
  await vi.waitFor(async () => {
    const result = await inspector.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_stat_activity
       WHERE application_name=$1 AND pid<>pg_backend_pid()`, [label]
    );
    expect(result.rows[0]?.count).toBe(0);
  }, { timeout: 2_000, interval: 20 });
}

describe("enrollment database absolute-deadline cleanup", () => {
  it("leaves no PostgreSQL session after forced acquisition, BEGIN, eligibility, or rollback timeout", async () => {
    const acquisitionLabel = `r3-acquisition-${Date.now()}`;
    const acquisitionPool = deadlinePool(acquisitionLabel);
    const held = await acquisitionPool.connect();
    await expect(withApplicationTransaction(acquisitionPool, async () => true, {
      absoluteMilliseconds: performance.now() + 100
    })).rejects.toThrow(/connection terminated due to connection timeout|timeout|deadline/iu);
    held.release(); await acquisitionPool.end(); await expectNoSession(acquisitionLabel);

    const beginLabel = `r3-begin-${Date.now()}`;
    const beginPool = deadlinePool(beginLabel);
    await expect(withApplicationTransaction(delayPhase(beginPool, "BEGIN"), async () => true, {
      absoluteMilliseconds: performance.now() + 100
    })).rejects.toThrow(/timeout|deadline/iu);
    await beginPool.end(); await expectNoSession(beginLabel);

    const eligibilityLabel = `r3-eligibility-${Date.now()}`;
    const eligibilityPool = deadlinePool(eligibilityLabel);
    await expect(withApplicationTransaction(eligibilityPool, async (client) => {
      await client.query("SELECT pg_sleep(1)"); return true;
    }, { absoluteMilliseconds: performance.now() + 120 })).rejects.toThrow(/timeout|canceling statement|deadline/iu);
    await eligibilityPool.end(); await expectNoSession(eligibilityLabel);

    const rollbackLabel = `r3-rollback-${Date.now()}`;
    const rollbackPool = deadlinePool(rollbackLabel);
    await expect(withApplicationTransaction(delayPhase(rollbackPool, "ROLLBACK"), async () => {
      await delay(5); throw new Error("force rollback");
    }, { absoluteMilliseconds: performance.now() + 100 })).rejects.toThrow("force rollback");
    await rollbackPool.end(); await expectNoSession(rollbackLabel);
  });
});
