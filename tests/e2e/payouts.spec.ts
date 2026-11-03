import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { createDatabasePool, createTenantFoundation, provisionIdentity,
  provisionTenantPrimaryOwner } from "../../packages/database/dist/index.js";

async function signIn(page: Page, request: APIRequestContext, email: string) {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send one-time code" }).click();
  await expect(page.getByText("A one-time code was sent")).toBeVisible();
  const captured = await request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` }
  });
  expect(captured.status()).toBe(200);
  const { otp } = await captured.json() as { otp: string };
  await page.getByLabel("One-time code").fill(otp);
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await expect(page).not.toHaveURL(/\/sign-in$/u);
}

const headers = (key = randomUUID()) => ({ origin: "http://localhost:3100",
  "content-type": "application/json", "idempotency-key": key, "x-bm-confirm-large-amount": "yes" });

test("BM-013 payout and permanent-vendor six-route API journey", async ({ page, request }) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (databaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
  const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
  const email = `e2e-bm013-${randomUUID()}@example.invalid`;
  const pool = createDatabasePool(databaseUrl);
  try {
    await createTenantFoundation(pool, { tenantId, tenantName: "Synthetic BM-013 API tenant",
      legalEntityId, legalEntityName: "Synthetic BM-013 API entity", locationId,
      locationName: "Synthetic BM-013 API location", locationType: "gas_station",
      timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00" });
    const userId = await provisionIdentity(pool, { email, name: "Synthetic BM-013 API owner", emailVerified: true });
    await provisionTenantPrimaryOwner(pool, tenantId, userId);
  } finally { await pool.end(); }

  const payouts = `/api/v1/locations/${locationId}/payouts`;
  const vendors = `/api/v1/locations/${locationId}/vendors`;
  expect((await request.get(`${vendors}?limit=1`)).status()).toBe(401);
  await signIn(page, request, email);

  expect((await page.request.post(vendors, { headers: { "content-type": "application/json",
    "idempotency-key": randomUUID() }, data: { name: "Denied", location_ids: [locationId] } })).status()).toBe(403);
  expect((await page.request.post(vendors, { headers: headers(), data: {
    name: "Bad", location_ids: [locationId], normalized_name: "bad" } })).status()).toBe(422);
  const vendorKey = randomUUID();
  const vendorResponse = await page.request.post(vendors, { headers: headers(vendorKey),
    data: { name: " API Vendor ", location_ids: [locationId] } });
  expect(vendorResponse.status()).toBe(201);
  expect(vendorResponse.headers()["cache-control"]).toContain("no-store");
  const vendor = await vendorResponse.json() as Record<string, unknown>;
  expect(Object.keys(vendor)).toEqual(["id", "version", "name", "location_bindings"]);
  expect(vendor).toMatchObject({ name: "API Vendor", location_bindings: [{ location_id: locationId }] });
  expect(vendor).not.toHaveProperty("normalized_name");
  expect((await page.request.post(vendors, { headers: headers(vendorKey),
    data: { name: " API Vendor ", location_ids: [locationId] } })).status()).toBe(201);
  const vendorReplayConflict = await page.request.post(vendors, { headers: headers(vendorKey),
    data: { name: "Changed", location_ids: [locationId] } });
  expect(vendorReplayConflict.status()).toBe(409);
  expect(await vendorReplayConflict.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  const duplicate = await page.request.post(vendors, { headers: headers(),
    data: { name: " api   vendor ", location_ids: [locationId] } });
  expect(duplicate.status()).toBe(409);
  expect(await duplicate.json()).toMatchObject({ code: "STATE_CONFLICT" });
  const vendorList = await (await page.request.get(`${vendors}?limit=1`)).json() as Record<string, unknown>;
  expect(Object.keys(vendorList)).toEqual(["items", "next_cursor"]);
  expect((await page.request.get(`${vendors}/${String(vendor.id)}`)).status()).toBe(200);
  expect((await page.request.get(`${vendors}/${randomUUID()}`)).status()).toBe(404);

  const payoutBody = { occurred_at: new Date().toISOString(), shift_assignment_id: null, method: "Check",
    purpose: "Vendor", amount: { currency: "USD", minor_units: "9007199254740993" },
    vendor_id: vendor.id, invoice_number: "INV-E2E" };
  expect((await page.request.post(payouts, { headers: headers(), data: { ...payoutBody,
    tenant_id: tenantId } })).status()).toBe(422);
  expect((await page.request.post(payouts, { headers: headers(), data: { ...payoutBody,
    method: "Cash", check_number: "1" } })).status()).toBe(422);
  const key = randomUUID();
  const payoutResponse = await page.request.post(payouts, { headers: headers(key), data: payoutBody });
  expect(payoutResponse.status()).toBe(201);
  expect(payoutResponse.headers()["cache-control"]).toContain("no-store");
  const payout = await payoutResponse.json() as Record<string, unknown>;
  expect(payout).toMatchObject({ location_id: locationId, purpose: "Vendor",
    amount: { currency: "USD", minor_units: "9007199254740993" }, projection: "authorized" });
  expect((await page.request.post(payouts, { headers: headers(key), data: payoutBody })).status()).toBe(201);
  expect((await page.request.post(payouts, { headers: headers(key), data: { ...payoutBody,
    invoice_number: "CHANGED" } })).status()).toBe(409);
  const businessDate = String(payout.business_date);
  const pageResponse = await page.request.get(`${payouts}?business_date=${businessDate}&limit=1`);
  expect(pageResponse.status()).toBe(200);
  const payoutPage = await pageResponse.json() as Record<string, unknown>;
  expect(Object.keys(payoutPage)).toEqual(["items", "next_cursor"]);
  expect(payoutPage).not.toHaveProperty("count");
  expect((await page.request.get(`${payouts}/${String(payout.id)}`)).status()).toBe(200);
  expect((await page.request.get(`${payouts}/${randomUUID()}`)).status()).toBe(404);
  expect((await page.request.get(`${payouts}?business_date=${businessDate}&extra=true`)).status()).toBe(400);
  for (const cursor of ["", "x", "x".repeat(2001)]) {
    const response = await page.request.get(`${payouts}?business_date=${businessDate}&cursor=${encodeURIComponent(cursor)}`);
    expect(response.status()).toBe(400);
  }
  expect((await page.request.post(payouts, { headers: { ...headers(), "content-type": "text/plain" },
    data: JSON.stringify(payoutBody) })).status()).toBe(400);
  const malformed = await page.request.post(payouts, { headers: headers(), data: Buffer.from("{") });
  expect(malformed.status()).toBe(400);
  const malformedBody = await malformed.json() as Record<string, unknown>;
  expect(malformedBody).toMatchObject({ code: "INVALID_REQUEST" });
  expect(malformedBody.request_id).toEqual(expect.any(String));
  expect((await page.request.post(payouts, { headers: { ...headers(), "idempotency-key": "x".repeat(129) },
    data: payoutBody })).status()).toBe(400);
  expect((await page.request.post(payouts, { headers: headers(), data: { ...payoutBody,
    amount: { currency: "USD", minor_units: "9223372036854775808" } } })).status()).toBe(422);
});
