import { loadEnvironment, requireTestReset } from "./environment.mjs";

loadEnvironment();
requireTestReset(process.env);
if (process.env.TEST_MIGRATION_DATABASE_URL === undefined) {
  throw new Error(
    "TEST_MIGRATION_DATABASE_URL is required; tests never fall back to development credentials."
  );
}
process.env.MIGRATION_DATABASE_URL = process.env.TEST_MIGRATION_DATABASE_URL;
await import("../packages/database/scripts/migrate.mjs");
