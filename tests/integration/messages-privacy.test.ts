import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activateSupportGrantSession, addTenantMembership, approveOrExtendSupportGrant, assignLocation, captureCustomerExportSnapshot, claimCustomerExport, createDatabasePool, databaseErrorCode, databaseErrorConstraint,
  failCustomerExport, provisionIdentity, readCustomerExportChunk, requestCustomerExport, requestSupportGrant,
  msgBlock, msgHome, msgKeyCreate, msgKeyState, msgPeople, msgPhotoAdd, msgPinAccess, msgPost, msgPostCreate, msgPrivateMessages, msgPrivateOpen, msgPrivateSend, msgRead, msgTeam, msgTeamSend, msgUnread, msgWrapSet, type MsgEnvelope, type MsgWrapInput } from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// Messages (migrations 284 and 286): what must never leave a chat, whoever asks and whichever way.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? ""),
  worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), worker.end()]); });
let t: Awaited<ReturnType<typeof createPosMigrationTenant>>, a = "", ownerSid = "";
interface Person { readonly userId: string; readonly id: string; readonly sid: string; readonly keyId: string }
const b64 = (n: number) => randomBytes(n).toString("base64url");
const wrap = (): MsgWrapInput => ({ kind: "recovery", credential_id: null, prf_salt: null, salt: b64(32), iv: b64(12), wrapped: b64(154) });
async function session(userId: string, tenant: string | null, method = "passkey"): Promise<string> {
  const id = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours',$5,statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant, method]);
  return id;
}
async function person(name: string, userId?: string): Promise<Person> {
  const user = userId ?? await provisionIdentity(pool, { email: `priv-${randomUUID()}@example.invalid`, name, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, membershipId: id, locationId: a, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  const sid = await session(user, t.tenantId), raw = Buffer.concat([Buffer.from([4]), randomBytes(64)]), keyId = createHash("sha256").update(raw).digest("hex");
  await msgKeyCreate(pool, { sessionId: sid, keyId, publicKey: raw.toString("base64url"), replaces: null, wraps: [wrap()] });
  return { userId: user, id, sid, keyId };
}
const sealed = (from: Person, to: Person): MsgEnvelope => ({ v: 1, sender_key_id: from.keyId, recipient_key_id: to.keyId, salt: b64(16), iv: b64(12), ciphertext: b64(272) });
async function refused(work: () => Promise<unknown>): Promise<string> {
  try { await work(); } catch (error) { return `${databaseErrorCode(error)} ${databaseErrorConstraint(error) ?? (error as Error).message}`; }
  return "allowed";
}
beforeAll(async () => { t = await createPosMigrationTenant(pool, `Priv ${randomUUID().slice(0, 6)}`); a = t.locations[0]; ownerSid = await session(t.owner.userId, t.tenantId); });

describe("messages stay where they belong", () => {
  it("the tables are closed, and only the listed functions can be called", async () => {
    const tables = (await inspect.query<{ name: string; forced: boolean; open: boolean }>(`SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        bool_or(has_table_privilege(r, c.oid, 'SELECT,INSERT,UPDATE,DELETE')) AS open
      FROM pg_class c CROSS JOIN unnest(ARRAY['bm_app','bm_worker','bm_bootstrap_owner','bm_bootstrap_executor']) r
     WHERE c.relnamespace='bm'::regnamespace AND c.relkind='r' AND c.relname LIKE 'msg\\_%' GROUP BY 1,2 ORDER BY 1`)).rows;
    expect(tables).toEqual(["msg_blocks", "msg_channels", "msg_key_wraps", "msg_messages", "msg_photos", "msg_pin_access", "msg_reads", "msg_user_keys"].map((name) => ({ name, forced: true, open: false })));
    const functions = (await inspect.query<{ name: string; safe: boolean; app: boolean; worker: boolean; everyone: boolean; first: string }>(`SELECT p.proname AS name,
        p.proconfig = ARRAY['search_path=pg_catalog'] AND pg_get_userbyid(p.proowner)='bm_queue_executor' AS safe, has_function_privilege('bm_app',p.oid,'EXECUTE') AS app,
        has_function_privilege('bm_worker',p.oid,'EXECUTE') AS worker, has_function_privilege('public',p.oid,'EXECUTE') AS everyone, COALESCE(p.proargnames[1],'') AS first
      FROM pg_proc p WHERE p.pronamespace='bm'::regnamespace AND p.proname LIKE 'msg\\_%'`)).rows;
    expect(functions.filter((fn) => !fn.safe || fn.everyone)).toEqual([]);
    expect(functions.filter((fn) => fn.worker).map((fn) => fn.name)).toEqual(["msg_purge"]);
    const open = functions.filter((fn) => fn.app);
    expect(open.filter((fn) => fn.first !== "session_id")).toEqual([]);
    expect(open.map((fn) => fn.name).sort()).toEqual(["msg_block", "msg_chat_pin", "msg_home", "msg_key_create", "msg_key_state", "msg_people", "msg_photo", "msg_photo_add", "msg_pin_access_read", "msg_pin_access_set", "msg_post", "msg_post_create",
      "msg_post_edit", "msg_post_pin", "msg_posts", "msg_private_edit", "msg_private_messages", "msg_private_open", "msg_private_send", "msg_read", "msg_readers", "msg_remove", "msg_team", "msg_team_edit", "msg_team_send", "msg_unread", "msg_wrap_set"]);
  });

  it("the owner's export and the audit log say nothing about messages, who wrote to whom, who read or whose keys changed", async () => {
    const one = await person("Export One"), two = await person("Export Two"), words = `WORDS_${randomUUID()}`, envelope = sealed(one, two), privateId = randomUUID(), photoId = randomUUID();
    const chat = await msgPrivateOpen(pool, { sessionId: one.sid, userId: two.userId });
    await msgPhotoAdd(pool, { sessionId: one.sid, id: photoId, chatId: chat.id, mediaType: "image/jpeg", bytes: Buffer.from(words) });
    await msgPrivateSend(pool, { sessionId: one.sid, id: privateId, chatId: chat.id, envelope, photoId });
    const post = await msgPostCreate(pool, { sessionId: one.sid, id: randomUUID(), locationId: a, title: words, body: words, pinned: false, urgent: false });
    const line = await msgTeamSend(pool, { sessionId: one.sid, id: randomUUID(), locationId: a, body: words });
    await msgRead(pool, { sessionId: two.sid, ids: [post.id, line.id, privateId] });
    await msgBlock(pool, { sessionId: two.sid, userId: one.userId, blocked: true });
    await msgWrapSet(pool, { sessionId: one.sid, keyId: one.keyId, wrap: wrap() });
    const rows = (await inspect.query<{ id: string; kind: string }>("SELECT id, kind FROM bm.notification_inbox WHERE tenant_id=$1 AND kind IN ('announcement','message','message_key')", [t.tenantId])).rows, notices = rows.map((row) => row.id);
    expect(new Set(rows.map((row) => row.kind)).size).toBe(3);
    // A send that was tried, so the delivery tables have rows too.
    const dispatch = randomUUID();
    await inspect.query("INSERT INTO bm.notification_dispatches (tenant_id,id,notification_id,channel,status) VALUES ($1,$2,$3,'push','suppressed')", [t.tenantId, dispatch, notices[0]]);
    await inspect.query("INSERT INTO bm.notification_attempts (tenant_id,dispatch_id,attempt,lease_token,worker_principal) VALUES ($1,$2,1,$3,'synthetic_worker')", [t.tenantId, dispatch, randomUUID()]);

    // The step that turns a failed push into an email leaves all three kinds alone.
    await inspect.query("SELECT bm.notification_email_fallback(i) FROM bm.notification_inbox i WHERE tenant_id=$1 AND id=ANY($2)", [t.tenantId, notices]);
    expect((await inspect.query("SELECT 1 FROM bm.notification_dispatches WHERE tenant_id=$1 AND channel='email'", [t.tenantId])).rowCount).toBe(0);

    const secrets = [words, envelope.ciphertext, chat.id, privateId, photoId, post.id, line.id, one.keyId, two.keyId, dispatch, ...notices];
    const audit = JSON.stringify((await inspect.query("SELECT to_jsonb(e) FROM bm.audit_events e WHERE tenant_id=$1 UNION ALL SELECT to_jsonb(o) FROM bm.outbox_events o WHERE tenant_id=$1", [t.tenantId])).rows);
    for (const secret of secrets) expect(audit).not.toContain(secret);

    const requested = await requestCustomerExport(pool, { sessionId: ownerSid, tenantId: t.tenantId, idempotencyKey: randomUUID(), formatVersion: 1 }), claim = await claimCustomerExport(worker);
    if (claim.status !== "claimed") throw new Error("Expected the export to be claimed.");
    expect(claim.id).toBe(requested.id);
    try {
      await captureCustomerExportSnapshot(worker, claim);
      const captured = (await inspect.query<{ table_name: string; text: string }>("SELECT table_name, string_agg(data_text, E'\\n') AS text FROM bm.customer_export_snapshot_rows WHERE export_id=$1 GROUP BY 1", [claim.id])).rows;
      expect(captured.map((row) => row.table_name)).toContain("bm.tenant_memberships");
      expect(captured.filter((row) => /\.msg_|notification_(inbox|dispatches|attempts)$/u.test(row.table_name))).toEqual([]);
      const everything = captured.map((row) => row.text).join("\n");
      for (const secret of secrets) expect(everything).not.toContain(secret);
      const coverage = (await inspect.query<{ coverage: { relation: string; scope: string; reason: string }[] }>("SELECT coverage FROM bm.customer_export_attempts WHERE export_id=$1", [claim.id])).rows[0]?.coverage ?? [];
      const messages = coverage.filter((row) => row.relation.startsWith("bm.msg_"));
      expect(messages).toHaveLength(8); expect(messages.every((row) => row.scope === "excluded" && row.reason.length > 10)).toBe(true);
      await expect(readCustomerExportChunk(worker, claim, "bm.msg_messages", "1", "0")).rejects.toThrow("Export relation unavailable");
    } finally { await failCustomerExport(worker, claim, "AUTHORIZATION_LOST"); }
  });

  it("support never gets in, even someone who also works there", async () => {
    const admin = await provisionIdentity(pool, { email: `admin-${randomUUID()}@example.invalid`, name: "Support Person", emailVerified: true });
    await inspect.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [admin]);
    const member = await person("Support Person", admin), other = await person("Other Person"), sid = await session(admin, null, "email_otp");
    const chat = await msgPrivateOpen(pool, { sessionId: member.sid, userId: other.userId }), post = await msgPostCreate(pool, { sessionId: other.sid, id: randomUUID(), locationId: a, title: "x", body: "y", pinned: false, urgent: false });
    const scope = { startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 600_000).toISOString(), actions: ["view"] as const, fields: ["*"], mode: "READ_ONLY" as const, recordTypes: ["locations"] as const };
    const grant = await requestSupportGrant(pool, { sessionId: sid, administratorId: admin, locationIds: [a], notes: "Synthetic", idempotencyKey: randomUUID(), ...scope });
    await approveOrExtendSupportGrant(pool, { sessionId: ownerSid, grantId: grant.id, expectedVersion: 1, idempotencyKey: randomUUID(), ...scope });
    await activateSupportGrantSession(pool, { sessionId: sid, grantId: grant.id });
    expect((await inspect.query("SELECT selected_support_grant_id FROM bm_auth.sessions WHERE id=$1", [sid])).rows[0]).toEqual({ selected_support_grant_id: grant.id });
    for (const work of [() => msgHome(pool, { sessionId: sid, locationId: a }), () => msgUnread(pool, { sessionId: sid }), () => msgTeam(pool, { sessionId: sid, locationId: a }), () => msgPeople(pool, { sessionId: sid, locationId: a }),
      () => msgPost(pool, { sessionId: sid, id: post.id }), () => msgPrivateMessages(pool, { sessionId: sid, chatId: chat.id }), () => msgPrivateOpen(pool, { sessionId: sid, userId: other.userId }), () => msgKeyState(pool, { sessionId: sid }),
      () => msgTeamSend(pool, { sessionId: sid, id: randomUUID(), locationId: a, body: "x" })]) expect(await refused(work)).toBe("BM404 msg_access");
    expect(await refused(() => msgPinAccess(pool, { sessionId: sid, membershipId: other.id, locationId: a }))).toMatch(/^BM404 /u);
  });

  it("another business never sees them, and an id used there is free here", async () => {
    const one = await person("Tenant One"), foreign = await createPosMigrationTenant(pool, `Other ${randomUUID().slice(0, 6)}`), sid = foreign.owner.sessionId, id = randomUUID();
    await msgTeamSend(pool, { sessionId: one.sid, id, locationId: a, body: "ours" });
    expect(await refused(() => msgTeam(pool, { sessionId: sid, locationId: a }))).toBe("BM404 msg_access");
    expect(await refused(() => msgPrivateOpen(pool, { sessionId: sid, userId: one.userId }))).toBe("BM404 msg_person");
    expect(await msgTeamSend(pool, { sessionId: sid, id, locationId: foreign.locations[0], body: "theirs" })).toMatchObject({ id, body: "theirs" });
    expect((await msgTeam(pool, { sessionId: one.sid, locationId: a })).items.find((item) => item.id === id)?.body).toBe("ours");
  });

  it("many people sending and reading at once never lock each other out", async () => {
    const people = await Promise.all(["P1", "P2", "P3", "P4"].map((name) => person(name)));
    const chats = await Promise.all(people.map(async (from, i) => { const to = people[(i + 1) % 4]; if (to === undefined) throw new Error("Expected a person."); return { from, to, chat: await msgPrivateOpen(pool, { sessionId: from.sid, userId: to.userId }) }; }));
    const results = await Promise.allSettled([...chats, ...chats, ...chats].flatMap(({ from, to, chat }) => [
      msgPrivateSend(pool, { sessionId: from.sid, id: randomUUID(), chatId: chat.id, envelope: sealed(from, to) }), msgPrivateSend(pool, { sessionId: to.sid, id: randomUUID(), chatId: chat.id, envelope: sealed(to, from) }),
      msgTeamSend(pool, { sessionId: from.sid, id: randomUUID(), locationId: a, body: "x" }), msgPostCreate(pool, { sessionId: to.sid, id: randomUUID(), locationId: a, title: "x", body: "y", pinned: false, urgent: false }),
      msgTeam(pool, { sessionId: to.sid, locationId: a }).then((page) => msgRead(pool, { sessionId: to.sid, ids: page.items.map((item) => item.id) }))]));
    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    expect((await inspect.query("SELECT recipient_id FROM bm.notification_inbox WHERE tenant_id=$1 AND NOT read AND kind IN ('announcement','message') GROUP BY recipient_id, kind, target_id HAVING count(*) > 1", [t.tenantId])).rows).toEqual([]);
  });
});
