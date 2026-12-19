import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  createDatabasePool,
  createTenantFoundation,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  withTenantTransaction
} from "../../packages/database/dist/index.js";

const safeDropKeys = [
  "amount", "business_date", "category", "correction_deadline_at", "created_at", "economic_event_id",
  "editable_until", "evidence_ids", "id", "is_active_for_operational_totals", "location_id", "notes",
  "occurred_at", "original_author_id", "pnc_day", "pnc_day_chosen", "pnc_machine_id", "revision_id", "revision_number",
  "shift_assignment_id", "source_kind", "status", "tenant_id", "updated_at", "version"
] as const;

async function signInWithOtp(page: Page, request: APIRequestContext, email: string): Promise<void> {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send one-time code" }).click();
  await expect(page.getByText("A one-time code was sent")).toBeVisible();
  const captured = await request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` }
  });
  expect(captured.status()).toBe(200);
  const payload = await captured.json() as { otp: string };
  await page.getByLabel("One-time code").fill(payload.otp);
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await expect(page).not.toHaveURL(/\/sign-in$/u);
}

function mutationHeaders(key: string) {
  return {
    origin: "http://localhost:3100",
    "content-type": "application/json",
    "idempotency-key": key
  };
}

test("BM-012 Safe Drop API journey is strict, private, idempotent, and snapshot coherent", async ({
  page,
  request
}) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (databaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const otherLocationId = randomUUID();
  const machineId = randomUUID();
  const ownerEmail = `e2e-bm012-owner-${randomUUID()}@example.invalid`;
  const pool = createDatabasePool(databaseUrl);
  try {
    await createTenantFoundation(pool, {
      tenantId,
      tenantName: "Synthetic BM-012 browser tenant",
      legalEntityId,
      legalEntityName: "Synthetic BM-012 browser entity",
      locationId,
      locationName: "Synthetic BM-012 browser location",
      locationType: "gas_station",
      timezone: "America/New_York",
      currency: "USD",
      currencyPrecision: 2,
      pncWindowCutoff: "22:00:00",
      businessDayCutoff: "04:00:00"
    });
    await withTenantTransaction(pool, tenantId, async (client) => {
      await client.query(
        `INSERT INTO bm.locations
           (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
            currency_precision,pnc_window_cutoff,business_day_cutoff)
         VALUES ($1,$2,$3,'Synthetic BM-012 other','restaurant','America/New_York',
                 'USD',2,'22:00','04:00')`,
        [tenantId, otherLocationId, legalEntityId]
      );
      await client.query(
        `INSERT INTO bm.pnc_machines
           (tenant_id,id,location_id,label,external_reference,active_from)
         VALUES ($1,$2,$3,'Synthetic browser PNC','e2e-bm012','2020-01-01T00:00:00Z')`,
        [tenantId, machineId, locationId]
      );
    });
    const ownerId = await provisionIdentity(pool, {
      email: ownerEmail,
      name: "Synthetic BM-012 browser owner",
      emailVerified: true
    });
    await provisionTenantPrimaryOwner(pool, tenantId, ownerId);
  } finally {
    await pool.end();
  }

  await signInWithOtp(page, request, ownerEmail);
  const endpoint = `/api/v1/locations/${locationId}/safe-drops`;
  const pncBody = {
    occurred_at: "2026-09-18T02:30:00Z",
    shift_assignment_id: null,
    category: "PNC Safe",
    amount: { currency: "USD", minor_units: "90000" },
    pnc_machine_id: machineId
  };

  expect((await request.get(`${endpoint}?business_date=2026-09-17`)).status()).toBe(401);
  expect((await page.request.post(endpoint, {
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    data: pncBody
  })).status()).toBe(403);
  expect((await page.request.post(endpoint, {
    headers: { origin: "http://localhost:3100", "content-type": "application/json" },
    data: pncBody
  })).status()).toBe(400);
  expect((await page.request.post(endpoint, {
    headers: mutationHeaders(randomUUID()),
    data: { ...pncBody, tenant_id: tenantId, original_author_id: randomUUID() }
  })).status()).toBe(400);
  expect((await page.request.post(endpoint, {
    headers: mutationHeaders(randomUUID()),
    data: { ...pncBody, pnc_machine_id: "invalid-identity" }
  })).status()).toBe(400);

  const createKey = `e2e-bm012-create-${randomUUID()}`;
  const createdResponse = await page.request.post(endpoint, {
    headers: mutationHeaders(createKey),
    data: pncBody
  });
  expect(createdResponse.status()).toBe(201);
  expect(createdResponse.headers()["cache-control"]).toContain("private");
  expect(createdResponse.headers()["cache-control"]).toContain("no-store");
  const created = await createdResponse.json() as Record<string, unknown>;
  expect(Object.keys(created).sort()).toEqual([...safeDropKeys].sort());
  expect(created).toMatchObject({
    tenant_id: tenantId,
    location_id: locationId,
    business_date: "2026-09-17",
    category: "PNC Safe",
    amount: { currency: "USD", minor_units: "90000" },
    pnc_machine_id: machineId,
    source_kind: "manual",
    status: "active"
  });
  expect(created).not.toHaveProperty("original_author_kind");
  expect(created).not.toHaveProperty("support_grant_id");
  expect(created).not.toHaveProperty("machine_label");

  const replay = await page.request.post(endpoint, {
    headers: mutationHeaders(createKey),
    data: pncBody
  });
  expect(replay.status()).toBe(201);
  expect(await replay.json()).toEqual(created);
  expect((await page.request.post(endpoint, {
    headers: mutationHeaders(createKey),
    data: { ...pncBody, amount: { currency: "USD", minor_units: "90001" } }
  })).status()).toBe(409);
  expect((await page.request.post(endpoint, {
    headers: mutationHeaders(randomUUID()),
    data: { ...pncBody, amount: { currency: "USD", minor_units: "9223372036854775808" } }
  })).status()).toBe(422);

  for (const [category, minorUnits] of [
    ["Reg Safe", "50000"],
    ["Liquid Cash", "20000"]
  ] as const) {
    const response = await page.request.post(endpoint, {
      headers: mutationHeaders(randomUUID()),
      data: {
        occurred_at: "2026-09-18T02:30:00Z",
        shift_assignment_id: null,
        category,
        amount: { currency: "USD", minor_units: minorUnits },
        pnc_machine_id: null
      }
    });
    expect(response.status()).toBe(201);
  }

  for (const query of ["", "?business_date=2026-9-17", "?business_date=2026-09-17&limit=0",
    "?business_date=2026-09-17&limit=101", "?business_date=2026-09-17&extra=true"]) {
    expect((await page.request.get(`${endpoint}${query}`)).status()).toBe(400);
  }
  const firstResponse = await page.request.get(`${endpoint}?business_date=2026-09-17&limit=1`);
  expect(firstResponse.status()).toBe(200);
  expect(firstResponse.headers()["cache-control"]).toContain("private");
  const first = await firstResponse.json() as {
    items: Record<string, unknown>[];
    next_cursor: string | null;
    safe_drop_totals: Record<string, unknown>;
  };
  expect(Object.keys(first).sort()).toEqual(["items", "next_cursor", "safe_drop_totals"]);
  expect(first.items).toHaveLength(1);
  expect(first.next_cursor).not.toBeNull();
  expect(Object.keys(first.safe_drop_totals).sort()).toEqual([
    "as_of", "business_date", "liquid_cash", "pnc_safe", "reg_safe", "snapshot_id", "total"
  ]);
  expect(first.safe_drop_totals).toMatchObject({
    business_date: "2026-09-17",
    pnc_safe: { currency: "USD", minor_units: "90000" },
    reg_safe: { currency: "USD", minor_units: "50000" },
    liquid_cash: { currency: "USD", minor_units: "20000" },
    total: { currency: "USD", minor_units: "160000" }
  });

  const cursor = first.next_cursor ?? "";
  const secondResponse = await page.request.get(
    `${endpoint}?business_date=2026-09-17&cursor=${encodeURIComponent(cursor)}`
  );
  expect(secondResponse.status()).toBe(200);
  const second = await secondResponse.json() as typeof first;
  expect(second.items).toHaveLength(1);
  expect(second.safe_drop_totals).toEqual(first.safe_drop_totals);
  expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
  const tampered = `${cursor.slice(0, -1)}${cursor.endsWith("A") ? "B" : "A"}`;
  expect((await page.request.get(
    `${endpoint}?business_date=2026-09-17&cursor=${encodeURIComponent(tampered)}`
  )).status()).toBe(400);

  const recordId = String(created.id);
  const detail = await page.request.get(`${endpoint}/${recordId}`);
  expect(detail.status()).toBe(200);
  const detailed = await detail.json() as Record<string, unknown>;
  expect(detailed).toEqual({
    ...created,
    capabilities: { can_cancel: true, can_correct: true }
  });
  expect((await page.request.get(`${endpoint}/${randomUUID()}`)).status()).toBe(404);
  expect((await page.request.get(
    `/api/v1/locations/${otherLocationId}/safe-drops/${recordId}`
  )).status()).toBe(404);
});
