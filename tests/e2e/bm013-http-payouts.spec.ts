import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createPayout } from "../../packages/database/dist/index.js";
import {
  actorContext,
  createCleanEvidence,
  createHttpTenant,
  createPayrollSubject,
  createTenantActor,
  expectErrorEnvelope,
  grantOperations,
  grantPermission,
  grantTemporaryCoverage,
  inspectionPool,
  mutationHeaders,
  operationCounts,
  ownerExpenseBody,
  runtimePool,
  vendorBody
} from "./bm013-http-helpers.js";

test.describe("BM-013 HTTP payout composition", () => {
  test("HTTP-PAYOUT-01 enforces payout conditional fields and exact money at the route", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm013-http-payout-shapes");
      const context = await actorContext(browser, target.owner);
      contexts.push(context);
      const payoutUrl = `/api/v1/locations/${target.locations[0]}/payouts`;
      const vendorResponse = await context.request.post(
        `/api/v1/locations/${target.locations[0]}/vendors`,
        { headers: mutationHeaders(), data: { name: "Payout Shape Vendor", location_ids: [target.locations[0]] } }
      );
      expect(vendorResponse.status()).toBe(201);
      const vendor = await vendorResponse.json() as { id: string };
      const subject = await createPayrollSubject(runtime, inspector, target, target.locations[0]);
      const rejectActor = await createTenantActor(runtime, target, "manager", [target.locations[0]], "shape-rejections");
      await grantOperations(runtime, target, rejectActor, target.locations[0], ["create"]);
      const rejectContext = await actorContext(browser, rejectActor);
      contexts.push(rejectContext);

      const accepted = [
        ["vendor cash", vendorBody(vendor.id, { method: "Cash" })],
        ["vendor check optional number", vendorBody(vendor.id)],
        ["vendor check number", vendorBody(vendor.id, { check_number: "CHK-1" })],
        ["vendor Other", vendorBody(vendor.id, { vendor_id: undefined, other_name: "One-time repair" })],
        ["owner expense", ownerExpenseBody()],
        ["signed-bigint ceiling", ownerExpenseBody({ amount: { currency: "USD", minor_units: "9223372036854775807" } })],
        ["above JavaScript safe integer", ownerExpenseBody({ amount: { currency: "USD", minor_units: "9007199254740993" } })]
      ] as const;
      for (const [label, data] of accepted) {
        const response = await context.request.post(payoutUrl, { headers: mutationHeaders(), data });
        expect(response.status(), label).toBe(201);
        const body = await response.json() as Record<string, unknown>;
        expect(body.projection, label).toBe("authorized");
        expect(JSON.stringify(body), label).not.toContain("9007199254740992");
      }

      const invalidMoney = [
        "9223372036854775808", "0", "-1", "+1", "01", "1.0", "1e3", " 1", "1 ", "", "abc"
      ];
      const rejected: readonly [string, Record<string, unknown>][] = [
        ["vendor missing invoice", vendorBody(vendor.id, { invoice_number: undefined })],
        ["vendor blank invoice", vendorBody(vendor.id, { invoice_number: "   " })],
        ["vendor both identities", vendorBody(vendor.id, { other_name: "Other" })],
        ["vendor no identity", vendorBody(vendor.id, { vendor_id: undefined })],
        ["vendor payroll subject", vendorBody(vendor.id, { pay_subject_id: subject })],
        // Audit FIN-A (migration 195): employee payments are recorded for a pay period by the pay command, not here.
        ["payroll", ownerExpenseBody({ purpose: "Payroll", pay_subject_id: subject })],
        ["payroll missing subject", ownerExpenseBody({ purpose: "Payroll" })],
        ["payroll vendor fields", ownerExpenseBody({ purpose: "Payroll", pay_subject_id: subject, vendor_id: vendor.id })],
        ["owner expense conditional field", ownerExpenseBody({ invoice_number: "forbidden" })],
        ["cash check number", ownerExpenseBody({ check_number: "forbidden" })],
        ["money number", ownerExpenseBody({ amount: { currency: "USD", minor_units: 10 } })],
        ["money extra property", ownerExpenseBody({ amount: { currency: "USD", minor_units: "1", value: "1" } })],
        ...invalidMoney.map((minorUnits) => [
          `money ${JSON.stringify(minorUnits)}`,
          ownerExpenseBody({ amount: { currency: "USD", minor_units: minorUnits } })
        ] as [string, Record<string, unknown>])
      ];
      const before = await operationCounts(inspector, target.tenantId);
      for (const [label, data] of rejected) {
        const response = await rejectContext.request.post(payoutUrl, { headers: mutationHeaders(), data });
        await expectErrorEnvelope(response, 422, "INVALID_FIELDS");
        expect(label).toBeTruthy();
      }
      expect(await operationCounts(inspector, target.tenantId)).toEqual(before);

      const checkPolicy = await inspector.query(
        `INSERT INTO bm.location_payout_policies (tenant_id,location_id,check_number_required)
         VALUES ($1,$2,true)`, [target.tenantId, target.locations[0]]
      );
      expect(checkPolicy.rowCount).toBe(1);
      await expectErrorEnvelope(await context.request.post(payoutUrl, {
        headers: mutationHeaders(), data: vendorBody(vendor.id)
      }), 422, "INVALID_FIELDS");
      expect((await context.request.post(payoutUrl, {
        headers: mutationHeaders(), data: vendorBody(vendor.id, { check_number: "REQUIRED-1" })
      })).status()).toBe(201);
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });

  test("HTTP-PAYOUT-02 rechecks Evidence authority on replay and leaves rejected state empty", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm013-http-evidence");
      const foreign = await createHttpTenant(runtime, "bm013-http-evidence-foreign");
      const manager = await createTenantActor(runtime, target, "manager", [target.locations[0]], "evidence-manager");
      await grantOperations(runtime, target, manager, target.locations[0], ["create", "view"]);
      const context = await actorContext(browser, manager);
      contexts.push(context);
      const payoutUrl = `/api/v1/locations/${target.locations[0]}/payouts`;
      const valid = await createCleanEvidence(inspector, target, target.locations[0]);
      const wrongLocation = await createCleanEvidence(inspector, target, target.locations[1]);
      const wrongPurpose = await createCleanEvidence(inspector, target, target.locations[0], "operational", "pos_report");
      const foreignEvidence = await createCleanEvidence(inspector, foreign, foreign.locations[0]);
      const inaccessible = [valid, wrongLocation, wrongPurpose, foreignEvidence, randomUUID()];
      const before = await operationCounts(inspector, target.tenantId);
      for (const evidenceId of inaccessible) {
        const response = await context.request.post(payoutUrl, {
          headers: mutationHeaders(), data: ownerExpenseBody({ evidence_ids: [evidenceId] })
        });
        await expectErrorEnvelope(response, 404, "NOT_FOUND");
        const serialized = JSON.stringify(await response.json());
        expect(serialized).not.toContain(evidenceId);
      }
      expect(await operationCounts(inspector, target.tenantId)).toEqual(before);

      const evidenceGrantId = await grantPermission(runtime, target, manager, target.locations[0],
        "evidence", ["view"], ["evidence"]);
      const key = randomUUID();
      const body = ownerExpenseBody({ evidence_ids: [valid] });
      const created = await context.request.post(payoutUrl, { headers: mutationHeaders(key), data: body });
      expect(created.status()).toBe(201);
      const createdBody = await created.json() as Record<string, unknown>;
      expect(createdBody.evidence_ids).toEqual([valid]);
      const afterCreate = await operationCounts(inspector, target.tenantId);
      await inspector.query(
        `UPDATE bm.permission_grants
            SET revoked_at=statement_timestamp(),version=version+1
          WHERE tenant_id=$1 AND id=$2`,
        [target.tenantId, evidenceGrantId]
      );
      const replay = await context.request.post(payoutUrl, { headers: mutationHeaders(key), data: body });
      await expectErrorEnvelope(replay, 404, "NOT_FOUND");
      expect(await operationCounts(inspector, target.tenantId)).toEqual(afterCreate);
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });

  test("HTTP-PAYOUT-03 proves Payroll historical eligibility and exact HTTP projections", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm013-http-payroll");
      const foreign = await createHttpTenant(runtime, "bm013-http-payroll-foreign");
      const creator = await createTenantActor(runtime, target, "employee", [target.locations[0]], "payroll-creator");
      const coworker = await createTenantActor(runtime, target, "employee", [target.locations[0]], "payroll-coworker");
      const payrollViewer = await createTenantActor(runtime, target, "manager", [target.locations[0]], "payroll-viewer");
      for (const actor of [creator, coworker, payrollViewer]) {
        await grantOperations(runtime, target, actor, target.locations[0], ["view", "create"]);
      }
      if (payrollViewer.membershipId === undefined || target.owner.membershipId === undefined) {
        throw new Error("Payroll-view fixture membership missing.");
      }
      await inspector.query(
        `INSERT INTO bm.permission_grants
           (tenant_id,id,membership_id,location_id,feature,actions,fields,
            can_delegate,granted_by_membership_id,grant_source)
         VALUES ($1,$2,$3,$4,'payroll',ARRAY['view'],ARRAY['payroll.*'],false,$5,'owner_delegation')`,
        [target.tenantId, randomUUID(), payrollViewer.membershipId, target.locations[0], target.owner.membershipId]
      );
      await grantTemporaryCoverage(runtime, target, creator, target.locations[0]);
      await grantTemporaryCoverage(runtime, target, coworker, target.locations[0], ["view"]);
      const creatorSubject = creator.employeeLocationIds[0];
      if (creatorSubject === undefined) throw new Error("Creator payroll subject missing.");

      const creatorContext = await actorContext(browser, creator);
      const coworkerContext = await actorContext(browser, coworker);
      const viewerContext = await actorContext(browser, payrollViewer);
      const ownerContext = await actorContext(browser, target.owner);
      contexts.push(creatorContext, coworkerContext, viewerContext, ownerContext);
      const payoutUrl = `/api/v1/locations/${target.locations[0]}/payouts`;
      const payroll = ownerExpenseBody({
        purpose: "Payroll",
        pay_subject_id: creatorSubject,
        amount: { currency: "USD", minor_units: "199999" },
        notes: "private payroll note"
      });
      // Audit FIN-A: the payouts API refuses employee payments; the record (an old employee payment) is made directly.
      await expectErrorEnvelope(await creatorContext.request.post(payoutUrl, { headers: mutationHeaders(), data: payroll }), 422, "INVALID_FIELDS");
      const made = await createPayout(runtime, { sessionId: creator.sessionId, locationId: target.locations[0], occurredAt: String(payroll.occurred_at),
        method: "Cash", purpose: "Payroll", paySubjectId: creatorSubject, amount: { currency: "USD", minorUnits: "199999" },
        notes: "private payroll note", evidenceIds: [], idempotencyKey: randomUUID() });
      const created = await creatorContext.request.get(`${payoutUrl}/${made.id}`);
      expect(created.status()).toBe(200);
      const creatorProjection = await created.json() as Record<string, unknown>;
      expect(creatorProjection.projection).toBe("creator_amount");
      expect(creatorProjection.amount).toEqual({ currency: "USD", minor_units: "199999" });
      for (const forbidden of ["pay_subject_id", "notes", "evidence_ids", "vendor_id", "invoice_number", "check_number"]) {
        expect(creatorProjection).not.toHaveProperty(forbidden);
      }
      const recordId = String(creatorProjection.id);
      const businessDate = String(creatorProjection.business_date);

      const full = await viewerContext.request.get(`${payoutUrl}/${recordId}`);
      expect(full.status()).toBe(200);
      expect(await full.json()).toMatchObject({
        id: recordId, projection: "authorized", pay_subject_id: creatorSubject,
        amount: { currency: "USD", minor_units: "199999" },
        notes: "private payroll note"
      });
      const ownerFull = await ownerContext.request.get(`${payoutUrl}/${recordId}`);
      expect((await ownerFull.json() as Record<string, unknown>).projection).toBe("authorized");
      const restricted = await coworkerContext.request.get(`${payoutUrl}/${recordId}`);
      expect(restricted.status()).toBe(200);
      const restrictedBody = await restricted.json() as Record<string, unknown>;
      expect(Object.keys(restrictedBody)).toEqual([
        "id", "version", "original_author_id", "business_date", "status", "purpose", "projection"
      ]);
      expect(restrictedBody.projection).toBe("restricted");
      expect(JSON.stringify(restrictedBody)).not.toMatch(/199999|private payroll note|pay_subject/iu);
      const restrictedPage = await coworkerContext.request.get(`${payoutUrl}?business_date=${businessDate}`);
      expect(JSON.stringify(await restrictedPage.json())).not.toMatch(/199999|private payroll note|pay_subject|count|total/iu);

      const today = new Date().toISOString().slice(0, 10);
      const occurred = new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString();
      const historicalDate = occurred.slice(0, 10);
      const historical = await createPayrollSubject(runtime, inspector, target, target.locations[0], {
        activeFrom: "2020-01-01", activeUntil: historicalDate
      });
      const ownerPayroll = (subject: string, occurredAt = new Date().toISOString()) => createPayout(runtime, { sessionId: target.owner.sessionId,
        locationId: target.locations[0], occurredAt, method: "Cash", purpose: "Payroll", paySubjectId: subject,
        amount: { currency: "USD", minorUnits: "101" }, notes: "", evidenceIds: [], idempotencyKey: randomUUID() });
      expect((await ownerPayroll(historical, occurred)).id).toEqual(expect.any(String));
      const ineligible = await createPayrollSubject(runtime, inspector, target, target.locations[0], {
        activeFrom: today
      });
      const oldOccurrence = new Date(Date.now() - 5 * 24 * 60 * 60_000).toISOString();
      await expect(ownerPayroll(ineligible, oldOccurrence)).rejects.toMatchObject({ code: "BM404" });
      const wrongLocationSubject = await createPayrollSubject(runtime, inspector, target, target.locations[1]);
      const foreignSubject = await createPayrollSubject(runtime, inspector, foreign, foreign.locations[0]);
      for (const subject of [wrongLocationSubject, foreignSubject, randomUUID()]) {
        await expect(ownerPayroll(subject)).rejects.toMatchObject({ code: "BM404" });
      }
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });

  test("HTTP-PAYOUT-04 preserves idempotency and single economic effects under HTTP concurrency", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm013-http-payout-concurrency");
      const manager = await createTenantActor(runtime, target, "manager", [target.locations[0]], "payout-concurrency-manager");
      const authorityId = await grantOperations(runtime, target, manager, target.locations[0], ["create", "view"]);
      const context = await actorContext(browser, manager);
      contexts.push(context);
      const payoutUrl = `/api/v1/locations/${target.locations[0]}/payouts`;
      const key = randomUUID();
      const body = ownerExpenseBody();
      const first = await context.request.post(payoutUrl, { headers: mutationHeaders(key), data: body });
      expect(first.status()).toBe(201);
      const firstBody = await first.json() as { id: string };
      const replay = await context.request.post(payoutUrl, { headers: mutationHeaders(key), data: body });
      expect(replay.status()).toBe(201);
      expect(await replay.json()).toEqual(firstBody);
      await expectErrorEnvelope(await context.request.post(payoutUrl, {
        headers: mutationHeaders(key), data: ownerExpenseBody({ amount: { currency: "USD", minor_units: "102" } })
      }), 409, "IDEMPOTENCY_CONFLICT");
      expect(await operationCounts(inspector, target.tenantId)).toMatchObject({
        payouts: "1", payout_commands: "1", payout_audits: "1", payout_outbox: "1", economic_events: "1"
      });

      const parallelKey = randomUUID();
      const sameKey = await Promise.all([
        context.request.post(payoutUrl, { headers: mutationHeaders(parallelKey), data: body }),
        context.request.post(payoutUrl, { headers: mutationHeaders(parallelKey), data: body })
      ]);
      expect(sameKey.map((response) => response.status())).toEqual([201, 201]);
      const sameBodies = await Promise.all(sameKey.map((response) => response.json() as Promise<{ id: string }>));
      expect(new Set(sameBodies.map((item) => item.id)).size).toBe(1);
      const distinct = await Promise.all([
        context.request.post(payoutUrl, { headers: mutationHeaders(), data: ownerExpenseBody({ notes: "distinct-a" }) }),
        context.request.post(payoutUrl, { headers: mutationHeaders(), data: ownerExpenseBody({ notes: "distinct-b" }) })
      ]);
      expect(distinct.map((response) => response.status()).sort()).toEqual([201, 201]);
      expect(await operationCounts(inspector, target.tenantId)).toMatchObject({
        payouts: "4", payout_commands: "4", payout_audits: "4", payout_outbox: "4", economic_events: "4"
      });
      const privacy = await inspector.query<{ details: unknown; payload: unknown }>(
        `SELECT audit.details,outbox.payload
           FROM bm.audit_events audit
           JOIN bm.outbox_events outbox
             ON outbox.tenant_id=audit.tenant_id AND outbox.aggregate_id=audit.record_id
          WHERE audit.tenant_id=$1 AND audit.action='operations.payout.created'`,
        [target.tenantId]
      );
      expect(JSON.stringify(privacy.rows)).not.toMatch(/minor_units|amount|notes|provider|storage|snapshot|total|count/iu);

      await inspector.query(
        `UPDATE bm.permission_grants SET revoked_at=statement_timestamp(),version=version+1
          WHERE tenant_id=$1 AND id=$2`, [target.tenantId, authorityId]
      );
      await expectErrorEnvelope(await context.request.post(payoutUrl, {
        headers: mutationHeaders(key), data: body
      }), 403, "FORBIDDEN");
      expect(await operationCounts(inspector, target.tenantId)).toMatchObject({
        payouts: "4", payout_commands: "4", payout_audits: "4", payout_outbox: "4", economic_events: "4"
      });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });
});
