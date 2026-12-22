import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool, createTenantFoundation, provisionIdentity, provisionTenantPrimaryOwner, resolvePolicyContext
} from "@bm/database";

// Security and performance review M5: a session with its business selected resolves in one policy transaction.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const tenant = randomUUID(), other = randomUUID(), location = randomUUID();
let owner = "", stranger = "";

const foundation = (tenantId: string, locationId: string, name: string) => createTenantFoundation(pool, { tenantId, legalEntityId: randomUUID(),
  locationId, tenantName: name, legalEntityName: `${name} entity`, locationName: `${name} station`, locationType: "gas_station",
  timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });

function counted() {
  let connects = 0, statements = 0;
  const wrapped = new Proxy(pool, { get(target, key, receiver) {
    if (key === "query") return (...args: unknown[]) => { statements += 1; return (target.query as (...a: unknown[]) => unknown)(...args); };
    if (key === "connect") return async () => {
      connects += 1;
      const client = await target.connect();
      const query = client.query.bind(client);
      (client as unknown as { query: unknown }).query = (...args: unknown[]) => { statements += 1; return (query as (...a: unknown[]) => unknown)(...args); };
      const release = client.release.bind(client);
      client.release = (error?: Error | boolean) => { (client as unknown as { query: unknown }).query = query; return release(error); };
      return client;
    };
    return Reflect.get(target, key, receiver);
  } }) as typeof pool;
  return { pool: wrapped, read: () => ({ connects, statements }) };
}

beforeAll(async () => {
  await foundation(tenant, location, "Synthetic policy");
  await foundation(other, randomUUID(), "Synthetic other");
  owner = await provisionIdentity(pool, { email: `policy-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  stranger = await provisionIdentity(pool, { email: `policy-${randomUUID()}@example.test`, name: "Synthetic stranger", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, owner);
  await provisionTenantPrimaryOwner(pool, other, stranger);
});
afterAll(async () => { await pool.end(); });

describe("policy context (M5)", () => {
  it("gives the same answer with and without a selected business", async () => {
    const selected = await resolvePolicyContext(pool, owner, { selectedTenantId: tenant });
    const sole = await resolvePolicyContext(pool, owner);
    expect(selected).toEqual(sole);
    expect(selected.tenantId).toBe(tenant);
    expect(selected.membership?.role).toBe("primary_owner");
    expect(selected.locations.map((item) => item.locationId)).toContain(location);
    expect(selected.grants.length).toBeGreaterThan(0);
  });

  it("uses one pooled connection and seven statements for a selected business", async () => {
    const probe = counted();
    await resolvePolicyContext(probe.pool, owner, { selectedTenantId: tenant });
    // identity (1) + BEGIN/SET ROLE, settings, membership, locations, grants, COMMIT (6)
    expect(probe.read()).toEqual({ connects: 1, statements: 7 });
  });

  it("still refuses a business the person does not belong to", async () => {
    await expect(resolvePolicyContext(pool, owner, { selectedTenantId: other })).rejects.toThrow(/not authorized/u);
    await expect(resolvePolicyContext(pool, owner, { selectedTenantId: randomUUID() })).rejects.toThrow(/not authorized/u);
  });
});
