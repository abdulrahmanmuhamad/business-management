import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  createDatabasePool,
  databaseErrorCode,
  enrollmentEmailEligible,
  withApplicationTransaction,
  type DatabasePool
} from "@bm/database";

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
  return pool;
}

type QueryInput = string | { text: string; values?: unknown[]; query_timeout?: number };

function interceptQuery(pool: DatabasePool, intercept: (
  text: string,
  invoke: (replacement?: string) => Promise<unknown>
) => Promise<unknown> | undefined): DatabasePool {
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property !== "connect") return Reflect.get(target, property, receiver) as unknown;
      return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(clientTarget, clientProperty, clientReceiver) {
            if (clientProperty !== "query") return Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
            return (config: QueryInput, values?: unknown[]) => {
              const text = typeof config === "string" ? config : config.text;
              const invoke = (replacement: string = text) => typeof config === "string"
                ? clientTarget.query(replacement, values)
                : clientTarget.query({ ...config, text: replacement } as never);
              return intercept(text, invoke) ?? invoke();
            };
          }
        });
      };
    }
  }) as unknown as DatabasePool;
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("Expected operation to reject.");
}

async function checkoutPid(pool: DatabasePool): Promise<number> {
  const client = await pool.connect();
  try {
    const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    return result.rows[0]?.pid ?? -1;
  } finally { client.release(); }
}

async function expectOnlyHealthySession(label: string, expectedPid: number): Promise<void> {
  await vi.waitFor(async () => {
    const result = await inspector.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
       WHERE application_name=$1 AND pid<>pg_backend_pid()`, [label]
    );
    expect(result.rows).toEqual([{ pid: expectedPid }]);
  }, { timeout: 2_000, interval: 20 });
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

async function proveDestroyedAndUsable(input: {
  readonly label: string;
  readonly pool: DatabasePool;
  readonly timedOutPid: number;
  readonly phase: string;
}): Promise<void> {
  const replacementPid = await checkoutPid(input.pool);
  expect(replacementPid, input.phase).not.toBe(input.timedOutPid);
  await expect(input.pool.query("SELECT 1 AS usable")).resolves.toMatchObject({ rows: [{ usable: 1 }] });
  await expectOnlyHealthySession(input.label, replacementPid);
  console.log("R4 PostgreSQL deadline PID", JSON.stringify({
    phase: input.phase, timedOutPid: input.timedOutPid, replacementPid
  }));
  await input.pool.end();
  await expectNoSession(input.label);
}

describe("enrollment database absolute-deadline cleanup", () => {
  it("starts the held setup connection before applying the isolated 40 ms acquisition timeout", async () => {
    const label = `r4-acquisition-${Date.now()}`;
    const pool = deadlinePool(label);
    const held = await pool.connect();
    const originalTimeout = pool.options.connectionTimeoutMillis;
    pool.options.connectionTimeoutMillis = 40;
    const startedAt = performance.now();
    await expect(withApplicationTransaction(pool, async () => true, {
      absoluteMilliseconds: performance.now() + 100
    })).rejects.toThrow();
    expect(performance.now() - startedAt).toBeLessThan(500);
    pool.options.connectionTimeoutMillis = originalTimeout;
    held.release();
    await expect(pool.query("SELECT 1 AS usable")).resolves.toMatchObject({ rows: [{ usable: 1 }] });
    await pool.end();
    await expectNoSession(label);
  });

  it("destroys the backend after PostgreSQL statement_timeout SQLSTATE 57014", async () => {
    const label = `r4-statement-${Date.now()}`;
    const pool = deadlinePool(label);
    let timedOutPid = -1;
    const error = await rejected(withApplicationTransaction(pool, async (client) => {
      timedOutPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid ?? -1;
      // Isolate genuine server cancellation from the separately tested client
      // deadline race. Keep the outer 250ms budget and all cleanup assertions;
      // an earlier server limit makes SQLSTATE 57014 deterministic under load.
      await client.query("SET LOCAL statement_timeout = '1ms'");
      await client.query("SELECT pg_sleep(1)");
    }, { absoluteMilliseconds: performance.now() + 250 }));
    expect(databaseErrorCode(error)).toBe("57014");
    expect(timedOutPid).toBeGreaterThan(0);
    await proveDestroyedAndUsable({ label, pool, timedOutPid, phase: "statement_timeout" });
  });

  it("destroys the backend after the enrollment eligibility query times out", async () => {
    const label = `r4-eligibility-${Date.now()}`;
    const pool = deadlinePool(label);
    let timedOutPid = -1;
    const delayed = interceptQuery(pool, (text, invoke) => {
      if (text === "BEGIN") {
        return (async () => {
          const pid = await invoke("SELECT pg_backend_pid() AS pid") as { rows: { pid: number }[] };
          timedOutPid = pid.rows[0]?.pid ?? -1;
          return invoke("BEGIN");
        })();
      }
      if (!text.includes("user_enrollment_email_eligible")) return undefined;
      return invoke("SELECT pg_sleep(1), false AS eligible WHERE $1::text IS NOT NULL OR $2::text IS NULL");
    });
    const error = await rejected(enrollmentEmailEligible(delayed, "timeout@example.invalid", {
      invitationSecret: "x".repeat(43),
      absoluteDeadlineMilliseconds: performance.now() + 250
    }));
    expect(["57014", "UNKNOWN"]).toContain(databaseErrorCode(error));
    expect(timedOutPid).toBeGreaterThan(0);
    await proveDestroyedAndUsable({ label, pool, timedOutPid, phase: "eligibility_query" });
  });

  it("destroys the backend when transaction completion times out", async () => {
    const label = `r4-commit-${Date.now()}`;
    const pool = deadlinePool(label);
    let timedOutPid = -1;
    const delayed = interceptQuery(pool, (text, invoke) => text === "COMMIT"
      ? invoke("SELECT pg_sleep(1); COMMIT") : undefined);
    const error = await rejected(withApplicationTransaction(delayed, async (client) => {
      timedOutPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid ?? -1;
      return true;
    }, { absoluteMilliseconds: performance.now() + 250 }));
    expect(["57014", "UNKNOWN"]).toContain(databaseErrorCode(error));
    await proveDestroyedAndUsable({ label, pool, timedOutPid, phase: "COMMIT" });
  });

  it("destroys the backend when rollback cannot complete before the deadline", async () => {
    const label = `r4-rollback-${Date.now()}`;
    const pool = deadlinePool(label);
    let timedOutPid = -1;
    const delayed = interceptQuery(pool, (text, invoke) => text === "ROLLBACK"
      ? invoke("SELECT pg_sleep(1); ROLLBACK") : undefined);
    const error = await rejected(withApplicationTransaction(delayed, async (client) => {
      timedOutPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid ?? -1;
      await delay(150);
      throw new Error("validation failed before rollback");
    }, { absoluteMilliseconds: performance.now() + 250 }));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("validation failed before rollback");
    await proveDestroyedAndUsable({ label, pool, timedOutPid, phase: "ROLLBACK" });
  });

  it("rolls back ordinary business errors and safely reuses the healthy backend", async () => {
    const label = `r4-healthy-${Date.now()}`;
    const pool = deadlinePool(label);
    let businessErrorPid = -1;
    const error = await rejected(withApplicationTransaction(pool, async (client) => {
      businessErrorPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid ?? -1;
      throw new Error("ordinary validation error");
    }, { absoluteMilliseconds: performance.now() + 1_000 }));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("ordinary validation error");
    const reusedPid = await checkoutPid(pool);
    expect(reusedPid).toBe(businessErrorPid);
    console.log("R4 PostgreSQL healthy rollback PID", JSON.stringify({ businessErrorPid, reusedPid }));
    await expectOnlyHealthySession(label, reusedPid);
    await pool.end();
    await expectNoSession(label);
  });
});
