import { createHmac, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, type APIResponse } from "@playwright/test";
import { addTenantMembership } from "../../packages/database/dist/index.js";
import {
  BUSINESS_MUTATION_LIMIT,
  BUSINESS_MUTATION_WINDOW_MILLISECONDS
} from "../../apps/web/lib/business-rate-limit.js";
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
import { restrictPartner } from "../support/restricted-partner.js";

const RATE_LIMIT_BURST_SAFETY_MARGIN_MILLISECONDS = 10_000;
const RATE_LIMIT_BOUNDARY_SETTLE_MILLISECONDS = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?\+00:00$/u;
const INVALID_MUTATION_MESSAGE = "A valid idempotency key and JSON content type are required.";
const PRIVATE_ERROR_DETAIL = /database|implementation|postgres|provider|rate[-_ ]?bucket|stack|tenant|actor/iu;

function businessMutationWindowId(now = Date.now()): number {
  return Math.floor(now / BUSINESS_MUTATION_WINDOW_MILLISECONDS);
}

function canonicalUtcInstant(value: unknown): string {
  return String(value)
    .replace(/(\.\d*?[1-9])0+Z$/u, "$1+00:00")
    .replace(/\.0+Z$/u, "+00:00")
    .replace(/Z$/u, "+00:00");
}

async function enterSafeBusinessMutationWindow(): Promise<void> {
  const now = Date.now();
  const elapsed = now % BUSINESS_MUTATION_WINDOW_MILLISECONDS;
  const remaining = BUSINESS_MUTATION_WINDOW_MILLISECONDS - elapsed;
  if (remaining >= RATE_LIMIT_BURST_SAFETY_MARGIN_MILLISECONDS) return;

  // This one setup-only wait is derived from the production fixed window and is bounded
  // to the safety margin plus a small allowance for crossing the process clock boundary.
  await delay(remaining + RATE_LIMIT_BOUNDARY_SETTLE_MILLISECONDS);
  const safeRemaining = BUSINESS_MUTATION_WINDOW_MILLISECONDS -
    (Date.now() % BUSINESS_MUTATION_WINDOW_MILLISECONDS);
  expect(safeRemaining, "rate-limit setup entered a window without the required safety margin")
    .toBeGreaterThanOrEqual(RATE_LIMIT_BURST_SAFETY_MARGIN_MILLISECONDS);
}

function expectExactRetryAfter(input: {
  readonly header: string | undefined;
  readonly requestStartedAt: number;
  readonly responseReceivedAt: number;
  readonly windowId: number;
  readonly label: string;
}): void {
  expect(input.header, `${input.label} Retry-After header`).toMatch(/^[1-9][0-9]*$/u);
  const retryAfter = Number(input.header);
  const resetAt = (input.windowId + 1) * BUSINESS_MUTATION_WINDOW_MILLISECONDS;
  const minimum = Math.max(1, Math.ceil((resetAt - input.responseReceivedAt) / 1000));
  const maximum = Math.max(1, Math.ceil((resetAt - input.requestStartedAt) / 1000));
  expect(retryAfter, `${input.label} Retry-After fixed-window ceiling semantics`)
    .toBeGreaterThanOrEqual(minimum);
  expect(retryAfter, `${input.label} Retry-After fixed-window ceiling semantics`)
    .toBeLessThanOrEqual(maximum);
}

async function expectCanonicalInvalidMutationEnvelope(
  response: APIResponse,
  label: string
): Promise<void> {
  expect(response.status(), `${label} status`).toBe(400);
  expect(response.headers()["content-type"], `${label} content type`).toBe("application/json");
  const body = await expectErrorEnvelope(response, 400, "INVALID_REQUEST");
  expect(body.message, `${label} public message`).toBe(INVALID_MUTATION_MESSAGE);
  expect(body.request_id, `${label} request ID`).toEqual(expect.any(String));
  expect(String(body.request_id), `${label} request ID`).toMatch(UUID);
  expect(JSON.stringify(body), `${label} private details`).not.toMatch(PRIVATE_ERROR_DETAIL);
  expect(body.code, `${label} must not be rate limited`).not.toBe("RATE_LIMITED");
}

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
      const foreignMembershipId = await addTenantMembership(runtime, {
        tenantId: foreign.tenantId,
        actorUserId: foreign.owner.userId,
        subjectUserId: limited.userId,
        role: "partner",
        idempotencyKey: randomUUID()
      });
      await restrictPartner(runtime, { tenantId: foreign.tenantId, ownerUserId: foreign.owner.userId, membershipId: foreignMembershipId });
      await grantOperations(runtime, foreign, { ...limited, membershipId: foreignMembershipId },
        foreign.locations[0], ["create"]);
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
      await enterSafeBusinessMutationWindow();
      const payoutWindowId = businessMutationWindowId();
      const payoutResponses = await Promise.all(Array.from({ length: BUSINESS_MUTATION_LIMIT }, (_, attempt) =>
        limitedContext.request.post(payoutUrl, {
          headers: { ...invalidHeaders, "idempotency-key": randomUUID() }, data: "{}"
        }).then((response) => ({ attempt, response }))
      ));
      for (const { attempt, response } of payoutResponses) {
        await expectCanonicalInvalidMutationEnvelope(response, `payout attempt ${attempt + 1}`);
      }
      const payoutLimitRequestStartedAt = Date.now();
      const limitedResponse = await limitedContext.request.post(payoutUrl, {
        headers: { ...invalidHeaders, "idempotency-key": randomUUID() }, data: "{}"
      });
      const payoutLimitResponseReceivedAt = Date.now();
      const payoutEndWindowId = businessMutationWindowId();
      expect(payoutEndWindowId,
        `payout exhaustion crossed fixed windows ${payoutWindowId} -> ${payoutEndWindowId}`)
        .toBe(payoutWindowId);
      await expectErrorEnvelope(limitedResponse, 429, "RATE_LIMITED");
      expectExactRetryAfter({
        header: limitedResponse.headers()["retry-after"],
        requestStartedAt: payoutLimitRequestStartedAt,
        responseReceivedAt: payoutLimitResponseReceivedAt,
        windowId: payoutWindowId,
        label: "payout"
      });

      expect((await limitedContext.request.post(vendorUrl, {
        headers: mutationHeaders(), data: { name: "Rate operation isolation", location_ids: [target.locations[0]] }
      })).status()).toBe(201);
      expect((await otherActorContext.request.post(payoutUrl, {
        headers: mutationHeaders(), data: ownerExpenseBody()
      })).status()).toBe(201);
      const foreignPayoutBody = ownerExpenseBody();
      const foreignPayoutResponse = await otherTenantContext.request.post(
        `/api/v1/locations/${foreign.locations[0]}/payouts`, {
          headers: mutationHeaders(), data: foreignPayoutBody
        });
      expect(foreignPayoutResponse.status()).toBe(201);
      expect(foreignPayoutResponse.headers()["content-type"]).toBe("application/json");
      const foreignPayout = await foreignPayoutResponse.json() as Record<string, unknown>;
      expect(foreignPayout).toEqual({
        id: expect.stringMatching(UUID),
        tenant_id: foreign.tenantId,
        location_id: foreign.locations[0],
        version: 1,
        revision_id: expect.stringMatching(UUID),
        revision_number: 1,
        original_author_id: foreignMembershipId,
        created_at: expect.stringMatching(UTC_INSTANT),
        updated_at: expect.stringMatching(UTC_INSTANT),
        occurred_at: canonicalUtcInstant(foreignPayoutBody.occurred_at),
        business_date: String(foreignPayoutBody.occurred_at).slice(0, 10),
        shift_assignment_id: null,
        editable_until: expect.stringMatching(UTC_INSTANT),
        correction_deadline_at: expect.stringMatching(UTC_INSTANT),
        source_kind: "manual",
        status: "active",
        is_active_for_operational_totals: true,
        economic_event_id: expect.stringMatching(UUID),
        method: "Cash",
        notes: "",
        evidence_ids: [],
        purpose: "Owner Expense",
        amount: { currency: "USD", minor_units: "101" },
        cancellation: null,
        projection: "authorized"
      });
      const serializedForeignPayout = JSON.stringify(foreignPayout);
      expect(serializedForeignPayout).not.toContain(target.tenantId);
      for (const locationId of target.locations) expect(serializedForeignPayout).not.toContain(locationId);
      expect(serializedForeignPayout).not.toMatch(/normalized|provider|rate[-_ ]?bucket|implementation/iu);
      const foreignSideEffects = await inspector.query<Record<string, string>>(
        `SELECT
          (SELECT count(*)::text FROM bm.operation_records
            WHERE tenant_id=$1 AND kind='payout') AS payout_count,
          (SELECT count(*)::text FROM bm.operation_records
            WHERE tenant_id=$1 AND id=$2 AND location_id=$3 AND kind='payout'
              AND current_version=1 AND current_state='active') AS matching_payout_count,
          (SELECT count(*)::text FROM bm.payout_revisions
            WHERE tenant_id=$1 AND operation_record_id=$2 AND location_id=$3
              AND method='Cash' AND purpose='Owner Expense' AND amount_minor_units=101
              AND currency='USD' AND vendor_id IS NULL AND other_vendor_name_snapshot IS NULL
              AND invoice_number IS NULL AND check_number IS NULL AND pay_subject_id IS NULL) AS revision_count,
          (SELECT count(*)::text FROM bm.idempotency_records
            WHERE tenant_id=$1 AND operation='operations.payout.create') AS command_count,
          (SELECT count(*)::text FROM bm.audit_events
            WHERE tenant_id=$1 AND action='operations.payout.created' AND record_id=$2) AS audit_count,
          (SELECT count(*)::text FROM bm.outbox_events
            WHERE tenant_id=$1 AND aggregate_type='payout' AND aggregate_id=$2) AS outbox_count`,
        [foreign.tenantId, foreignPayout.id, foreign.locations[0]]
      );
      expect(foreignSideEffects.rows[0]).toEqual({
        payout_count: "1",
        matching_payout_count: "1",
        revision_count: "1",
        command_count: "1",
        audit_count: "1",
        outbox_count: "1"
      });

      const vendorLimiter = await createTenantActor(runtime, target, "manager", [target.locations[1]], "vendor-rate-limited");
      await grantOperations(runtime, target, vendorLimiter, target.locations[1], ["manage_settings"]);
      const vendorLimiterContext = await actorContext(browser, vendorLimiter);
      contexts.push(vendorLimiterContext);
      const vendorRateUrl = `/api/v1/locations/${target.locations[1]}/vendors`;
      await enterSafeBusinessMutationWindow();
      const vendorWindowId = businessMutationWindowId();
      const vendorResponses = await Promise.all(Array.from({ length: BUSINESS_MUTATION_LIMIT }, (_, attempt) =>
        vendorLimiterContext.request.post(vendorRateUrl, {
          headers: { ...invalidHeaders, "idempotency-key": randomUUID() }, data: "{}"
        }).then((response) => ({ attempt, response }))
      ));
      for (const { attempt, response } of vendorResponses) {
        await expectCanonicalInvalidMutationEnvelope(response, `vendor attempt ${attempt + 1}`);
      }
      const vendorLimitRequestStartedAt = Date.now();
      const vendorLimited = await vendorLimiterContext.request.post(vendorRateUrl, {
        headers: { ...invalidHeaders, "idempotency-key": randomUUID() }, data: "{}"
      });
      const vendorLimitResponseReceivedAt = Date.now();
      const vendorEndWindowId = businessMutationWindowId();
      expect(vendorEndWindowId,
        `vendor exhaustion crossed fixed windows ${vendorWindowId} -> ${vendorEndWindowId}`)
        .toBe(vendorWindowId);
      await expectErrorEnvelope(vendorLimited, 429, "RATE_LIMITED");
      expectExactRetryAfter({
        header: vendorLimited.headers()["retry-after"],
        requestStartedAt: vendorLimitRequestStartedAt,
        responseReceivedAt: vendorLimitResponseReceivedAt,
        windowId: vendorWindowId,
        label: "vendor"
      });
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
