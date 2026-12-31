import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addTenantMembership, assignLocation, createDatabasePool, discardFormDraft, openSubmissionIntents, prepareSubmissionIntent, provisionIdentity,
  readFormDraft, resolveSubmissionIntent, saveFormDraft } from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// FX-07 (migration 237): owner-only drafts with compare-and-set; prepared intents that keep the original command.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

let t: Awaited<ReturnType<typeof createPosMigrationTenant>>, other: Awaited<ReturnType<typeof createPosMigrationTenant>>;
let employee = { sid: "", membership: "" }, colleague = { sid: "", membership: "" };
async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenantId]);
  return id;
}
async function worker(locationId: string) {
  const user = await provisionIdentity(pool, { email: `draft-${randomUUID()}@example.invalid`, name: "Draft worker", emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, membershipId: membership, locationId, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { sid: await session(user, t.tenantId), membership };
}
const scope = (sid: string, locationId: string, kind = "operations.safe-drop") => ({ sessionId: sid, locationId, kind, scope: "2026-12-03" });

beforeAll(async () => {
  t = await createPosMigrationTenant(pool, `Drafts ${randomUUID().slice(0, 6)}`);
  other = await createPosMigrationTenant(pool, `Drafts other ${randomUUID().slice(0, 6)}`);
  employee = await worker(t.locations[0]); colleague = await worker(t.locations[0]);
});

describe("form drafts", () => {
  it("saves, reads back and never overwrites a newer revision (two tabs)", async () => {
    const first = await saveFormDraft(pool, { ...scope(employee.sid, t.locations[0]), data: { amount: "12.50", notes: "first" }, expectedRevision: 0 });
    expect(first.revision).toBe(1);
    // A second tab that still believes there is no draft cannot replace it.
    await expect(saveFormDraft(pool, { ...scope(employee.sid, t.locations[0]), data: { amount: "99.00" }, expectedRevision: 0 })).rejects.toMatchObject({ code: "BM409" });
    const second = await saveFormDraft(pool, { ...scope(employee.sid, t.locations[0]), data: { amount: "13.00", notes: "second" }, expectedRevision: 1 });
    await expect(saveFormDraft(pool, { ...scope(employee.sid, t.locations[0]), data: { amount: "1.00" }, expectedRevision: 1 })).rejects.toMatchObject({ code: "BM409" });
    expect((await readFormDraft(pool, scope(employee.sid, t.locations[0]))).draft).toMatchObject({ revision: second.revision, data: { amount: "13.00", notes: "second" } });
  });
  it("keeps only allowlisted text fields", async () => {
    await expect(saveFormDraft(pool, { ...scope(employee.sid, t.locations[0]), data: { amount: "1", secret: "x" }, expectedRevision: 2 })).rejects.toMatchObject({ code: "BM422" });
    await expect(saveFormDraft(pool, { ...scope(employee.sid, t.locations[0], "operations.unknown"), data: {}, expectedRevision: 0 })).rejects.toMatchObject({ code: "BM422" });
  });
  it("is the author's alone: a colleague, another business or another location sees nothing", async () => {
    expect((await readFormDraft(pool, scope(colleague.sid, t.locations[0]))).draft).toBeNull();
    await expect(readFormDraft(pool, scope(employee.sid, t.locations[1]))).rejects.toMatchObject({ code: "BM404" });
    await expect(readFormDraft(pool, scope(employee.sid, other.locations[0]))).rejects.toMatchObject({ code: "BM404" });
    await expect(pool.query("SELECT count(*) FROM bm.form_drafts")).rejects.toMatchObject({ code: "42501" });
  });
  it("stops returning a draft once the author's assignment ends", async () => {
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until='2021-01-01' WHERE tenant_id=$1 AND employee_membership_id=$2", [t.tenantId, employee.membership]);
    await expect(readFormDraft(pool, scope(employee.sid, t.locations[0]))).rejects.toMatchObject({ code: "BM404" });
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until=NULL WHERE tenant_id=$1 AND employee_membership_id=$2", [t.tenantId, employee.membership]);
    expect((await discardFormDraft(pool, { ...scope(employee.sid, t.locations[0]), expectedRevision: null })).discarded).toBe(true);
    expect((await readFormDraft(pool, scope(employee.sid, t.locations[0]))).draft).toBeNull();
  });
});

describe("submission intents", () => {
  const command = (key: string, amount = "1250") => ({ sessionId: employee.sid, locationId: t.locations[0], kind: "operations.safe-drop", method: "POST",
    path: `/api/v1/locations/${t.locations[0]}/operations/safe-drops`, body: { amount: { currency: "USD", minor_units: amount }, category: "Reg Safe" }, idempotencyKey: key, confirmLarge: false });
  it("keeps the address of a save made for a virtual employee, and no other query (migration 291)", async () => {
    const at = (path: string) => prepareSubmissionIntent(pool, { ...command(`safe-drop-${randomUUID()}`), path: `${command("x").path}${path}` });
    for (const path of ["?for=me", "?other=1", `?for=${randomUUID()}&x=1`]) await expect(at(path)).rejects.toMatchObject({ code: "23514" });
    const made = await at(`?for=${randomUUID()}`);
    expect(await resolveSubmissionIntent(pool, { sessionId: employee.sid, id: made.id, outcome: "dismissed", status: null })).toMatchObject({ state: "dismissed" });
  });
  it("two tabs preparing one command converge on one intent; a changed body under the same key refuses", async () => {
    const key = `safe-drop-${randomUUID()}`;
    const [a, b] = await Promise.all([prepareSubmissionIntent(pool, command(key)), prepareSubmissionIntent(pool, command(key))]);
    expect(a.id).toBe(b.id);
    await expect(prepareSubmissionIntent(pool, command(key, "9999"))).rejects.toMatchObject({ code: "BM409", constraint: "intent_changed" });
    // While it is unresolved, a different new entry for the same form and location waits.
    await expect(prepareSubmissionIntent(pool, command(`safe-drop-${randomUUID()}`))).rejects.toMatchObject({ code: "BM409", constraint: "intent_outstanding" });
    const open = await openSubmissionIntents(pool, employee.sid);
    expect(open.items).toHaveLength(1);
    expect(open.items[0]).toMatchObject({ id: a.id, idempotency_key: key, method: "POST", body: { amount: { minor_units: "1250" } } });
    expect((await openSubmissionIntents(pool, colleague.sid)).items).toEqual([]);
    // Resolved: an identical, intentionally separate entry gets its own new intent (and key).
    expect(await resolveSubmissionIntent(pool, { sessionId: employee.sid, id: a.id, outcome: "confirmed", status: 201 })).toMatchObject({ state: "confirmed" });
    expect(await resolveSubmissionIntent(pool, { sessionId: employee.sid, id: a.id, outcome: "refused", status: 422 })).toMatchObject({ state: "confirmed" });
    const separate = await prepareSubmissionIntent(pool, command(`safe-drop-${randomUUID()}`));
    expect(separate.id).not.toBe(a.id);
    await resolveSubmissionIntent(pool, { sessionId: employee.sid, id: separate.id, outcome: "dismissed", status: null });
  });
  it("lists nothing and resolves nothing for another person or after the author's access ends", async () => {
    const intent = await prepareSubmissionIntent(pool, command(`safe-drop-${randomUUID()}`));
    await expect(resolveSubmissionIntent(pool, { sessionId: colleague.sid, id: intent.id, outcome: "confirmed", status: 201 })).rejects.toMatchObject({ code: "BM404" });
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until='2021-01-01' WHERE tenant_id=$1 AND employee_membership_id=$2", [t.tenantId, employee.membership]);
    expect((await openSubmissionIntents(pool, employee.sid)).items).toEqual([]);
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until=NULL WHERE tenant_id=$1 AND employee_membership_id=$2", [t.tenantId, employee.membership]);
    expect((await openSubmissionIntents(pool, employee.sid)).items.map((item) => item.id)).toEqual([intent.id]);
  });
  it("FX-07 (245): after leaving a location, corrections of one's own entries still keep their record; other forms are refused", async () => {
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until='2021-01-01' WHERE tenant_id=$1 AND employee_membership_id=$2", [t.tenantId, employee.membership]);
    try {
      const correction = await prepareSubmissionIntent(pool, { ...command(`correction-${randomUUID()}`), kind: "operations.correction",
        path: `/api/v1/locations/${t.locations[0]}/operations/entries/${randomUUID()}/corrections` });
      expect((await openSubmissionIntents(pool, employee.sid)).items.map((item) => item.id)).toEqual([correction.id]);
      await resolveSubmissionIntent(pool, { sessionId: employee.sid, id: correction.id, outcome: "dismissed", status: null });
      // A new safe drop there is not theirs to make any more: refused, so the app does not send it.
      await expect(prepareSubmissionIntent(pool, command(`safe-drop-${randomUUID()}`))).rejects.toMatchObject({ code: "BM404" });
      // A location they never worked at: refused for every form.
      await expect(prepareSubmissionIntent(pool, { ...command(`correction-${randomUUID()}`), kind: "operations.correction", locationId: t.locations[1] })).rejects.toMatchObject({ code: "BM404" });
    } finally {
      await inspect.query("UPDATE bm.employee_location_assignments SET active_until=NULL WHERE tenant_id=$1 AND employee_membership_id=$2", [t.tenantId, employee.membership]);
    }
  });
});
