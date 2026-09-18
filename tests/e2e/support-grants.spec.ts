import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  createDatabasePool,
  createTenantFoundation,
  provisionIdentity,
  provisionTenantPrimaryOwner
} from "../../packages/database/dist/index.js";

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

test("BM-011 request, approval, extension, and revocation use the frozen HTTP contracts", async ({
  browser,
  request
}) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  const migrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
  if (databaseUrl === undefined || migrationDatabaseUrl === undefined) {
    throw new Error("BM-011 browser test requires isolated test database URLs.");
  }
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const ownerEmail = `e2e-support-owner-${randomUUID()}@example.invalid`;
  const administratorEmail = `e2e-support-admin-${randomUUID()}@example.invalid`;
  const pool = createDatabasePool(databaseUrl);
  let ownerUserId: string;
  let administratorUserId: string;
  try {
    await createTenantFoundation(pool, {
      tenantId,
      tenantName: "Synthetic support browser tenant",
      legalEntityId,
      legalEntityName: "Synthetic support browser entity",
      locationId,
      locationName: "Synthetic support browser location",
      locationType: "gas_station",
      timezone: "America/New_York",
      currency: "USD",
      currencyPrecision: 2,
      pncWindowCutoff: "22:00:00",
      businessDayCutoff: "04:00:00"
    });
    ownerUserId = await provisionIdentity(pool, {
      email: ownerEmail,
      name: "Synthetic support owner",
      emailVerified: true
    });
    await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
    administratorUserId = await provisionIdentity(pool, {
      email: administratorEmail,
      name: "Synthetic support administrator",
      emailVerified: true
    });
    await pool.query(
      "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)",
      [administratorUserId]
    );
  } finally {
    await pool.end();
  }

  const administratorContext = await browser.newContext();
  const ownerContext = await browser.newContext();
  try {
    const administratorPage = await administratorContext.newPage();
    const ownerPage = await ownerContext.newPage();
    const startsAt = new Date(Date.now() - 60_000).toISOString();
    const endsAt = new Date(Date.now() + 600_000).toISOString();
    const requestKey = `e2e-support-request-${randomUUID()}`;
    const requestBody = {
      administrator_id: administratorUserId,
      location_ids: [locationId],
      actions: ["view", "export"],
      fields: ["name"],
      starts_at: startsAt,
      ends_at: endsAt,
      notes: "Browser support request",
      mode: "READ_ONLY",
      record_types: ["locations"]
    };
    const unauthenticated = await request.post("/api/v1/support-grants", {
      headers: mutationHeaders(randomUUID()),
      data: requestBody
    });
    expect(unauthenticated.status()).toBe(401);

    await signInWithOtp(administratorPage, request, administratorEmail);
    const badOrigin = await administratorPage.request.post("/api/v1/support-grants", {
      headers: { ...mutationHeaders(randomUUID()), origin: "https://cross-origin.example" },
      data: requestBody
    });
    expect(badOrigin.status()).toBe(403);
    const wrongContentType = await administratorPage.request.post("/api/v1/support-grants", {
      headers: {
        origin: "http://localhost:3100",
        "content-type": "text/plain",
        "idempotency-key": randomUUID()
      },
      data: JSON.stringify(requestBody)
    });
    expect(wrongContentType.status()).toBe(400);
    const malformed = await administratorPage.request.post("/api/v1/support-grants", {
      headers: mutationHeaders(randomUUID()),
      data: "{"
    });
    expect(malformed.status()).toBe(400);
    const unknownField = await administratorPage.request.post("/api/v1/support-grants", {
      headers: mutationHeaders(randomUUID()),
      data: { ...requestBody, tenant_id: tenantId }
    });
    expect(unknownField.status()).toBe(400);
    const invalidUuid = await administratorPage.request.post("/api/v1/support-grants", {
      headers: mutationHeaders(randomUUID()),
      data: { ...requestBody, administrator_id: "not-a-uuid" }
    });
    expect(invalidUuid.status()).toBe(400);
    const invalidEnum = await administratorPage.request.post("/api/v1/support-grants", {
      headers: mutationHeaders(randomUUID()),
      data: { ...requestBody, mode: "IMPERSONATE" }
    });
    expect(invalidEnum.status()).toBe(400);
    const missingIdempotencyKey = await administratorPage.request.post("/api/v1/support-grants", {
      headers: { origin: "http://localhost:3100", "content-type": "application/json" },
      data: requestBody
    });
    expect(missingIdempotencyKey.status()).toBe(400);

    const legacyGrantId = randomUUID();
    const legacyInspector = createDatabasePool(migrationDatabaseUrl);
    let administratorSessionId: string;
    try {
      await legacyInspector.query(
        `INSERT INTO bm.support_grants
         (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
          starts_at,ends_at,status,requested_by_user_id,scope_contract_version)
         VALUES ($1,$2,$3,'READ_ONLY',ARRAY[$4]::uuid[],ARRAY['about'],ARRAY['view'],ARRAY['*'],
          statement_timestamp()-interval '1 minute',statement_timestamp()+interval '1 hour',
          'rejected',$3,0)`,
        [tenantId, legacyGrantId, administratorUserId, locationId]
      );
      administratorSessionId = String((await legacyInspector.query<{ id: string }>(
        "SELECT id FROM bm_auth.sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
        [administratorUserId]
      )).rows[0]?.id);
    } finally {
      await legacyInspector.end();
    }
    const rejectedSelection = await administratorPage.request.post("/api/v1/session/support-grant", {
      headers: { origin: "http://localhost:3100", "content-type": "application/json" },
      data: { tenantId, grantId: legacyGrantId }
    });
    expect(rejectedSelection.status()).toBe(404);
    const selectedLegacyInspector = createDatabasePool(migrationDatabaseUrl);
    try {
      await selectedLegacyInspector.query(
        `UPDATE bm_auth.sessions SET selected_tenant_id=$1,selected_support_grant_id=$2
          WHERE id=$3 AND user_id=$4`,
        [tenantId, legacyGrantId, administratorSessionId, administratorUserId]
      );
      const deniedBusinessRead = await administratorPage.request.get(
        `/api/v1/locations/${locationId}/about`
      );
      expect(deniedBusinessRead.status()).toBe(401);
      expect(await deniedBusinessRead.json()).toEqual({ error: "unauthenticated" });
      await selectedLegacyInspector.query(
        `UPDATE bm_auth.sessions SET selected_tenant_id=NULL,selected_support_grant_id=NULL
          WHERE id=$1 AND user_id=$2`,
        [administratorSessionId, administratorUserId]
      );
    } finally {
      await selectedLegacyInspector.end();
    }

    const requestedResponse = await administratorPage.request.post("/api/v1/support-grants", {
      headers: mutationHeaders(requestKey),
      data: requestBody
    });
    expect(requestedResponse.status()).toBe(200);
    const requested = await requestedResponse.json() as Record<string, unknown>;
    expect(Object.keys(requested).sort()).toEqual([
      "actions", "administrator_id", "approved_by", "ends_at", "fields", "id",
      "location_ids", "mode", "notes", "record_types", "starts_at", "state", "version"
    ]);
    expect(requested).toMatchObject({
      version: 1,
      administrator_id: administratorUserId,
      location_ids: [locationId],
      state: "requested",
      approved_by: null,
      mode: "READ_ONLY",
      record_types: ["locations"]
    });
    const replayResponse = await administratorPage.request.post("/api/v1/support-grants", {
      headers: mutationHeaders(requestKey),
      data: requestBody
    });
    expect(replayResponse.status()).toBe(200);
    expect(await replayResponse.json()).toEqual(requested);
    for (let attempt = 2; attempt < 30; attempt += 1) {
      const withinLimit = await administratorPage.request.post("/api/v1/support-grants", {
        headers: mutationHeaders(requestKey),
        data: requestBody
      });
      expect(withinLimit.status()).toBe(200);
    }
    const rateLimited = await administratorPage.request.post("/api/v1/support-grants", {
      headers: mutationHeaders(requestKey),
      data: requestBody
    });
    expect(rateLimited.status()).toBe(429);
    expect(rateLimited.headers()["retry-after"]).toBeDefined();

    await signInWithOtp(ownerPage, request, ownerEmail);
    const inspector = createDatabasePool(migrationDatabaseUrl);
    try {
      await inspector.query(
        `UPDATE bm_auth.sessions SET auth_method='passkey'
          WHERE id=(SELECT id FROM bm_auth.sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1)`,
        [ownerUserId]
      );
    } finally {
      await inspector.end();
    }
    const invalidGrantId = await ownerPage.request.post(
      "/api/v1/support-grants/not-a-uuid/approval",
      {
        headers: mutationHeaders(randomUUID()),
        data: {
          expected_version: 1,
          starts_at: startsAt,
          ends_at: endsAt,
          actions: ["view"],
          fields: ["name"],
          mode: "READ_ONLY",
          record_types: ["locations"]
        }
      }
    );
    expect(invalidGrantId.status()).toBe(400);
    const approvalResponse = await ownerPage.request.post(
      `/api/v1/support-grants/${String(requested.id)}/approval`,
      {
        headers: mutationHeaders(`e2e-support-approve-${randomUUID()}`),
        data: {
          expected_version: 1,
          starts_at: startsAt,
          ends_at: endsAt,
          actions: ["view"],
          fields: ["name"],
          mode: "READ_ONLY",
          record_types: ["locations"]
        }
      }
    );
    expect(approvalResponse.status()).toBe(200);
    const approved = await approvalResponse.json() as Record<string, unknown>;
    expect(approved).toMatchObject({
      id: requested.id,
      version: 2,
      state: "approved",
      approved_by: ownerUserId,
      actions: ["view"]
    });

    const extensionStart = new Date(Date.parse(endsAt) + 1000).toISOString();
    const extensionEnd = new Date(Date.parse(endsAt) + 600_000).toISOString();
    const extensionResponse = await ownerPage.request.post(
      `/api/v1/support-grants/${String(requested.id)}/approval`,
      {
        headers: mutationHeaders(`e2e-support-extension-${randomUUID()}`),
        data: {
          expected_version: 2,
          starts_at: extensionStart,
          ends_at: extensionEnd,
          actions: ["view"],
          fields: ["name"],
          mode: "READ_ONLY",
          record_types: ["locations"]
        }
      }
    );
    expect(extensionResponse.status()).toBe(200);
    const extension = await extensionResponse.json() as Record<string, unknown>;
    expect(extension).toMatchObject({ version: 1, state: "approved", approved_by: ownerUserId });
    expect(extension.id).not.toBe(requested.id);

    const revokeResponse = await ownerPage.request.post(
      `/api/v1/support-grants/${String(extension.id)}/revoke`,
      {
        headers: mutationHeaders(`e2e-support-revoke-${randomUUID()}`),
        data: { expected_version: 1, notes: "Browser support completed" }
      }
    );
    expect(revokeResponse.status()).toBe(200);
    const revoked = await revokeResponse.json() as Record<string, unknown>;
    expect(Object.keys(revoked).sort()).toEqual(["id", "request_id", "status", "version"]);
    expect(revoked).toMatchObject({ id: extension.id, version: 2, status: "cancelled" });
  } finally {
    await Promise.all([administratorContext.close(), ownerContext.close()]);
  }
});
