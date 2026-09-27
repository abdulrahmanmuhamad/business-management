import { bootstrapFirstBusiness, createDatabasePool, databaseErrorCode } from "../packages/database/src/index.ts";
import { loadEnvironment, validateEnvironment } from "./environment.mjs";

loadEnvironment();
validateEnvironment(process.env);

function required(name) {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") throw new Error(`${name} is required for first-business bootstrap.`);
  return value;
}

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
  throw new Error("FIRST_BUSINESS_LOCATION_TYPE must be gas_station or restaurant.");
}

const databaseUrl = required("DATABASE_URL");
const pool = createDatabasePool(databaseUrl);
try {
  const result = await bootstrapFirstBusiness(pool, input);
  console.log(JSON.stringify({
    status: "completed",
    tenant_id: result.tenant_id,
    legal_entity_id: result.legal_entity_id,
    location_id: result.location_id,
    owner_user_id: result.owner_user_id,
    owner_membership_id: result.owner_membership_id
  }, null, 2));
} catch (error) {
  const code = databaseErrorCode(error);
  const message = code === "BM403" ? "First-business bootstrap is not authorized for the supplied verified owner email." :
    code === "BM409" ? "First-business bootstrap conflicts with existing bootstrap state." :
      code === "BM422" ? "First-business bootstrap input is invalid or incomplete." :
        "First-business bootstrap failed.";
  console.error(JSON.stringify({ status: "failed", code, message }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
