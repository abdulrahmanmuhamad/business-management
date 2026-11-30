import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { requestOwnAdvance } from "../../packages/database/dist/index.js";
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, mutationHeaders, runtimePool } from "./bm013-http-helpers.js";

// Post-#240 audit CP24 (migration 222): the Pay page's advance decision, repeated as the same HTTP request with the same
// key after it saved (a retry after a lost answer), gets the first answer back; a different decision with that key is
// refused as a conflict, and the advance moved once.
const idempotent = (key: string) => ({ ...mutationHeaders(key), "sec-fetch-site": "same-origin" });

test("Pay: a repeated advance decision replays its answer", async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, "Advance replay"), location = target.locations[0] ?? "";
  const worker = await createTenantActor(pool, target, "employee", [location], "Replay");
  try {
    const asked = await requestOwnAdvance(pool, { sessionId: worker.sessionId, employeeLocationId: worker.employeeLocationIds[0] ?? "",
      amount: { currency: "USD", minorUnits: "3000" }, requestedDate: new Date().toISOString().slice(0, 10), idempotencyKey: randomUUID() });
    const context = await actorContext(browser, target.owner, "UTC"), owner = await context.newPage();
    const key = `advance-decide-${randomUUID()}`, data = { advance_id: asked.id, approve: true, expected_version: Number(asked.version) };
    const first = await owner.request.post("/api/v1/pay/advances/decide", { headers: idempotent(key), data });
    expect(first.status()).toBe(200);
    const again = await owner.request.post("/api/v1/pay/advances/decide", { headers: idempotent(key), data });
    expect(again.status()).toBe(200);
    expect(await again.json()).toEqual(await first.json());
    const changed = await owner.request.post("/api/v1/pay/advances/decide", { headers: idempotent(key), data: { ...data, approve: false } });
    expect(changed.status()).toBe(409);
    // The advance moved once: the page's list shows the version the first answer returned.
    const saved = (await first.json()) as { advance: { version: number } };
    expect(saved.advance.version).toBeGreaterThan(Number(asked.version));
    const listed = (await (await owner.request.get("/api/v1/pay/advances", { headers: { "sec-fetch-site": "same-origin" } })).json()) as { open: { id: string; version: number }[] };
    expect(listed.open.find((a) => a.id === asked.id)?.version).toBe(saved.advance.version);
    await context.close();
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
