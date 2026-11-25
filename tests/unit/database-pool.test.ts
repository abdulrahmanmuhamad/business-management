import { describe, expect, it } from "vitest";
import { createAuthDatabasePool, createDatabasePool, idleConnectionMilliseconds } from "../../packages/database/src/pool";

// Station fixes PR 15: idle connections stay 5 minutes, so Postgres keeps its function plans between page views.
describe("database pools", () => {
  it("keep idle connections for 5 minutes", async () => {
    expect(idleConnectionMilliseconds).toBe(300_000);
    for (const pool of [createDatabasePool("postgres://x@127.0.0.1:1/x"), createAuthDatabasePool("postgres://x@127.0.0.1:1/x")]) {
      expect((pool as unknown as { options: { idleTimeoutMillis: number; max: number } }).options).toMatchObject({ idleTimeoutMillis: 300_000, max: 10 });
      await pool.end();
    }
  });
});
