import { existsSync } from "node:fs";
import { resolve } from "node:path";

const envFile = resolve(import.meta.dirname, "../.env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
if (process.env.TEST_MIGRATION_DATABASE_URL === undefined) {
  throw new Error(
    "TEST_MIGRATION_DATABASE_URL is required; tests never fall back to development credentials."
  );
}
process.env.MIGRATION_DATABASE_URL = process.env.TEST_MIGRATION_DATABASE_URL;
await import("../packages/database/scripts/migrate.mjs");
