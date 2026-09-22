import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const CANCELLATION_REASON = "Duplicate payout entered in error.";

function assertNoReason(value: unknown): void {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain(CANCELLATION_REASON);
  expect(serialized).not.toContain("\"reason\"");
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

      const firstHistory = await context.request.get(`${payoutUrl}/${String(createdBody.id)}/revisions?limit=1`);
      expect(firstHistory.status()).toBe(200);
      const firstHistoryBody = await firstHistory.json() as { items: readonly Record<string, unknown>[]; next_cursor: string | null };
      expect(firstHistoryBody.items).toHaveLength(1);
      expect(firstHistoryBody.items[0]).toMatchObject({ revision_number: 1, transition: "created" });
      expect(firstHistoryBody.next_cursor).toEqual(expect.any(String));
      expect(JSON.stringify(firstHistoryBody.next_cursor)).not.toContain(CANCELLATION_REASON);

      const secondHistory = await context.request.get(
        `${payoutUrl}/${String(createdBody.id)}/revisions?limit=1&cursor=${encodeURIComponent(firstHistoryBody.next_cursor ?? "")}`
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

      const fullHistory = await context.request.get(`${payoutUrl}/${String(createdBody.id)}/revisions?limit=100`);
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
      const payroll = await creatorContext.request.post(payoutUrl, {
        headers: mutationHeaders(),
        data: ownerExpenseBody({
          purpose: "Payroll",
          pay_subject_id: subject,
          amount: { currency: "USD", minor_units: "404" }
        })
      });
      expect(payroll.status()).toBe(201);
      const payrollBody = await payroll.json() as Record<string, unknown>;
      expect(payrollBody).toMatchObject({ projection: "creator_amount", revision_number: 1 });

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

      const creatorHistory = await creatorContext.request.get(`${payoutUrl}/${String(payrollBody.id)}/revisions`);
      expect(creatorHistory.status()).toBe(200);
      assertNoReason(await creatorHistory.json());
      const restrictedDetail = await coworkerContext.request.get(`${payoutUrl}/${String(payrollBody.id)}`);
      expect(restrictedDetail.status()).toBe(200);
      const restrictedBody = await restrictedDetail.json() as Record<string, unknown>;
      expect(Object.keys(restrictedBody)).toEqual([
        "id", "version", "original_author_id", "business_date", "status", "purpose", "projection"
      ]);
      assertNoReason(restrictedBody);
      await expectErrorEnvelope(await coworkerContext.request.get(`${payoutUrl}/${String(payrollBody.id)}/revisions`),
        404, "NOT_FOUND");
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
    }
  });
});
