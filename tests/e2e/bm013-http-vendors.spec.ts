import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  actorContext,
  createHttpTenant,
  expectErrorEnvelope,
  inspectionPool,
  mutationHeaders,
  runtimePool
} from "./bm013-http-helpers.js";

type Relationship = readonly ["identical" | "overlapping" | "disjoint", readonly number[], readonly number[]];

const relationships: readonly Relationship[] = [
  ["identical", [0], [0]],
  ["overlapping", [0, 1], [1, 2]],
  ["disjoint", [0], [1]]
];

test.describe("BM-013 HTTP permanent-vendor collisions", () => {
  test("HTTP-VENDOR-01 returns the canonical projection and separates replay from state conflict", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm013-http-vendor-canonical");
      const foreign = await createHttpTenant(runtime, "bm013-http-vendor-cross-tenant");
      const context = await actorContext(browser, target.owner);
      const foreignContext = await actorContext(browser, foreign.owner);
      contexts.push(context, foreignContext);
      const url = `/api/v1/locations/${target.locations[0]}/vendors`;
      const key = randomUUID();
      const body = { name: "  HTTP Vendor  ", location_ids: [target.locations[0]] };
      const create = await context.request.post(url, { headers: mutationHeaders(key), data: body });
      expect(create.status()).toBe(201);
      const vendor = await create.json() as Record<string, unknown>;
      expect(Object.keys(vendor)).toEqual(["id", "version", "name", "location_bindings"]);
      expect(vendor).toEqual({ id: expect.any(String), version: 1, name: "HTTP Vendor",
        location_bindings: [{ location_id: target.locations[0] }] });
      expect(JSON.stringify(vendor)).not.toMatch(/normalized|tenant|creator|timestamp/iu);
      const replay = await context.request.post(url, { headers: mutationHeaders(key), data: body });
      expect(replay.status()).toBe(201);
      expect(await replay.json()).toEqual(vendor);
      await expectErrorEnvelope(await context.request.post(url, {
        headers: mutationHeaders(key), data: { ...body, name: "Changed" }
      }), 409, "IDEMPOTENCY_CONFLICT");
      const conflict = await context.request.post(url, {
        headers: mutationHeaders(), data: { ...body, name: " http   vendor " }
      });
      const conflictBody = await expectErrorEnvelope(conflict, 409, "STATE_CONFLICT");
      expect(JSON.stringify(conflictBody)).not.toMatch(/HTTP Vendor|normalized|binding|tenant|creator|existing/iu);
      expect(JSON.stringify(conflictBody)).not.toContain(String(vendor.id));
      const list = await context.request.get(url);
      expect(list.status()).toBe(200);
      expect(await list.json()).toEqual({ items: [vendor], next_cursor: null });
      expect((await context.request.get(`${url}/${String(vendor.id)}`)).status()).toBe(200);

      const foreignCreate = await foreignContext.request.post(
        `/api/v1/locations/${foreign.locations[0]}/vendors`, {
          headers: mutationHeaders(), data: { name: "http vendor", location_ids: [foreign.locations[0]] }
        }
      );
      expect(foreignCreate.status()).toBe(201);
      const state = await inspector.query<Record<string, string>>(
        `SELECT
          (SELECT count(*)::text FROM bm.permanent_vendors WHERE tenant_id=$1) AS vendors,
          (SELECT count(*)::text FROM bm.permanent_vendor_locations WHERE tenant_id=$1) AS bindings,
          (SELECT count(*)::text FROM bm.permanent_vendor_lifecycle_facts WHERE tenant_id=$1) AS vendor_facts,
          (SELECT count(*)::text FROM bm.permanent_vendor_location_lifecycle_facts WHERE tenant_id=$1) AS binding_facts,
          (SELECT count(*)::text FROM bm.idempotency_records WHERE tenant_id=$1
            AND operation='operations.vendor.create') AS commands,
          (SELECT count(*)::text FROM bm.audit_events WHERE tenant_id=$1
            AND action='operations.vendor.created') AS audits,
          (SELECT count(*)::text FROM bm.outbox_events WHERE tenant_id=$1
            AND aggregate_type='vendor') AS outbox`, [target.tenantId]
      );
      expect(state.rows[0]).toEqual({ vendors: "1", bindings: "1", vendor_facts: "1",
        binding_facts: "1", commands: "1", audits: "1", outbox: "0" });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });

  test("HTTP-VENDOR-02 rejects sequential identical/overlapping/disjoint bindings without loser state", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      for (const [relationship, firstIndexes, secondIndexes] of relationships) {
        const target = await createHttpTenant(runtime, `bm013-http-vendor-sequential-${relationship}`);
        const context = await actorContext(browser, target.owner);
        contexts.push(context);
        const firstLocations = firstIndexes.map((index) => target.locations[index] as string);
        const secondLocations = secondIndexes.map((index) => target.locations[index] as string);
        const firstUrl = `/api/v1/locations/${firstLocations[0]}/vendors`;
        const secondUrl = `/api/v1/locations/${secondLocations[0]}/vendors`;
        const first = await context.request.post(firstUrl, {
          headers: mutationHeaders(),
          data: { name: `Sequential ${relationship}`, location_ids: firstLocations }
        });
        expect(first.status(), relationship).toBe(201);
        const winner = await first.json() as { location_bindings: readonly { location_id: string }[] };
        const conflict = await context.request.post(secondUrl, {
          headers: mutationHeaders(),
          data: { name: ` sequential  ${relationship.toUpperCase()} `, location_ids: secondLocations }
        });
        await expectErrorEnvelope(conflict, 409, "STATE_CONFLICT");
        const state = await inspector.query<Record<string, string>>(
          `SELECT
            (SELECT count(*)::text FROM bm.permanent_vendors WHERE tenant_id=$1) AS vendors,
            (SELECT count(*)::text FROM bm.permanent_vendor_locations WHERE tenant_id=$1) AS bindings,
            (SELECT count(*)::text FROM bm.permanent_vendor_lifecycle_facts WHERE tenant_id=$1) AS vendor_facts,
            (SELECT count(*)::text FROM bm.permanent_vendor_location_lifecycle_facts WHERE tenant_id=$1) AS binding_facts,
            (SELECT count(*)::text FROM bm.idempotency_records WHERE tenant_id=$1
              AND operation='operations.vendor.create') AS commands,
            (SELECT count(*)::text FROM bm.audit_events WHERE tenant_id=$1
              AND action='operations.vendor.created') AS audits`, [target.tenantId]
        );
        expect(state.rows[0]).toEqual({ vendors: "1", bindings: String(firstLocations.length),
          vendor_facts: "1", binding_facts: String(firstLocations.length), commands: "1", audits: "1" });
        expect(winner.location_bindings.map((binding) => binding.location_id).sort()).toEqual([...firstLocations].sort());
      }
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });

  test("HTTP-VENDOR-03 serializes concurrent identical/overlapping/disjoint bindings to one 201 and one generic 409", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      for (const [relationship, firstIndexes, secondIndexes] of relationships) {
        const target = await createHttpTenant(runtime, `bm013-http-vendor-concurrent-${relationship}`);
        const context = await actorContext(browser, target.owner);
        contexts.push(context);
        const attempts = [firstIndexes, secondIndexes].map((indexes, attemptIndex) => {
          const locations = indexes.map((index) => target.locations[index] as string);
          return {
            locations,
            promise: context.request.post(`/api/v1/locations/${locations[0]}/vendors`, {
              headers: mutationHeaders(),
              data: {
                name: attemptIndex === 0 ? `Concurrent ${relationship}` : ` concurrent  ${relationship.toUpperCase()} `,
                location_ids: locations
              }
            })
          };
        });
        const responses = await Promise.all(attempts.map((attempt) => attempt.promise));
        expect(responses.map((response) => response.status()).sort(), relationship).toEqual([201, 409]);
        const winnerIndex = responses.findIndex((response) => response.status() === 201);
        const loserIndex = responses.findIndex((response) => response.status() === 409);
        const winner = await responses[winnerIndex]?.json() as { location_bindings: readonly { location_id: string }[] };
        const loser = responses[loserIndex];
        if (loser === undefined) throw new Error("Expected concurrent vendor loser.");
        const loserBody = await expectErrorEnvelope(loser, 409, "STATE_CONFLICT");
        expect(Object.keys(loserBody)).toEqual(["code", "request_id", "message"]);
        const winningLocations = attempts[winnerIndex]?.locations;
        expect(winningLocations).toBeDefined();
        expect(winner.location_bindings.map((binding) => binding.location_id).sort())
          .toEqual([...(winningLocations ?? [])].sort());
        const state = await inspector.query<Record<string, string>>(
          `SELECT
            (SELECT count(*)::text FROM bm.permanent_vendors WHERE tenant_id=$1) AS vendors,
            (SELECT count(*)::text FROM bm.permanent_vendor_locations WHERE tenant_id=$1) AS bindings,
            (SELECT count(*)::text FROM bm.permanent_vendor_lifecycle_facts WHERE tenant_id=$1) AS vendor_facts,
            (SELECT count(*)::text FROM bm.permanent_vendor_location_lifecycle_facts WHERE tenant_id=$1) AS binding_facts,
            (SELECT count(*)::text FROM bm.idempotency_records WHERE tenant_id=$1
              AND operation='operations.vendor.create') AS commands,
            (SELECT count(*)::text FROM bm.audit_events WHERE tenant_id=$1
              AND action='operations.vendor.created') AS audits`, [target.tenantId]
        );
        expect(state.rows[0]).toEqual({ vendors: "1", bindings: String(winningLocations?.length ?? 0),
          vendor_facts: "1", binding_facts: String(winningLocations?.length ?? 0), commands: "1", audits: "1" });
      }
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });
});
