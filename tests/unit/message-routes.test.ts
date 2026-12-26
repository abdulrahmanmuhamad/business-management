import { randomBytes, webcrypto } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Sharp from "../../apps/web/node_modules/sharp";
import { createBusinessRateLimitStore, consumeBusinessReadRateLimit } from "../../apps/web/lib/business-rate-limit";
import { encryptMessage, encryptPhoto, generateAccountKey, newRecoveryCode, wrapWithCode, wrapWithPrf } from "../../apps/web/lib/message-crypto";

const db = vi.hoisted(() => Object.fromEntries(["msgBlock", "msgHome", "msgKeyCreate", "msgKeyState", "msgPeople", "msgPhoto", "msgPhotoAdd", "msgPinAccess", "msgPinAccessSet", "msgPost", "msgPostCreate",
  "msgPostEdit", "msgPostPin", "msgPosts", "msgPrivateEdit", "msgPrivateMessages", "msgPrivateOpen", "msgPrivateSend", "msgRead", "msgReaders", "msgRemove", "msgTeam", "msgTeamEdit", "msgTeamSend", "msgUnread", "msgWrapSet"
].map((name) => [name, vi.fn()])));
const context = vi.hoisted(() => vi.fn());
vi.mock("../../apps/web/lib/server-context", () => ({ authenticatedContext: context, policyPool: () => "pool" }));
vi.mock("@bm/database", () => {
  const field = (name: string) => (error: unknown) => (error as Record<string, string | undefined> | null)?.[name];
  const databaseErrorCode = (error: unknown) => field("code")(error) ?? "UNKNOWN", databaseErrorConstraint = field("constraint");
  return { ...db, databaseErrorCode, databaseErrorConstraint, PASSKEY_STEP_UP_MESSAGE: "Confirm with your passkey.",
    isPasskeyStepUp: (error: unknown) => databaseErrorCode(error) === "BM403" && databaseErrorConstraint(error) === "passkey_step_up" };
});
import { cleanMessagePhoto, PHOTOS_AT_ONCE, PHOTOS_WAITING } from "../../apps/web/lib/message-photo";
import * as routes from "../../apps/web/lib/message-routes";

const sharp = createRequire(new URL("../../apps/web/package.json", import.meta.url))("sharp") as typeof Sharp;
const site = "https://app.example.test", store = "10000000-0000-4000-8000-000000000001", id = "20000000-0000-4000-8000-000000000001", person = "30000000-0000-4000-8000-000000000001";
let user = 0;
const signedIn = (policy: object = {}) => ({ session: { session: { id: "session-1" }, user: { id: `user-${user}` } }, policy: { tenantId: "tenant-1", ...policy } });
interface Sent { method?: string; body?: unknown; raw?: Uint8Array; headers?: Record<string, string> }
function request(path: string, { method = "GET", body, raw, headers = {} }: Sent = {}) {
  return new Request(`${site}/api/v1/messages${path}`, { method, headers: { ...(method === "GET" ? {} : { origin: site }), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(raw !== undefined ? { body: new Uint8Array(raw) } : body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const at = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as never;
type Handler = (request: Request, context: never) => Promise<Response>;
const reply = async (response: Response) => ({ status: response.status, body: await response.json() as { code?: string; message?: string } });
const ask = async (handler: Handler, sent: Request, params: Record<string, string> = {}) => reply(await handler(sent, at(params)));
const refusal = (code: string, constraint?: string) => Object.assign(new Error("private detail"), { code, constraint });

async function privateMessage() {
  const [mine, theirs] = [await generateAccountKey(), await generateAccountKey()];
  const envelope = await encryptMessage({ myPrivate: mine.privateKey, myKeyId: mine.keyId, theirPublicKey: theirs.publicKey, theirKeyId: theirs.keyId, conversationId: store, messageId: id, senderUserId: person, content: { v: 1, text: "hello", photo: null } });
  return { envelope, mine };
}

const consoles = ["log", "info", "warn", "error", "debug"] as const;
beforeEach(() => {
  user += 1; vi.stubEnv("BETTER_AUTH_URL", site); context.mockReset().mockResolvedValue(signedIn());
  for (const mock of Object.values(db)) mock.mockReset().mockResolvedValue({ ok: true });
  for (const name of consoles) vi.spyOn(console, name);
});
// Every case: whatever happened, nothing was logged.
afterEach(() => { for (const name of consoles) expect(vi.mocked(console[name])).not.toHaveBeenCalled(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const reads: [string, Handler, string, Record<string, string>?][] = [
  ["msgHome", routes.messagesHomeGET, `/home?location=${store}`], ["msgUnread", routes.messagesUnreadGET, "/unread"], ["msgPosts", routes.messagePostsGET, `/posts?location=${store}&before=${id}`],
  ["msgPost", routes.messagePostGET, `/posts/${id}`, { id }], ["msgTeam", routes.messageTeamGET, `/team?location=${store}&after=5`], ["msgReaders", routes.messageReadersGET, `/items/${id}/readers`, { id }],
  ["msgPeople", routes.messagePeopleGET, `/people?location=${store}`], ["msgPrivateMessages", routes.messagePrivateChatGET, `/private/${id}?before=9`, { chatId: id }], ["msgKeyState", routes.messageKeysGET, "/keys"],
  ["msgPinAccess", routes.messagePinAccessGET, `/pin-access?membership=${person}&location=${store}`]
];
const writes: [string, Handler, string, string, unknown, Record<string, string>?][] = [
  ["msgPostCreate", routes.messagePostsPOST, "POST", `/posts?location=${store}`, { id, title: "T", body: "B", photo_id: null, pinned: false, urgent: false }],
  ["msgPostEdit", routes.messagePostPATCH, "PATCH", `/posts/${id}`, { title: "T", body: "B", expected_version: 1 }, { id }], ["msgPostPin", routes.messagePostPATCH, "PATCH", `/posts/${id}`, { pinned: true }, { id }],
  ["msgTeamSend", routes.messageTeamPOST, "POST", "/team", { id, location_id: store, body: "B" }], ["msgTeamEdit", routes.messageTeamItemPATCH, "PATCH", `/team/${id}`, { body: "B", expected_version: 2 }, { id }],
  ["msgRead", routes.messageReadsPOST, "POST", "/reads", { ids: [id], versions: [1] }], ["msgRemove", routes.messageItemDELETE, "DELETE", `/items/${id}`, undefined, { id }],
  ["msgPrivateOpen", routes.messagePrivatePOST, "POST", "/private", { user_id: person }], ["msgBlock", routes.messageBlocksPUT, "PUT", "/blocks", { user_id: person, blocked: true }],
  ["msgPinAccessSet", routes.messagePinAccessPUT, "PUT", "/pin-access", { membership_id: person, location_id: store, on: true }]
];

describe("who may ask", () => {
  it.each(reads)("%s: signed-in people of a business only, never support, never cached", async (name, handler, path, params) => {
    const good = await handler(request(path), at(params ?? {}));
    expect(good.status).toBe(200); expect(good.headers.get("cache-control")).toBe("no-store, private");
    expect(db[name]).toHaveBeenCalledExactlyOnceWith("pool", expect.objectContaining({ sessionId: "session-1" }));
    context.mockResolvedValue(null); expect((await ask(handler, request(path), params)).status).toBe(401);
    context.mockResolvedValue(signedIn({ supportGrantId: "grant" })); expect((await ask(handler, request(path), params)).status).toBe(404);
    context.mockResolvedValue(signedIn({ tenantId: undefined })); expect((await ask(handler, request(path), params)).status).toBe(404);
    context.mockRejectedValue(new Error("down")); expect((await ask(handler, request(path), params)).status).toBe(503);
    expect(db[name]).toHaveBeenCalledTimes(1);
  });
  it.each(writes)("%s: the app's own pages only, never support, and only known fields", async (name, handler, method, path, body, params) => {
    const good = await handler(request(path, { method, body }), at(params ?? {}));
    expect([200, 201]).toContain(good.status); expect(good.headers.get("cache-control")).toBe("no-store, private");
    expect((await ask(handler, request(path, { method, body, headers: { origin: "https://evil.example" } }), params)).status).toBe(403);
    expect((await ask(handler, request(path, { method, body, headers: { "sec-fetch-site": "cross-site" } }), params)).status).toBe(403);
    context.mockResolvedValue(signedIn({ supportGrantId: "grant" })); expect((await ask(handler, request(path, { method, body }), params)).status).toBe(404);
    context.mockResolvedValue(null); expect((await ask(handler, request(path, { method, body }), params)).status).toBe(401);
    context.mockResolvedValue(signedIn());
    if (body !== undefined) expect((await ask(handler, request(path, { method, body: { ...body, text: "extra" } }), params)).status).toBe(400);
    expect(db[name]).toHaveBeenCalledTimes(1);
  });
});

describe("what is accepted", () => {
  it("passes exactly the checked values on", async () => {
    await ask(routes.messagePostsPOST, request("/posts", { method: "POST", body: { id, location_id: store, title: "Holiday", body: "Closed", photo_id: person, urgent: true } }));
    expect(db.msgPostCreate).toHaveBeenCalledWith("pool", { sessionId: "session-1", id, locationId: store, title: "Holiday", body: "Closed", photoId: person, pinned: false, urgent: true });
    await ask(routes.messageTeamGET, request(`/team?location=${store}&after=12`));
    expect(db.msgTeam).toHaveBeenCalledWith("pool", { sessionId: "session-1", locationId: store, afterSeq: 12 });
  });
  it.each<[string, Handler, Request, Record<string, string>?]>([
    ["a bad store", routes.messagesHomeGET, request("/home?location=1")], ["no store", routes.messagePeopleGET, request("/people")], ["both page directions", routes.messageTeamGET, request(`/team?location=${store}&before=1&after=2`)],
    ["a bad page", routes.messagePrivateChatGET, request(`/private/${id}?before=-1`), { chatId: id }],
    ["an id that is not v4", routes.messageTeamPOST, request("/team", { method: "POST", body: { id: "20000000-0000-1000-8000-000000000001", location_id: store, body: "B" } })],
    ["two different stores", routes.messageTeamPOST, request(`/team?location=${store}`, { method: "POST", body: { id, location_id: person, body: "B" } })],
    ["an empty message", routes.messageTeamPOST, request("/team", { method: "POST", body: { id, location_id: store, body: "  " } })],
    ["a long message", routes.messageTeamPOST, request("/team", { method: "POST", body: { id, location_id: store, body: "a".repeat(4001) } })],
    ["a zero character", routes.messageTeamPOST, request("/team", { method: "POST", body: { id, location_id: store, body: "a\u0000" } })],
    ["a long title", routes.messagePostPATCH, request(`/posts/${id}`, { method: "PATCH", body: { title: "a".repeat(121), body: "B", expected_version: 1 } }), { id }],
    ["an edit without its version", routes.messagePostPATCH, request(`/posts/${id}`, { method: "PATCH", body: { title: "T", body: "B" } }), { id }],
    ["pin mixed with an edit", routes.messagePostPATCH, request(`/posts/${id}`, { method: "PATCH", body: { title: "T", body: "B", expected_version: 1, pinned: true } }), { id }],
    ["no ids", routes.messageReadsPOST, request("/reads", { method: "POST", body: { ids: [], versions: [] } })], ["101 ids", routes.messageReadsPOST, request("/reads", { method: "POST", body: { ids: Array.from({ length: 101 }, () => id), versions: Array.from({ length: 101 }, () => 1) } })],
    ["reads without versions", routes.messageReadsPOST, request("/reads", { method: "POST", body: { ids: [id] } })], ["a version missing", routes.messageReadsPOST, request("/reads", { method: "POST", body: { ids: [id, id], versions: [1] } })],
    ["a version that is no version", routes.messageReadsPOST, request("/reads", { method: "POST", body: { ids: [id], versions: [0] } })],
    ["one bad id", routes.messageReadsPOST, request("/reads", { method: "POST", body: { ids: [id, "x"], versions: [1, 1] } })], ["not JSON", routes.messageReadsPOST, request("/reads", { method: "POST", headers: { "content-type": "text/plain" } })]
  ])("refuses %s before the database", async (_, handler, sent, params) => {
    expect(await ask(handler, sent, params)).toMatchObject({ status: 400, body: { code: "INVALID_REQUEST" } });
    for (const mock of Object.values(db)) expect(mock).not.toHaveBeenCalled();
  });
  it("a private message must be a whole encrypted envelope, with nothing beside it", async () => {
    const { envelope } = await privateMessage(), post = (body: unknown) => ask(routes.messagePrivateChatPOST, request(`/private/${store}`, { method: "POST", body }), { chatId: store });
    expect((await post({ id, envelope, photo_id: null })).status).toBe(201);
    expect(db.msgPrivateSend).toHaveBeenCalledWith("pool", { sessionId: "session-1", id, chatId: store, envelope });
    for (const bad of [{ ...envelope, text: "hello" }, { ...envelope, v: 2 }, { ...envelope, salt: "AA" }, { ...envelope, iv: `${envelope.iv}=` }, { ...envelope, ciphertext: Buffer.from("hello, this is plain text").toString("base64url") },
      { ...envelope, ciphertext: randomBytes(300).toString("base64url") }, { ...envelope, ciphertext: randomBytes(24_592).toString("base64url") }, { ...envelope, recipient_key_id: envelope.sender_key_id }, "hello", null]) expect((await post({ id, envelope: bad })).status).toBe(400);
    expect((await post({ id, envelope, body: "hello" })).status).toBe(400);
    expect(db.msgPrivateSend).toHaveBeenCalledTimes(1);
  });
  it("an edited private message is a whole envelope with the version seen, and nothing about a reply", async () => {
    const { envelope } = await privateMessage(), patch = (body: unknown, chatId = store) => ask(routes.messagePrivateChatPATCH, request(`/private/${chatId}`, { method: "PATCH", body }), { chatId }), good = { id, envelope, expected_version: 1 };
    expect((await patch(good)).status).toBe(200);
    expect(db.msgPrivateEdit).toHaveBeenCalledWith("pool", { sessionId: "session-1", id, chatId: store, envelope, expectedVersion: 1 });
    for (const bad of [{ expected_version: undefined }, { expected_version: 0 }, { expected_version: "1" }, { id: "x" }, { envelope: null }, { envelope: { ...envelope, revision: 2 } }, { envelope: { ...envelope, ciphertext: randomBytes(300).toString("base64url") } },
      { text: "hello" }, { body: "hello" }, { photo_id: null }, { reply_to: person }]) expect((await patch({ ...good, ...bad })).status, JSON.stringify(bad).slice(0, 60)).toBe(400);
    expect((await patch(good, "x")).status).toBe(400);
    expect(db.msgPrivateEdit).toHaveBeenCalledTimes(1);
    // A new private message that names what it answers in the open is refused too.
    expect((await ask(routes.messagePrivateChatPOST, request(`/private/${store}`, { method: "POST", body: { id, envelope, reply_to: person } }), { chatId: store })).status).toBe(400); expect(db.msgPrivateSend).not.toHaveBeenCalled();
    db.msgPrivateEdit?.mockRejectedValue(refusal("BM409", "msg_changed")); expect(await patch(good)).toMatchObject({ status: 409, body: { code: "STATE_CONFLICT" } });
    db.msgPrivateEdit?.mockRejectedValue(refusal("BM403", "msg_cannot_send")); expect(await patch(good)).toMatchObject({ status: 403, body: { code: "CANNOT_SEND" } });
    expect((await ask(routes.messagePrivateChatPATCH, request(`/private/${store}`, { method: "PATCH", body: good, headers: { origin: "https://evil.example" } }), { chatId: store })).status).toBe(403);
    context.mockResolvedValue(signedIn({ supportGrantId: "grant" })); expect((await patch(good)).status).toBe(404); context.mockResolvedValue(null); expect((await patch(good)).status).toBe(401);
    expect(db.msgPrivateEdit).toHaveBeenCalledTimes(3);
  });
  it("a team reply names a message; a missing original is said in words", async () => {
    const post = (reply_to: unknown) => ask(routes.messageTeamPOST, request("/team", { method: "POST", body: { id, location_id: store, body: "B", reply_to } }));
    expect((await post(person)).status).toBe(201); expect(db.msgTeamSend).toHaveBeenLastCalledWith("pool", { sessionId: "session-1", id, locationId: store, body: "B", replyTo: person });
    expect((await post(null)).status).toBe(201); expect(db.msgTeamSend).toHaveBeenLastCalledWith("pool", { sessionId: "session-1", id, locationId: store, body: "B" });
    for (const bad of ["x", 1, { id: person }, id]) expect((await post(bad)).status).toBe(400);
    db.msgTeamSend?.mockRejectedValue(refusal("BM409", "msg_reply")); expect(await post(person)).toMatchObject({ status: 409, body: { code: "REPLY_GONE", message: expect.stringContaining("Cancel the reply") as string } });
    // Announcements get no replies.
    expect((await ask(routes.messagePostsPOST, request("/posts", { method: "POST", body: { id, location_id: store, title: "T", body: "B", reply_to: person } }))).status).toBe(400);
  });
  it("a key needs one recovery copy and a public key that matches its id", async () => {
    const key = await generateAccountKey(), other = await generateAccountKey(), ids = { userId: person, keyId: key.keyId }, recovery = await wrapWithCode(key.privateKey, newRecoveryCode(), ids), prf = webcrypto.getRandomValues(new Uint8Array(32));
    const passkey = await wrapWithPrf(key.privateKey, prf, Buffer.from(prf).toString("base64url"), "Y3JlZA", ids), good = { key_id: key.keyId, public_key: key.publicKey, wraps: [recovery, passkey], replaces: null };
    const post = async (body: unknown) => { user += 1; context.mockResolvedValue(signedIn()); return (await ask(routes.messageKeysPOST, request("/keys", { method: "POST", body }))).status; };
    expect(await post(good)).toBe(201);
    expect(db.msgKeyCreate).toHaveBeenCalledWith("pool", { sessionId: "session-1", keyId: key.keyId, publicKey: key.publicKey, wraps: [recovery, passkey], replaces: null });
    for (const bad of [{ wraps: [passkey] }, { wraps: [recovery, recovery] }, { wraps: [recovery, passkey, passkey] }, { wraps: [{ ...recovery, code: "x" }] }, { wraps: [{ ...recovery, credential_id: "AA" }] }, { public_key: other.publicKey },
      { key_id: other.keyId }, { replaces: key.keyId }, { replaces: "x" }, { replaces: undefined }, { recovery_code: "x" }]) expect(await post({ ...good, ...bad }), JSON.stringify(bad).slice(0, 60)).toBe(400);
    expect(db.msgKeyCreate).toHaveBeenCalledTimes(1);
    expect((await ask(routes.messageKeyWrapsPUT, request(`/keys/${key.keyId}/wraps`, { method: "PUT", body: recovery }), { keyId: key.keyId })).status).toBe(200);
    expect(db.msgWrapSet).toHaveBeenCalledWith("pool", { sessionId: "session-1", keyId: key.keyId, wrap: recovery });
    expect((await ask(routes.messageKeyWrapsPUT, request("/keys/x/wraps", { method: "PUT", body: recovery }), { keyId: "x" })).status).toBe(400);
  });
});

describe("refusals from the database", () => {
  it.each([
    [refusal("BM404", "msg_missing"), 404, "NOT_FOUND"], [refusal("BM403", "msg_cannot_send"), 403, "CANNOT_SEND"], [refusal("BM403", "msg_other"), 403, "FORBIDDEN"], [refusal("BM409", "msg_key_changed"), 409, "KEY_CHANGED"],
    [refusal("BM409", "msg_own_key_changed"), 409, "OWN_KEY_CHANGED"], [refusal("BM409", "msg_id_used"), 409, "ID_USED"], [refusal("BM409", "msg_changed"), 409, "STATE_CONFLICT"], [refusal("BM422", "msg_encoding"), 422, "INVALID_FIELDS"],
    [refusal("BM403", "passkey_step_up"), 403, "PASSKEY_REQUIRED"], [refusal("BM409", "msg_key_limit"), 429, "RATE_LIMITED"], [refusal("BM422", "msg_wrap_limit"), 429, "RATE_LIMITED"], [refusal("BM422", "msg_photo_limit"), 429, "RATE_LIMITED"], [refusal("XX000"), 503, "UNAVAILABLE"], [refusal("XX000", "msg_key_changed"), 503, "UNAVAILABLE"], [new Error("private detail"), 503, "UNAVAILABLE"]
  ])("%o answers %i %s without the database's words", async (thrown, status, code) => {
    const { envelope } = await privateMessage(); db.msgPrivateSend?.mockRejectedValue(thrown);
    const answer = await ask(routes.messagePrivateChatPOST, request(`/private/${store}`, { method: "POST", body: { id, envelope } }), { chatId: store });
    expect(answer).toMatchObject({ status, body: { code } }); expect(JSON.stringify(answer)).not.toContain("private detail");
  });
});

describe("photos", () => {
  const upload = (where: string, raw: Uint8Array, headers: Record<string, string> = {}) => ask(routes.messagePhotosPOST, request(`/photos?${where}`, { method: "POST", raw, headers: { "content-type": "application/octet-stream", "x-photo-id": id, "x-photo-type": "image/jpeg", ...headers } }));
  const picture = () => sharp({ create: { width: 60, height: 40, channels: 3, background: "#336699" } }).withExif({ IFD0: { Copyright: "SECRET-PLACE" } }).jpeg().toBuffer();
  it("a store photo is drawn again without its hidden data", async () => {
    const sent = await picture(); expect(sent.includes("SECRET-PLACE")).toBe(true);
    expect((await upload(`location=${store}`, sent)).status).toBe(201);
    const saved = db.msgPhotoAdd?.mock.calls[0]?.[1] as { mediaType: string; bytes: Buffer; locationId: string };
    expect(saved).toMatchObject({ id, locationId: store, mediaType: "image/jpeg" }); expect(saved.bytes.includes("SECRET-PLACE")).toBe(false);
    expect((await sharp(saved.bytes).metadata()).width).toBe(60);
  });
  it("refuses files that only claim to be a photo, and files over the limit", async () => {
    for (const bad of [Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), Buffer.from("%PDF-1.7"), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), randomBytes(50)]), Buffer.alloc(1_100_001, 1), Buffer.alloc(0)]) expect((await upload(`location=${store}`, bad)).status).toBe(422);
    expect((await upload(`location=${store}`, await picture(), { "x-photo-type": "image/svg+xml" })).status).toBe(400);
    expect((await upload(`location=${store}&chat=${id}`, await picture())).status).toBe(400); expect((await upload("", await picture())).status).toBe(400);
    expect(db.msgPhotoAdd).not.toHaveBeenCalled();
  });
  it("refuses a small file that claims more than 8 million pixels", async () => {
    const wide = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#fff" } }).png().toBuffer();
    const [over, fits] = [await wide(4001, 2000), await wide(4000, 2000)]; expect(over.byteLength).toBeLessThan(1_100_000);
    expect((await upload(`location=${store}`, over, { "x-photo-type": "image/png" })).status).toBe(422);
    expect((await upload(`location=${store}`, fits, { "x-photo-type": "image/png" })).status).toBe(201);
    // Only the header says so: it is refused before any of the picture is read.
    const claims = Buffer.from(fits); claims.writeUInt32BE(60_000, 16); claims.writeUInt32BE(60_000, 20);
    expect(await cleanMessagePhoto(claims)).toBeNull();
  });
  it("draws two at a time with a short line, and says busy when it is full", async () => {
    const sent = await picture(), all = await Promise.all(Array.from({ length: PHOTOS_AT_ONCE + PHOTOS_WAITING + 3 }, () => cleanMessagePhoto(sent)));
    expect(all.filter((result) => result === "busy")).toHaveLength(3); expect(all.filter((result) => result instanceof Buffer)).toHaveLength(PHOTOS_AT_ONCE + PHOTOS_WAITING);
    const large = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#336699" } }).jpeg().toBuffer();
    const answers = await Promise.all(Array.from({ length: 14 }, () => routes.messagePhotosPOST(request(`/photos?location=${store}`, { method: "POST", raw: large, headers: { "content-type": "application/octet-stream", "x-photo-id": id, "x-photo-type": "image/jpeg" } }))));
    const busy = answers.filter((answer) => answer.status === 503); expect(busy.length).toBeGreaterThan(0); expect(busy[0]?.headers.get("retry-after")).toBe("3");
    expect(answers.length - busy.length).toBeGreaterThanOrEqual(PHOTOS_AT_ONCE + PHOTOS_WAITING);
    expect(await cleanMessagePhoto(sent)).toBeInstanceOf(Buffer); // every place was given back
  });
  it("a private photo is stored exactly as sent, and never in the open", async () => {
    const plain = await picture(), { encrypted } = await encryptPhoto(plain, store, id);
    expect((await upload(`chat=${store}`, encrypted)).status).toBe(201);
    expect(db.msgPhotoAdd).toHaveBeenCalledExactlyOnceWith("pool", { sessionId: "session-1", id, chatId: store, mediaType: "application/octet-stream", bytes: Buffer.from(encrypted) });
    expect((await upload(`chat=${store}`, plain)).status).toBe(422); expect(db.msgPhotoAdd).toHaveBeenCalledTimes(1);
  });
  it("sends a picture as a picture and private bytes as a plain download", async () => {
    const get = (file: object) => { db.msgPhoto?.mockResolvedValue(file); return routes.messagePhotoGET(request(`/photos/${id}`), at({ id })); };
    const open = await get({ media_type: "image/jpeg", bytes: Buffer.from("jpeg"), encrypted: false }), sealed = await get({ media_type: "image/jpeg", bytes: Buffer.from("sealed"), encrypted: true }), odd = await get({ media_type: "text/html", bytes: Buffer.from("x"), encrypted: false });
    expect([open, sealed, odd].map((response) => response.headers.get("content-type"))).toEqual(["image/jpeg", "application/octet-stream", "application/octet-stream"]);
    for (const response of [open, sealed, odd]) { expect(response.headers.get("x-content-type-options")).toBe("nosniff"); expect(response.headers.get("cache-control")).toBe("no-store, private"); }
    expect(Buffer.from(await sealed.arrayBuffer()).toString()).toBe("sealed");
    db.msgPhoto?.mockRejectedValue(refusal("BM404", "msg_photo")); expect((await ask(routes.messagePhotoGET, request(`/photos/${id}`), { id })).status).toBe(404);
  });
});

describe("limits", () => {
  it("leave room for open chats on several devices and the badge, and stop a flood with Retry-After", async () => {
    const store = createBusinessRateLimitStore(), base = { actorUserId: "a", tenantId: "t", sessionId: "s", supportGrantId: null, locationId: "messages", now: 60_000, store };
    const allowed = (operation: "messages.chat.read" | "messages.unread.read" | "reports.read") => { let n = 0; while (consumeBusinessReadRateLimit({ ...base, operation }).allowed) n += 1; return n; };
    expect(allowed("messages.chat.read")).toBeGreaterThanOrEqual(5 * 12); // five open chats, each every 5 seconds
    expect(allowed("messages.unread.read")).toBeGreaterThanOrEqual(12);
    expect(allowed("reports.read")).toBe(30); // the others did not change
    let last = await routes.messageKeysPOST(request("/keys", { method: "POST", body: {} }));
    for (let n = 0; n < 10; n += 1) last = await routes.messageKeysPOST(request("/keys", { method: "POST", body: {} }));
    expect(last.status).toBe(429); expect(Number(last.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
