import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { addTenantMembership, assignLocation, createDatabasePool, provisionIdentity } from "@bm/database";
import { decryptMessage, encryptMessage, keysForMessage, type MsgEnvelope } from "../../apps/web/lib/message-crypto";
import type { MsgPublicKey } from "../../apps/web/lib/message-keys";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// Messages (25 Dec 2026): the browser modules, the real routes and the real database together. Only the sign-in is replaced.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const signedIn = vi.hoisted(() => ({ userId: "", sessionId: "", tenantId: "" }));
vi.mock("../../apps/web/lib/server-context", () => ({
  policyPool: () => pool,
  authenticatedContext: () => Promise.resolve({ session: { session: { id: signedIn.sessionId }, user: { id: signedIn.userId } }, policy: { tenantId: signedIn.tenantId } })
}));
const routes = await import("../../apps/web/lib/message-routes");
const site = "https://app.example.test", bodies: string[] = [];
interface Person { userId: string; sessionId: string }
let ann: Person, ben: Person, cara: Person, dan: Person, newPerson: (name: string) => Promise<Person>;

async function serve(path: string, init: { method?: string; body?: string } = {}): Promise<Response> {
  const method = init.method ?? "GET"; bodies.push(init.body ?? "");
  const request = new Request(`${site}${path}`, { method, headers: { origin: site, "content-type": "application/json" }, ...(init.body === undefined ? {} : { body: init.body }) });
  const wraps = /\/keys\/([0-9a-f]+)\/wraps$/u.exec(path)?.[1], chatId = /\/private\/([0-9a-f-]+)/u.exec(path)?.[1];
  if (wraps !== undefined) return await routes.messageKeyWrapsPUT(request, { params: Promise.resolve({ keyId: wraps }) });
  if (chatId !== undefined) return await (method === "POST" ? routes.messagePrivateChatPOST : method === "PATCH" ? routes.messagePrivateChatPATCH : routes.messagePrivateChatGET)(request, { params: Promise.resolve({ chatId }) });
  if (path.endsWith("/private")) return await routes.messagePrivatePOST(request);
  return await (method === "POST" ? routes.messageKeysPOST : routes.messageKeysGET)(request);
}
const as = (who: Person) => { signedIn.userId = who.userId; signedIn.sessionId = who.sessionId; };
/** A new phone: nothing remembered. Storage is blocked, so the key stays in the tab, which is all this test needs. */
async function phone() { vi.resetModules(); vi.stubGlobal("fetch", serve); return await import("../../apps/web/lib/message-keys"); }
type Phone = Awaited<ReturnType<typeof phone>>;
interface Page { has_more: boolean; items: { id: string; seq: number; sender_user_id: string; mine: boolean; version: number; envelope: MsgEnvelope }[]; keys: { mine: MsgPublicKey[]; theirs: MsgPublicKey[] } }
const json = async (path: string, init?: { method: string; body: unknown }) => {
  const response = await serve(`/api/v1/messages${path}`, init === undefined ? {} : { method: init.method, body: JSON.stringify(init.body) });
  expect(response.ok, await response.clone().text()).toBe(true); return await response.json() as unknown;
};
async function send(who: Person, app: Phone, chat: string, words: string, edit?: { id: string; version: number }, replyTo?: string): Promise<string> {
  as(who); const { keys } = await json(`/private/${chat}`) as Page, key = await app.loadDeviceKey(who.userId), theirs = keys.theirs.find((item) => item.active); if (key === null || theirs === undefined) throw new Error("keys");
  const id = edit?.id ?? randomUUID(), envelope = await encryptMessage({ myPrivate: key.privateKey, myKeyId: key.keyId, theirPublicKey: theirs.public_key, theirKeyId: theirs.key_id, conversationId: chat, messageId: id, senderUserId: who.userId, content: { v: 1, text: words, photo: null, ...(replyTo === undefined ? {} : { reply_to: replyTo }) }, revision: (edit?.version ?? 0) + 1 });
  await json(`/private/${chat}`, edit === undefined ? { method: "POST", body: { id, envelope, photo_id: null } } : { method: "PATCH", body: { id, envelope, expected_version: edit.version } });
  return id;
}
async function read(who: Person, other: Person, app: Phone, chat: string): Promise<string[]> { return await opened(who, other, app, chat, await pageOf(who, chat)); }
const pageOf = async (who: Person, chat: string, before?: number) => { as(who); return await json(`/private/${chat}${before === undefined ? "" : `?before=${before}`}`) as Page; };
async function opened(who: Person, other: Person, app: Phone, chat: string, page: Page): Promise<string[]> {
  const held = await app.loadDeviceKeys(who.userId), { untrusted } = await app.checkContactKeys(other.userId, page.keys.theirs);
  return await Promise.all(page.items.map(async (item) => {
    const found = keysForMessage(item.envelope, item.mine, held, page.keys.theirs, untrusted); if (found.state !== "ready") return found.state;
    return (await decryptMessage({ myPrivate: found.myPrivate, otherPublicKey: found.otherPublicKey, conversationId: chat, messageId: item.id, senderUserId: item.sender_user_id, envelope: item.envelope, revision: item.version }).catch(() => ({ text: "refused" }))).text;
  }));
}

async function set(who: Person, again = false) {
  as(who); const app = await phone(), setup = (again ? app.startAgain : app.setUpPrivateChat)({ userId: who.userId, sharedPhone: false, usePasskey: false }), { code } = await setup.prepare(); await setup.confirm();
  return { app, code };
}

beforeAll(async () => {
  vi.stubEnv("BETTER_AUTH_URL", site);
  const t = await createPosMigrationTenant(pool, `Enc ${randomUUID().slice(0, 6)}`); signedIn.tenantId = t.tenantId;
  const person = async (name: string): Promise<Person> => {
    const userId = await provisionIdentity(pool, { email: `enc-${randomUUID()}@example.invalid`, name, emailVerified: true }), sessionId = randomUUID();
    const membershipId = await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectUserId: userId, role: "employee", idempotencyKey: randomUUID() });
    await assignLocation(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, membershipId, locationId: t.locations[0], role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [sessionId, userId, randomUUID(), t.tenantId]);
    return { userId, sessionId };
  };
  newPerson = person; ann = await person("Ann"); ben = await person("Ben"); cara = await person("Cara"); dan = await person("Dan");
});
afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await Promise.all([pool.end(), inspect.end()]); });

it("two people write, one gets a new phone and starts again, and each reads exactly what they should", async () => {
  const a = await set(ann), b = await set(ben); as(ann);
  const chat = (await json("/private", { method: "POST", body: { user_id: ben.userId } }) as { id: string }).id;
  await send(ann, a.app, chat, "words from Ann"); await send(ben, b.app, chat, "words from Ben");
  expect(await read(ann, ben, a.app, chat)).toEqual(["words from Ann", "words from Ben"]); expect(await read(ben, ann, b.app, chat)).toEqual(["words from Ann", "words from Ben"]);

  // A new phone with the code reads everything.
  as(ben); let app = await phone(); expect(await app.unlockWithCode(b.code, { userId: ben.userId, sharedPhone: false })).toMatchObject({ active: true });
  expect(await read(ben, ann, app, chat)).toEqual(["words from Ann", "words from Ben"]);

  // A replaced code: the new one opens everything.
  const change = app.replaceRecoveryCode({ userId: ben.userId, current: { code: b.code } }), next = await change.prepare(); await change.confirm();
  app = await phone(); expect((await app.unlockWithCode(next.code, { userId: ben.userId, sharedPhone: false })).active).toBe(true);

  // Ben loses everything and starts again on a new phone: older messages stay locked until he finds the older code.
  const later = await set(ben, true); await send(ben, later.app, chat, "a new start");
  expect(await read(ben, ann, later.app, chat)).toEqual(["locked", "locked", "a new start"]);
  as(ben); expect(await later.app.unlockWithCode(next.code, { userId: ben.userId, sharedPhone: false })).toMatchObject({ active: false });
  expect(await read(ben, ann, later.app, chat)).toEqual(["words from Ann", "words from Ben", "a new start"]);

  // Ann is asked before the new key counts.
  expect(await read(ann, ben, a.app, chat)).toEqual(["words from Ann", "words from Ben", "untrusted"]);
  as(ann); await a.app.acceptContactKeys(ben.userId, (await json(`/private/${chat}`) as Page).keys.theirs);
  expect(await read(ann, ben, a.app, chat)).toEqual(["words from Ann", "words from Ben", "a new start"]);

  // Neither what was sent nor what is stored has a code or any words in it.
  const stored = JSON.stringify((await inspect.query("SELECT to_jsonb(m) AS m, encode(m.ciphertext,'hex') AS raw FROM bm.msg_messages m WHERE m.channel_id = $1", [chat])).rows);
  for (const secret of [a.code, b.code, next.code, later.code, "words from", "new start"]) { expect(bodies.join("\n")).not.toContain(secret); expect(bodies.join("\n")).not.toContain(secret.replaceAll("-", "")); expect(stored).not.toContain(secret); expect(stored).not.toContain(Buffer.from(secret).toString("hex")); }
});

it("a new phone opens all history when the contact changed key and the older key is used only on an older page", async () => {
  const c = await set(cara), before = await set(dan); as(cara);
  const chat = (await json("/private", { method: "POST", body: { user_id: dan.userId } }) as { id: string }).id;
  await send(cara, c.app, chat, "old 0"); await send(dan, before.app, chat, "old 1");
  const after = await set(dan, true), now = Date.now();
  await c.app.loadDeviceKey(cara.userId); as(cara); await c.app.acceptContactKeys(dan.userId, (await pageOf(cara, chat)).keys.theirs);
  // One full page of newer messages. The send limit is per minute, so the clock moves between them.
  const clock = vi.spyOn(Date, "now"); try { for (let n = 0; n < 50; n += 1) { clock.mockReturnValue(now + n * 10_000); await (n % 2 === 0 ? send(dan, after.app, chat, `new ${n}`) : send(cara, c.app, chat, `new ${n}`)); } } finally { clock.mockRestore(); }

  as(cara); const app = await phone(); await app.unlockWithCode(c.code, { userId: cara.userId, sharedPhone: false });
  const latest = await pageOf(cara, chat), first = latest.items[0]; expect(latest.has_more).toBe(true); expect(latest.items).toHaveLength(50);
  expect(await opened(cara, dan, app, chat, latest)).toEqual(Array.from({ length: 50 }, (_, n) => `new ${n}`));
  expect(await opened(cara, dan, app, chat, await pageOf(cara, chat, first?.seq))).toEqual(["old 0", "old 1"]);
});

it("replies and edits stay between the two: the server gets neither words nor what is answered, and can't pass an older envelope off as the current one", async () => {
  const eve = await newPerson("Eve"), finn = await newPerson("Finn"), e = await set(eve), f = await set(finn); as(eve);
  const chat = (await json("/private", { method: "POST", body: { user_id: finn.userId } }) as { id: string }).id;
  const original = await send(eve, e.app, chat, "Saturday or Sunday"); bodies.length = 0;
  const reply = await send(finn, f.app, chat, "Sunday please", undefined, original);
  // Not in the request, not in the row, and no column could hold it.
  expect(bodies.join("\n")).not.toContain(original); expect(JSON.stringify((await inspect.query("SELECT to_jsonb(m) FROM bm.msg_messages m WHERE id=$1", [reply])).rows)).not.toContain(original);
  const first = (await pageOf(finn, chat)).items.find((item) => item.id === reply)?.envelope;
  await send(finn, f.app, chat, "Saturday please", { id: reply, version: 1 }, original); expect(bodies.join("\n")).not.toContain(original);
  for (const [who, other, app] of [[eve, finn, e.app], [finn, eve, f.app]] as const) expect(await read(who, other, app, chat)).toEqual(["Saturday or Sunday", "Saturday please"]);
  // Someone with the database puts the first envelope back under the current number.
  if (first === undefined) throw new Error("envelope");
  await inspect.query("UPDATE bm.msg_messages SET salt=$2, iv=$3, ciphertext=$4 WHERE id=$1", [reply, ...[first.salt, first.iv, first.ciphertext].map((value) => Buffer.from(value, "base64url"))]);
  expect(await read(eve, finn, e.app, chat)).toEqual(["Saturday or Sunday", "refused"]);
  // After starting again, an edit is sealed for the new key, and the person can read it with that key alone.
  const again = await set(finn, true); as(eve); await e.app.acceptContactKeys(finn.userId, (await pageOf(eve, chat)).keys.theirs);
  await send(eve, e.app, chat, "Sunday it is", { id: original, version: 1 }); expect(await read(finn, eve, again.app, chat)).toEqual(["Sunday it is", "locked"]);
});
