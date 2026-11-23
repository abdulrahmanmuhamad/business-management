import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDatabasePool, NOTIFICATION_KINDS } from "@bm/database";

// Codex NTF-06 (23 Nov 2026): the app's list of notice types must match what the database accepts.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (migrationUrl === undefined) throw new Error("Tests require isolated test database URLs.");
const inspect = createDatabasePool(migrationUrl);
afterAll(async () => { await inspect.end(); });

describe("notice types", () => {
  it("the app lists exactly the types the database accepts", async () => {
    const row = (await inspect.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'notification_inbox_kind_check'")).rows[0];
    const inDatabase = [...(row?.def ?? "").matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1]).sort();
    expect(inDatabase.length).toBeGreaterThan(0);
    expect([...NOTIFICATION_KINDS].sort()).toEqual(inDatabase);
  });
});
