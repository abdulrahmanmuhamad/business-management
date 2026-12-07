import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addTenantMembership, assignLocation, createDatabasePool, openSubmissionIntents, prepareSubmissionIntent, provisionIdentity,
  resolveSubmissionIntent } from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// R1 (FX-07, migration 240): at most one unresolved save per tenant + author + location + form, even when two tabs or
// devices prepare DIFFERENT request keys at the same moment. Before 240 the "is one outstanding?" check and the insert
// were separate steps, so two concurrent preparations with different keys could both pass the check.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

let t: Awaited<ReturnType<typeof createPosMigrationTenant>>, other: Awaited<ReturnType<typeof createPosMigrationTenant>>;
let loc0 = "", loc1 = "", otherLoc = "";
let author = { sid: "", membership: "", user: "" }, colleague = { sid: "", membership: "", user: "" };
async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenantId]);
  return id;
}
async function worker(locationIds: readonly string[]) {
  const user = await provisionIdentity(pool, { email: `race-${randomUUID()}@example.invalid`, name: "Race worker", emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  for (const locationId of locationIds) await assignLocation(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, membershipId: membership, locationId, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { sid: await session(user, t.tenantId), membership, user };
}
const command = (sid: string, locationId: string, key: string, amount = "1250", kind = "operations.safe-drop") => ({
  sessionId: sid, locationId, kind, method: "POST",
  path: `/api/v1/locations/${locationId}/operations/${kind === "operations.payout" ? "payouts" : "safe-drops"}`,
  body: { amount: { currency: "USD", minor_units: amount }, category: "Reg Safe" }, idempotencyKey: key, confirmLarge: false });
const prepareSql = "SELECT bm.submission_intent_prepare($1,$2,$3,$4,$5,$6::jsonb,$7,$8) AS result";
const args = (c: ReturnType<typeof command>) => [c.sessionId, c.locationId, c.kind, c.method, c.path, JSON.stringify(c.body), c.idempotencyKey, c.confirmLarge];
async function outstanding(userId: string, locationId: string, kind = "operations.safe-drop"): Promise<number> {
  const { rows } = await inspect.query<{ n: string }>("SELECT count(*) AS n FROM bm.submission_intents WHERE tenant_id=$1 AND user_id=$2 AND location_id=$3 AND form_kind=$4 AND state='prepared'",
    [t.tenantId, userId, locationId, kind]);
  return Number(rows[0]?.n ?? 0);
}
async function dismissAll(sid: string) {
  for (const item of (await openSubmissionIntents(pool, sid)).items) await resolveSubmissionIntent(pool, { sessionId: sid, id: item.id, outcome: "dismissed", status: null });
}
/**
 * Tab A prepares inside an open transaction (prepared, not yet committed). Tab B then prepares on its own connection.
 * Only after B has had the chance to pass any check does A commit. This is the interleaving that two real tabs produce.
 */
async function interleave(a: ReturnType<typeof command>, b: ReturnType<typeof command>) {
  const first = await pool.connect(), second = await pool.connect();
  try {
    await first.query("BEGIN; SET LOCAL ROLE bm_app");
    await first.query(prepareSql, args(a));
    let settled = false;
    // Tab B runs as the application role in its own transaction, exactly as the route does.
    await second.query("BEGIN; SET LOCAL ROLE bm_app");
    const racing = second.query(prepareSql, args(b)).then(async (result) => { await second.query("COMMIT"); return result; },
      async (error: unknown) => { await second.query("ROLLBACK"); throw error; }).then(
      (result) => { settled = true; return { ok: true as const, result: result.rows[0]?.result as { id: string } }; },
      (error: { code?: string; constraint?: string }) => { settled = true; return { ok: false as const, code: error.code, constraint: error.constraint }; });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const settledBeforeCommit = settled;
    await first.query("COMMIT");
    return { settledBeforeCommit, outcome: await racing };
  } finally { first.release(); second.release(); }
}

beforeAll(async () => {
  t = await createPosMigrationTenant(pool, `Race ${randomUUID().slice(0, 6)}`);
  other = await createPosMigrationTenant(pool, `Race other ${randomUUID().slice(0, 6)}`);
  [loc0 = "", loc1 = ""] = t.locations; [otherLoc = ""] = other.locations;
  author = await worker([loc0, loc1]); colleague = await worker([loc0]);
});

describe("R1: one unresolved save per author, location and form", () => {
  it("two tabs preparing DIFFERENT keys concurrently leave exactly one outstanding intent; the other gets intent_outstanding", async () => {
    const a = command(author.sid, loc0, `tab-a-${randomUUID()}`), b = command(author.sid, loc0, `tab-b-${randomUUID()}`, "990");
    const { outcome } = await interleave(a, b);
    expect(outcome).toMatchObject({ ok: false, code: "BM409", constraint: "intent_outstanding" });
    expect(await outstanding(author.user, loc0)).toBe(1);
    const open = (await openSubmissionIntents(pool, author.sid)).items;
    // The survivor is tab A's original command, untouched.
    expect(open.map((item) => item.idempotency_key)).toEqual([a.idempotencyKey]);
    await dismissAll(author.sid);
  });

  it("two tabs preparing the SAME key concurrently converge on one intent", async () => {
    const key = `same-${randomUUID()}`, a = command(author.sid, loc0, key), b = command(author.sid, loc0, key);
    const { outcome } = await interleave(a, b);
    expect(outcome.ok).toBe(true);
    expect(await outstanding(author.user, loc0)).toBe(1);
    expect((await openSubmissionIntents(pool, author.sid)).items.map((item) => item.idempotency_key)).toEqual([key]);
    await dismissAll(author.sid);
  });

  it("a changed method, path or body under the same key is refused, concurrently and afterwards", async () => {
    const key = `changed-${randomUUID()}`;
    const { outcome } = await interleave(command(author.sid, loc0, key), command(author.sid, loc0, key, "9999"));
    expect(outcome).toMatchObject({ ok: false, code: "BM409", constraint: "intent_changed" });
    await expect(prepareSubmissionIntent(pool, { ...command(author.sid, loc0, key), method: "PUT" })).rejects.toMatchObject({ code: "BM409", constraint: "intent_changed" });
    await expect(prepareSubmissionIntent(pool, { ...command(author.sid, loc0, key), path: `/api/v1/locations/${t.locations[0]}/operations/payouts` }))
      .rejects.toMatchObject({ code: "BM409", constraint: "intent_changed" });
    expect(await outstanding(author.user, loc0)).toBe(1);
    await dismissAll(author.sid);
  });

  it("the scope is exactly author + location + form: another location, another form and a colleague are independent", async () => {
    const mine = await prepareSubmissionIntent(pool, command(author.sid, loc0, `mine-${randomUUID()}`));
    const otherLocation = await prepareSubmissionIntent(pool, command(author.sid, loc1, `loc-${randomUUID()}`));
    const otherForm = await prepareSubmissionIntent(pool, command(author.sid, loc0, `payout-${randomUUID()}`, "1250", "operations.payout"));
    const colleagues = await prepareSubmissionIntent(pool, command(colleague.sid, loc0, `col-${randomUUID()}`));
    expect(new Set([mine.id, otherLocation.id, otherForm.id, colleagues.id]).size).toBe(4);
    // The colleague sees and resolves none of the author's saves.
    expect((await openSubmissionIntents(pool, colleague.sid)).items.map((item) => item.id)).toEqual([colleagues.id]);
    await expect(resolveSubmissionIntent(pool, { sessionId: colleague.sid, id: mine.id, outcome: "confirmed", status: 201 })).rejects.toMatchObject({ code: "BM404" });
    await dismissAll(author.sid); await dismissAll(colleague.sid);
  });

  it("a deliberately separate entry is possible once the earlier save is resolved, even with the same amount", async () => {
    const first = await prepareSubmissionIntent(pool, command(author.sid, loc0, `first-${randomUUID()}`));
    await resolveSubmissionIntent(pool, { sessionId: author.sid, id: first.id, outcome: "confirmed", status: 201 });
    const second = await prepareSubmissionIntent(pool, command(author.sid, loc0, `second-${randomUUID()}`));
    expect(second.id).not.toBe(first.id);
    expect(await outstanding(author.user, loc0)).toBe(1);
    await dismissAll(author.sid);
  });

  it("other businesses and revoked access stay refused", async () => {
    await expect(prepareSubmissionIntent(pool, command(author.sid, otherLoc, `other-${randomUUID()}`))).rejects.toMatchObject({ code: "BM404" });
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until='2021-01-01' WHERE tenant_id=$1 AND employee_membership_id=$2 AND location_id=$3",
      [t.tenantId, colleague.membership, t.locations[0]]);
    await expect(prepareSubmissionIntent(pool, command(colleague.sid, loc0, `revoked-${randomUUID()}`))).rejects.toMatchObject({ code: "BM404" });
    await expect(pool.query("SELECT count(*) FROM bm.submission_intents")).rejects.toMatchObject({ code: "42501" });
  });

  it("upgrade: pre-240 duplicates in one scope keep the earliest in the index and the rest stay recoverable", async () => {
    const sql = readFileSync("packages/database/migrations/240_one_outstanding_intent_per_scope.sql", "utf8");
    const update = sql.slice(sql.indexOf("UPDATE bm.submission_intents i SET scope_legacy = true"), sql.indexOf("CREATE UNIQUE INDEX"));
    const index = sql.slice(sql.indexOf("CREATE UNIQUE INDEX"), sql.indexOf("CREATE OR REPLACE FUNCTION"));
    const client = await inspect.connect();
    try {
      await client.query("BEGIN");
      // The state the race could leave before 240: two unresolved intents, different keys, same scope.
      await client.query("DROP INDEX bm.submission_intents_one_open_per_scope");
      const insert = `INSERT INTO bm.submission_intents (tenant_id,user_id,location_id,form_kind,method,path,body,body_sha256,idempotency_key,created_at)
        VALUES ($1,$2,$3,'operations.safe-drop','POST',$4,'{}'::jsonb,repeat('a',64),$5,$6) RETURNING id`;
      const path = `/api/v1/locations/${t.locations[1]}/operations/safe-drops`;
      const early = (await client.query<{ id: string }>(insert, [t.tenantId, author.user, t.locations[1], path, `old-1-${randomUUID()}`, "2026-12-06T10:00:00Z"])).rows[0]?.id ?? "";
      const late = (await client.query<{ id: string }>(insert, [t.tenantId, author.user, t.locations[1], path, `old-2-${randomUUID()}`, "2026-12-06T10:00:01Z"])).rows[0]?.id ?? "";
      await client.query(update);
      await client.query(index);
      const { rows } = await client.query<{ id: string; scope_legacy: boolean; state: string }>(
        "SELECT id, scope_legacy, state FROM bm.submission_intents WHERE id = ANY($1::uuid[]) ORDER BY created_at", [[early, late]]);
      expect(rows).toEqual([{ id: early, scope_legacy: false, state: "prepared" }, { id: late, scope_legacy: true, state: "prepared" }]);
      // Both original commands are still listed for checking; a new third save in that scope still waits.
      // Read as the migration owner inside the same uncommitted upgrade (the runtime role cannot see this transaction).
      const open = ((await client.query<{ result: { items: { id: string }[] } }>("SELECT bm.submission_intents_open($1) AS result", [author.sid])).rows[0]?.result.items ?? []).map((item) => item.id);
      expect(open).toEqual(expect.arrayContaining([early, late]));
      await expect(client.query(prepareSql, args(command(author.sid, loc1, `third-${randomUUID()}`)))).rejects.toMatchObject({ code: "BM409", constraint: "intent_outstanding" });
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
});
