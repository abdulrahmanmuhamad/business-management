import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptMessage, encryptMessage, generateAccountKey, keysForMessage, toBase64Url, type MsgWrap } from "../../apps/web/lib/message-crypto";
import type { MsgKeyState, MsgPublicKey, MsgStoredWrap } from "../../apps/web/lib/message-keys";

const me = "10000000-0000-4000-8000-000000000001", friend = "10000000-0000-4000-8000-000000000002";

// ---------- small stand-ins: IndexedDB, the server and a passkey ----------
type Row = { userId: string };
class Disk { stores = new Map<string, Map<string, Row>>(); }
/** Only what message-keys.ts uses: answers come later, and a transaction completes when nothing is waiting. */
function fakeIndexedDb(disk: Disk) {
  const later = (work: () => void) => { setTimeout(work, 0); };
  return { open() {
    const request: { result?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void } = {};
    request.result = {
      createObjectStore: (name: string) => { disk.stores.set(name, new Map()); }, close: () => undefined,
      transaction: (name: string) => {
        const rows = disk.stores.get(name); if (rows === undefined) throw new Error("no store");
        let waiting = 0; const transaction: { oncomplete?: () => void; objectStore?: unknown } = {};
        const settle = () => { later(() => { if (waiting === 0) transaction.oncomplete?.(); }); };
        const ask = (answer: () => unknown) => { const r: { result?: unknown; onsuccess?: () => void } = {}; waiting += 1; later(() => { r.result = answer(); r.onsuccess?.(); waiting -= 1; settle(); }); return r; };
        transaction.objectStore = () => ({ get: (key: string) => ask(() => rows.get(key)), put: (row: Row) => ask(() => { rows.set(row.userId, row); }), delete: (key: string) => ask(() => { rows.delete(key); }) });
        return transaction;
      }
    };
    later(() => { if (disk.stores.size === 0) request.onupgradeneeded?.(); request.onsuccess?.(); });
    return request;
  } };
}
class Server {
  key: MsgPublicKey | null = null; keys: MsgPublicKey[] = []; wraps: MsgStoredWrap[] = []; sent: string[] = []; loseNextAnswer = false; offline = false; credentials: string[] = []; refuse: string | null = null;
  state(): MsgKeyState { return JSON.parse(JSON.stringify({ user_id: me, key: this.key, keys: this.keys, wraps: this.wraps })) as MsgKeyState; }
  current() { return this.wraps.filter((wrap) => wrap.retired_at === null); }
  retire(which: (wrap: MsgStoredWrap) => boolean) { this.wraps = this.wraps.map((wrap) => wrap.retired_at === null && which(wrap) ? { ...wrap, retired_at: "2026-12-25T01:00:00.000Z" } : wrap); }
  fetch = (path: string, init: { method: string; body?: string }): Promise<Response> => {
    if (this.offline) return Promise.reject(new TypeError("network"));
    this.sent.push(`${init.method} ${path} ${init.body ?? ""}`);
    if (path.startsWith("/api/auth/passkey/")) return Promise.resolve(Response.json({ challenge: "server", rpId: "localhost", allowCredentials: this.credentials.map((id) => ({ id })) }));
    if (this.refuse !== null && init.method !== "GET") return Promise.resolve(Response.json({ code: this.refuse }, { status: 403 }));
    if (init.method === "POST") {
      const input = JSON.parse(init.body ?? "") as { key_id: string; public_key: string; wraps: MsgWrap[]; replaces: string | null };
      if ((this.key?.key_id ?? null) !== input.replaces) return Promise.resolve(Response.json({ code: "STATE_CONFLICT" }, { status: 409 }));
      this.retire(() => true); this.keys = this.keys.map((key) => ({ ...key, active: false }));
      this.key = { key_id: input.key_id, public_key: input.public_key, created_at: "2026-12-25T00:00:00.000Z", active: true }; this.keys.push(this.key);
      this.wraps.push(...input.wraps.map((wrap) => ({ ...wrap, key_id: input.key_id, retired_at: null })));
    } else if (init.method === "PUT") {
      const wrap = JSON.parse(init.body ?? "") as MsgWrap;
      this.retire((item) => item.kind === wrap.kind && item.credential_id === wrap.credential_id);
      this.wraps.push({ ...wrap, key_id: this.key?.key_id ?? "", retired_at: null });
    }
    if (this.loseNextAnswer && init.method !== "GET") { this.loseNextAnswer = false; return Promise.reject(new TypeError("network")); }
    return Promise.resolve(Response.json(this.state()));
  };
}
/** A passkey whose PRF answer depends on its own secret and the salt, as a real one's does. */
class Passkey {
  asked: PublicKeyCredentialRequestOptions[] = []; prf = true; refuse: string | null = null; use = 0;
  constructor(readonly ids: string[]) {}
  get = async ({ publicKey }: { publicKey: PublicKeyCredentialRequestOptions }) => {
    this.asked.push(publicKey);
    if (this.refuse !== null) throw Object.assign(new Error("refused"), { name: this.refuse });
    const id = this.ids[this.use] ?? "", extension = publicKey.extensions?.prf, salts = extension?.evalByCredential?.[id] ?? extension?.eval;
    const answer = async (salt: unknown) => await crypto.subtle.digest("SHA-256", new Uint8Array([...Buffer.from(id), ...(salt as Uint8Array)]));
    const first = await answer(salts?.first), second = salts?.second === undefined ? undefined : await answer(salts.second);
    return { rawId: new Uint8Array(Buffer.from(id, "base64url")).buffer, getClientExtensionResults: () => this.prf ? { prf: { results: { first, ...(second === undefined ? {} : { second }) } } } : {} };
  };
}
const credential = (name: string) => Buffer.from(name).toString("base64url");
let server: Server, passkey: Passkey;
const useDisk = (disk: Disk | null) => { vi.stubGlobal("indexedDB", disk === null ? { open: () => { throw new Error("blocked"); } } : fakeIndexedDb(disk)); };
/** A page load on a device: fresh modules (memory gone), the device's own disk (null: storage is blocked). */
async function device(disk: Disk | null, key: Passkey | null = passkey) {
  vi.resetModules();
  vi.stubGlobal("fetch", server.fetch);
  useDisk(disk);
  vi.stubGlobal("navigator", { credentials: key === null ? undefined : { get: key.get } });
  vi.stubGlobal("PublicKeyCredential", key === null ? undefined : { name: "PublicKeyCredential" });
  return await import("../../apps/web/lib/message-keys");
}
const failure = async (work: Promise<unknown>) => await work.then(() => "ok", (error: unknown) => (error as { code?: string }).code ?? String(error));
const own = { userId: me, sharedPhone: false }, shared = { userId: me, sharedPhone: true };

beforeEach(() => { server = new Server(); passkey = new Passkey([credential("phone")]); server.credentials = [credential("phone")]; });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("setting up private chat", () => {
  it("makes the code first, sends only wrapped copies, and keeps a key nobody can read out", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name));
    const disk = new Disk(), app = await device(disk), setup = app.setUpPrivateChat({ ...own, usePasskey: true });
    expect(await failure(setup.confirm())).toBe("NOT_READY");
    const { code, passkey: outcome } = await setup.prepare();
    expect(outcome).toBe("added"); expect(server.key).toBeNull(); expect(disk.stores.size).toBe(0);
    const done = await setup.confirm();
    expect(done).toEqual({ keyId: server.key?.key_id, stored: true });
    expect(server.wraps.map((wrap) => wrap.kind)).toEqual(["recovery", "passkey"]);
    const kept = await app.loadDeviceKey(me);
    expect(kept?.keyId).toBe(done.keyId); expect(kept?.privateKey.extractable).toBe(false);
    const traffic = server.sent.join("\n");
    for (const secret of [code, code.replaceAll("-", "")]) expect(traffic).not.toContain(secret);
    expect(traffic).not.toMatch(/pkcs8|private|prf_output|code/u);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    const asked = passkey.asked[0];
    expect(asked?.userVerification).toBe("required"); expect(asked?.challenge.byteLength).toBe(32);
    expect(asked?.allowCredentials?.map((item) => toBase64Url(new Uint8Array(item.id as ArrayBuffer)))).toEqual(server.credentials);
  });
  it.each([["cancelled", (p: Passkey) => { p.refuse = "NotAllowedError"; }], ["not_supported", (p: Passkey) => { p.prf = false; }], ["none", () => { server.credentials = []; }]] as const)("a passkey that is %s leaves the code working", async (outcome, arrange) => {
    arrange(passkey);
    const app = await device(new Disk()), setup = app.setUpPrivateChat({ ...own, usePasskey: true }), prepared = await setup.prepare();
    expect(prepared.passkey).toBe(outcome);
    await setup.confirm();
    expect(server.wraps.map((wrap) => wrap.kind)).toEqual(["recovery"]);
    expect((await (await device(new Disk())).unlockWithCode(prepared.code, own))).toEqual({ opened: [server.key?.key_id], active: true, stored: true });
  });
  it("two devices at once: the second is told to reload and nothing is overwritten", async () => {
    const firstDisk = new Disk(), one = await device(firstDisk), first = one.setUpPrivateChat({ ...own, usePasskey: false });
    const disk = new Disk(), two = await device(disk), second = two.setUpPrivateChat({ ...own, usePasskey: false });
    await first.prepare(); await second.prepare(); useDisk(firstDisk); await first.confirm(); useDisk(disk);
    const winner = server.state();
    expect(await failure(second.confirm())).toBe("CONFLICT");
    expect(server.state()).toEqual(winner); expect(await two.loadDeviceKey(me)).toBeNull();
    expect(await failure(second.confirm())).toBe("NOT_READY");
    expect(await failure(two.setUpPrivateChat({ ...own, usePasskey: false }).prepare())).toBe("CONFLICT");
  });
  it("finishes when the answer was lost after saving, and can be tried again when offline", async () => {
    const app = await device(new Disk()), setup = app.setUpPrivateChat({ ...own, usePasskey: false });
    await setup.prepare();
    server.offline = true; expect(await failure(setup.confirm())).toBe("OFFLINE");
    server.offline = false; server.loseNextAnswer = true;
    expect((await setup.confirm()).stored).toBe(true);
    expect((await app.loadDeviceKey(me))?.keyId).toBe(server.key?.key_id);
  });
  it("stopped between saving on the server and on the device: the code opens it", async () => {
    const app = await device(null), setup = app.setUpPrivateChat({ ...own, usePasskey: false }), { code } = await setup.prepare();
    expect((await setup.confirm()).stored).toBe(false);
    expect((await app.loadDeviceKey(me))?.keyId).toBe(server.key?.key_id); // still works in this tab
    const later = await device(new Disk());
    expect(await later.loadDeviceKey(me)).toBeNull();
    expect((await later.unlockWithCode(code, own)).stored).toBe(true);
  });
  it("starting again replaces the key it saw and no other", async () => {
    const app = await device(new Disk()), setup = app.setUpPrivateChat({ ...own, usePasskey: false }), { code } = await setup.prepare(); await setup.confirm();
    const old = server.key?.key_id, one = app.startAgain({ ...own, usePasskey: false }), two = app.startAgain({ ...own, usePasskey: false });
    await one.prepare(); await two.prepare(); await one.confirm();
    expect(server.key?.key_id).not.toBe(old);
    expect(await failure(two.confirm())).toBe("CONFLICT");
    expect((await app.loadDeviceKey(me))?.keyId).toBe(server.key?.key_id);
    // The older code still opens the older key, and says the current one stays locked.
    expect(await app.unlockWithCode(code, own)).toEqual({ opened: [old], active: false, stored: true });
    expect((await app.loadDeviceKey(me))?.keyId).toBe(server.key?.key_id);
  });
  it("asks for a passkey sign-in when the server does, and goes on afterwards", async () => {
    const app = await device(new Disk()), setup = app.setUpPrivateChat({ ...own, usePasskey: false }); await setup.prepare();
    server.refuse = "PASSKEY_REQUIRED"; expect(await failure(setup.confirm())).toBe("PASSKEY_REQUIRED");
    server.refuse = null; expect((await setup.confirm()).stored).toBe(true);
  });
});

describe("opening on a new device", () => {
  async function ready(usePasskey: boolean) {
    const app = await device(new Disk()), setup = app.setUpPrivateChat({ ...own, usePasskey }), { code } = await setup.prepare(); await setup.confirm();
    const other = await generateAccountKey(), key = await app.loadDeviceKey(me); if (key === null || server.key === null) throw new Error("setup");
    const where = { conversationId: "20000000-0000-4000-8000-000000000001", messageId: "30000000-0000-4000-8000-000000000001", senderUserId: me };
    const envelope = await encryptMessage({ ...where, myPrivate: key.privateKey, myKeyId: key.keyId, theirPublicKey: other.publicKey, theirKeyId: other.keyId, content: { v: 1, text: "old", photo: null } });
    return { code, reads: async (privateKey: CryptoKey | undefined) => privateKey === undefined ? null : (await decryptMessage({ ...where, myPrivate: privateKey, otherPublicKey: other.publicKey, envelope })).text };
  }
  it("the passkey brings the old messages back", async () => {
    const { reads } = await ready(true), app = await device(new Disk());
    await app.unlockWithPasskey(own);
    expect(await reads((await app.loadDeviceKey(me))?.privateKey)).toBe("old");
  });
  it("uses the right one of several passkeys, each with its own salt", async () => {
    const { code, reads } = await ready(true);
    server.credentials = [credential("phone"), credential("laptop")]; passkey = new Passkey(server.credentials); passkey.use = 1;
    let app = await device(new Disk()); await app.addPasskeyUnlock({ userId: me, code });
    expect(server.current()).toHaveLength(3);
    app = await device(new Disk()); await app.unlockWithPasskey(own);
    expect(Object.keys(passkey.asked.at(-1)?.extensions?.prf?.evalByCredential ?? {})).toEqual(server.credentials);
    expect(await reads((await app.loadDeviceKey(me))?.privateKey)).toBe("old");
    server.credentials = []; // removed from the account: no longer offered
    expect(await failure(app.unlockWithPasskey(own))).toBe("NO_PASSKEY");
  });
  it("says plainly why a passkey or code did not work", async () => {
    const { code } = await ready(true), app = await device(new Disk());
    expect(await failure(app.unlockWithCode("ABCD", own))).toBe("WRONG_SECRET");
    expect(await failure(app.unlockWithCode(code.replace(/.$/u, (last) => last === "2" ? "3" : "2"), own))).toBe("WRONG_SECRET");
    passkey.prf = false; expect(await failure(app.unlockWithPasskey(own))).toBe("PASSKEY_UNSUPPORTED");
    passkey.refuse = "NotAllowedError"; expect(await failure(app.unlockWithPasskey(own))).toBe("PASSKEY_CANCELLED");
    expect(await app.loadDeviceKey(me)).toBeNull();
  });
  it("a shared phone keeps the key only until the tab closes, and removes an older copy", async () => {
    const { code } = await ready(false), disk = new Disk(); let app = await device(disk);
    await app.unlockWithCode(code, own); await app.unlockWithCode(code, shared);
    expect((await app.loadDeviceKey(me))?.keyId).toBe(server.key?.key_id); expect(disk.stores.get("keys")?.size).toBe(0);
    app = await device(disk); expect(await app.loadDeviceKey(me)).toBeNull();
  });
  it("forgetting the device removes the key and the contacts, for this person only", async () => {
    const { code } = await ready(false), disk = new Disk(), app = await device(disk);
    await app.unlockWithCode(code, own); await app.rememberKey(friend, "a".repeat(64));
    disk.stores.get("keys")?.set("other", { userId: "other" }); expect(disk.stores.get("contacts")?.size).toBe(1);
    await app.forgetDevice(me);
    expect(await app.loadDeviceKey(me)).toBeNull(); expect(disk.stores.get("contacts")?.size).toBe(0); expect([...(disk.stores.get("keys")?.keys() ?? [])]).toEqual(["other"]);
  });
  it("a new recovery code replaces the old one, and the passkey can approve it", async () => {
    const { code } = await ready(true), app = await device(new Disk());
    const change = app.replaceRecoveryCode({ userId: me, current: { code } }), next = await change.prepare();
    await app.unlockWithCode(code, own); // the old one works until this is confirmed
    server.loseNextAnswer = true; await change.confirm();
    expect(server.current().filter((wrap) => wrap.kind === "recovery")).toHaveLength(1); await app.unlockWithCode(next.code, own);
    // Only while the server still keeps the replaced copy.
    expect((await app.unlockWithCode(code, own)).active).toBe(true); server.wraps = server.current(); expect(await failure(app.unlockWithCode(code, own))).toBe("WRONG_SECRET");
    const again = app.replaceRecoveryCode({ userId: me, current: { passkey: true } }), last = await again.prepare(); await again.confirm();
    await app.unlockWithCode(last.code, own);
    expect(server.current()).toHaveLength(2);
  });
  it("refuses a server answer with someone else's id or a key that is not its own hash", async () => {
    const { code } = await ready(false), app = await device(new Disk()), real = server.key; if (real === null) throw new Error("setup");
    server.key = { ...real, public_key: (await generateAccountKey()).publicKey }; server.keys = [server.key];
    expect(await failure(app.unlockWithCode(code, own))).toBe("KEY_MISMATCH");
    server.key = real; server.keys = [real];
    expect(await failure(app.unlockWithCode(code, { ...own, userId: friend }))).toBe("SERVER");
  });
});

describe("contact keys", () => {
  /** A device that is already open. */
  const opened = async (disk: Disk | null) => {
    const app = await device(disk), setup = app.setUpPrivateChat({ ...own, usePasskey: false }), { code } = await setup.prepare(); await setup.confirm();
    return { app, code };
  };
  const listed = async (active: boolean): Promise<MsgPublicKey> => { const key = await generateAccountKey(); return { key_id: key.keyId, public_key: key.publicKey, created_at: "2026-12-25T00:00:00.000Z", active }; };
  it("needs to know whose device it is", async () => {
    const app = await device(new Disk()); await app.loadDeviceKey(me);
    expect(await failure(app.knownKey(friend))).toBe("NOT_READY");
  });
  it("remembers the first key, notices a changed one, and goes on only when accepted", async () => {
    const disk = new Disk(); let { app } = await opened(disk);
    const old = await listed(true), fresh = await listed(true), after = [{ ...old, active: false }, fresh];
    expect(await app.checkContactKeys(friend, [old])).toEqual({ state: "first", untrusted: [] });
    app = await device(disk); await app.loadDeviceKey(me);
    expect(await app.checkContactKeys(friend, [old])).toEqual({ state: "same", untrusted: [] });
    expect(await app.checkContactKeys(friend, after)).toEqual({ state: "changed", untrusted: [fresh.key_id] });
    expect(await app.knownKey(friend)).toBe(old.key_id);
    await app.acceptContactKeys(friend, after);
    expect(await app.checkContactKeys(friend, after)).toEqual({ state: "same", untrusted: [] });
    expect(await app.checkContactKeys(friend, [old, { ...fresh, active: false }])).toEqual({ state: "changed", untrusted: [] }); // put back an old key
  });
  it("a made-up old key is never trusted, not even through Continue, and raises no warning to tap away", async () => {
    const { app } = await opened(new Disk()), real = await listed(true), forged = await listed(false), next = await listed(true);
    await app.checkContactKeys(friend, [real]);
    expect(await app.checkContactKeys(friend, [forged, real])).toEqual({ state: "same", untrusted: [forged.key_id] });
    await app.acceptContactKeys(friend, [forged, real]);
    expect((await app.checkContactKeys(friend, [forged, real])).untrusted).toEqual([forged.key_id]);
    const changed = [forged, { ...real, active: false }, next];
    expect(await app.checkContactKeys(friend, changed)).toEqual({ state: "changed", untrusted: [forged.key_id, next.key_id] });
    await app.acceptContactKeys(friend, changed);
    expect(await app.checkContactKeys(friend, changed)).toEqual({ state: "same", untrusted: [forged.key_id] });
  });
  it("trusts nothing while a new contact has no current key", async () => {
    const { app } = await opened(new Disk()), odd = await listed(false);
    expect(await app.checkContactKeys(friend, [odd])).toEqual({ state: "none", untrusted: [odd.key_id] });
    expect(await app.knownKey(friend)).toBeNull();
  });
  // The review's proof: a key pair made by whoever has the database, listed as an old key of the contact or of the person.
  it("messages forged with a listed key open neither as the contact's nor as the person's own", async () => {
    const { app } = await opened(new Disk()), real = await listed(true), evil = await generateAccountKey(), theirs: MsgPublicKey[] = [{ ...real, key_id: evil.keyId, public_key: evil.publicKey, active: false }, real];
    await app.checkContactKeys(friend, [real]);
    const mine = await app.loadDeviceKey(me); if (mine === null || server.key === null) throw new Error("setup");
    const where = { conversationId: "20000000-0000-4000-8000-000000000001", messageId: "30000000-0000-4000-8000-000000000001", senderUserId: friend }, held = await app.loadDeviceKeys(me);
    const forged = await encryptMessage({ ...where, myPrivate: evil.privateKey, myKeyId: evil.keyId, theirPublicKey: server.key.public_key, theirKeyId: mine.keyId, content: { v: 1, text: "forged", photo: null } });
    expect((await decryptMessage({ ...where, myPrivate: mine.privateKey, otherPublicKey: evil.publicKey, envelope: forged })).text).toBe("forged"); // the cipher alone can't tell
    const { untrusted } = await app.checkContactKeys(friend, theirs), asMine = { ...forged, sender_key_id: mine.keyId, recipient_key_id: evil.keyId };
    expect(keysForMessage(forged, false, held, theirs, untrusted)).toEqual({ state: "untrusted" });
    expect(keysForMessage(asMine, true, held, theirs, untrusted)).toEqual({ state: "untrusted" });
    // An own key the server lists but this device does not hold opens nothing.
    expect(keysForMessage({ ...forged, sender_key_id: evil.keyId, recipient_key_id: real.key_id }, true, held, theirs, untrusted)).toEqual({ state: "locked" });
    // One of the person's own keys can't stand in for the contact's.
    expect(keysForMessage({ ...forged, sender_key_id: mine.keyId, recipient_key_id: mine.keyId }, true, held, [server.key], [])).toEqual({ state: "untrusted" });
    expect(keysForMessage({ ...forged, sender_key_id: real.key_id }, false, held, theirs, untrusted)).toMatchObject({ state: "ready", otherPublicKey: real.public_key });
  });
  it("still remembers within the tab when storage is blocked", async () => {
    const { app } = await opened(null);
    const key = await listed(true); await app.checkContactKeys(friend, [key]);
    expect((await app.checkContactKeys(friend, [await listed(true)])).state).toBe("changed");
  });
  it("does not treat a storage fault as a first meeting", async () => {
    const { app } = await opened(new Disk()); useDisk(null);
    expect(await failure(app.checkContactKeys(friend, [await listed(true)]))).toBe("STORAGE");
  });
  it("starting again keeps the contacts, and this device still reads messages made with the older key", async () => {
    const { app } = await opened(new Disk()), key = await listed(true), old = server.key?.key_id ?? ""; await app.checkContactKeys(friend, [key]);
    const again = app.startAgain({ ...own, usePasskey: false }); await again.prepare(); await again.confirm();
    expect(await app.knownKey(friend)).toBe(key.key_id);
    expect((await app.deviceKeyFor(me, [key.key_id, old]))?.keyId).toBe(old);
    expect(await app.deviceKeyFor(me, [key.key_id])).toBeNull();
  });
  it("one person in two businesses has two keys on the device, and contacts do not mix", async () => {
    const { app } = await opened(new Disk()), here = server, one = await listed(true), two = await listed(true); await app.checkContactKeys(friend, [one]);
    server = new Server(); vi.stubGlobal("fetch", server.fetch); // the other business
    expect(await app.loadDeviceKey(me, "b".repeat(64))).toBeNull();
    const setup = app.setUpPrivateChat({ ...own, usePasskey: false }); await setup.prepare(); await setup.confirm();
    expect((await app.checkContactKeys(friend, [two])).state).toBe("first");
    expect((await app.loadDeviceKey(me, here.key?.key_id))?.keyId).toBe(here.key?.key_id);
    expect((await app.checkContactKeys(friend, [one])).state).toBe("same");
    expect((await app.loadDeviceKey(me, server.key?.key_id))?.keyId).toBe(server.key?.key_id);
    expect((await app.checkContactKeys(friend, [two])).state).toBe("same");
  });
});

describe("several keys of one person", () => {
  async function twoKeys() {
    const app = await device(new Disk()), first = app.setUpPrivateChat({ ...own, usePasskey: true }), one = await first.prepare(); await first.confirm(); const oldId = server.key?.key_id ?? "";
    const again = app.startAgain({ ...own, usePasskey: true }), two = await again.prepare(); await again.confirm();
    return { app, oldCode: one.code, newCode: two.code, oldId, newId: server.key?.key_id ?? "" };
  }
  it("starting again keeps the older private key on the device", async () => {
    const { app, oldId, newId } = await twoKeys(), held = await app.loadDeviceKeys(me);
    expect([...held.keys()].sort()).toEqual([oldId, newId].sort()); expect([...held.values()].some((key) => key.extractable)).toBe(false);
    expect((await app.loadDeviceKey(me, newId))?.keyId).toBe(newId);
  });
  it("on a new device each code opens its own key, and both can be held", async () => {
    const { oldCode, newCode, oldId, newId } = await twoKeys(), app = await device(new Disk());
    expect(await app.unlockWithCode(oldCode, own)).toEqual({ opened: [oldId], active: false, stored: true });
    expect(await app.loadDeviceKey(me)).toBeNull(); expect(await failure(app.knownKey(friend))).toBe("NOT_READY");
    expect(await app.unlockWithCode(newCode, own)).toEqual({ opened: [newId], active: true, stored: true });
    expect((await app.loadDeviceKey(me))?.keyId).toBe(newId); expect((await app.loadDeviceKeys(me)).size).toBe(2);
    expect(await failure(app.replaceRecoveryCode({ userId: me, current: { code: oldCode } }).prepare())).toBe("WRONG_SECRET");
  });
  it("one touch of the passkey opens both, also when their salts differ", async () => {
    const { newId, oldId } = await twoKeys(), app = await device(new Disk()), salts = new Set(server.wraps.flatMap((wrap) => wrap.prf_salt ?? []));
    expect(salts.size).toBe(1); passkey.asked = [];
    expect(await app.unlockWithPasskey(own)).toEqual({ opened: [newId, oldId], active: true, stored: true }); expect(passkey.asked).toHaveLength(1);
    // As if the older copy had been made with another salt.
    const other = server.wraps.find((wrap) => wrap.kind === "passkey" && wrap.key_id === oldId); if (other === undefined) throw new Error("setup");
    other.prf_salt = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    expect((await (await device(new Disk())).unlockWithPasskey(own)).opened).toEqual([newId]); expect(passkey.asked.at(-1)?.extensions?.prf?.eval?.second).toBeDefined();
  });
  it("copies a stolen session adds for the same passkey cannot hide the real one", async () => {
    const first = (await device(new Disk())).setUpPrivateChat({ ...own, usePasskey: true }); await first.prepare(); await first.confirm();
    const real = server.wraps.find((wrap) => wrap.kind === "passkey"); if (real === undefined) throw new Error("setup");
    const random = (size: number) => toBase64Url(crypto.getRandomValues(new Uint8Array(size)));
    for (const day of [1, 2, 3, 4]) {
      server.wraps = server.wraps.map((wrap) => wrap.kind === "passkey" && wrap.retired_at === null ? { ...wrap, retired_at: `2027-01-0${day}T00:00:00.000Z` } : wrap);
      server.wraps.unshift({ ...real, retired_at: null, prf_salt: random(32), wrapped: random(180) });
    }
    passkey.asked = [];
    expect((await (await device(new Disk())).unlockWithPasskey(own)).active).toBe(true); expect(passkey.asked).toHaveLength(1);
    // Even when the real copy is not the oldest one, another touch reaches it.
    server.wraps = server.wraps.map((wrap) => wrap.wrapped === real.wrapped ? { ...wrap, retired_at: "2027-01-03T12:00:00.000Z" } : wrap);
    passkey.asked = [];
    expect((await (await device(new Disk())).unlockWithPasskey(own)).active).toBe(true); expect(passkey.asked).toHaveLength(2);
  });
  it("a copy moved to another key id does not open", async () => {
    const { oldCode, oldId, newId } = await twoKeys(); server.wraps = server.wraps.filter((wrap) => wrap.key_id === oldId).map((wrap) => ({ ...wrap, key_id: newId }));
    expect(await failure((await device(new Disk())).unlockWithCode(oldCode, own))).toBe("WRONG_SECRET");
  });
});

describe("signing out", () => {
  it("drops every key in the tab's memory at once, and an unlock still running does not bring one back", async () => {
    const first = await device(new Disk()), setup = first.setUpPrivateChat({ ...own, usePasskey: false }), { code } = await setup.prepare(); await setup.confirm();
    const app = await device(new Disk());
    await app.unlockWithCode(code, shared); expect(await app.loadDeviceKey(me)).not.toBeNull();
    app.forgetSharedPhoneKeys(); expect(await app.loadDeviceKey(me)).toBeNull(); expect((await app.loadDeviceKeys(me)).size).toBe(0);
    const running = app.unlockWithCode(code, shared); app.forgetSharedPhoneKeys();
    expect(await failure(running)).toBe("NOT_READY"); expect(await app.loadDeviceKey(me)).toBeNull();
    await app.unlockWithCode(code, shared); await app.forgetDevice(me); expect(await app.loadDeviceKey(me)).toBeNull();
  });
});

describe("offering the passkey", () => {
  it("follows what the browser says about PRF, or asks for a built-in passkey reader", async () => {
    const app = await device(new Disk()), set = (api: object) => { vi.stubGlobal("PublicKeyCredential", api); };
    set({ getClientCapabilities: () => Promise.resolve({ "extension:prf": false }), isUserVerifyingPlatformAuthenticatorAvailable: () => Promise.resolve(true) }); expect(await app.passkeyUnlockSupported()).toBe(false);
    set({ getClientCapabilities: () => Promise.resolve({ "extension:prf": true }) }); expect(await app.passkeyUnlockSupported()).toBe(true);
    set({ isUserVerifyingPlatformAuthenticatorAvailable: () => Promise.resolve(true) }); expect(await app.passkeyUnlockSupported()).toBe(true);
    expect(await (await device(new Disk(), null)).passkeyUnlockSupported()).toBe(false);
  });
});
