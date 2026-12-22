import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import { addTenantMembership, createPayout } from "../../packages/database/dist/index.js";
import { BUSINESS_READ_LIMIT, BUSINESS_READ_WINDOW_MILLISECONDS } from "../../apps/web/lib/business-rate-limit.js";
import {
  actorContext,
  createHttpTenant,
  createTenantActor,
  expectErrorEnvelope,
  grantOperations,
  grantTemporaryCoverage,
  inspectionPool,
  mutationHeaders,
  ownerExpenseBody,
  runtimePool
} from "./bm013-http-helpers.js";
import { restrictPartner } from "../support/restricted-partner.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const CANCELLATION_REASON = "Duplicate payout entered in error.";
const SAME_ORIGIN_HEADERS = { origin: "http://localhost:3100" } as const;
const PRIVATE_ERROR_DETAIL = /database|implementation|postgres|provider|rate[-_ ]?bucket|stack|tenant|actor|payroll|cursor|Duplicate payout|reason/iu;
const RATE_LIMIT_BURST_SAFETY_MARGIN_MILLISECONDS = 10_000;
const RATE_LIMIT_BOUNDARY_SETTLE_MILLISECONDS = 100;

function assertNoReason(value: unknown): void {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain(CANCELLATION_REASON);
  expect(serialized).not.toContain("\"reason\"");
}

function readHeaders(overrides: Record<string, string> = {}): Record<string, string> {
  return { ...SAME_ORIGIN_HEADERS, ...overrides };
}

function cookieToken(): string {
  return randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
}

async function enterSafeBusinessReadWindow(): Promise<number> {
  const now = Date.now();
  const elapsed = now % BUSINESS_READ_WINDOW_MILLISECONDS;
  const remaining = BUSINESS_READ_WINDOW_MILLISECONDS - elapsed;
  if (remaining < RATE_LIMIT_BURST_SAFETY_MARGIN_MILLISECONDS) {
    await delay(remaining + RATE_LIMIT_BOUNDARY_SETTLE_MILLISECONDS);
  }
  const safeRemaining = BUSINESS_READ_WINDOW_MILLISECONDS - (Date.now() % BUSINESS_READ_WINDOW_MILLISECONDS);
  expect(safeRemaining, "read-rate setup entered a window without the required safety margin")
    .toBeGreaterThanOrEqual(RATE_LIMIT_BURST_SAFETY_MARGIN_MILLISECONDS);
  return Math.floor(Date.now() / BUSINESS_READ_WINDOW_MILLISECONDS);
}

test.describe("BM-014 HTTP payout correction, cancellation, and revision history", () => {
  test("HTTP-BM014-01 exposes immutable full revisions with private cancellation reason only to full projection", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm014-http-full");
      const context = await actorContext(browser, target.owner);
      contexts.push(context);
      const payoutUrl = `/api/v1/locations/${target.locations[0]}/payouts`;
      const created = await context.request.post(payoutUrl, {
        headers: mutationHeaders(),
        data: ownerExpenseBody({ amount: { currency: "USD", minor_units: "101" }, notes: "first revision" })
      });
      expect(created.status()).toBe(201);
      const createdBody = await created.json() as Record<string, unknown>;
      expect(createdBody).toMatchObject({
        projection: "authorized",
        revision_id: expect.stringMatching(UUID),
        revision_number: 1,
        correction_deadline_at: expect.any(String),
        is_active_for_operational_totals: true,
        cancellation: null
      });

      const correctionKey = randomUUID();
      const corrected = await context.request.post(`${payoutUrl}/${String(createdBody.id)}/corrections`, {
        headers: mutationHeaders(correctionKey),
        data: {
          occurred_at: new Date().toISOString(),
          method: "Cash",
          purpose: "Owner Expense",
          amount: { currency: "USD", minor_units: "202" },
          notes: "corrected revision",
          expected_revision_id: createdBody.revision_id
        }
      });
      expect(corrected.status()).toBe(200);
      const correctedBody = await corrected.json() as Record<string, unknown>;
      expect(correctedBody).toMatchObject({
        payout: { id: createdBody.id, version: 2, revision_number: 2, amount: { minor_units: "202" } },
        revision: { revision_number: 2, transition: "corrected", payout: { notes: "corrected revision" } }
      });
      expect(String((correctedBody.payout as Record<string, unknown>).correction_deadline_at))
        .toBe(String(createdBody.correction_deadline_at));

      const firstHistory = await context.request.get(`${payoutUrl}/${String(createdBody.id)}/revisions?limit=1`, {
        headers: readHeaders()
      });
      expect(firstHistory.status()).toBe(200);
      const firstHistoryBody = await firstHistory.json() as { items: readonly Record<string, unknown>[]; next_cursor: string | null };
      expect(firstHistoryBody.items).toHaveLength(1);
      expect(firstHistoryBody.items[0]).toMatchObject({ revision_number: 1, transition: "created" });
      expect(firstHistoryBody.next_cursor).toEqual(expect.any(String));
      expect(JSON.stringify(firstHistoryBody.next_cursor)).not.toContain(CANCELLATION_REASON);

      const secondHistory = await context.request.get(
        `${payoutUrl}/${String(createdBody.id)}/revisions?limit=1&cursor=${encodeURIComponent(firstHistoryBody.next_cursor ?? "")}`,
        { headers: readHeaders() }
      );
      expect(secondHistory.status()).toBe(200);
      expect(await secondHistory.json()).toMatchObject({
        items: [expect.objectContaining({ revision_number: 2, transition: "corrected" })],
        next_cursor: null
      });

      const cancelKey = randomUUID();
      const cancelled = await context.request.post(`${payoutUrl}/${String(createdBody.id)}/cancellation`, {
        headers: mutationHeaders(cancelKey),
        data: {
          expected_revision_id: (correctedBody.payout as Record<string, unknown>).revision_id,
          cancellation_reason: ` ${CANCELLATION_REASON} `
        }
      });
      expect(cancelled.status()).toBe(200);
      const cancelledBody = await cancelled.json() as Record<string, unknown>;
      expect(cancelledBody).toMatchObject({
        payout: {
          status: "cancelled",
          is_active_for_operational_totals: false,
          cancellation: { reason: CANCELLATION_REASON }
        },
        revision: {
          transition: "cancelled",
          payout: { cancellation: { reason: CANCELLATION_REASON } }
        }
      });
      const replay = await context.request.post(`${payoutUrl}/${String(createdBody.id)}/cancellation`, {
        headers: mutationHeaders(cancelKey),
        data: {
          expected_revision_id: (correctedBody.payout as Record<string, unknown>).revision_id,
          cancellation_reason: CANCELLATION_REASON
        }
      });
      expect(replay.status()).toBe(200);
      expect(await replay.json()).toEqual(cancelledBody);

      await expectErrorEnvelope(await context.request.post(`${payoutUrl}/${String(createdBody.id)}/corrections`, {
        headers: mutationHeaders(),
        data: {
          occurred_at: new Date().toISOString(),
          method: "Cash",
          purpose: "Owner Expense",
          amount: { currency: "USD", minor_units: "303" },
          expected_version: 1
        }
      }), 409, "STATE_CONFLICT");

      const fullHistory = await context.request.get(`${payoutUrl}/${String(createdBody.id)}/revisions?limit=100`, {
        headers: readHeaders()
      });
      expect(fullHistory.status()).toBe(200);
      const fullHistoryBody = await fullHistory.json();
      expect(fullHistoryBody).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ revision_number: 3, transition: "cancelled" })
        ])
      });
      expect(JSON.stringify(fullHistoryBody)).toContain(CANCELLATION_REASON);

      const privateStorage = await inspector.query<{ audit_details: unknown; outbox_payload: unknown; stored_response: unknown }>(
        `SELECT audit.details AS audit_details,
                outbox.payload AS outbox_payload,
                command.response AS stored_response
           FROM bm.audit_events audit
           JOIN bm.outbox_events outbox
             ON outbox.tenant_id=audit.tenant_id
            AND outbox.aggregate_id=audit.record_id
            AND outbox.aggregate_version=audit.record_version
           JOIN bm.idempotency_records command
             ON command.tenant_id=audit.tenant_id
            AND command.operation='operations.payout.cancel'
          WHERE audit.tenant_id=$1
            AND audit.record_id=$2
            AND audit.action='operations.payout.cancelled'`,
        [target.tenantId, createdBody.id]
      );
      expect(privateStorage.rows).toHaveLength(1);
      assertNoReason(privateStorage.rows[0]?.audit_details);
      assertNoReason(privateStorage.rows[0]?.outbox_payload);
      assertNoReason(privateStorage.rows[0]?.stored_response);
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });

  test("HTTP-BM014-02 keeps creator and restricted payroll cancellation reason private", async ({ browser }) => {
    const runtime = runtimePool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm014-http-private");
      const creator = await createTenantActor(runtime, target, "employee", [target.locations[0]], "bm014-creator");
      const coworker = await createTenantActor(runtime, target, "employee", [target.locations[0]], "bm014-coworker");
      await grantOperations(runtime, target, creator, target.locations[0], ["view", "create", "cancel"]);
      await grantOperations(runtime, target, coworker, target.locations[0], ["view"]);
      await grantTemporaryCoverage(runtime, target, creator, target.locations[0], ["view", "create", "cancel"]);
      await grantTemporaryCoverage(runtime, target, coworker, target.locations[0], ["view"]);
      const creatorContext = await actorContext(browser, creator);
      const coworkerContext = await actorContext(browser, coworker);
      contexts.push(creatorContext, coworkerContext);
      const subject = creator.employeeLocationIds[0];
      if (subject === undefined) throw new Error("Creator payroll subject missing.");
      const payoutUrl = `/api/v1/locations/${target.locations[0]}/payouts`;
      // Audit FIN-A (migration 195): the payouts API no longer records employee payments; the fixture payout is made
      // directly, as an old employee payment would have been.
      const refused = await creatorContext.request.post(payoutUrl, { headers: mutationHeaders(),
        data: ownerExpenseBody({ purpose: "Payroll", pay_subject_id: subject, amount: { currency: "USD", minor_units: "404" } }) });
      expect(refused.status()).toBe(422);
      const fixture = await createPayout(runtime, { sessionId: creator.sessionId, locationId: target.locations[0], occurredAt: new Date().toISOString(),
        method: "Cash", purpose: "Payroll", paySubjectId: subject, amount: { currency: "USD", minorUnits: "404" }, notes: "", evidenceIds: [], idempotencyKey: randomUUID() });
      const payrollBody = { ...(await (await creatorContext.request.get(`${payoutUrl}/${fixture.id}`)).json() as Record<string, unknown>),
        revision_id: fixture.revisionId };
      expect(payrollBody).toMatchObject({ projection: "creator_amount" });

      const cancelled = await creatorContext.request.post(`${payoutUrl}/${String(payrollBody.id)}/cancellation`, {
        headers: mutationHeaders(),
        data: { expected_revision_id: payrollBody.revision_id, cancellation_reason: CANCELLATION_REASON }
      });
      expect(cancelled.status()).toBe(200);
      const cancelledBody = await cancelled.json();
      assertNoReason(cancelledBody);
      expect(cancelledBody).toMatchObject({
        payout: { projection: "creator_amount", status: "cancelled" },
        revision: { transition: "cancelled", payout: { projection: "creator_amount" } }
      });

      const creatorHistory = await creatorContext.request.get(`${payoutUrl}/${String(payrollBody.id)}/revisions`, {
        headers: readHeaders()
      });
      expect(creatorHistory.status()).toBe(200);
      assertNoReason(await creatorHistory.json());
      const restrictedDetail = await coworkerContext.request.get(`${payoutUrl}/${String(payrollBody.id)}`);
      expect(restrictedDetail.status()).toBe(200);
      const restrictedBody = await restrictedDetail.json() as Record<string, unknown>;
      expect(Object.keys(restrictedBody)).toEqual([
        "id", "version", "original_author_id", "business_date", "status", "purpose", "projection"
      ]);
      assertNoReason(restrictedBody);
      await expectErrorEnvelope(await coworkerContext.request.get(`${payoutUrl}/${String(payrollBody.id)}/revisions`, {
        headers: readHeaders()
      }), 404, "NOT_FOUND");
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
    }
  });

  test("HTTP-BM014-03 enforces same-origin before revision-history parsing or Foundation reads", async ({ browser }) => {
    const runtime = runtimePool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm014-http-origin");
      const context = await actorContext(browser, target.owner);
      contexts.push(context);
      const payoutUrl = `/api/v1/locations/${target.locations[0]}/payouts`;
      const created = await context.request.post(payoutUrl, {
        headers: mutationHeaders(),
        data: ownerExpenseBody({ notes: "origin history fixture" })
      });
      expect(created.status()).toBe(201);
      const createdBody = await created.json() as Record<string, unknown>;
      const historyUrl = `${payoutUrl}/${String(createdBody.id)}/revisions?limit=1`;
      const valid = await context.request.get(historyUrl, { headers: readHeaders() });
      expect(valid.status()).toBe(200);
      expect(valid.headers()["cache-control"]).toContain("no-store");

      for (const [label, headers] of [
        ["hostile Origin", readHeaders({ origin: "https://attacker.example" })],
        ["hostile Sec-Fetch-Site", readHeaders({ "sec-fetch-site": "cross-site" })]
      ] as const) {
        const rejected = await context.request.get(`${historyUrl}&cursor=${encodeURIComponent(CANCELLATION_REASON)}`, {
          headers
        });
        const body = await expectErrorEnvelope(rejected, 403, "FORBIDDEN");
        expect(body.request_id, `${label} request ID`).toEqual(expect.any(String));
        expect(String(body.request_id), `${label} request ID shape`).toMatch(UUID);
        expect(JSON.stringify(body), `${label} private details`).not.toMatch(PRIVATE_ERROR_DETAIL);
        expect(rejected.headers()["cache-control"], `${label} cache control`).toContain("no-store");
      }
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
    }
  });

  test("HTTP-BM014-04 rate limits revision-history reads by server-derived actor, tenant, location, session, and operation", async ({ browser }) => {
    const runtime = runtimePool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm014-http-read-rate");
      const foreign = await createHttpTenant(runtime, "bm014-http-read-rate-foreign");
      const limited = await createTenantActor(runtime, target, "manager", [target.locations[0]], "read-rate-limited");
      const otherActor = await createTenantActor(runtime, target, "manager", [target.locations[0]], "read-rate-other");
      for (const actor of [limited, otherActor]) {
        await grantOperations(runtime, target, actor, target.locations[0], ["view", "create", "cancel"]);
      }
      if (limited.membershipId === undefined) throw new Error("Read-rate actor membership missing.");
      const foreignMembershipId = await addTenantMembership(runtime, {
        tenantId: foreign.tenantId,
        actorUserId: foreign.owner.userId,
        subjectUserId: limited.userId,
        role: "partner",
        idempotencyKey: randomUUID()
      });
      await restrictPartner(runtime, { tenantId: foreign.tenantId, ownerUserId: foreign.owner.userId, membershipId: foreignMembershipId });
      await grantOperations(runtime, foreign, { ...limited, membershipId: foreignMembershipId },
        foreign.locations[0], ["view"]);
      const foreignSessionId = randomUUID();
      const foreignToken = cookieToken();
      await runtime.query(
        `INSERT INTO bm_auth.sessions
           (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
         VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
        [foreignSessionId, limited.userId, foreignToken, foreign.tenantId]
      );

      const ownerContext = await actorContext(browser, target.owner);
      const foreignOwnerContext = await actorContext(browser, foreign.owner);
      const limitedContext = await actorContext(browser, limited);
      const otherActorContext = await actorContext(browser, otherActor);
      const otherTenantContext = await actorContext(browser, {
        ...limited,
        membershipId: foreignMembershipId,
        sessionId: foreignSessionId,
        sessionToken: foreignToken
      });
      contexts.push(ownerContext, foreignOwnerContext, limitedContext, otherActorContext, otherTenantContext);

      const targetPayoutUrl = `/api/v1/locations/${target.locations[0]}/payouts`;
      const created = await ownerContext.request.post(targetPayoutUrl, {
        headers: mutationHeaders(),
        data: ownerExpenseBody({ notes: "read rate target" })
      });
      expect(created.status()).toBe(201);
      const createdBody = await created.json() as Record<string, unknown>;
      const historyUrl = `${targetPayoutUrl}/${String(createdBody.id)}/revisions?limit=1`;

      const foreignPayoutUrl = `/api/v1/locations/${foreign.locations[0]}/payouts`;
      const foreignCreated = await foreignOwnerContext.request.post(foreignPayoutUrl, {
        headers: mutationHeaders(),
        data: ownerExpenseBody({ notes: "foreign read rate target" })
      });
      expect(foreignCreated.status()).toBe(201);
      const foreignCreatedBody = await foreignCreated.json() as Record<string, unknown>;
      const foreignHistoryUrl = `${foreignPayoutUrl}/${String(foreignCreatedBody.id)}/revisions?limit=1`;

      const windowId = await enterSafeBusinessReadWindow();
      for (let attempt = 1; attempt <= BUSINESS_READ_LIMIT; attempt += 1) {
        const response = await limitedContext.request.get(historyUrl, { headers: readHeaders() });
        expect(response.status(), `read attempt ${attempt}`).toBe(200);
        expect(response.headers()["cache-control"], `read attempt ${attempt}`).toContain("no-store");
      }
      const limitedResponse = await limitedContext.request.get(historyUrl, { headers: readHeaders() });
      expect(Math.floor(Date.now() / BUSINESS_READ_WINDOW_MILLISECONDS),
        `read exhaustion crossed fixed window ${windowId}`).toBe(windowId);
      await expectErrorEnvelope(limitedResponse, 429, "RATE_LIMITED");
      expect(limitedResponse.headers()["retry-after"]).toMatch(/^[1-9][0-9]*$/u);
      const limitedBody = await limitedResponse.json() as Record<string, unknown>;
      expect(JSON.stringify(limitedBody)).not.toMatch(PRIVATE_ERROR_DETAIL);

      const otherRecord = await limitedContext.request.get(
        `${targetPayoutUrl}/${randomUUID()}/revisions?limit=1&cursor=${encodeURIComponent(CANCELLATION_REASON)}`,
        { headers: readHeaders() }
      );
      await expectErrorEnvelope(otherRecord, 429, "RATE_LIMITED");

      expect((await otherActorContext.request.get(historyUrl, { headers: readHeaders() })).status()).toBe(200);
      expect((await otherTenantContext.request.get(foreignHistoryUrl, { headers: readHeaders() })).status()).toBe(200);

      await expectErrorEnvelope(await limitedContext.request.post(`${targetPayoutUrl}/${String(createdBody.id)}/corrections`, {
        headers: { ...mutationHeaders(), "content-type": "text/plain" },
        data: "{}"
      }), 400, "INVALID_REQUEST");
      await expectErrorEnvelope(await limitedContext.request.post(`${targetPayoutUrl}/${String(createdBody.id)}/cancellation`, {
        headers: { ...mutationHeaders(), "content-type": "text/plain" },
        data: "{}"
      }), 400, "INVALID_REQUEST");
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
    }
  });
});
