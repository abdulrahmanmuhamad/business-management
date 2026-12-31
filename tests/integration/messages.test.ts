import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activateMyGuestAccess, addTenantMembership, assignLocation, createDatabasePool, createGuest, endGuest, redeemEnrollmentInvitation, createScheduleVersion, databaseErrorCode, databaseErrorConstraint, listNotificationPage, personalNotification, provisionIdentity,
  publishScheduleVersion, purgeExpiredMessages,
  msgBlock, msgChatPin, msgHome, msgKeyCreate, msgKeyState, msgPeople, msgPhoto, msgPhotoAdd, msgPinAccess, msgPinAccessSet, msgPost, msgPostCreate, msgPostEdit, msgPostPin, msgPosts, msgPrivateEdit, msgPrivateMessages,
  msgPrivateOpen, msgPrivateSend, msgRead, msgReaders, msgRemove, msgTeam, msgTeamEdit, msgTeamSend, msgUnread, msgWrapSet, type MsgEnvelope, type MsgWrap, type MsgWrapInput } from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// Owner, 25 Dec 2026: Messages (migration 284, docs/engineering/messages-design.md).
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? ""),
  worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), worker.end()]); });

type Tenant = Awaited<ReturnType<typeof createPosMigrationTenant>>;
interface Person { readonly userId: string; readonly id: string; readonly sid: string }
let t: Tenant, a = "", b = "", c = "", owner: Person, manager: Person, ann: Person, ben: Person, far: Person;
async function session(userId: string, method: "passkey" | "email_otp" = "passkey", tenant = t.tenantId): Promise<string> {
  const id = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours',$5,statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant, method]);
  return id;
}
async function person(role: "partner" | "manager" | "employee", stores: readonly string[], name: string): Promise<Person> {
  const userId = await provisionIdentity(pool, { email: `msg-${randomUUID()}@example.invalid`, name, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectUserId: userId, role, idempotencyKey: randomUUID() });
  for (const locationId of stores) await assignLocation(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, membershipId: id, locationId, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { userId, id, sid: await session(userId) };
}
async function refused(work: Promise<unknown> | (() => Promise<unknown>)): Promise<string> {
  try { await (typeof work === "function" ? work() : work); } catch (error) { return `${databaseErrorCode(error)} ${databaseErrorConstraint(error) ?? (error as Error).message}`; }
  return "allowed";
}
const post = (who: Person, over: Partial<Parameters<typeof msgPostCreate>[1]> = {}) => msgPostCreate(pool, { sessionId: who.sid, id: randomUUID(), locationId: a, title: "Fire drill", body: "Friday at nine", pinned: false, urgent: false, ...over });
const say = (who: Person, body = "hello", over: Partial<Parameters<typeof msgTeamSend>[1]> = {}) => msgTeamSend(pool, { sessionId: who.sid, id: randomUUID(), locationId: a, body, ...over });
const b64 = (n: number) => randomBytes(n).toString("base64url");
function newKey() { const raw = Buffer.concat([Buffer.from([4]), randomBytes(64)]); return { keyId: createHash("sha256").update(raw).digest("hex"), publicKey: raw.toString("base64url") }; }
const wrap = (kind: "recovery" | "passkey" = "recovery", credential = b64(16)): MsgWrapInput => ({ kind, credential_id: kind === "passkey" ? credential : null, prf_salt: kind === "passkey" ? b64(32) : null, salt: b64(32), iv: b64(12), wrapped: b64(154) });
async function key(who: Person): Promise<string> {
  const state = await msgKeyState(pool, { sessionId: who.sid });
  if (state.key !== null) return state.key.key_id;
  const made = newKey();
  await msgKeyCreate(pool, { sessionId: who.sid, ...made, wraps: [wrap()], replaces: null });
  return made.keyId;
}
const envelope = async (from: Person, to: Person): Promise<MsgEnvelope> => ({ v: 1, sender_key_id: await key(from), recipient_key_id: await key(to), salt: b64(16), iv: b64(12), ciphertext: b64(272) });
const chatOf = async (from: Person, to: Person) => (await msgPrivateOpen(pool, { sessionId: from.sid, userId: to.userId })).id;
async function whisper(from: Person, to: Person, over: { id?: string; envelope?: MsgEnvelope; photoId?: string } = {}) {
  return msgPrivateSend(pool, { sessionId: from.sid, id: over.id ?? randomUUID(), chatId: await chatOf(from, to), envelope: over.envelope ?? await envelope(from, to), photoId: over.photoId ?? null });
}
const inbox = async (who: Person) => (await inspect.query<{ id: string; kind: string; target_type: string; read: boolean; dispatches: string[] }>(
  `SELECT i.id, i.kind, i.target_type, i.read, ARRAY(SELECT d.channel FROM bm.notification_dispatches d WHERE d.notification_id = i.id) AS dispatches
     FROM bm.notification_inbox i WHERE i.tenant_id = $1 AND i.recipient_id = $2 AND i.kind IN ('announcement','message') ORDER BY i.sequence`, [t.tenantId, who.id])).rows;
async function phone(who: Person) {
  await inspect.query("INSERT INTO bm.notification_preferences (tenant_id,recipient_id,version,push_opt_in,email_fallback) VALUES ($1,$2,1,true,true) ON CONFLICT (tenant_id,recipient_id) DO UPDATE SET push_opt_in=true", [t.tenantId, who.id]);
  await inspect.query("INSERT INTO bm.notification_subscriptions (tenant_id,recipient_id,id,endpoint,p256dh,auth,session_id,active) VALUES ($1,$2,$3,$4,$5,$6,$7,true)",
    [t.tenantId, who.id, randomUUID(), `https://push.example.invalid/${randomUUID()}`, b64(65), b64(16), who.sid]);
}

beforeAll(async () => {
  t = await createPosMigrationTenant(pool, `Msg ${randomUUID().slice(0, 6)}`);
  [a, b, c] = t.locations;
  const id = (await inspect.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND role='primary_owner'", [t.tenantId])).rows[0]?.id ?? "";
  owner = { userId: t.owner.userId, id, sid: await session(t.owner.userId) };
  manager = await person("manager", [a], "Mona Manager"); ann = await person("employee", [a], "Ann Employee"); ben = await person("employee", [a, b], "Ben Employee"); far = await person("employee", [c], "Far Employee");
});

describe("announcements", () => {
  it("anyone at the location posts, and only people with access pin or mark urgent", async () => {
    const made = await post(ann, { title: "  Fire drill ", body: "Friday\n" });
    expect(made).toMatchObject({ location_id: a, title: "Fire drill", body: "Friday", mine: true, pinned: false, urgent: false, unread: false, removed: false, version: 1, can_pin: false,
      author: { user_id: ann.userId, name: "Ann Employee", role: "employee" }, receipt: { read_count: 0, audience_count: 3 } });
    expect(await refused(post(ann, { pinned: true }))).toBe("BM403 msg_pin");
    expect(await refused(post(ann, { urgent: true }))).toBe("BM403 msg_urgent");
    expect(await refused(msgPostPin(pool, { sessionId: ann.sid, id: made.id, pinned: true }))).toBe("BM403 msg_pin");
    for (const who of [manager, owner]) expect(await post(who, { pinned: true, urgent: true })).toMatchObject({ pinned: true, urgent: true, can_pin: true });
    expect(await msgPostPin(pool, { sessionId: manager.sid, id: made.id, pinned: true })).toMatchObject({ pinned: true, version: 1, mine: false });
    // Pin access lets an employee pin, not mark urgent.
    expect(await msgPinAccess(pool, { sessionId: owner.sid, membershipId: ben.id, locationId: a })).toEqual({ on: false, editable: true });
    expect(await msgPinAccessSet(pool, { sessionId: owner.sid, membershipId: ben.id, locationId: a, on: true })).toEqual({ on: true, editable: true });
    expect(await post(ben, { pinned: true })).toMatchObject({ pinned: true, can_pin: true });
    expect(await refused(post(ben, { urgent: true }))).toBe("BM403 msg_urgent");
    expect(await refused(post(ben, { locationId: b, pinned: true }))).toBe("BM403 msg_pin");
    const home = await msgHome(pool, { sessionId: ben.sid, locationId: a });
    expect(home).toMatchObject({ location: { id: a }, people_count: 4, can_pin: true, can_urgent: false, me: { user_id: ben.userId, role: "employee" } });
    expect(home.announcements.map((item) => item.pinned)).toEqual([...home.announcements].map((item) => item.pinned).sort((x, y) => Number(y) - Number(x)));
  });

  it("the switch belongs to whoever manages access, with a passkey, and ends with the role", async () => {
    const who = await person("employee", [a], "Pin Person"), ask = { membershipId: who.id, locationId: a };
    expect(await refused(msgPinAccessSet(pool, { sessionId: await session(t.owner.userId, "email_otp"), ...ask, on: true }))).toBe("BM403 passkey_step_up");
    for (const by of [ann, who]) expect(await refused(msgPinAccessSet(pool, { sessionId: by.sid, ...ask, on: true }))).toBe("BM404 person_access");
    expect(await refused(msgPinAccess(pool, { sessionId: owner.sid, membershipId: who.id, locationId: b }))).toBe("BM404 person_access");
    expect(await msgPinAccess(pool, { sessionId: owner.sid, membershipId: manager.id, locationId: a })).toEqual({ on: true, editable: false });
    expect(await refused(msgPinAccessSet(pool, { sessionId: owner.sid, membershipId: manager.id, locationId: a, on: false }))).toBe("BM403 person_access_fixed");
    await msgPinAccessSet(pool, { sessionId: owner.sid, ...ask, on: true });
    expect((await inspect.query("SELECT details FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2 AND action='person_access.changed'", [t.tenantId, who.id])).rows)
      .toEqual([{ details: { area: "pin_announcements", before: { on: false }, after: { on: true } } }]);
    await inspect.query("UPDATE bm.tenant_memberships SET status='suspended' WHERE id=$1", [who.id]);
    expect((await inspect.query("SELECT 1 FROM bm.msg_pin_access WHERE membership_id=$1", [who.id])).rowCount).toBe(0);
  });

  it("the author edits against the version seen, and a removed one keeps no words", async () => {
    const made = await post(ann), edit = { id: made.id, title: "New", body: "Words", expectedVersion: 1 };
    for (const by of [owner, manager, ben]) expect(await refused(msgPostEdit(pool, { sessionId: by.sid, ...edit }))).toBe("BM404 msg_missing");
    expect(await msgPostEdit(pool, { sessionId: ann.sid, ...edit })).toMatchObject({ title: "New", version: 2, edited_at: expect.any(String) });
    expect(await refused(msgPostEdit(pool, { sessionId: ann.sid, ...edit }))).toBe("BM409 msg_changed");
    for (const by of [owner, manager]) expect(await refused(msgRemove(pool, { sessionId: by.sid, id: made.id }))).toBe("BM404 msg_missing");
    for (let i = 0; i < 2; i++) expect(await msgRemove(pool, { sessionId: ann.sid, id: made.id })).toEqual({ ok: true });
    expect(await msgPost(pool, { sessionId: ben.sid, id: made.id })).toMatchObject({ removed: true, title: "", body: "", unread: false, pinned: false, can_pin: false });
    expect((await inspect.query("SELECT title,body FROM bm.msg_messages WHERE id=$1", [made.id])).rows[0]).toEqual({ title: null, body: null });
    expect(await refused(msgPostPin(pool, { sessionId: manager.sid, id: made.id, pinned: true }))).toBe("BM409 msg_changed");
    expect(await refused(post(ann, { id: made.id }))).toBe("BM409 msg_id_used");
    for (const bad of [{ title: " " }, { title: "x".repeat(121) }]) expect(await refused(post(ann, bad))).toBe("BM422 msg_title");
    for (const bad of [{ body: "" }, { body: "x".repeat(4001) }]) expect(await refused(post(ann, bad))).toBe("BM422 msg_body");
  });

  it("pages from the newest, and a page never leaves the location", async () => {
    for (let i = 0; i < 23; i++) await post(ben, { locationId: b, title: `Post ${i}` });
    const first = await msgPosts(pool, { sessionId: ben.sid, locationId: b }), next = await msgPosts(pool, { sessionId: ben.sid, locationId: b, beforeId: first.next });
    expect([first.items.length, next.items.length, next.next]).toEqual([20, 3, null]);
    expect([...first.items, ...next.items].map((item) => item.title)).toEqual(Array.from({ length: 23 }, (_, i) => `Post ${22 - i}`));
    expect(await refused(msgPosts(pool, { sessionId: ben.sid, locationId: a, beforeId: first.next }))).toBe("BM404 msg_missing");
  });
});

describe("who read it", () => {
  it("is told to the author and to nobody else, the owner included", async () => {
    const made = await post(ann), line = await say(ann);
    expect(await msgPost(pool, { sessionId: ben.sid, id: made.id })).toMatchObject({ unread: true, mine: false });
    await msgRead(pool, { sessionId: ben.sid, ids: [made.id, line.id, made.id, randomUUID()] });
    await msgRead(pool, { sessionId: ann.sid, ids: [made.id, line.id] });
    expect(await msgPost(pool, { sessionId: ben.sid, id: made.id })).toMatchObject({ unread: false });
    for (const id of [made.id, line.id]) {
      for (const by of [owner, manager, ben]) expect(await refused(msgReaders(pool, { sessionId: by.sid, id }))).toBe("BM404 msg_missing");
      const readers = await msgReaders(pool, { sessionId: ann.sid, id });
      expect(readers.read).toEqual([{ person: { user_id: ben.userId, name: "Ben Employee", role: "employee", guest: false }, at: expect.any(String) }]);
      expect(readers.not_yet.map((item) => item.user_id).sort()).toEqual([manager.userId, owner.userId].sort());
    }
    expect((await msgPost(pool, { sessionId: ann.sid, id: made.id })).receipt).toEqual({ read_count: 1, audience_count: 3 });
    for (const by of [owner, manager, ben]) {
      const seen = [await msgPost(pool, { sessionId: by.sid, id: made.id }), ...(await msgPosts(pool, { sessionId: by.sid, locationId: a })).items, ...(await msgTeam(pool, { sessionId: by.sid, locationId: a })).items];
      const home = await msgHome(pool, { sessionId: by.sid, locationId: a });
      for (const item of [...seen, ...home.announcements, ...(home.team.last === null ? [] : [home.team.last])]) expect("receipt" in item).toBe(item.mine);
    }
  });

  it("says which store the unread messages are at, and how many are private (migration 292)", async () => {
    const both = await person("manager", [a, b], "Two Stores"), one = await person("employee", [a], "One Store"), there = await person("employee", [b], "Other Store");
    const first = await say(ann), second = await post(ann), at = (id: string, unread: number) => ({ location_id: id, unread });
    const sorted = (...stores: ReturnType<typeof at>[]) => stores.sort((x, y) => x.location_id < y.location_id ? -1 : 1);
    await say(there, "here too", { locationId: b }); await whisper(there, both);
    expect(await msgUnread(pool, { sessionId: both.sid })).toEqual({ unread: 4, capped: false, private: 1, stores: sorted(at(a, 2), at(b, 1)) });
    // Someone at one store learns nothing about the other.
    expect(await msgUnread(pool, { sessionId: one.sid })).toEqual({ unread: 2, capped: false, private: 0, stores: [at(a, 2)] });
    await msgRead(pool, { sessionId: both.sid, ids: [first.id, second.id] });
    expect(await msgUnread(pool, { sessionId: both.sid })).toEqual({ unread: 2, capped: false, private: 1, stores: [at(b, 1)] });
    // Taken off that store: its count goes with it.
    await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive' WHERE employee_membership_id=$1 AND location_id=$2", [both.id, b]);
    expect(await msgUnread(pool, { sessionId: both.sid })).toEqual({ unread: 1, capped: false, private: 1, stores: [] });
  });

  it("counts people it was sent to; someone who joins later is not behind, and someone who left is not waited for", async () => {
    const made = await say(ann), late = await person("employee", [a], "Late Employee"), leaver = await person("employee", [a], "Leaving Employee");
    expect(await msgUnread(pool, { sessionId: late.sid })).toEqual({ unread: 0, capped: false, private: 0, stores: [] });
    const second = await say(ann);
    await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive' WHERE employee_membership_id=$1", [leaver.id]);
    expect((await msgReaders(pool, { sessionId: ann.sid, id: second.id })).not_yet.map((item) => item.user_id)).not.toContain(leaver.userId);
    expect(await refused(msgTeam(pool, { sessionId: leaver.sid, locationId: a }))).toBe("BM404 msg_access");
    await msgRead(pool, { sessionId: leaver.sid, ids: [second.id] });
    await msgRead(pool, { sessionId: late.sid, ids: [made.id] });
    expect((await msgReaders(pool, { sessionId: ann.sid, id: second.id })).read).toEqual([]);
    expect((await msgReaders(pool, { sessionId: ann.sid, id: made.id })).read.map((item) => item.person.user_id)).toEqual([late.userId]);
    expect(await refused(msgRead(pool, { sessionId: ann.sid, ids: Array.from({ length: 101 }, () => randomUUID()) }))).toBe("BM422 msg_ids");
  });
});

describe("team chat", () => {
  it("numbers rise in the order they appear, with many people writing at once", async () => {
    const writers = [ann, ben, manager, owner], seen: number[] = [];
    let last = (await msgTeam(pool, { sessionId: far.sid, locationId: c })).items.at(-1)?.seq ?? 0;
    expect(last).toBe(0);
    last = (await msgTeam(pool, { sessionId: ann.sid, locationId: a })).items.at(-1)?.seq ?? 0;
    const start = last;
    let writing = true;
    const reader = (async () => { while (writing) for (const item of (await msgTeam(pool, { sessionId: ann.sid, locationId: a, afterSeq: last })).items) { seen.push(item.seq); last = item.seq; } })();
    const sent = await Promise.all(Array.from({ length: 24 }, (_, i) => say(writers[i % 4] ?? ann, `line ${i}`)));
    writing = false; await reader;
    for (const item of (await msgTeam(pool, { sessionId: ann.sid, locationId: a, afterSeq: last })).items) seen.push(item.seq);
    expect(seen).toEqual(sent.map((item) => item.seq).sort((x, y) => x - y));
    expect(new Set(seen).size).toBe(24); expect(Math.min(...seen)).toBeGreaterThan(start);
  });

  it("pages both ways, fifty at a time", async () => {
    const place = c;
    for (let i = 1; i <= 53; i++) await say(far, `n${i}`, { locationId: place });
    const get = (page: { beforeSeq?: number; afterSeq?: number }) => msgTeam(pool, { sessionId: far.sid, locationId: place, ...page });
    const latest = await get({});
    expect([latest.items.length, latest.has_more, latest.people_count, latest.items[0]?.body, latest.items.at(-1)?.body]).toEqual([50, true, 2, "n4", "n53"]);
    const older = await get({ beforeSeq: latest.items[0]?.seq ?? 0 });
    expect([older.items.map((item) => item.body), older.has_more]).toEqual([["n1", "n2", "n3"], false]);
    const newer = await get({ afterSeq: 1 });
    expect([newer.items.length, newer.has_more, newer.items[0]?.body, newer.items.at(-1)?.body]).toEqual([50, true, "n2", "n51"]);
    expect(await refused(get({ beforeSeq: 3, afterSeq: 1 }))).toBe("BM422 msg_page");
  });

  it("the same message sent twice is one; an id is never used for another", async () => {
    const id = randomUUID(), first = await Promise.all([say(ann, "once", { id }), say(ann, "once", { id })]);
    expect(first[0]).toEqual(first[1]);
    expect(await refused(say(ann, "twice", { id }))).toBe("BM409 msg_id_used");
    expect(await refused(say(ben, "once", { id }))).toBe("BM409 msg_id_used");
    expect(await refused(say(ben, "once", { id, locationId: b }))).toBe("BM409 msg_id_used");
    expect(await refused(post(ann, { id }))).toBe("BM409 msg_id_used");
    expect((await inspect.query("SELECT 1 FROM bm.msg_messages WHERE id=$1", [id])).rowCount).toBe(1);
    expect(await msgTeamEdit(pool, { sessionId: ann.sid, id, body: "better", expectedVersion: 1 })).toMatchObject({ body: "better", version: 2 });
    expect(await refused(msgTeamEdit(pool, { sessionId: ben.sid, id, body: "mine", expectedVersion: 2 }))).toBe("BM404 msg_missing");
    await msgRemove(pool, { sessionId: ann.sid, id });
    expect((await msgTeam(pool, { sessionId: ben.sid, locationId: a })).items.find((item) => item.id === id)).toMatchObject({ removed: true, body: null });
  });

  it("belongs to the location", async () => {
    for (const work of [() => msgHome(pool, { sessionId: ann.sid, locationId: b }), () => msgTeam(pool, { sessionId: ann.sid, locationId: b }), () => say(ann, "x", { locationId: b }), () => post(ann, { locationId: b }),
      () => msgPosts(pool, { sessionId: ann.sid, locationId: b }), () => msgPeople(pool, { sessionId: ann.sid, locationId: b }), () => msgHome(pool, { sessionId: ann.sid, locationId: randomUUID() })]) {
      expect(await refused(work)).toBe("BM404 msg_access");
    }
    const elsewhere = await post(ben, { locationId: b });
    expect(await refused(msgPost(pool, { sessionId: ann.sid, id: elsewhere.id }))).toBe("BM404 msg_missing");
  });
});

describe("replies in the team chat", () => {
  const list = async (who: Person, id: string, locationId = a) => (await msgTeam(pool, { sessionId: who.sid, locationId })).items.find((item) => item.id === id);
  it("quote the original as it is now: edited, removed, and no longer kept", async () => {
    const original = await say(ann, `Cooler 2 ${"x".repeat(400)}`), reply = await say(ben, "I will look", { replyTo: original.id });
    expect(original.reply_to).toBeNull();
    expect(reply.reply_to).toEqual({ id: original.id, hidden: false, original: { author: { user_id: ann.userId, name: "Ann Employee", role: "employee", guest: false }, mine: false, body: `Cooler 2 ${"x".repeat(291)}`, photo: false, photo_id: null, removed: false, version: 1 } });
    expect((await list(ann, reply.id))?.reply_to?.original).toMatchObject({ mine: true });
    // One can answer oneself, and answer an answer.
    expect((await say(ben, "Done", { replyTo: reply.id })).reply_to?.original).toMatchObject({ mine: true, body: "I will look" });
    await msgTeamEdit(pool, { sessionId: ann.sid, id: original.id, body: "Cooler 3", expectedVersion: 1 });
    expect((await list(manager, reply.id))?.reply_to?.original).toMatchObject({ body: "Cooler 3", version: 2 });
    // The reply itself can be edited and still answers the same message.
    expect(await msgTeamEdit(pool, { sessionId: ben.sid, id: reply.id, body: "I looked", expectedVersion: 1 })).toMatchObject({ body: "I looked", reply_to: { id: original.id } });
    await msgRemove(pool, { sessionId: ann.sid, id: original.id });
    expect((await list(ben, reply.id))?.reply_to).toEqual({ id: original.id, hidden: false, original: expect.objectContaining({ removed: true, body: null, photo: false, photo_id: null }) as object });
    // A year later the original is cleared. The reply stays.
    await inspect.query("UPDATE bm.msg_messages SET created_at = clock_timestamp() - interval '366 days' WHERE id=$1", [original.id]);
    await purgeExpiredMessages(worker);
    expect(await list(ben, original.id)).toBeUndefined(); expect(await list(ben, reply.id)).toMatchObject({ body: "I looked", reply_to: { id: original.id, original: null } });
    // A removed reply says nothing any more, not even what it answered.
    await msgRemove(pool, { sessionId: ben.sid, id: reply.id });
    expect(await list(ann, reply.id)).toMatchObject({ removed: true, body: null, reply_to: null });
    expect((await inspect.query("SELECT reply_to FROM bm.msg_messages WHERE id=$1", [reply.id])).rows[0]).toEqual({ reply_to: null });
  });

  it("only answer a message of the same team chat that is still there, with one answer for every reason", async () => {
    const foreign = await createPosMigrationTenant(pool, `Reply ${randomUUID().slice(0, 6)}`);
    const elsewhere = await say(ben, "other store", { locationId: b }), announcement = await post(ann), secret = await whisper(ben, ann), removed = await say(ann, "gone");
    const abroad = await msgTeamSend(pool, { sessionId: foreign.owner.sessionId, id: randomUUID(), locationId: foreign.locations[0], body: "other business" });
    await msgRemove(pool, { sessionId: ann.sid, id: removed.id });
    // Ben may read all of these but the last two, and still can't bring them in here.
    for (const replyTo of [elsewhere.id, announcement.id, secret.id, removed.id, abroad.id, randomUUID()]) expect(await refused(say(ben, "hm", { replyTo }))).toBe("BM409 msg_reply");
    expect(await refused(say(ann, "hm", { replyTo: elsewhere.id, locationId: b }))).toBe("BM404 msg_access");
    const self = randomUUID(); expect(await refused(say(ann, "hm", { id: self, replyTo: self }))).toBe("BM409 msg_reply");
  });

  it("sent again after a lost answer are the same message, also when the original is gone meanwhile", async () => {
    const original = await say(ann, "first"), other = await say(ann, "second"), id = randomUUID(), sent = await say(ben, "yes", { id, replyTo: original.id });
    await msgRemove(pool, { sessionId: ann.sid, id: original.id });
    expect(await say(ben, "yes", { id, replyTo: original.id })).toMatchObject({ id, seq: sent.seq, reply_to: { id: original.id, original: { removed: true } } });
    for (const replyTo of [other.id, null]) expect(await refused(say(ben, "yes", { id, replyTo }))).toBe("BM409 msg_id_used");
    expect((await inspect.query("SELECT 1 FROM bm.msg_messages WHERE id=$1", [id])).rowCount).toBe(1);
  });

  it("the release before this one can still send: it leaves out the last value", async () => {
    const id = randomUUID(), client = await pool.connect();
    try { await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_app"); expect((await client.query<{ r: object }>("SELECT bm.msg_team_send($1,$2,$3,$4,$5) AS r", [ann.sid, id, a, "from before", null])).rows[0]?.r).toMatchObject({ id, body: "from before", reply_to: null }); await client.query("COMMIT"); }
    finally { client.release(); }
  });
});

describe("pinned messages in a chat", () => {
  const pin = (who: Person, id: string, pinned = true) => msgChatPin(pool, { sessionId: who.sid, id, pinned });
  const team = async (who: Person, locationId = b) => { const page = await msgTeam(pool, { sessionId: who.sid, locationId }); return { posts: page.pinned_posts.map((item) => item.title), pins: page.pins.map((item) => [item.message.body, item.by.user_id]) }; };
  let cat: Person;
  beforeAll(async () => { cat = await person("employee", [b], "Cat Employee"); });

  it("anyone in the team chat pins and unpins, also someone else's message; three at most; nobody is told", async () => {
    const lines = [];
    for (const words of ["one", "two", "three", "four"]) lines.push(await say(ben, words, { locationId: b }));
    const [one, two, three, four] = lines.map((line) => line.id) as [string, string, string, string], before = (await inbox(ben)).length;
    expect(await pin(cat, one)).toEqual({ ok: true }); await pin(cat, one); await pin(ben, two); await pin(owner, three);
    expect(await team(ben)).toEqual({ posts: [], pins: [["three", owner.userId], ["two", ben.userId], ["one", cat.userId]] });
    expect(await refused(pin(ben, four))).toBe("BM409 msg_chat_pin_limit");
    await pin(ben, one, false); await pin(ben, one, false); await pin(ben, four);
    expect((await team(cat)).pins.map(([words]) => words)).toEqual(["four", "three", "two"]);
    // An edit keeps the pin with the new words; a removed message loses it and cannot be pinned again.
    await msgTeamEdit(pool, { sessionId: ben.sid, id: four, body: "four again", expectedVersion: 1 }); await msgRemove(pool, { sessionId: ben.sid, id: two });
    expect((await team(cat)).pins.map(([words]) => words)).toEqual(["four again", "three"]);
    expect(await refused(pin(cat, two))).toBe("BM409 msg_changed");
    expect((await inbox(ben)).length).toBe(before);
  });

  it("two people pinning at once never make a fourth", async () => {
    const room = await person("employee", [c], "Racing Employee"), ids = [];
    for (let at = 0; at < 6; at++) ids.push((await say(far, `race ${at}`, { locationId: c })).id);
    const results = await Promise.all(ids.map((id, at) => refused(pin(at % 2 === 0 ? far : room, id))));
    expect(results.filter((result) => result === "allowed")).toHaveLength(3); expect(results.filter((result) => result === "BM409 msg_chat_pin_limit")).toHaveLength(3);
    expect((await team(far, c)).pins).toHaveLength(3);
  });

  it("belongs to the store; an announcement keeps its own pin, and comes with the page", async () => {
    const line = await say(ben, "only here", { locationId: b }), news = await post(manager, { title: "Pinned news", pinned: true }), plain = await post(ann, { title: "Plain news" });
    for (const id of [line.id, randomUUID()]) expect(await refused(pin(ann, id))).toBe("BM404 msg_missing");
    for (const id of [news.id, plain.id]) expect(await refused(pin(ann, id))).toBe("BM404 msg_missing");
    const seen = await team(ann, a);
    expect(seen.posts[0]).toBe("Pinned news"); expect(seen.posts).not.toContain("Plain news");
    expect((await team(ben)).posts).toEqual([]);
    expect(await refused(inspect.query("UPDATE bm.msg_messages SET chat_pinned_at=now(), chat_pinned_by=$2 WHERE id=$1", [plain.id, ann.userId]))).toBe("23514 msg_messages_chat_pin");
    await msgRemove(pool, { sessionId: manager.sid, id: news.id });
  });

  it("in a private chat is for the two only, says nothing about the words, and needs a chat one can write in", async () => {
    const who = await person("employee", [a], "Pinning Employee"), first = await whisper(ann, who), second = await whisper(who, ann), chatId = await chatOf(ann, who);
    for (const by of [owner, manager, ben]) expect(await refused(pin(by, first.id))).toBe("BM404 msg_missing");
    await pin(who, first.id);
    for (const by of [ann, who]) expect((await msgPrivateMessages(pool, { sessionId: by.sid, chatId })).pins).toMatchObject([{ by_user_id: who.userId, message: { id: first.id, version: 1, envelope: first.envelope } }]);
    await msgBlock(pool, { sessionId: ann.sid, userId: who.userId, blocked: true });
    for (const by of [ann, who]) expect(await refused(pin(by, second.id))).toBe("BM403 msg_cannot_send");
    expect(await refused(pin(who, first.id, false))).toBe("allowed");
    expect((await msgPrivateMessages(pool, { sessionId: ann.sid, chatId })).pins).toEqual([]);
  });
});

describe("private chats", () => {
  it("only the two people can reach one, whatever anyone's role", async () => {
    const sent = await whisper(ann, ben), chatId = await chatOf(ben, ann);
    expect(await chatOf(ann, ben)).toBe(chatId);
    expect(sent).toMatchObject({ mine: true, read: false, removed: false, sender_user_id: ann.userId });
    const theirs = await msgPrivateMessages(pool, { sessionId: ben.sid, chatId });
    expect(theirs.items.at(-1)).toMatchObject({ id: sent.id, mine: false, envelope: sent.envelope });
    expect("read" in (theirs.items.at(-1) ?? {})).toBe(false);
    expect(theirs).toMatchObject({ chat: { id: chatId, can_send: true, unread: 1, other: { user_id: ann.userId } }, has_more: false });
    expect([theirs.keys.mine[0]?.key_id, theirs.keys.theirs[0]?.key_id]).toEqual([await key(ben), await key(ann)]);
    for (const by of [owner, manager, far]) {
      expect(await refused(msgPrivateMessages(pool, { sessionId: by.sid, chatId }))).toBe("BM404 msg_chat");
      expect(await refused(msgPrivateSend(pool, { sessionId: by.sid, id: randomUUID(), chatId, envelope: await envelope(ann, ben) }))).toBe("BM404 msg_chat");
      for (const work of [() => msgReaders(pool, { sessionId: by.sid, id: sent.id }), () => msgRemove(pool, { sessionId: by.sid, id: sent.id }), () => msgPost(pool, { sessionId: by.sid, id: sent.id })]) expect(await refused(work)).toBe("BM404 msg_missing");
      expect(await msgRead(pool, { sessionId: by.sid, ids: [sent.id] })).toEqual({ ok: true });
      expect(JSON.stringify(await msgHome(pool, { sessionId: by.sid, locationId: by === far ? c : a }))).not.toContain(chatId);
    }
    expect((await msgPrivateMessages(pool, { sessionId: ann.sid, chatId })).items.at(-1)).toMatchObject({ read: false });
    await msgRead(pool, { sessionId: ben.sid, ids: [sent.id] });
    expect((await msgPrivateMessages(pool, { sessionId: ann.sid, chatId })).items.at(-1)).toMatchObject({ read: true });
    expect(await refused(msgTeamEdit(pool, { sessionId: ann.sid, id: sent.id, body: "x", expectedVersion: 1 }))).toBe("BM404 msg_missing");
    await msgRemove(pool, { sessionId: ann.sid, id: sent.id });
    expect((await msgPrivateMessages(pool, { sessionId: ben.sid, chatId })).items.at(-1)).toMatchObject({ removed: true, envelope: null });
    expect((await inspect.query("SELECT ciphertext,sender_key_id FROM bm.msg_messages WHERE id=$1", [sent.id])).rows[0]).toEqual({ ciphertext: null, sender_key_id: null });
  });

  it("the database itself refuses readable text in a private row, and ciphertext in any other", async () => {
    const sent = await whisper(ann, ben), line = await say(ann);
    for (const set of ["body='x'", "title='x'", "edited_at=now()", "pinned=true", "ciphertext=NULL"]) expect(await refused(inspect.query(`UPDATE bm.msg_messages SET ${set} WHERE id=$1`, [sent.id]))).toMatch(/^23514 msg_messages_/u);
    expect(await refused(inspect.query("UPDATE bm.msg_messages SET ciphertext=decode(repeat('00',20),'hex') WHERE id=$1", [line.id]))).toBe("23514 msg_messages_content");
  });

  it("needs a shared location to start and to write; what was said stays readable", async () => {
    expect(await refused(msgPrivateOpen(pool, { sessionId: ann.sid, userId: far.userId }))).toBe("BM404 msg_person");
    expect(await refused(msgPrivateOpen(pool, { sessionId: ann.sid, userId: ann.userId }))).toBe("BM404 msg_person");
    const mover = await person("employee", [a], "Moving Employee"), sent = await whisper(ann, mover), chatId = await chatOf(ann, mover);
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until=current_date-1 WHERE employee_membership_id=$1", [mover.id]);
    for (const by of [ann, mover]) {
      const page = await msgPrivateMessages(pool, { sessionId: by.sid, chatId });
      expect([page.chat.can_send, page.items.at(-1)?.id]).toEqual([false, sent.id]);
    }
    expect(await refused(whisper(ann, mover))).toBe("BM403 msg_cannot_send");
    expect((await msgHome(pool, { sessionId: ann.sid, locationId: a })).private.map((chat) => chat.id)).toContain(chatId);
  });

  it("a block stops both and is told to neither side but the blocker's", async () => {
    const who = await person("employee", [a], "Blocked Employee"), chatId = await chatOf(ann, who);
    await whisper(who, ann);
    await msgBlock(pool, { sessionId: ann.sid, userId: who.userId, blocked: true });
    expect(await refused(whisper(who, ann))).toBe("BM403 msg_cannot_send"); expect(await refused(whisper(ann, who))).toBe("BM403 msg_cannot_send");
    expect((await msgPrivateMessages(pool, { sessionId: who.sid, chatId })).chat).toMatchObject({ can_send: false, blocked_by_me: false });
    expect((await msgPrivateMessages(pool, { sessionId: ann.sid, chatId })).chat).toMatchObject({ can_send: false, blocked_by_me: true });
    await msgBlock(pool, { sessionId: who.sid, userId: ann.userId, blocked: false });
    expect(await refused(whisper(who, ann))).toBe("BM403 msg_cannot_send");
    await msgBlock(pool, { sessionId: ann.sid, userId: who.userId, blocked: false });
    expect(await refused(whisper(who, ann))).toBe("allowed");
    expect(await refused(msgBlock(pool, { sessionId: ann.sid, userId: far.userId, blocked: true }))).toBe("BM404 msg_person");
  });

  it("the same envelope twice is one message, also after the key changed; another one with that id is refused", async () => {
    const to = await person("employee", [a], "Rekey Employee"), id = randomUUID(), sealed = await envelope(ann, to);
    const first = await whisper(ann, to, { id, envelope: sealed }), old = await key(to), next = newKey();
    expect(await refused(whisper(ann, to, { id, envelope: { ...sealed, ciphertext: b64(272) } }))).toBe("BM409 msg_id_used");
    await msgKeyCreate(pool, { sessionId: to.sid, ...next, wraps: [wrap()], replaces: old });
    expect(await whisper(ann, to, { id, envelope: sealed })).toEqual(first);
    expect(await refused(whisper(ann, to, { envelope: sealed }))).toBe("BM409 msg_key_changed");
    expect(await refused(whisper(to, ann, { envelope: { ...sealed, sender_key_id: old, recipient_key_id: await key(ann) } }))).toBe("BM409 msg_own_key_changed");
    const page = await msgPrivateMessages(pool, { sessionId: ann.sid, chatId: await chatOf(ann, to) });
    expect(page.keys.theirs.map((item) => [item.key_id, item.active])).toEqual([[old, false], [next.keyId, true]]);
    const good = await envelope(ann, to);
    for (const bad of [{ v: 2 as unknown as 1 }, { sender_key_id: "x" }]) expect(await refused(whisper(ann, to, { envelope: { ...good, ...bad } }))).toBe("BM422 msg_envelope");
    for (const bad of [{ iv: b64(13) }, { salt: `${good.salt}==` }, { ciphertext: b64(24_577) }, { ciphertext: "" }]) expect(await refused(whisper(ann, to, { envelope: { ...good, ...bad } }))).toBe("BM422 msg_encoding");
    expect(await refused(whisper(ann, to, { envelope: { ...good, ciphertext: b64(24_576) } }))).toBe("allowed");
  });
});

describe("editing a private message", () => {
  const change = async (from: Person, to: Person, id: string, expectedVersion: number, over: Partial<MsgEnvelope> = {}, chatId?: string) =>
    msgPrivateEdit(pool, { sessionId: from.sid, id, chatId: chatId ?? await chatOf(ann, ben), envelope: { ...await envelope(from, to), ...over }, expectedVersion });
  const seen = async (who: Person, id: string) => (await msgPrivateMessages(pool, { sessionId: who.sid, chatId: await chatOf(ann, ben) })).items.find((item) => item.id === id);
  it("puts a new envelope in place of the old one, keeps the photo, and starts reading again", async () => {
    const photoId = randomUUID(), chatId = await chatOf(ann, ben);
    await msgPhotoAdd(pool, { sessionId: ann.sid, id: photoId, chatId, mediaType: "image/jpeg", bytes: randomBytes(40) });
    const sent = await whisper(ann, ben, { photoId }); expect(sent).toMatchObject({ version: 1, edited_at: null, photo_id: photoId });
    await msgRead(pool, { sessionId: ben.sid, ids: [sent.id], versions: [1] }); expect(await seen(ann, sent.id)).toMatchObject({ read: true });
    const notices = (await inbox(ben)).length, next = await envelope(ann, ben), edited = await msgPrivateEdit(pool, { sessionId: ann.sid, id: sent.id, chatId, envelope: next, expectedVersion: 1 });
    expect(edited).toMatchObject({ id: sent.id, seq: sent.seq, version: 2, envelope: next, photo_id: photoId, read: false, removed: false, edited_at: expect.any(String) as string });
    expect(await seen(ben, sent.id)).toMatchObject({ version: 2, envelope: next, edited_at: edited.edited_at }); expect("read" in (await seen(ben, sent.id) ?? {})).toBe(false);
    expect((await inbox(ben)).length).toBe(notices); // no new notice for an edit
    // Nothing of the old envelope is kept.
    const kept = JSON.stringify((await inspect.query("SELECT to_jsonb(m) FROM bm.msg_messages m WHERE id=$1", [sent.id])).rows);
    for (const old of [sent.envelope?.ciphertext, sent.envelope?.salt, sent.envelope?.iv]) expect(kept).not.toContain(Buffer.from(old ?? "", "base64url").toString("hex"));
    // Having read the first words is not having read the new ones: a page that still shows version 1 records nothing.
    await msgRead(pool, { sessionId: ben.sid, ids: [sent.id], versions: [1] }); expect(await seen(ann, sent.id)).toMatchObject({ read: false });
    await msgRead(pool, { sessionId: ben.sid, ids: [sent.id], versions: [2] }); expect(await seen(ann, sent.id)).toMatchObject({ read: true });
    expect((await msgPhoto(pool, { sessionId: ben.sid, id: photoId })).encrypted).toBe(true);
    await msgRemove(pool, { sessionId: ann.sid, id: sent.id }); expect(await seen(ben, sent.id)).toMatchObject({ removed: true, envelope: null, photo_id: null, version: 3 });
    expect(await refused(change(ann, ben, sent.id, 3))).toBe("BM409 msg_changed");
  });

  it("is for its author only, whatever anyone's role, and only in its own chat", async () => {
    const sent = await whisper(ann, ben), line = await say(ann), foreign = await createPosMigrationTenant(pool, `Edit ${randomUUID().slice(0, 6)}`), chatId = await chatOf(ann, ben);
    expect(await refused(change(ben, ann, sent.id, 1))).toBe("BM404 msg_missing");
    for (const by of [owner, manager, far]) expect(await refused(change(by, ben, sent.id, 1, {}, chatId))).toBe("BM404 msg_chat");
    expect(await refused(msgPrivateEdit(pool, { sessionId: foreign.owner.sessionId, id: sent.id, chatId, envelope: await envelope(ann, ben), expectedVersion: 1 }))).toBe("BM404 msg_chat");
    expect(await refused(change(ann, manager, sent.id, 1, {}, await chatOf(ann, manager)))).toBe("BM404 msg_missing");
    expect(await refused(change(ann, ben, line.id, 1))).toBe("BM404 msg_missing"); expect(await refused(change(ann, ben, randomUUID(), 1))).toBe("BM404 msg_missing");
    for (const by of [owner, manager]) expect(await refused(msgTeamEdit(pool, { sessionId: by.sid, id: line.id, body: "x", expectedVersion: 1 }))).toBe("BM404 msg_missing");
    expect(await seen(ben, sent.id)).toMatchObject({ version: 1, envelope: sent.envelope });
  });

  it("the version seen decides, and the same edit sent again is one edit", async () => {
    const sent = await whisper(ann, ben), chatId = await chatOf(ann, ben), one = await envelope(ann, ben), edit = { sessionId: ann.sid, id: sent.id, chatId, envelope: one, expectedVersion: 1 };
    const first = await msgPrivateEdit(pool, edit); expect(await msgPrivateEdit(pool, edit)).toEqual(first);
    for (const expectedVersion of [1, 3, 2_147_483_647]) expect(await refused(change(ann, ben, sent.id, expectedVersion))).toBe("BM409 msg_changed");
    const race = await Promise.allSettled([change(ann, ben, sent.id, 2), change(ann, ben, sent.id, 2)]); expect(race.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect((await seen(ann, sent.id))?.version).toBe(3);
  });

  it("needs a whole new envelope for the keys in use now, and a chat that can be written in", async () => {
    const sent = await whisper(ann, ben), old = sent.envelope; if (old === null) throw new Error("Expected an envelope.");
    for (const bad of [{ v: 2 as unknown as 1 }, { sender_key_id: "x" }, { salt: old.salt }, { iv: old.iv }]) expect(await refused(change(ann, ben, sent.id, 1, bad))).toBe("BM422 msg_envelope");
    for (const bad of [{ iv: b64(13) }, { ciphertext: b64(24_577) }, { ciphertext: "" }]) expect(await refused(change(ann, ben, sent.id, 1, bad))).toBe("BM422 msg_encoding");
    expect(await refused(change(ann, ben, sent.id, 1, { recipient_key_id: newKey().keyId }))).toBe("BM409 msg_key_changed"); expect(await refused(change(ann, ben, sent.id, 1, { sender_key_id: newKey().keyId }))).toBe("BM409 msg_own_key_changed");
    await msgBlock(pool, { sessionId: ben.sid, userId: ann.userId, blocked: true });
    expect(await refused(change(ann, ben, sent.id, 1))).toBe("BM403 msg_cannot_send"); await msgBlock(pool, { sessionId: ben.sid, userId: ann.userId, blocked: false });
    // They no longer share a store: read, remove, but not edit.
    const mover = await person("employee", [a], "Edit Mover"), last = await whisper(ann, mover), chatId = await chatOf(ann, mover);
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until=current_date-1 WHERE employee_membership_id=$1", [mover.id]);
    expect(await refused(change(ann, mover, last.id, 1, {}, chatId))).toBe("BM403 msg_cannot_send"); expect(await msgRemove(pool, { sessionId: ann.sid, id: last.id })).toEqual({ ok: true });
    expect(await seen(ben, sent.id)).toMatchObject({ version: 1, envelope: old });
  });

  it("the database itself never holds what a private reply answers, or an edit that does not say so", async () => {
    const sent = await whisper(ann, ben), line = await say(ann);
    expect(await refused(inspect.query("UPDATE bm.msg_messages SET reply_to=$2 WHERE id=$1", [sent.id, line.id]))).toBe("23514 msg_messages_reply");
    expect(await refused(inspect.query("UPDATE bm.msg_messages SET reply_to=id WHERE id=$1", [line.id]))).toBe("23514 msg_messages_reply");
    expect(await refused(inspect.query("UPDATE bm.msg_messages SET version=2 WHERE id=$1", [sent.id]))).toBe("23514 msg_messages_private_edit");
    expect((await inspect.query("SELECT 1 FROM pg_constraint WHERE contype='f' AND conrelid='bm.msg_messages'::regclass AND confrelid='bm.msg_messages'::regclass")).rowCount).toBe(0);
  });
});

describe("keys", () => {
  it("one active key, made or replaced only knowingly, always with a recovery copy", async () => {
    const who = await person("employee", [a], "Key Employee"), sid = who.sid, one = newKey(), two = newKey(), first = { sessionId: sid, ...one, wraps: [wrap(), wrap("passkey")], replaces: null };
    expect(await msgKeyState(pool, { sessionId: sid })).toEqual({ user_id: who.userId, key: null, keys: [], wraps: [] });
    for (const wraps of [[], [wrap("passkey")], [wrap(), wrap()]]) expect(await refused(msgKeyCreate(pool, { ...first, wraps }))).toBe("BM422 msg_wrap");
    expect(await refused(msgKeyCreate(pool, { ...first, keyId: two.keyId }))).toBe("BM422 msg_key");
    expect(await refused(msgKeyCreate(pool, { ...first, replaces: two.keyId }))).toBe("BM409 msg_key_exists");
    const state = await msgKeyCreate(pool, first);
    expect(state).toMatchObject({ user_id: who.userId, key: { key_id: one.keyId, public_key: one.publicKey, active: true } });
    const used = (from: { readonly wraps: readonly MsgWrap[] }) => from.wraps.filter((item) => item.retired_at === null).map((item) => { const { key_id, retired_at, ...sent } = item; void key_id; void retired_at; return sent; }).sort((x, y) => y.kind.localeCompare(x.kind));
    expect(used(state)).toEqual(first.wraps); expect(state.wraps.every((item) => item.key_id === one.keyId)).toBe(true);
    expect(await msgKeyCreate(pool, first)).toEqual(state);
    expect(await refused(msgKeyCreate(pool, { ...first, wraps: [wrap()] }))).toBe("BM409 msg_key_exists");
    for (const replaces of [null, two.keyId]) expect(await refused(msgKeyCreate(pool, { ...first, ...two, replaces }))).toBe("BM409 msg_key_exists");
    expect(await refused(msgKeyCreate(pool, { sessionId: ben.sid, ...one, wraps: [wrap()], replaces: await key(ben) }))).toBe("BM409 msg_key_exists");
    // A new recovery code takes the place of the old one; a passkey is added or renewed by itself.
    const code = wrap(), passkey = wrap("passkey");
    expect(used(await msgWrapSet(pool, { sessionId: sid, keyId: one.keyId, wrap: code }))).toEqual([code, first.wraps[1]]);
    expect(used(await msgWrapSet(pool, { sessionId: sid, keyId: one.keyId, wrap: passkey }))).toHaveLength(3);
    expect(used(await msgWrapSet(pool, { sessionId: sid, keyId: one.keyId, wrap: { ...passkey, iv: b64(12) } }))).toHaveLength(3);
    expect(await refused(msgWrapSet(pool, { sessionId: ben.sid, keyId: one.keyId, wrap: code }))).toBe("BM409 msg_own_key_changed");
    const again = await msgKeyCreate(pool, { sessionId: sid, ...two, wraps: [code], replaces: one.keyId });
    expect(again.key?.key_id).toBe(two.keyId); expect(used(again)).toEqual([code]);
    expect(again.keys.map((item) => [item.key_id, item.active])).toEqual([[two.keyId, true], [one.keyId, false]]);
    expect(await refused(msgKeyCreate(pool, { sessionId: sid, ...one, wraps: [wrap()], replaces: two.keyId }))).toBe("BM409 msg_key_exists");
    expect((await msgPeople(pool, { sessionId: ann.sid, locationId: a })).items.find((item) => item.user_id === who.userId)).toMatchObject({ has_key: true, chat_id: null });
  });
});

describe("photos", () => {
  const picture = Buffer.from("picture bytes");
  const add = (who: Person, over: { id?: string; mediaType?: string; bytes?: Uint8Array } = {}, locationId = a) => msgPhotoAdd(pool, { sessionId: who.sid, id: over.id ?? randomUUID(), locationId, mediaType: over.mediaType ?? "image/jpeg", bytes: over.bytes ?? picture });
  it("one for each message, seen by whoever sees the message, and wiped with it", async () => {
    const { id } = await add(ann);
    expect(await add(ann, { id })).toEqual({ id }); expect(await refused(add(ben, { id }))).toBe("BM409 msg_id_used");
    expect(await refused(msgPhoto(pool, { sessionId: owner.sid, id }))).toBe("BM404 msg_photo");
    expect(await refused(say(ben, "not mine", { photoId: id }))).toBe("BM404 msg_photo");
    const line = await say(ann, "look", { photoId: id });
    expect(line.photo_id).toBe(id);
    expect(await msgPhoto(pool, { sessionId: ben.sid, id })).toEqual({ media_type: "image/jpeg", bytes: picture, encrypted: false });
    expect(await refused(msgPhoto(pool, { sessionId: far.sid, id }))).toBe("BM404 msg_photo");
    expect(await refused(say(ann, "again", { photoId: id }))).toBe("BM404 msg_photo");
    await msgRemove(pool, { sessionId: ann.sid, id: line.id });
    expect(await refused(msgPhoto(pool, { sessionId: ann.sid, id }))).toBe("BM404 msg_photo");
    expect((await inspect.query("SELECT bytes FROM bm.msg_photos WHERE id=$1", [id])).rows).toEqual([{ bytes: null }]);
    for (const reuse of [() => add(ann, { id }), () => say(ann, "again", { photoId: id })]) expect(await refused(reuse)).toMatch(/^BM40[49] msg_(id_used|photo)$/u);
    expect(await refused(add(ann, { mediaType: "image/svg+xml" }))).toBe("BM422 msg_photo_type");
    for (const bytes of [Buffer.alloc(0), Buffer.alloc(1_100_001)]) expect(await refused(add(ann, { bytes }))).toBe("BM422 msg_photo_size");
    expect(await refused(add(ann, {}, b))).toBe("BM404 msg_access");
  });
  it("in a private chat is only for the two, and says nothing about itself", async () => {
    const chatId = await chatOf(ann, ben), id = randomUUID();
    await msgPhotoAdd(pool, { sessionId: ann.sid, id, chatId, mediaType: "image/jpeg", bytes: picture });
    expect(await refused(say(ann, "leak", { photoId: id }))).toBe("BM404 msg_photo");
    await whisper(ann, ben, { photoId: id });
    expect(await msgPhoto(pool, { sessionId: ben.sid, id })).toEqual({ media_type: "application/octet-stream", bytes: picture, encrypted: true });
    for (const by of [owner, manager]) expect(await refused(msgPhoto(pool, { sessionId: by.sid, id }))).toBe("BM404 msg_photo");
    expect(await refused(msgPhotoAdd(pool, { sessionId: owner.sid, id: randomUUID(), chatId, mediaType: "image/jpeg", bytes: picture }))).toBe("BM404 msg_chat");
  });
});

describe("notices", () => {
  it("one unread for each person and channel, with no names or words, never by email", async () => {
    const reader = await person("manager", [a], "Reader Manager"), quiet = await person("employee", [a], "Quiet Employee");
    await phone(reader); await phone(quiet);
    const first = await say(ann, "secret words"); await say(ann, "more");
    expect(await inbox(reader)).toMatchObject([{ kind: "message", target_type: "msg_team", read: false, dispatches: ["push"] }]);
    // Off shift: it waits in the inbox.
    expect(await inbox(quiet)).toMatchObject([{ read: false, dispatches: [] }]);
    const page = await listNotificationPage(pool, { sessionId: reader.sid, filter: "unread" });
    expect(page).toMatchObject({ unread_count: 1, items: [{ kind: "message", title: "New team message", who: null, action: false, done: false }] });
    expect(JSON.stringify(page)).not.toMatch(/Ann|secret/u);
    expect(await personalNotification(pool, { sessionId: reader.sid, id: page.items[0]?.id ?? "" })).toMatchObject({ href: `/messages?location=${a}&view=team`, title: "New team message" });
    // Reading only the first leaves the notice; reading the rest clears it, and the next message makes a new one.
    await msgRead(pool, { sessionId: reader.sid, ids: [first.id] });
    expect((await inbox(reader)).map((item) => item.read)).toEqual([false]);
    await msgRead(pool, { sessionId: reader.sid, ids: (await msgTeam(pool, { sessionId: reader.sid, locationId: a })).items.map((item) => item.id) });
    expect((await inbox(reader)).map((item) => item.read)).toEqual([true]);
    await say(ann); expect((await inbox(reader)).map((item) => item.read)).toEqual([true, false]);
    await whisper(ann, reader);
    const mine = (await inbox(reader)).at(-1);
    expect(mine).toMatchObject({ kind: "message", target_type: "msg_private", dispatches: ["push"] });
    expect(await personalNotification(pool, { sessionId: reader.sid, id: mine?.id ?? "" })).toMatchObject({ title: "New private message", station: null, summary_line: null });
    // No phone set up: still no email.
    await post(ann); expect((await inbox(owner)).flatMap((item) => item.dispatches)).toEqual([]);
    expect((await inspect.query("SELECT DISTINCT actor FROM bm.notification_inbox WHERE tenant_id=$1 AND kind IN ('announcement','message')", [t.tenantId])).rows).toEqual([{ actor: { kind: "system" } }]);
    expect((await inspect.query("SELECT 1 FROM bm.outbox_events WHERE tenant_id=$1 AND (event_type LIKE 'msg%' OR aggregate_type LIKE 'msg%')", [t.tenantId])).rowCount).toBe(0);
  });

  it("an urgent announcement reaches an employee off shift, even over an unread one; on shift everything does", async () => {
    const who = await person("employee", [a], "Shift Employee"); await phone(who);
    await post(ann); await post(manager, { urgent: true });
    expect((await inbox(who)).map((item) => [item.kind, item.read, item.dispatches])).toEqual([["announcement", true, []], ["announcement", false, ["push"]]]);
    await whisper(ann, who);
    expect((await inbox(who)).at(-1)).toMatchObject({ target_type: "msg_private", dispatches: [] });
    const relation = (await inspect.query<{ id: string }>("SELECT id FROM bm.employee_location_assignments WHERE employee_membership_id=$1", [who.id])).rows[0]?.id ?? "";
    await onShiftNow(relation);
    await whisper(ann, who);
    const list = (await inbox(who)).filter((item) => item.target_type === "msg_private");
    expect(list.map((item) => [item.read, item.dispatches])).toEqual([[true, []], [false, ["push"]]]);
    await whisper(ann, who); expect((await inbox(who)).filter((item) => item.target_type === "msg_private")).toHaveLength(2);
  });
});
/** The test stores are in UTC. */
async function onShiftNow(relation: string) {
  const start = Math.floor(Date.now() / 1000) * 1000 - 3600_000, end = start + 4 * 3600_000, utc = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z"), local = (ms: number) => utc(ms).slice(0, 19);
  const draft = await createScheduleVersion(pool, { sessionId: owner.sid, locationId: a, label: "Now", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: owner.sid, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: relation, localDate: local(start).slice(0, 10), localStartAt: local(start), localEndAt: local(end), resolvedStartAt: utc(start), resolvedEndAt: utc(end),
      startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false }] });
}

describe("what the review found", () => {
  const wraps = async (who: Person) => (await inspect.query<{ wrapped: string; days: number | null }>("SELECT encode(wrapped,'hex') AS wrapped, round(extract(epoch FROM keep_until-retired_at)/86400)::int AS days FROM bm.msg_key_wraps WHERE user_id=$1 ORDER BY created_at", [who.userId])).rows;
  const hex = (item: MsgWrapInput) => Buffer.from(item.wrapped, "base64url").toString("hex");
  const alerts = async (who: Person) => (await inspect.query<{ id: string; dispatches: string[] }>(`SELECT i.id, ARRAY(SELECT d.channel FROM bm.notification_dispatches d WHERE d.notification_id=i.id) AS dispatches FROM bm.notification_inbox i WHERE i.recipient_id=$1 AND i.kind='message_key' ORDER BY i.sequence`, [who.id])).rows;

  it("a stolen session cannot destroy the way back: replaced copies are kept, longer without a passkey, then cleared", async () => {
    const who = await person("employee", [a], "Kept Employee"), one = newKey(), code = wrap(), passkey = wrap("passkey"), thief = await session(who.userId, "email_otp");
    await msgKeyCreate(pool, { sessionId: who.sid, ...one, wraps: [code, passkey], replaces: null });
    const evil = wrap(), evilPasskey = { ...wrap("passkey"), credential_id: passkey.credential_id };
    await msgWrapSet(pool, { sessionId: thief, keyId: one.keyId, wrap: evil });
    const state = await msgWrapSet(pool, { sessionId: thief, keyId: one.keyId, wrap: evilPasskey });
    expect(state.wraps.map((item) => [item.wrapped, item.retired_at === null])).toEqual([[evilPasskey.wrapped, true], [evil.wrapped, true], [passkey.wrapped, false], [code.wrapped, false]]);
    expect(state.wraps[3]).toEqual({ ...code, key_id: one.keyId, retired_at: expect.any(String) });
    const mine = wrap(); await msgWrapSet(pool, { sessionId: who.sid, keyId: one.keyId, wrap: mine });
    expect(Object.fromEntries((await wraps(who)).map((row) => [row.wrapped, row.days]))).toEqual({ [hex(code)]: 365, [hex(passkey)]: 365, [hex(evil)]: 30, [hex(evilPasskey)]: null, [hex(mine)]: null });
    // Starting again keeps every copy of the old key a year, with a passkey session too.
    const two = newKey(), fresh = wrap(), after = await msgKeyCreate(pool, { sessionId: who.sid, ...two, wraps: [fresh], replaces: one.keyId });
    expect(after.wraps).toHaveLength(6); expect(after.wraps[0]).toMatchObject({ ...fresh, key_id: two.keyId, retired_at: null });
    expect(after.wraps.slice(1).every((item) => item.key_id === one.keyId && item.retired_at !== null)).toBe(true);
    expect((await wraps(who)).filter((row) => row.days !== null && row.days < 365)).toEqual([]);
    const left = (await inspect.query<{ low: number }>("SELECT min(extract(epoch FROM keep_until-now())/86400)::float AS low FROM bm.msg_key_wraps WHERE user_id=$1", [who.userId])).rows[0]?.low ?? 0;
    expect(left).toBeGreaterThan(364.9);
    await inspect.query("UPDATE bm.msg_key_wraps SET keep_until=now()-interval '1 second' WHERE user_id=$1 AND wrapped=decode($2,'hex')", [who.userId, hex(evil)]);
    expect((await msgKeyState(pool, { sessionId: who.sid })).wraps).toHaveLength(5);
    expect((await purgeExpiredMessages(worker)).key_copies).toBe(1);
    expect((await wraps(who)).map((row) => row.wrapped)).not.toContain(hex(evil)); expect(await wraps(who)).toHaveLength(5);
  });

  it("the person is told of each key change, off shift too, and nobody else is", async () => {
    const who = await person("employee", [a], "Told Employee"), one = newKey(), two = newKey(), code = wrap(); await phone(who);
    await msgKeyCreate(pool, { sessionId: who.sid, ...one, wraps: [wrap()], replaces: null });
    expect(await alerts(who)).toEqual([]);
    for (let i = 0; i < 2; i++) await msgWrapSet(pool, { sessionId: who.sid, keyId: one.keyId, wrap: code });
    expect((await alerts(who)).map((item) => item.dispatches)).toEqual([["push"]]);
    await msgKeyCreate(pool, { sessionId: who.sid, ...two, wraps: [wrap()], replaces: one.keyId });
    const list = await alerts(who), id = list[1]?.id ?? "";
    expect(list.map((item) => item.dispatches)).toEqual([["push"], ["push"]]);
    expect(await personalNotification(pool, { sessionId: who.sid, id })).toMatchObject({ kind: "message_key", title: "Your private chat security changed", station: null, summary_line: null, who: null, action: false, href: "/messages?view=private" });
    expect((await listNotificationPage(pool, { sessionId: who.sid, filter: "unread" })).unread_count).toBe(2);
    for (const by of [owner, manager, ann]) expect(await refused(personalNotification(pool, { sessionId: by.sid, id }))).toMatch(/^BM404/u);
    expect((await inspect.query("SELECT 1 FROM bm.notification_inbox WHERE tenant_id=$1 AND kind='message_key' AND target_id=$2 AND recipient_id<>$2", [t.tenantId, who.id])).rowCount).toBe(0);
    // Without a phone: the inbox only, never email.
    const plain = await person("employee", [a], "Plain Employee"), k = await key(plain);
    await msgWrapSet(pool, { sessionId: plain.sid, keyId: k, wrap: wrap() });
    expect((await alerts(plain)).map((item) => item.dispatches)).toEqual([[]]);
  });

  it("the first passkey right after setup is no warning; a second one, or a later one, is", async () => {
    const who = await person("employee", [a], "Setup Employee"), k = await key(who);
    await msgWrapSet(pool, { sessionId: who.sid, keyId: k, wrap: wrap("passkey") }); expect(await alerts(who)).toEqual([]);
    await msgWrapSet(pool, { sessionId: who.sid, keyId: k, wrap: wrap("passkey") }); expect(await alerts(who)).toHaveLength(1);
    const late = await person("employee", [a], "Late Passkey"), lateKey = await key(late);
    await inspect.query("UPDATE bm.msg_user_keys SET created_at = created_at - interval '1 hour' WHERE tenant_id=$1 AND key_id=$2", [t.tenantId, lateKey]);
    await msgWrapSet(pool, { sessionId: late.sid, keyId: lateKey, wrap: wrap("passkey") }); expect(await alerts(late)).toHaveLength(1);
  });

  it("a read of the words before an edit does not count for the new ones", async () => {
    const line = await msgTeamSend(pool, { sessionId: ann.sid, id: randomUUID(), locationId: a, body: "Pizza at noon" });
    await msgTeamEdit(pool, { sessionId: ann.sid, id: line.id, body: "Till shortages are checked at noon", expectedVersion: line.version });
    const names = async () => (await msgReaders(pool, { sessionId: ann.sid, id: line.id })).read.map((item) => item.person.user_id);
    await msgRead(pool, { sessionId: ben.sid, ids: [line.id], versions: [line.version] }); expect(await names()).toEqual([]);
    await msgRead(pool, { sessionId: ben.sid, ids: [line.id], versions: [line.version + 1] }); expect(await names()).toEqual([ben.userId]);
    expect(await refused(msgRead(pool, { sessionId: ben.sid, ids: [line.id], versions: [] }))).toBe("BM422 msg_ids");
  });

  it("keys, wraps and photos have a daily limit", async () => {
    const who = await person("employee", [a], "Busy Employee"); let last = await key(who); const chatId = await chatOf(ann, who); await key(ann);
    const start = () => { const next = newKey(); return msgKeyCreate(pool, { sessionId: who.sid, ...next, wraps: [wrap()], replaces: last }).then(() => { last = next.keyId; }); };
    for (let i = 0; i < 4; i++) await start();
    expect(await refused(start)).toBe("BM422 msg_key_limit");
    const change = () => msgWrapSet(pool, { sessionId: who.sid, keyId: last, wrap: wrap() });
    for (let i = 0; i < 10; i++) await change();
    expect(await refused(change)).toBe("BM422 msg_wrap_limit");
    // A page carries the keys in use and those used in this chat, not every key ever made.
    expect((await msgPrivateMessages(pool, { sessionId: ann.sid, chatId })).keys.theirs.map((item) => item.key_id)).toEqual([last]);
    await inspect.query("UPDATE bm.msg_user_keys SET created_at=created_at-interval '25 hours' WHERE user_id=$1", [who.userId]); await inspect.query("UPDATE bm.msg_key_wraps SET created_at=created_at-interval '25 hours' WHERE user_id=$1", [who.userId]);
    const named = last; await whisper(ann, who); await start(); await start(); expect(await refused(change)).toBe("allowed");
    expect((await msgPrivateMessages(pool, { sessionId: ann.sid, chatId })).keys.theirs.map((item) => item.key_id)).toEqual([named, last]);
    // A removed photo still counts for the day.
    const picture = async () => { const id = randomUUID(); await msgPhotoAdd(pool, { sessionId: who.sid, id, locationId: a, mediaType: "image/jpeg", bytes: Buffer.from("x") }); return id; };
    const line = await say(who, "photo", { photoId: await picture() }); await msgRemove(pool, { sessionId: who.sid, id: line.id });
    for (let i = 0; i < 99; i++) await say(who, "photo", { photoId: await picture() });
    expect(await refused(picture)).toBe("BM422 msg_photo_limit");
  });

  it("the first page already lists an old key used only on a later page, and never one unused in the chat", async () => {
    const who = await person("employee", [a], "Long Chat"), old = await key(who), unused = newKey(), now = newKey(), chatId = await chatOf(ann, who);
    await whisper(who, ann);
    await msgKeyCreate(pool, { sessionId: who.sid, ...unused, wraps: [wrap()], replaces: old }); await msgKeyCreate(pool, { sessionId: who.sid, ...now, wraps: [wrap()], replaces: unused.keyId });
    for (let i = 0; i < 52; i++) await whisper(ann, who);
    const first = await msgPrivateMessages(pool, { sessionId: ann.sid, chatId }), poll = await msgPrivateMessages(pool, { sessionId: ann.sid, chatId, afterSeq: first.items.at(-1)?.seq ?? 0 });
    expect([first.has_more, first.items.length, poll.items.length]).toEqual([true, 50, 0]);
    expect(first.items.some((item) => item.envelope?.sender_key_id === old || item.envelope?.recipient_key_id === old)).toBe(false);
    for (const page of [first, poll]) expect(page.keys.theirs.map((item) => [item.key_id, item.active])).toEqual([[old, false], [now.keyId, true]]);
    expect((await msgPrivateMessages(pool, { sessionId: who.sid, chatId })).keys.mine.map((item) => item.key_id)).toEqual([old, now.keyId]);
  });

  it("read by means the words as they are now", async () => {
    const reader = await person("manager", [a], "Edit Reader"); await phone(reader);
    const made = await post(ann), line = await say(ann, "first words");
    await msgRead(pool, { sessionId: reader.sid, ids: [made.id, line.id] });
    const badge = async () => (await msgUnread(pool, { sessionId: reader.sid })).unread, notices = (await inbox(reader)).length;
    // Its phone alert had not gone yet: it has nothing to say now.
    expect((await inspect.query("SELECT DISTINCT d.status FROM bm.notification_dispatches d JOIN bm.notification_inbox i ON i.id=d.notification_id WHERE i.recipient_id=$1", [reader.id])).rows).toEqual([{ status: "suppressed" }]);
    expect(await badge()).toBe(0);
    expect((await msgPostEdit(pool, { sessionId: ann.sid, id: made.id, title: "Fire drill", body: "Friday at nine", expectedVersion: 1 })).receipt?.read_count).toBe(1);
    expect(await msgTeamEdit(pool, { sessionId: ann.sid, id: line.id, body: "first words", expectedVersion: 1 })).toMatchObject({ version: 1, edited_at: null, receipt: { read_count: 1 } });
    expect(await badge()).toBe(0);
    expect((await msgPostEdit(pool, { sessionId: ann.sid, id: made.id, title: "Rule", body: "Shortages are deducted", expectedVersion: 1 })).receipt?.read_count).toBe(0);
    expect((await msgTeamEdit(pool, { sessionId: ann.sid, id: line.id, body: "other words", expectedVersion: 1 })).receipt?.read_count).toBe(0);
    for (const id of [made.id, line.id]) { const seen = await msgReaders(pool, { sessionId: ann.sid, id }); expect(seen.read).toEqual([]); expect(seen.not_yet.map((item) => item.user_id)).toContain(reader.userId); }
    expect(await msgPost(pool, { sessionId: reader.sid, id: made.id })).toMatchObject({ unread: true }); expect(await badge()).toBe(2);
    expect(await inbox(reader)).toHaveLength(notices); expect((await listNotificationPage(pool, { sessionId: reader.sid, filter: "unread" })).unread_count).toBe(0);
    await msgRead(pool, { sessionId: reader.sid, ids: [made.id, line.id] });
    expect((await msgReaders(pool, { sessionId: ann.sid, id: made.id })).read.map((item) => item.person.user_id)).toEqual([reader.userId]); expect(await badge()).toBe(0);
  });

  it("new words by someone who may not pin come off the pin", async () => {
    const edit = async (who: Person) => { const made = await post(who); await msgPostPin(pool, { sessionId: manager.sid, id: made.id, pinned: true });
      const same = await msgPostEdit(pool, { sessionId: who.sid, id: made.id, title: made.title, body: made.body, expectedVersion: 1 });
      return [same.pinned, (await msgPostEdit(pool, { sessionId: who.sid, id: made.id, title: "Other", body: "Other", expectedVersion: 1 })).pinned]; };
    expect(await edit(ann)).toEqual([true, false]);
    expect(await edit(owner)).toEqual([true, true]);
    expect(await edit(ben)).toEqual([true, true]); // He was given the access above.
  });

  it("a private notice opens its chat", async () => {
    await whisper(ann, manager); const chatId = await chatOf(ann, manager);
    const id = (await inbox(manager)).filter((item) => item.target_type === "msg_private").at(-1)?.id ?? "";
    expect(await personalNotification(pool, { sessionId: manager.sid, id })).toMatchObject({ href: `/messages?location=${a}&view=private&id=${chatId}` });
  });
});

describe("sessions and purge", () => {
  it("a support session, an ended membership and an expired session have no messages at all", async () => {
    const gone = await person("employee", [a], "Gone Employee"), line = await say(ann);
    await inspect.query("UPDATE bm.tenant_memberships SET status='suspended' WHERE id=$1", [gone.id]);
    const expired = randomUUID(), old = [ann.userId, t.tenantId];
    await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
      VALUES ($1,$2,$4,statement_timestamp()-interval '1 minute','passkey',statement_timestamp()-interval '1 hour',$3)`, [expired, ...old, randomUUID().replaceAll("-", "")]);
    for (const sessionId of [gone.sid, expired, randomUUID()]) {
      for (const work of [() => msgHome(pool, { sessionId, locationId: a }), () => msgUnread(pool, { sessionId }), () => msgRead(pool, { sessionId, ids: [line.id] }), () => msgKeyState(pool, { sessionId }), () => msgPrivateOpen(pool, { sessionId, userId: ann.userId })]) {
        expect(await refused(work)).toBe("BM404 msg_access");
      }
    }
    expect((await msgPeople(pool, { sessionId: ann.sid, locationId: a })).items.map((item) => item.user_id)).not.toContain(gone.userId);
  });

  it("chat goes after a year, announcements after three, photos never sent after a day; in batches, and twice is harmless", async () => {
    const photo = async () => (await msgPhotoAdd(pool, { sessionId: ann.sid, id: randomUUID(), locationId: a, mediaType: "image/png", bytes: Buffer.from("x") })).id;
    const attached = await photo(), waiting = await photo(), fresh = await photo();
    const lines = [await say(ann, "old", { photoId: attached }), await say(ann, "old too"), await whisper(ann, ben)], kept = await say(ann, "young"), oldPost = await post(ann), keptPost = await post(ann, { pinned: false });
    const age = (id: string, by: string) => inspect.query("UPDATE bm.msg_messages SET created_at=now()-$2::interval WHERE id=$1", [id, by]);
    for (const line of lines) await age(line.id, "1 year 1 day");
    await age(kept.id, "364 days"); await age(oldPost.id, "3 years 1 day"); await age(keptPost.id, "2 years");
    await inspect.query("UPDATE bm.msg_photos SET created_at=now()-interval '25 hours' WHERE id=$1", [waiting]);
    const total = { messages: 0, announcements: 0, photos: 0 };
    for (let i = 0; i < 50; i++) { const step = await purgeExpiredMessages(worker, 1); total.messages += step.messages; total.announcements += step.announcements; total.photos += step.photos; expect(step.messages).toBeLessThanOrEqual(1); if (!step.more) break; }
    expect(total).toEqual({ messages: 3, announcements: 1, photos: 1 });
    expect(await purgeExpiredMessages(worker)).toEqual({ status: "idle", messages: 0, announcements: 0, photos: 0, key_copies: 0, more: false });
    const left = async (table: string, column: string, ids: readonly string[]) => (await inspect.query(`SELECT 1 FROM bm.${table} WHERE ${column}=ANY($1)`, [ids])).rowCount;
    expect(await left("msg_messages", "id", [...lines.map((line) => line.id), oldPost.id])).toBe(0);
    expect(await left("msg_reads", "message_id", lines.map((line) => line.id))).toBe(0);
    expect(await left("msg_photos", "id", [attached, waiting])).toBe(0);
    expect([await left("msg_messages", "id", [kept.id, keptPost.id]), await left("msg_photos", "id", [fresh])]).toEqual([2, 1]);
    expect(await refused(purgeExpiredMessages(pool))).not.toBe("allowed");
  });
});

describe("guests", () => {
  const today = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const email = `msg-guest-${randomUUID()}@example.invalid`;
  const add = () => createGuest(pool, { sessionId: owner.sid, locationId: a, firstName: "Gina", lastName: "Guest", email, periodFrom: today(), periodTo: today(2), days: [{ date: today(1), start: null, end: null }], hourlyRate: null });
  const lines = async (who: Person) => (await msgTeam(pool, { sessionId: who.sid, locationId: a })).items;
  const posts = async (who: Person) => (await msgPosts(pool, { sessionId: who.sid, locationId: a })).items.map(item => item.id);
  let guest: Person, pass = "", oldLine = "", oldPost = "", oldPinned = "", oldPhoto = "", during = "", between = "";

  it("see what was sent since they got access, and pinned announcements, and nothing from before", async () => {
    await inspect.query("UPDATE bm.locations SET timezone='UTC' WHERE tenant_id=$1 AND id=$2", [t.tenantId, a]);
    oldPhoto = randomUUID();
    await msgPhotoAdd(pool, { sessionId: ann.sid, id: oldPhoto, locationId: a, mediaType: "image/jpeg", bytes: Buffer.from("old") });
    oldLine = (await say(ann, "Said before the guest came", { photoId: oldPhoto })).id; oldPost = (await post(ann, { title: "Old news" })).id; oldPinned = (await post(manager, { title: "House rules", pinned: true })).id;
    const made = await add();
    pass = made.id;
    const userId = (await inspect.query<{ id: string }>("UPDATE bm_auth.users SET email_verified=true WHERE email=$1 RETURNING id", [email])).rows[0]?.id ?? "", sid = await session(userId, "email_otp");
    await redeemEnrollmentInvitation(pool, sid, made.secret ?? "", randomUUID()); await activateMyGuestAccess(pool, sid);
    const id = (await inspect.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [t.tenantId, userId])).rows[0]?.id ?? "";
    guest = { userId, id, sid: await session(userId) };
    expect(await lines(guest)).toEqual([]);
    expect(await posts(guest)).not.toContain(oldPost); expect(await posts(guest)).toContain(oldPinned);
    const home = await msgHome(pool, { sessionId: guest.sid, locationId: a });
    expect(home).toMatchObject({ me: { guest: true, role: "employee" }, team: { last: null, unread: 0 } });
    expect(home.announcements.map(item => item.id)).toContain(oldPinned); expect(home.announcements.every(item => item.pinned)).toBe(true);
    during = (await say(ben, "Welcome")).id;
    expect((await lines(guest)).map(item => item.id)).toEqual([during]);
    expect((await msgHome(pool, { sessionId: guest.sid, locationId: a })).team).toMatchObject({ unread: 1, last: { id: during } });
    // Everyone else still sees all of it.
    expect((await lines(ann)).map(item => item.id)).toEqual(expect.arrayContaining([oldLine, during])); expect(await posts(ann)).toContain(oldPost);
  });

  it("can't get at an older one by its id, its photo, a quote, or by saying they read it", async () => {
    expect(await refused(msgPost(pool, { sessionId: guest.sid, id: oldPost }))).toBe("BM404 msg_missing");
    expect((await msgPost(pool, { sessionId: guest.sid, id: oldPinned })).title).toBe("House rules");
    expect(await refused(msgPhoto(pool, { sessionId: guest.sid, id: oldPhoto }))).toBe("BM404 msg_photo");
    expect(await refused(say(guest, "what was that?", { replyTo: oldLine }))).toBe("BM409 msg_reply");
    await msgRead(pool, { sessionId: guest.sid, ids: [oldLine, oldPost, during], versions: [1, 1, 1] });
    expect((await inspect.query("SELECT message_id FROM bm.msg_reads WHERE user_id=$1 AND message_id = ANY ($2)", [guest.userId, [oldLine, oldPost]])).rowCount).toBe(0);
    expect((await lines(guest)).map(item => item.id)).toEqual([during]); expect(await posts(guest)).not.toContain(oldPost);
    // A reply sent now to something from before: the reply shows, not what it answers or who wrote that.
    const reply = await say(ben, "Fixed now", { replyTo: oldLine });
    const seen = (await lines(guest)).find(item => item.id === reply.id);
    expect(seen?.reply_to).toEqual({ id: oldLine, hidden: true, original: null });
    expect((await lines(ann)).find(item => item.id === reply.id)?.reply_to).toMatchObject({ hidden: false, original: { body: "Said before the guest came" } });
    // Nor its photo: Ann gets it with the quote, the guest gets no trace of it. Once removed nobody does.
    const picture = randomUUID(); await msgPhotoAdd(pool, { sessionId: ann.sid, id: picture, locationId: a, mediaType: "image/jpeg", bytes: Buffer.from("now") });
    const shown = await say(ann, "Seen by the guest", { photoId: picture }), answer = await say(ben, "Nice", { replyTo: shown.id });
    const quoted = async (who: Person, id: string) => (await lines(who)).find(item => item.id === id)?.reply_to?.original;
    expect(await quoted(guest, answer.id)).toMatchObject({ photo: true, photo_id: picture }); expect(await quoted(ann, reply.id)).toMatchObject({ photo: true, photo_id: oldPhoto });
    expect(JSON.stringify(await lines(guest))).not.toContain(oldPhoto);
    await msgRemove(pool, { sessionId: ann.sid, id: shown.id }); expect(await quoted(guest, answer.id)).toMatchObject({ removed: true, photo: false, photo_id: null });
    // Unpinned later: gone from their list again.
    const rules = (await post(manager, { title: "Pinned for a moment", pinned: true })).id;
    await inspect.query("DELETE FROM bm.msg_reads WHERE user_id=$1 AND message_id=$2", [guest.userId, rules]);
    expect(await posts(guest)).toContain(rules); await msgPostPin(pool, { sessionId: manager.sid, id: rules, pinned: false }); expect(await posts(guest)).not.toContain(rules);
  });

  it("don't get a pinned message from before, and can pin what they do see", async () => {
    const pins = async (who: Person) => (await msgTeam(pool, { sessionId: who.sid, locationId: a })).pins.map((item) => item.message.id);
    await msgChatPin(pool, { sessionId: ann.sid, id: oldLine, pinned: true });
    expect(await pins(ann)).toEqual([oldLine]); expect(await pins(guest)).toEqual([]);
    expect(await refused(msgChatPin(pool, { sessionId: guest.sid, id: oldLine, pinned: false }))).toBe("BM404 msg_missing");
    await msgChatPin(pool, { sessionId: guest.sid, id: during, pinned: true });
    expect(await pins(guest)).toEqual([during]); expect(await pins(ben)).toEqual([during, oldLine]);
    for (const id of [during, oldLine]) await msgChatPin(pool, { sessionId: ann.sid, id, pinned: false });
  });

  it("write like everyone else, and carry the mark, also after their access ended", async () => {
    const said = await say(guest, "Hello all");
    expect(said).toMatchObject({ mine: true, author: { guest: true, name: "Gina Guest" } });
    const row = async () => (await lines(ann)).find(item => item.id === said.id)?.author;
    expect(await row()).toMatchObject({ guest: true, role: "employee" });
    const people = (await msgPeople(pool, { sessionId: ann.sid, locationId: a })).items;
    expect(people.find(item => item.user_id === guest.userId)?.guest).toBe(true); expect(people.filter(item => item.guest)).toHaveLength(1);
    expect((await msgPrivateOpen(pool, { sessionId: ann.sid, userId: guest.userId })).other).toMatchObject({ guest: true });
    await whisper(ann, guest); expect((await msgPrivateMessages(pool, { sessionId: guest.sid, chatId: await chatOf(guest, ann) })).items).toHaveLength(1);
    await endGuest(pool, { sessionId: owner.sid, locationId: a, guestId: pass });
    expect(await row()).toMatchObject({ guest: true });
    expect(await refused(lines(guest))).toMatch(/^BM404/u);
    between = (await say(ann, "Said while the guest was away")).id;
  });

  it("who come back see both stays, not the time between", async () => {
    expect(await add()).toMatchObject({ status: "active", secret: null });
    guest = { ...guest, sid: await session(guest.userId) };
    const now = (await say(ben, "Welcome back")).id, seen = (await lines(guest)).map(item => item.id);
    expect(seen).toEqual(expect.arrayContaining([during, now])); expect(seen).not.toContain(between); expect(seen).not.toContain(oldLine);
    // Older pages count only what they can see.
    const page = await msgTeam(pool, { sessionId: guest.sid, locationId: a, beforeSeq: (await lines(guest))[0]?.seq ?? 0 });
    expect(page).toMatchObject({ items: [], has_more: false });
  });
});
