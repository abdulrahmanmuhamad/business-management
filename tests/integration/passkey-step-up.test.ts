import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool, createTenantFoundation, provisionIdentity, provisionTenantPrimaryOwner, setLocationAmountLimit
} from "@bm/database";

// Review H1 (21 Dec 2026, migration 279): money and access changes need a passkey sign-in within the last 10 minutes.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "";

const GUARDED = ["bank_account_save", "manager_access_set", "cash_manager_access", "manager_invite_create", "accountant_invite",
  "create_user_enrollment_invitation", "rotate_user_enrollment_invitation", "set_location_amount_limit", "pay_set_rate",
  "set_employee_location_rate", "set_employee_location_rate_v1", "pay_record", "pay_record_range", "pay_record_operations"];

async function session(method: "email_otp" | "passkey", minutesAgo = 0): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours',$4,statement_timestamp()-make_interval(mins=>$5::int),$6)`,
  [id, ownerUser, randomUUID().replaceAll("-", ""), method, minutesAgo, tenant]);
  return id;
}

/**
 * Calls bm.<name>(session, NULL, …) as the web role. Returns "passkey_step_up" for the passkey refusal and "passed" when
 * the function's own checks answered (a business refusal of the empty request); a broken function (unknown table,
 * column or function) is returned as its SQLSTATE so it fails the test.
 */
async function call(name: string, sessionId: string, args: readonly unknown[] = []): Promise<string> {
  const arity = Number((await inspect.query<{ n: number }>(
    "SELECT p.pronargs AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = 'bm' AND p.proname = $1", [name])).rows[0]?.n);
  const values = [sessionId, ...args, ...Array<null>(Math.max(0, arity - 1 - args.length)).fill(null)];
  const client = await pool.connect();
  try {
    await client.query("BEGIN; SET LOCAL ROLE bm_app");
    await client.query(`SELECT bm.${name}(${values.map((_, index) => `$${index + 1}`).join(", ")})`, values);
    return "passed";
  } catch (error) {
    const { constraint, code } = error as { constraint?: string; code?: string };
    if (constraint === "passkey_step_up") return constraint;
    return code !== undefined && /^(?:42P01|42703|42883|42702|42804|42P18|0A000|XX000|25P02)$/u.test(code) ? `broken ${code}: ${(error as Error).message}` : "passed";
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}
const transfer = (sessionId: string, cents: number) =>
  call("cash_transfer", sessionId, [randomUUID(), location, "ones", null, location, "weekend", null, cents]);

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic step-up", legalEntityName: "Synthetic entity",
    locationName: "Step-up station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `stepup-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("passkey step-up for money and access changes", () => {
  it("refuses every guarded change from an email-code sign-in", async () => {
    const email = await session("email_otp");
    for (const name of GUARDED) expect(await call(name, email), name).toBe("passkey_step_up");
  });

  it("lets a passkey sign-in from the last 10 minutes through, and not an older one", async () => {
    const fresh = await session("passkey", 2), stale = await session("passkey", 11);
    for (const name of GUARDED) {
      expect(await call(name, fresh), name).toBe("passed");
      expect(await call(name, stale), name).toBe("passkey_step_up");
    }
  });

  it("saves a change after a passkey sign-in", async () => {
    const saved = await setLocationAmountLimit(pool, { sessionId: await session("passkey"), locationId: location, minorUnits: "50000", expectedVersion: 0 });
    expect(saved).toEqual(expect.objectContaining({ large_amount_minor_units: "50000" }));
    await expect(setLocationAmountLimit(pool, { sessionId: await session("email_otp"), locationId: location, minorUnits: "60000", expectedVersion: 1 }))
      .rejects.toEqual(expect.objectContaining({ code: "BM403", constraint: "passkey_step_up" }));
  });

  it("asks for a passkey only for cash transfers above the station's large-amount limit", async () => {
    const email = await session("email_otp");
    // The limit is $500 after the test above (the default is $2,000).
    expect(await transfer(email, 50_000)).toBe("passed");
    expect(await transfer(email, 50_001)).toBe("passkey_step_up");
    expect(await transfer(await session("passkey"), 50_001)).toBe("passed");
  });

  it("keeps the unchecked originals away from the web role", async () => {
    const { rows } = await inspect.query<{ name: string; allowed: boolean; wrapper: boolean }>(
      `SELECT p.proname AS name, has_function_privilege('bm_app', p.oid, 'EXECUTE') AS allowed,
              has_function_privilege('bm_app', (SELECT w.oid FROM pg_proc w WHERE w.pronamespace = p.pronamespace
                AND w.proname = left(p.proname, -length('_unchecked'))), 'EXECUTE') AS wrapper
         FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
        WHERE s.nspname = 'bm' AND p.proname LIKE '%\\_unchecked' ORDER BY 1`);
    expect(rows.map((row) => row.name)).toEqual([...GUARDED, "cash_transfer"].map((name) => `${name}_unchecked`).sort());
    for (const row of rows) { expect(row.allowed, row.name).toBe(false); expect(row.wrapper, row.name).toBe(true); }
  });
});
