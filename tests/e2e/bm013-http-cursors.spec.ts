import { createHmac, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  actorContext,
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

const CURSOR_SHAPE = /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u;

function tamperCursorTag(cursor: string): string {
  const parts = cursor.split(".");
  if (parts.length !== 3 || parts[2] === undefined || !CURSOR_SHAPE.test(cursor)) {
    throw new Error("Cursor fixture is malformed.");
  }
  const tag = parts[2];
  return `${parts[0]}.${parts[1]}.${tag[0] === "A" ? "B" : "A"}${tag.slice(1)}`;
}

function resignCursor(cursor: string, domain: string, mutate: (payload: Record<string, unknown>) => void,
  secret = process.env.BETTER_AUTH_SECRET ?? ""): string {
  const parts = cursor.split(".");
  if (parts.length !== 3 || parts[1] === undefined) throw new Error("Cursor fixture is malformed.");
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
  mutate(payload);
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signed = `v1.${encoded}`;
  const key = createHmac("sha256", secret).update(domain).digest();
  const tag = createHmac("sha256", key).update(signed).digest("base64url");
  return `${signed}.${tag}`;
}

function cursorPayload(cursor: string): Record<string, unknown> {
  const encoded = cursor.split(".")[1];
  if (encoded === undefined) throw new Error("Cursor payload is missing.");
  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Record<string, unknown>;
}

async function secondSession(runtime: ReturnType<typeof runtimePool>, actor: HttpActor, tenantId: string): Promise<HttpActor> {
  const sessionId = randomUUID();
  const sessionToken = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  await runtime.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [sessionId, actor.userId, sessionToken, tenantId]
  );
  return { ...actor, sessionId, sessionToken };
}

test.describe("BM-013 route-level cursor security", () => {
  test("cursor tag tampering stays deterministic when the selected character is already A", () => {
    const cursor = `v1.eyJ2IjoxfQ.${"A".repeat(43)}`;
    const tampered = tamperCursorTag(cursor);
    expect(tampered).not.toBe(cursor);
    expect(tampered).toMatch(CURSOR_SHAPE);
    expect(tampered.split(".")[2]?.at(0)).toBe("B");
  });

  test("HTTP-CURSOR-01 binds payout cursor scope and keeps frozen traversal private", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm013-http-payout-cursor");
      const foreign = await createHttpTenant(runtime, "bm013-http-payout-cursor-foreign");
      const ownerContext = await actorContext(browser, target.owner);
      const foreignContext = await actorContext(browser, foreign.owner);
      contexts.push(ownerContext, foreignContext);
      const payoutUrl = `/api/v1/locations/${target.locations[0]}/payouts`;
      // Yesterday keeps every fixed hour in the past whatever time the suite runs (future times are refused).
      const date = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      const createdIds: string[] = [];
      for (let index = 0; index < 4; index += 1) {
        const response = await ownerContext.request.post(payoutUrl, {
          headers: mutationHeaders(),
          data: ownerExpenseBody({ occurred_at: `${date}T${String(8 + index).padStart(2, "0")}:00:00.000Z`,
            notes: `frozen-${index}` })
        });
        expect(response.status()).toBe(201);
        createdIds.push(String((await response.json() as { id: string }).id));
      }
      const first = await ownerContext.request.get(`${payoutUrl}?business_date=${date}&limit=2`);
      expect(first.status()).toBe(200);
      const firstBody = await first.json() as { items: readonly { id: string }[]; next_cursor: string };
      expect(firstBody.items).toHaveLength(2);
      expect(firstBody.next_cursor).toEqual(expect.any(String));
      const later = await ownerContext.request.post(payoutUrl, {
        headers: mutationHeaders(),
        data: ownerExpenseBody({ occurred_at: `${date}T15:00:00.000Z`, notes: "later insert" })
      });
      const laterId = String((await later.json() as { id: string }).id);
      const second = await ownerContext.request.get(
        `${payoutUrl}?business_date=${date}&limit=2&cursor=${encodeURIComponent(firstBody.next_cursor)}`
      );
      expect(second.status()).toBe(200);
      const secondBody = await second.json() as { items: readonly { id: string }[]; next_cursor: string | null };
      expect(secondBody.next_cursor).toBeNull();
      const traversal = [...firstBody.items, ...secondBody.items].map((item) => item.id);
      expect(traversal).toHaveLength(4);
      expect(new Set(traversal)).toEqual(new Set(createdIds));
      expect(traversal).not.toContain(laterId);
      const fresh = await ownerContext.request.get(`${payoutUrl}?business_date=${date}&limit=100`);
      expect((await fresh.json() as { items: readonly { id: string }[] }).items.map((item) => item.id)).toContain(laterId);
      expect(JSON.stringify([firstBody, secondBody])).not.toMatch(/snapshot|asOf|authority|payrollAuthority|employeeAuthority|count/iu);

      const cursor = firstBody.next_cursor;
      const domain = "bm:payout-cursor:v1";
      const payload = cursorPayload(cursor);
      const mutations: readonly [string, (value: Record<string, unknown>) => void, number, string][] = [
        ["actor", (value) => { value.a = randomUUID(); }, 400, "INVALID_REQUEST"],
        ["session", (value) => { value.e = randomUUID(); }, 400, "INVALID_REQUEST"],
        ["tenant", (value) => { value.t = randomUUID(); }, 400, "INVALID_REQUEST"],
        ["location", (value) => { value.l = target.locations[1]; }, 400, "INVALID_REQUEST"],
        ["support grant", (value) => { value.g = randomUUID(); }, 400, "INVALID_REQUEST"],
        ["business date", (value) => { value.b = "2001-01-01"; }, 400, "INVALID_REQUEST"],
        ["filter", (value) => { value.f = "complete"; }, 400, "INVALID_REQUEST"],
        ["operations authority", (value) => { value.oa = "f".repeat(64); }, 409, "STATE_CONFLICT"],
        ["payroll authority", (value) => { value.pa = "e".repeat(64); }, 409, "STATE_CONFLICT"],
        ["employee authority", (value) => { value.ea = "d".repeat(64); }, 409, "STATE_CONFLICT"],
        ["snapshot", (value) => { value.s = randomUUID(); }, 409, "STATE_CONFLICT"],
        ["asOf", (value) => { value.z = "2020-01-01T00:00:00.000Z"; }, 409, "STATE_CONFLICT"],
        ["keyset", (value) => { value.k = { ...(value.k as object), r: "not-a-uuid" }; }, 400, "INVALID_REQUEST"]
      ];
      for (const [label, mutate, status, code] of mutations) {
        const substituted = resignCursor(cursor, domain, mutate);
        const response = await ownerContext.request.get(
          `${payoutUrl}?business_date=${date}&limit=2&cursor=${encodeURIComponent(substituted)}`
        );
        await expectErrorEnvelope(response, status, code);
        expect(label).toBeTruthy();
      }
      const changedLimit = resignCursor(cursor, domain, (value) => { value.n = 3; });
      await expectErrorEnvelope(await ownerContext.request.get(
        `${payoutUrl}?business_date=${date}&limit=2&cursor=${encodeURIComponent(changedLimit)}`
      ), 400, "INVALID_REQUEST");

      const anotherSession = await secondSession(runtime, target.owner, target.tenantId);
      const anotherContext = await actorContext(browser, anotherSession);
      contexts.push(anotherContext);
      await expectErrorEnvelope(await anotherContext.request.get(
        `${payoutUrl}?business_date=${date}&cursor=${encodeURIComponent(cursor)}`
      ), 400, "INVALID_REQUEST");
      await expectErrorEnvelope(await foreignContext.request.get(
        `/api/v1/locations/${foreign.locations[0]}/payouts?business_date=${date}&cursor=${encodeURIComponent(cursor)}`
      ), 400, "INVALID_REQUEST");

      const tamperedTag = tamperCursorTag(cursor);
      expect(tamperedTag).not.toBe(cursor);
      expect(tamperedTag).toMatch(CURSOR_SHAPE);
      const malformed = ["", "x", cursor.slice(0, -1), `${cursor}x`, tamperedTag,
        cursor.replace(/./u, "=."), "x".repeat(2001),
        resignCursor(cursor, domain, () => {}, "rotated-secret-which-is-long-enough-000000000")];
      for (const value of malformed) {
        await expectErrorEnvelope(await ownerContext.request.get(
          `${payoutUrl}?business_date=${date}&cursor=${encodeURIComponent(value)}`
        ), 400, "INVALID_REQUEST");
      }
      const snapshots = await inspector.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM bm.payout_read_snapshots WHERE tenant_id=$1",
        [target.tenantId]
      );
      expect(Number(snapshots.rows[0]?.count)).toBeGreaterThanOrEqual(2);
      expect(payload).not.toHaveProperty("amount");
      expect(payload).not.toHaveProperty("count");
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });

  test("HTTP-CURSOR-02 binds vendor cursors, rejects payout cross-domain cursors, and exposes no normalized name", async ({ browser }) => {
    const runtime = runtimePool();
    const inspector = inspectionPool();
    const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
    try {
      const target = await createHttpTenant(runtime, "bm013-http-vendor-cursor");
      const context = await actorContext(browser, target.owner);
      contexts.push(context);
      const vendorUrl = `/api/v1/locations/${target.locations[0]}/vendors`;
      for (let index = 0; index < 3; index += 1) {
        expect((await context.request.post(vendorUrl, {
          headers: mutationHeaders(),
          data: { name: `Cursor Vendor ${index}`, location_ids: [target.locations[0]] }
        })).status()).toBe(201);
      }
      const first = await context.request.get(`${vendorUrl}?limit=1`);
      const firstBody = await first.json() as { items: readonly unknown[]; next_cursor: string };
      expect(firstBody.items).toHaveLength(1);
      const cursor = firstBody.next_cursor;
      expect(cursor).toEqual(expect.any(String));
      const decoded = JSON.stringify(cursorPayload(cursor));
      expect(decoded).not.toMatch(/normalized|Cursor Vendor|name/iu);
      const domain = "bm:permanent-vendor-cursor:v1";
      const mutations: readonly [string, (value: Record<string, unknown>) => void, number, string][] = [
        ["actor", (value) => { value.a = randomUUID(); }, 400, "INVALID_REQUEST"],
        ["session", (value) => { value.e = randomUUID(); }, 400, "INVALID_REQUEST"],
        ["tenant", (value) => { value.t = randomUUID(); }, 400, "INVALID_REQUEST"],
        ["location", (value) => { value.l = target.locations[1]; }, 400, "INVALID_REQUEST"],
        ["support grant", (value) => { value.g = randomUUID(); }, 400, "INVALID_REQUEST"],
        ["projection domain", (value) => { value.p = "payout:v1"; }, 400, "INVALID_REQUEST"],
        ["authority", (value) => { value.q = "f".repeat(64); }, 409, "STATE_CONFLICT"],
        ["keyset", (value) => { value.k = "not-a-uuid"; }, 400, "INVALID_REQUEST"]
      ];
      for (const [label, mutate, status, code] of mutations) {
        const substituted = resignCursor(cursor, domain, mutate);
        const response = await context.request.get(
          `${vendorUrl}?limit=1&cursor=${encodeURIComponent(substituted)}`
        );
        expect(response.status(), label).toBe(status);
        if (code !== "") await expectErrorEnvelope(response, status, code);
      }
      const changedLimit = resignCursor(cursor, domain, (value) => { value.n = 2; });
      await expectErrorEnvelope(await context.request.get(
        `${vendorUrl}?limit=1&cursor=${encodeURIComponent(changedLimit)}`
      ), 400, "INVALID_REQUEST");

      const payout = await context.request.post(`/api/v1/locations/${target.locations[0]}/payouts`, {
        headers: mutationHeaders(), data: ownerExpenseBody()
      });
      const payoutBody = await payout.json() as { business_date: string };
      await context.request.post(`/api/v1/locations/${target.locations[0]}/payouts`, {
        headers: mutationHeaders(), data: ownerExpenseBody({ occurred_at: new Date(Date.now() + 1_000).toISOString() })
      });
      const payoutPage = await context.request.get(
        `/api/v1/locations/${target.locations[0]}/payouts?business_date=${payoutBody.business_date}&limit=1`
      );
      const payoutCursor = String((await payoutPage.json() as { next_cursor: string }).next_cursor);
      await expectErrorEnvelope(await context.request.get(`${vendorUrl}?cursor=${encodeURIComponent(payoutCursor)}`),
        400, "INVALID_REQUEST");
      await expectErrorEnvelope(await context.request.get(
        `/api/v1/locations/${target.locations[0]}/payouts?business_date=${payoutBody.business_date}&cursor=${encodeURIComponent(cursor)}`
      ), 400, "INVALID_REQUEST");

      const tamperedTag = tamperCursorTag(cursor);
      expect(tamperedTag).not.toBe(cursor);
      expect(tamperedTag).toMatch(CURSOR_SHAPE);
      for (const value of ["", "x", cursor.slice(0, -1), `${cursor}x`, tamperedTag,
        cursor.replace(/./u, "=."), "x".repeat(2001),
        resignCursor(cursor, domain, () => {}, "rotated-secret-which-is-long-enough-000000000")]) {
        await expectErrorEnvelope(await context.request.get(`${vendorUrl}?cursor=${encodeURIComponent(value)}`),
          400, "INVALID_REQUEST");
      }

      const manager = await createTenantActor(runtime, target, "manager", [target.locations[0]], "cursor-manager");
      const authorityId = await grantOperations(runtime, target, manager, target.locations[0], ["view"]);
      const managerContext = await actorContext(browser, manager);
      contexts.push(managerContext);
      const managerFirst = await managerContext.request.get(`${vendorUrl}?limit=1`);
      const managerCursor = String((await managerFirst.json() as { next_cursor: string }).next_cursor);
      await inspector.query(
        `UPDATE bm.permission_grants
            SET revoked_at=statement_timestamp(),version=version+1
          WHERE tenant_id=$1 AND id=$2`,
        [target.tenantId, authorityId]
      );
      await expectErrorEnvelope(await managerContext.request.get(
        `${vendorUrl}?limit=1&cursor=${encodeURIComponent(managerCursor)}`
      ), 409, "STATE_CONFLICT");
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await runtime.end();
      await inspector.end();
    }
  });
});
