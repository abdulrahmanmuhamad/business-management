import { loadEnvironment, requireTestReset } from "./environment.mjs";

loadEnvironment();
requireTestReset(process.env);
await import("../packages/database/scripts/reset-test.mjs");
