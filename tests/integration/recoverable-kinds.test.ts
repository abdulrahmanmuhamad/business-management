import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, openSubmissionIntents, prepareSubmissionIntent, resolveSubmissionIntent, saveFormDraft } from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// FX-06 / FX-07 (migration 241): every inventory money form may record its original command; draft content stays
// limited to each form's own text fields, and forms with no draftable text accept none.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });
let t: Awaited<ReturnType<typeof createPosMigrationTenant>>, sid = "";
beforeAll(async () => {
  t = await createPosMigrationTenant(pool, `Kinds ${randomUUID().slice(0, 6)}`);
  sid = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [sid, t.owner.userId, randomUUID().replaceAll("-", ""), t.tenantId]);
});
const kinds = ["operations.correction", "operations.cancellation", "cash.pickup", "cash.conversion", "cash.start", "cash.undo", "cash.transfer", "lottery.day",
  "fuel.ledger", "ebt.entry", "pnc.receipt", "pos.report", "pay.record", "pay.advance", "pay.advance-decision", "hours.unscheduled", "hours.time-log",
  "hours.clock-out"];

describe("recoverable form kinds (241)", () => {
  it.each(kinds)("%s records its original command, body request_id included, and lists it back unchanged", async (kind) => {
    const location = t.locations[0] ?? "", key = `${kind}-${randomUUID()}`, body = { request_id: randomUUID(), cents: 1250, note: null };
    const intent = await prepareSubmissionIntent(pool, { sessionId: sid, locationId: location, kind, method: "POST", path: "/api/v1/cash/pickups", body, idempotencyKey: key, confirmLarge: false });
    const listed = (await openSubmissionIntents(pool, sid)).items.find((item) => item.id === intent.id);
    expect(listed).toMatchObject({ form_kind: kind, idempotency_key: key, body });
    await resolveSubmissionIntent(pool, { sessionId: sid, id: intent.id, outcome: "dismissed", status: null });
  });
  it("an unknown kind is still refused", async () => {
    await expect(prepareSubmissionIntent(pool, { sessionId: sid, locationId: t.locations[0] ?? "", kind: "cash.unknown", method: "POST", path: "/api/v1/cash/pickups",
      body: {}, idempotencyKey: randomUUID(), confirmLarge: false })).rejects.toMatchObject({ code: "BM422" });
  });
  it("drafts keep only each form's own text fields; intent-only forms keep none", async () => {
    const at = (kind: string, data: Record<string, string>) => saveFormDraft(pool, { sessionId: sid, locationId: t.locations[0] ?? "", kind, scope: "", data, expectedRevision: 0 });
    expect((await at("cash.pickup", { amount: "12.50", note: "bank" })).revision).toBe(1);
    await expect(at("cash.transfer", { amount: "1", account_number: "123" })).rejects.toMatchObject({ code: "BM422" });
    await expect(at("pay.record", { amount: "100" })).rejects.toMatchObject({ code: "BM422" });
    await expect(at("lottery.day", { lotto_actual: "5" })).rejects.toMatchObject({ code: "BM422" });
  });
});
