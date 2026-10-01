import { expect, test } from "@playwright/test";
import {
  actorContext,
  createExpiredSessionActor,
  createHttpTenant,
  createSupportActor,
  createTenantActor,
  expectErrorEnvelope,
  grantOperations,
  grantTemporaryCoverage,
  inspectionPool,
  mutationHeaders,
  ownerExpenseBody,
  publishGraceOnlyAssignment,
  runtimePool
} from "./bm013-http-helpers.js";

test.describe("BM-013 HTTP actor and authority composition", () => {
  test("HTTP-AUTH-01 applies the owner/partner/manager/employee/support/tenant/location matrix", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm013-http-authority");
      const foreign = await createHttpTenant(runtime, "bm013-http-foreign");
      const partner = await createTenantActor(runtime, target, "partner", [], "authority-partner");
      const manager = await createTenantActor(runtime, target, "manager", [target.locations[0]], "authority-manager");
      const employee = await createTenantActor(runtime, target, "employee", [target.locations[0]], "authority-employee");
      const graceOnly = await createTenantActor(runtime, target, "employee", [target.locations[0]], "authority-grace");
      const assignmentDefaultsOnly = await createTenantActor(
        runtime, target, "employee", [target.locations[0]], "authority-assignment-defaults"
      );
      const wrongLocation = await createTenantActor(runtime, target, "manager", [target.locations[1]], "authority-wrong-location");
      for (const actor of [partner, manager, employee]) {
        await grantOperations(runtime, target, actor, target.locations[0]);
      }
      await grantOperations(runtime, target, wrongLocation, target.locations[1]);
      await grantTemporaryCoverage(runtime, target, employee, target.locations[0]);
      await publishGraceOnlyAssignment(runtime, target, graceOnly, target.locations[0]);

      const noGrant = await createSupportActor(runtime, inspector, target, { label: "support-no-grant" });
      const readOnly = await createSupportActor(runtime, inspector, target, {
        label: "support-read-only", mode: "READ_ONLY", actions: ["view"],
        fields: ["operations.*", "operations.vendors"]
      });
      const full = await createSupportActor(runtime, inspector, target, {
        label: "support-full", mode: "FULL", actions: ["view", "create", "settings"],
        fields: ["operations.*", "operations.vendors"]
      });
      const expired = await createSupportActor(runtime, inspector, target, {
        label: "support-expired", mode: "FULL", actions: ["view", "create", "settings"],
        fields: ["operations.*", "operations.vendors"], expires: "past"
      });
      const revoked = await createSupportActor(runtime, inspector, target, {
        label: "support-revoked", mode: "FULL", actions: ["view", "create", "settings"],
        fields: ["operations.*", "operations.vendors"], status: "revoked"
      });
      const absoluteExpired = await createExpiredSessionActor(runtime, target, "absolute-expired");

      const owner = await actorContext(browser, target.owner);
      contexts.push(owner);
      const payouts = `/api/v1/locations/${target.locations[0]}/payouts`;
      const vendors = `/api/v1/locations/${target.locations[0]}/vendors`;
      const vendorResponse = await owner.request.post(vendors, {
        headers: mutationHeaders(),
        data: { name: "Authority Matrix Vendor", location_ids: [target.locations[0]] }
      });
      expect(vendorResponse.status()).toBe(201);
      const vendor = await vendorResponse.json() as { id: string };
      const seedResponse = await owner.request.post(payouts, {
        headers: mutationHeaders(), data: ownerExpenseBody()
      });
      expect(seedResponse.status()).toBe(201);
      const seed = await seedResponse.json() as { id: string; business_date: string };

      const matrix = [
        ["owner", target.owner, 201, 200, 200],
        ["partner", partner, 201, 200, 200],
        ["manager", manager, 201, 200, 200],
        ["employee with actual coverage", employee, 201, 200, 200],
        ["READ_ONLY support", readOnly, 403, 200, 200],
        ["FULL support", full, 201, 200, 200],
        ["platform administrator without grant", noGrant, 404, 404, 404],
        ["expired support", expired, 401, 401, 401],
        ["revoked support", revoked, 401, 401, 401],
        ["wrong-tenant owner", foreign.owner, 403, 403, 404],
        ["wrong-location manager", wrongLocation, 403, 403, 404],
        ["grace-only employee using assignment defaults", graceOnly, 201, 200, 200],
        ["assignment-default employee without schedule or coverage", assignmentDefaultsOnly, 201, 200, 200],
        ["absolute-expired session", absoluteExpired, 401, 401, 401]
      ] as const;

      for (const [label, actor, createStatus, listStatus, detailStatus] of matrix) {
        const context = await actorContext(browser, actor);
        contexts.push(context);
        const create = await context.request.post(payouts, {
          headers: mutationHeaders(), data: ownerExpenseBody()
        });
        expect(create.status(), `${label} payout create`).toBe(createStatus);
        const list = await context.request.get(`${payouts}?business_date=${seed.business_date}`);
        expect(list.status(), `${label} payout list`).toBe(listStatus);
        const detail = await context.request.get(`${payouts}/${seed.id}`);
        expect(detail.status(), `${label} payout detail`).toBe(detailStatus);
        if (createStatus !== 201) {
          const expectedCode = createStatus === 401 ? "UNAUTHENTICATED" :
            createStatus === 404 ? "NOT_FOUND" : "FORBIDDEN";
          await expectErrorEnvelope(create, createStatus, expectedCode);
        } else {
          expect(await create.json()).toMatchObject({ projection: "authorized", purpose: "Owner Expense" });
        }
        if (listStatus === 200) {
          const body = await list.json() as Record<string, unknown>;
          expect(Object.keys(body)).toEqual(["items", "next_cursor"]);
        }
        if (detailStatus === 200) {
          expect(await detail.json()).toMatchObject({ id: seed.id });
        }
      }

      const vendorReadMatrix = [
        ["owner", target.owner, 200, 200],
        ["partner", partner, 200, 200],
        ["manager", manager, 200, 200],
        ["employee", employee, 200, 200],
        ["READ_ONLY support", readOnly, 200, 200],
        ["FULL support", full, 200, 200],
        ["no-grant support", noGrant, 404, 404],
        ["wrong tenant", foreign.owner, 200, 404],
        ["wrong location", wrongLocation, 200, 404]
      ] as const;
      for (const [label, actor, listStatus, detailStatus] of vendorReadMatrix) {
        const context = await actorContext(browser, actor);
        contexts.push(context);
        const list = await context.request.get(vendors);
        expect(list.status(), `${label} vendor list`).toBe(listStatus);
        if (listStatus === 200) {
          const body = await list.json() as { items: readonly unknown[] };
          expect(body.items.length, `${label} vendor nondisclosure`).toBe(detailStatus === 200 ? 1 : 0);
        }
        expect((await context.request.get(`${vendors}/${vendor.id}`)).status(), `${label} vendor detail`)
          .toBe(detailStatus);
      }
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });

  test("HTTP-AUTH-02 rejects partial multi-location grants without composing authority", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm013-http-partial");
      const partner = await createTenantActor(runtime, target, "partner", [], "partial-partner");
      await grantOperations(runtime, target, partner, target.locations[0], ["manage_settings"]);
      await grantOperations(runtime, target, partner, target.locations[1], ["manage_settings"]);
      const context = await actorContext(browser, partner);
      contexts.push(context);
      const response = await context.request.post(`/api/v1/locations/${target.locations[0]}/vendors`, {
        headers: mutationHeaders(),
        data: { name: "Partial Authority Vendor", location_ids: [target.locations[0], target.locations[1]] }
      });
      await expectErrorEnvelope(response, 403, "FORBIDDEN");
      const state = await inspector.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM bm.permanent_vendors WHERE tenant_id=$1",
        [target.tenantId]
      );
      expect(state.rows[0]?.count).toBe("0");
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });
});
