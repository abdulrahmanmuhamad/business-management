import { createRequire } from "node:module";
import { databaseAddress, loadEnvironment, validateEnvironment } from "./environment.mjs";

const requireDatabasePackage = createRequire(new URL("../packages/database/package.json", import.meta.url));
const pg = requireDatabasePackage("pg");

class BootstrapCliError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function databaseErrorCode(error) {
  if (error !== null && typeof error === "object" && "code" in error &&
      typeof error.code === "string" && /^[A-Z0-9_]{2,40}$/u.test(error.code)) return error.code;
  return "UNKNOWN";
}

function createDatabasePool(connectionString) {
  if (connectionString.length === 0) throw new BootstrapCliError("BMBOOTSTRAP_CONFIG", "BM_BOOTSTRAP_DATABASE_URL is required for first-business bootstrap.");
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 2000, query_timeout: 5000 });
  pool.on("error", (error) => {
    console.error("BM database bootstrap idle pool error", { code: databaseErrorCode(error) });
  });
  return pool;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") {
    throw new BootstrapCliError("BMBOOTSTRAP_CONFIG", `${name} is required for first-business bootstrap.`);
  }
  return value;
}

function safeFailure(error) {
  const code = error instanceof BootstrapCliError ? error.code : databaseErrorCode(error);
  const message = code === "BM403" ? "First-business bootstrap is not authorized for the supplied verified owner email." :
    code === "BM409" ? "First-business bootstrap conflicts with existing bootstrap state." :
      code === "BM422" ? "First-business bootstrap input is invalid or incomplete." :
        code === "BMBOOTSTRAP_CONFIG" ? error.message :
          "First-business bootstrap failed.";
  return { status: "failed", code, message };
}

async function bootstrapFirstBusiness(pool, input) {
  const client = await pool.connect();
  let discard = false;
  const onError = (error) => {
    discard = true;
    console.error("BM database bootstrap transaction connection error", { code: databaseErrorCode(error) });
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_bootstrap_executor");
    await client.query(
      `SELECT bm.bootstrap_first_business(
        $1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::time,$10::time
      )`,
      [
        input.ownerEmail,
        input.legalName,
        input.displayName,
        input.locationName,
        input.addressText,
        input.timezone,
        input.currency,
        input.locationType,
        input.businessDayCutoff,
        input.pncWindowCutoff
      ]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
    client.off("error", onError);
  }
}

try {
  loadEnvironment();
  validateEnvironment(process.env);

  const input = {
    ownerEmail: required("FIRST_BUSINESS_OWNER_EMAIL"),
    legalName: required("FIRST_BUSINESS_LEGAL_NAME"),
    displayName: required("FIRST_BUSINESS_DISPLAY_NAME"),
    locationName: required("FIRST_BUSINESS_LOCATION_NAME"),
    addressText: required("FIRST_BUSINESS_ADDRESS"),
    timezone: required("FIRST_BUSINESS_TIMEZONE"),
    currency: required("FIRST_BUSINESS_CURRENCY"),
    locationType: process.env.FIRST_BUSINESS_LOCATION_TYPE?.trim() || "gas_station",
    businessDayCutoff: process.env.FIRST_BUSINESS_BUSINESS_DAY_CUTOFF?.trim() || "00:00",
    pncWindowCutoff: process.env.FIRST_BUSINESS_PNC_WINDOW_CUTOFF?.trim() || "22:00"
  };

  if (!["gas_station", "restaurant"].includes(input.locationType)) {
    throw new BootstrapCliError("BMBOOTSTRAP_CONFIG", "FIRST_BUSINESS_LOCATION_TYPE must be gas_station or restaurant.");
  }

  const databaseUrl = required("BM_BOOTSTRAP_DATABASE_URL");
  databaseAddress(databaseUrl, "BM_BOOTSTRAP_DATABASE_URL");
  const pool = createDatabasePool(databaseUrl);
  try {
    await bootstrapFirstBusiness(pool, input);
  } finally {
    await pool.end();
  }
  console.log("First-business bootstrap completed.");
} catch (error) {
  console.error(JSON.stringify(safeFailure(error)));
  process.exitCode = 1;
}
