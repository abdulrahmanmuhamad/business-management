import { createHmac, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { expect, test } from "@playwright/test";
import { addTenantMembership } from "../../packages/database/dist/index.js";
import {
  actorContext,
  createExpiredSessionActor,
  createHttpTenant,
  createTenantActor,
  expectErrorEnvelope,
  grantOperations,
  inspectionPool,
  mutationHeaders,
  ownerExpenseBody,
  runtimePool,
  type HttpActor
} from "./bm013-http-helpers.js";

function cookieHeader(actor: HttpActor): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (secret === undefined) throw new Error("BETTER_AUTH_SECRET is required.");
  const signature = createHmac("sha256", secret).update(actor.sessionToken).digest("base64");
  return `bm.session_token=${actor.sessionToken}.${signature}`;
}

function exactJsonBytes(size: number): string {
  const prefix = "{\"padding\":\"";
  const suffix = "\"}";
  return prefix + "x".repeat(size - Buffer.byteLength(prefix) - Buffer.byteLength(suffix)) + suffix;
}

async function chunkedPost(path: string, actor: HttpActor, body: string): Promise<{
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "localhost",
      port: 3100,
      path,
      method: "POST",
      headers: {
        origin: "http://localhost:3100",
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
        cookie: cookieHeader(actor),
        "transfer-encoding": "chunked"
      }
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    request.on("error", reject);
    const midpoint = Math.floor(body.length / 2);
    request.write(body.slice(0, midpoint));
    request.write(body.slice(midpoint));
    request.end();
  });
}

test.describe("BM-013 running-HTTP controls", () => {
  test("HTTP-CONTROL-01 enforces authentication, origin, content type, body size, JSON, and idempotency headers", async ({ browser, request }) => {
    const runtime = runtimePool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm013-http-controls");
      const actor = await createTenantActor(runtime, target, "manager", [target.locations[0]], "control-manager");
      await grantOperations(runtime, target, actor, target.locations[0], ["create", "view"]);
      const expired = await createExpiredSessionActor(runtime, target, "control-expired");
      const context = await actorContext(browser, actor);
      const expiredContext = await actorContext(browser, expired);
      contexts.push(context, expiredContext);
      const url = `/api/v1/locations/${target.locations[0]}/payouts`;
      await expectErrorEnvelope(await request.post(url, {
        headers: mutationHeaders(), data: ownerExpenseBody()
      }), 401, "UNAUTHENTICATED");
      await expectErrorEnvelope(await expiredContext.request.post(url, {
        headers: mutationHeaders(), data: ownerExpenseBody()
      }), 401, "UNAUTHENTICATED");
      await expectErrorEnvelope(await context.request.post(url, {
        headers: { ...mutationHeaders(), origin: "https://cross-origin.example" }, data: ownerExpenseBody()
      }), 403, "FORBIDDEN");
      await expectErrorEnvelope(await context.request.post(url, {
        headers: { ...mutationHeaders(), "sec-fetch-site": "cross-site" }, data: ownerExpenseBody()
      }), 403, "FORBIDDEN");

      for (const contentType of ["application/json", "application/json; charset=utf-8", "APPLICATION/JSON;CHARSET=UTF-8"]) {
        const response = await context.request.post(url, {
          headers: { ...mutationHeaders(), "content-type": contentType }, data: ownerExpenseBody()
        });
        expect(response.status(), contentType).toBe(201);
        expect(response.headers()["cache-control"]).toContain("no-store");
        expect(response.headers().pragma).toBe("no-cache");
      }
      for (const contentType of ["text/plain", "application/problem+json", "application/json; charset=iso-8859-1"]) {
        await expectErrorEnvelope(await context.request.post(url, {
          headers: { ...mutationHeaders(), "content-type": contentType },
          data: JSON.stringify(ownerExpenseBody())
        }), 400, "INVALID_REQUEST");
      }
      await expectErrorEnvelope(await context.request.post(url, {
        headers: { origin: "http://localhost:3100", "content-type": "application/json" },
        data: ownerExpenseBody()
      }), 400, "INVALID_REQUEST");
      const maxKey = "k".repeat(128);
      expect((await context.request.post(url, {
        headers: mutationHeaders(maxKey), data: ownerExpenseBody()
      })).status()).toBe(201);
      await expectErrorEnvelope(await context.request.post(url, {
        headers: mutationHeaders("k".repeat(129)), data: ownerExpenseBody()
      }), 400, "INVALID_REQUEST");
      await expectErrorEnvelope(await context.request.post(url, {
        headers: mutationHeaders(), data: Buffer.from("{")
      }), 400, "INVALID_REQUEST");

      const exact = exactJsonBytes(65_536);
      expect(Buffer.byteLength(exact)).toBe(65_536);
      await expectErrorEnvelope(await context.request.post(url, {
        headers: mutationHeaders(), data: exact
      }), 422, "INVALID_FIELDS");
      const oversized = exactJsonBytes(65_537);
      expect(Buffer.byteLength(oversized)).toBe(65_537);
      await expectErrorEnvelope(await context.request.post(url, {
        headers: mutationHeaders(), data: oversized
      }), 400, "INVALID_REQUEST");
      const chunked = await chunkedPost(url, actor, exactJsonBytes(70_000));
      expect(chunked.status).toBe(400);
      expect(JSON.parse(chunked.body)).toEqual({
        code: "INVALID_REQUEST", request_id: expect.any(String), message: expect.any(String)
      });
      expect(String(chunked.headers["cache-control"])).toContain("no-store");
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
    }
  });

  test("HTTP-CONTROL-02 rate limits payout and vendor mutations with actor/tenant/operation isolation", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm013-http-rate");
      const foreign = await createHttpTenant(runtime, "bm013-http-rate-foreign");
      const limited = await createTenantActor(runtime, target, "manager", [target.locations[0]], "rate-limited");
      const otherActor = await createTenantActor(runtime, target, "manager", [target.locations[0]], "rate-other-actor");
      for (const actor of [limited, otherActor]) {
        await grantOperations(runtime, target, actor, target.locations[0], ["create", "manage_settings"]);
      }
      if (limited.membershipId === undefined) throw new Error("Rate-limit actor membership missing.");
      await addTenantMembership(runtime, {
        tenantId: foreign.tenantId,
        actorUserId: foreign.owner.userId,
        subjectUserId: limited.userId,
        role: "partner",
        idempotencyKey: randomUUID()
      });
      const foreignSessionId = randomUUID();
      const foreignToken = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
      await runtime.query(
        `INSERT INTO bm_auth.sessions
           (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
         VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
        [foreignSessionId, limited.userId, foreignToken, foreign.tenantId]
      );
      const limitedContext = await actorContext(browser, limited);
      const otherActorContext = await actorContext(browser, otherActor);
      const otherTenantContext = await actorContext(browser, {
        ...limited, sessionId: foreignSessionId, sessionToken: foreignToken
      });
      contexts.push(limitedContext, otherActorContext, otherTenantContext);
      const payoutUrl = `/api/v1/locations/${target.locations[0]}/payouts`;
      const vendorUrl = `/api/v1/locations/${target.locations[0]}/vendors`;
      const invalidHeaders = { ...mutationHeaders(), "content-type": "text/plain" };
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const response = await limitedContext.request.post(payoutUrl, {
          headers: { ...invalidHeaders, "idempotency-key": randomUUID() }, data: "{}"
        });
        expect(response.status(), `payout attempt ${attempt + 1}`).toBe(400);
      }
      const limitedResponse = await limitedContext.request.post(payoutUrl, {
        headers: { ...invalidHeaders, "idempotency-key": randomUUID() }, data: "{}"
      });
      await expectErrorEnvelope(limitedResponse, 429, "RATE_LIMITED");
      expect(limitedResponse.headers()["retry-after"]).toMatch(/^[1-9][0-9]?$/u);
      expect(Number(limitedResponse.headers()["retry-after"])).toBeLessThanOrEqual(60);

      expect((await limitedContext.request.post(vendorUrl, {
        headers: mutationHeaders(), data: { name: "Rate operation isolation", location_ids: [target.locations[0]] }
      })).status()).toBe(201);
      expect((await otherActorContext.request.post(payoutUrl, {
        headers: mutationHeaders(), data: ownerExpenseBody()
      })).status()).toBe(201);
      expect((await otherTenantContext.request.post(
        `/api/v1/locations/${foreign.locations[0]}/payouts`, {
          headers: mutationHeaders(), data: ownerExpenseBody()
        })).status()).not.toBe(429);

      const vendorLimiter = await createTenantActor(runtime, target, "manager", [target.locations[1]], "vendor-rate-limited");
      await grantOperations(runtime, target, vendorLimiter, target.locations[1], ["manage_settings"]);
      const vendorLimiterContext = await actorContext(browser, vendorLimiter);
      contexts.push(vendorLimiterContext);
      const vendorRateUrl = `/api/v1/locations/${target.locations[1]}/vendors`;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const response = await vendorLimiterContext.request.post(vendorRateUrl, {
          headers: { ...invalidHeaders, "idempotency-key": randomUUID() }, data: "{}"
        });
        expect(response.status()).toBe(400);
      }
      const vendorLimited = await vendorLimiterContext.request.post(vendorRateUrl, {
        headers: { ...invalidHeaders, "idempotency-key": randomUUID() }, data: "{}"
      });
      await expectErrorEnvelope(vendorLimited, 429, "RATE_LIMITED");
      expect(vendorLimited.headers()["retry-after"]).toMatch(/^[1-9][0-9]?$/u);
      const sideEffects = await inspector.query<{ payout_count: string; vendor_count: string }>(
        `SELECT
          (SELECT count(*)::text FROM bm.operation_records WHERE tenant_id=$1 AND kind='payout') AS payout_count,
          (SELECT count(*)::text FROM bm.permanent_vendors WHERE tenant_id=$1) AS vendor_count`,
        [target.tenantId]
      );
      expect(sideEffects.rows[0]).toEqual({ payout_count: "1", vendor_count: "1" });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });
});
