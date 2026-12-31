import {
  databaseErrorCode, databaseErrorConstraint, isPasskeyStepUp, msgBlock, msgChatPin, msgHome, msgKeyCreate, msgKeyState, msgPeople, msgPhoto, msgPhotoAdd,
  msgPinAccess, msgPinAccessSet, msgPost, msgPostCreate, msgPostEdit, msgPostPin, msgPosts, msgPrivateEdit, msgPrivateMessages, msgPrivateOpen, msgPrivateSend, msgRead,
  msgReaders, msgRemove, msgTeam, msgTeamEdit, msgTeamSend, msgUnread, msgWrapSet, PASSKEY_STEP_UP_MESSAGE, type MsgEnvelope, type MsgWrapInput
} from "@bm/database";
import { randomUUID } from "node:crypto";
import { objectBody, requireSameOrigin, strictObjectBody, uuidString } from "./api-security";
import {
  consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit, type MessageMutationOperation, type MessageReadOperation
} from "./business-rate-limit";
import { fromBase64Url, importPublicKey, MAX_CIPHERTEXT_BYTES } from "./message-crypto";
import { cleanMessagePhoto, MAX_MESSAGE_PHOTO_BYTES, pictureType } from "./message-photo";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

/**
 * Messages (owner, 25 Dec 2026; docs/engineering/messages-design.md). Routes under /api/v1/messages. The database decides who
 * may read or write each thing from the session alone. Nothing here logs: not a body, a name, an id or an error's text.
 * Private messages and photos arrive and leave encrypted; this server has no key for them.
 */
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "Messages are unavailable right now.") => success({ code, request_id: randomUUID(), message }, status);
const invalid = () => error("INVALID_REQUEST", 400, "Check the message and try again.");

/** [status, code, message] for the refusals the person can do something about; the rest answer by kind below. */
const REFUSALS: Readonly<Record<string, readonly [number, string, string]>> = {
  msg_key_changed: [409, "KEY_CHANGED", "This person's security key changed. Reload the chat and try again."],
  msg_own_key_changed: [409, "OWN_KEY_CHANGED", "Your messages were set up again on another device. Open private chat again here."],
  msg_key_exists: [409, "STATE_CONFLICT", "Private chat is already set up on another device. Reload to continue."],
  msg_id_used: [409, "ID_USED", "This was already sent. Reload to see it."],
  msg_changed: [409, "STATE_CONFLICT", "This message was changed or removed. Reload and try again."],
  msg_chat_pin_limit: [409, "PIN_LIMIT", "3 messages are already pinned here. Unpin one first."],
  msg_reply: [409, "REPLY_GONE", "The message you are replying to was removed. Cancel the reply to send your words without it."],
  msg_cannot_send: [403, "CANNOT_SEND", "You can't send messages in this chat now."],
  msg_pin: [403, "FORBIDDEN", "You don't have access to pin announcements here."],
  msg_urgent: [403, "FORBIDDEN", "Only managers, partners and the owner can mark an announcement urgent."],
  msg_title: [422, "INVALID_FIELDS", "Enter a title of up to 120 characters."],
  msg_body: [422, "INVALID_FIELDS", "Enter a message of up to 4,000 characters."],
  msg_photo: [404, "NOT_FOUND", "The photo is not available. Add it again."],
  msg_photo_size: [422, "INVALID_FIELDS", "Photos can be up to 1 MB."],
  msg_key_limit: [429, "RATE_LIMITED", "Private chat was set up again too many times. Try again later."],
  msg_wrap_limit: [429, "RATE_LIMITED", "The recovery code or passkey was changed too many times. Try again later."],
  msg_photo_limit: [429, "RATE_LIMITED", "You sent many photos in a short time. Try again later."],
  msg_photo_waiting: [422, "INVALID_FIELDS", "Too many photos are waiting to be sent. Try again later."],
  person_access: [404, "NOT_FOUND", "This person's access is not available here. Check their role and store."],
  person_access_fixed: [403, "FORBIDDEN", "This person's access can't be changed here."]
};
function refused(value: unknown): Response {
  if (isPasskeyStepUp(value)) return error("PASSKEY_REQUIRED", 403, PASSKEY_STEP_UP_MESSAGE);
  const code = databaseErrorCode(value), constraint = databaseErrorConstraint(value);
  const known = code.startsWith("BM") && constraint !== undefined && Object.hasOwn(REFUSALS, constraint) ? REFUSALS[constraint] : undefined;
  if (known !== undefined) return error(known[1], known[0], known[2]);
  if (["BM404", "42501", "23503"].includes(code)) return error("NOT_FOUND", 404, "This is not available to you.");
  if (code === "BM403") return error("FORBIDDEN", 403, "You can't do this here.");
  if (["BM409", "40001", "40P01", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "This changed a moment ago. Reload and try again.");
  if (["BM422", "22001", "22003", "22021", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the message and try again.");
  return error("UNAVAILABLE", 503);
}

type Operation = { read: MessageReadOperation } | { write: MessageMutationOperation };
async function session(request: Request, operation: Operation) {
  if ("write" in operation && !requireSameOrigin(request)) return error("FORBIDDEN", 403, "Not allowed.");
  const value = await authenticatedContext().catch(() => undefined);
  if (value === undefined) return error("UNAVAILABLE", 503);
  if (value === null) return error("UNAUTHENTICATED", 401, "Sign in again.");
  // Support never reaches Messages, whatever its grant says.
  if (value.policy.supportGrantId !== undefined || value.policy.tenantId === undefined) return error("NOT_FOUND", 404, "This is not available to you.");
  const actorUserId = value.session.user.id, tenantId = value.policy.tenantId, sessionId = value.session.session.id;
  const limited = "write" in operation ? consumeBusinessMutationRateLimit({ actorUserId, tenantId, operation: operation.write })
    : consumeBusinessReadRateLimit({ actorUserId, tenantId, sessionId, supportGrantId: null, locationId: "messages", operation: operation.read });
  if (!limited.allowed) {
    const slow = error("RATE_LIMITED", 429, "Too many requests at once. Wait a moment and try again.");
    slow.headers.set("retry-after", String(limited.retryAfterSeconds));
    return slow;
  }
  return { sessionId };
}

// ---------- reading what was sent ----------
// Every body names its fields with strictObjectBody and anything else is refused, so plain text can't slip in beside an
// encrypted message.
async function body(request: Request): Promise<unknown> {
  return posJsonRequest(request) ? await readPosJson(request).catch(() => null) : null;
}
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max && !value.includes("\u0000");
const version = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
/** An id made by the sender's phone (UUIDv4). */
const newId = (value: unknown): string | null => { const id = uuidString(value); return id !== null && id.charAt(14) === "4" ? id : null; };
/** Absent or null: none. A bad id: undefined. */
const optionalId = (value: unknown): string | null | undefined => value === undefined || value === null ? null : uuidString(value) ?? undefined;
const sequence = (value: string | null): number | null | undefined => value === null ? null : /^\d{1,15}$/u.test(value) ? Number(value) : undefined;
/** The store: in the address, in the body, or the same in both. */
function storeId(inBody: unknown, inAddress: string | null): string | null {
  if (inAddress !== null && inBody !== undefined && inAddress !== inBody) return null;
  return uuidString(inAddress ?? inBody);
}
function page(from: string | null, to: string | null): { beforeSeq?: number; afterSeq?: number } | null {
  const before = sequence(from), after = sequence(to);
  if (before === undefined || after === undefined || before !== null && after !== null) return null;
  return { ...(before === null ? {} : { beforeSeq: before }), ...(after === null ? {} : { afterSeq: after }) };
}
const keyHash = (value: unknown): string | null => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value) ? value : null;
const encoded = (value: unknown, minimum: number, maximum = minimum): string | null => {
  if (typeof value !== "string") return null;
  try { fromBase64Url(value, minimum, maximum); return value; } catch { return null; }
};

function envelopeOf(input: Record<string, unknown> | null): MsgEnvelope | null {
  if (input === null || input.v !== 1) return null;
  const sender = keyHash(input.sender_key_id), recipient = keyHash(input.recipient_key_id);
  const salt = encoded(input.salt, 16), iv = encoded(input.iv, 12), ciphertext = encoded(input.ciphertext, 256 + 16, MAX_CIPHERTEXT_BYTES);
  if (sender === null || recipient === null || sender === recipient || salt === null || iv === null || ciphertext === null) return null;
  // Padded to 256 bytes plus the 16-byte tag: anything else shows how long the text is, or was never encrypted.
  if (Math.floor(ciphertext.length * 3 / 4) % 256 !== 16) return null;
  return { v: 1, sender_key_id: sender, recipient_key_id: recipient, salt, iv, ciphertext };
}
const WRAP_FIELDS = ["credential_id", "iv", "kind", "prf_salt", "salt", "wrapped"], MAX_WRAPPED = 512, MAX_CREDENTIAL = 1023;
const listedWrap = (value: unknown): MsgWrapInput | null => {
  const item = objectBody(value);
  return item !== null && Object.keys(item).every((key) => WRAP_FIELDS.includes(key)) ? wrapOf(item) : null;
};
function wrapOf(input: Record<string, unknown> | null): MsgWrapInput | null {
  if (input === null) return null;
  const salt = encoded(input.salt, 32), iv = encoded(input.iv, 12), wrapped = encoded(input.wrapped, 64, MAX_WRAPPED);
  if (salt === null || iv === null || wrapped === null) return null;
  if (input.kind === "recovery") return input.credential_id === null && input.prf_salt === null ? { kind: "recovery", credential_id: null, prf_salt: null, salt, iv, wrapped } : null;
  const credential = encoded(input.credential_id, 1, MAX_CREDENTIAL), prfSalt = encoded(input.prf_salt, 32);
  return input.kind === "passkey" && credential !== null && prfSalt !== null ? { kind: "passkey", credential_id: credential, prf_salt: prfSalt, salt, iv, wrapped } : null;
}

// ---------- home, badge, announcements ----------
/** GET /api/v1/messages/home?location= : the Messages page for one store. */
export async function messagesHomeGET(request: Request) {
  const ctx = await session(request, { read: "messages.read" }); if (ctx instanceof Response) return ctx;
  const locationId = uuidString(new URL(request.url).searchParams.get("location")); if (locationId === null) return invalid();
  try { return success(await msgHome(policyPool(), { ...ctx, locationId })); } catch (e) { return refused(e); }
}
/** GET /api/v1/messages/unread : the number for the menu badge, over all the person's stores, and how many are at each store and in private chats. */
export async function messagesUnreadGET(request: Request) {
  const ctx = await session(request, { read: "messages.unread.read" }); if (ctx instanceof Response) return ctx;
  try { return success(await msgUnread(policyPool(), ctx)); } catch (e) { return refused(e); }
}
/** GET /api/v1/messages/posts?location=&before= : older announcements of a store. */
export async function messagePostsGET(request: Request) {
  const ctx = await session(request, { read: "messages.read" }); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, locationId = uuidString(query.get("location")), before = optionalId(query.get("before"));
  if (locationId === null || before === undefined) return invalid();
  try { return success(await msgPosts(policyPool(), { ...ctx, locationId, ...(before === null ? {} : { beforeId: before }) })); } catch (e) { return refused(e); }
}
/** POST /api/v1/messages/posts?location= {id, title, body, photo_id, pinned, urgent} : post an announcement. */
export async function messagePostsPOST(request: Request) {
  const ctx = await session(request, { write: "messages.send" }); if (ctx instanceof Response) return ctx;
  const input = strictObjectBody(await body(request), ["id", "location_id", "title", "body", "photo_id", "pinned", "urgent"]); if (input === null) return invalid();
  const id = newId(input.id), locationId = storeId(input.location_id, new URL(request.url).searchParams.get("location")), photoId = optionalId(input.photo_id);
  const pinned = input.pinned ?? false, urgent = input.urgent ?? false;
  if (id === null || locationId === null || photoId === undefined || !text(input.title, 120) || !text(input.body, 4000) || typeof pinned !== "boolean" || typeof urgent !== "boolean") return invalid();
  try {
    return success(await msgPostCreate(policyPool(), { ...ctx, id, locationId, title: input.title, body: input.body, pinned, urgent, ...(photoId === null ? {} : { photoId }) }), 201);
  } catch (e) { return refused(e); }
}
type IdParams = { params: Promise<{ id: string }> };
/** GET /api/v1/messages/posts/{id} : one announcement. */
export async function messagePostGET(request: Request, { params }: IdParams) {
  const ctx = await session(request, { read: "messages.read" }); if (ctx instanceof Response) return ctx;
  const id = uuidString((await params).id); if (id === null) return invalid();
  try { return success(await msgPost(policyPool(), { ...ctx, id })); } catch (e) { return refused(e); }
}
/** PATCH /api/v1/messages/posts/{id} {title, body, expected_version} or {pinned} : edit your own, or pin and unpin. */
export async function messagePostPATCH(request: Request, { params }: IdParams) {
  const ctx = await session(request, { write: "messages.write" }); if (ctx instanceof Response) return ctx;
  const id = uuidString((await params).id), input = strictObjectBody(await body(request), ["title", "body", "expected_version", "pinned"]); if (id === null || input === null) return invalid();
  try {
    if (input.pinned !== undefined) {
      if (typeof input.pinned !== "boolean" || Object.keys(input).length !== 1) return invalid();
      return success(await msgPostPin(policyPool(), { ...ctx, id, pinned: input.pinned }));
    }
    if (!text(input.title, 120) || !text(input.body, 4000) || !version(input.expected_version)) return invalid();
    return success(await msgPostEdit(policyPool(), { ...ctx, id, title: input.title, body: input.body, expectedVersion: input.expected_version }));
  } catch (e) { return refused(e); }
}

// ---------- team chat ----------
/** GET /api/v1/messages/team?location=&before=&after= : the store's team chat, oldest first. */
export async function messageTeamGET(request: Request) {
  const ctx = await session(request, { read: "messages.chat.read" }); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, locationId = uuidString(query.get("location")), range = page(query.get("before"), query.get("after"));
  if (locationId === null || range === null) return invalid();
  try { return success(await msgTeam(policyPool(), { ...ctx, locationId, ...range })); } catch (e) { return refused(e); }
}
/** POST /api/v1/messages/team?location= {id, body, photo_id, reply_to} : send to the team chat, on its own or as a reply. */
export async function messageTeamPOST(request: Request) {
  const ctx = await session(request, { write: "messages.send" }); if (ctx instanceof Response) return ctx;
  const input = strictObjectBody(await body(request), ["id", "location_id", "body", "photo_id", "reply_to"]); if (input === null) return invalid();
  const id = newId(input.id), locationId = storeId(input.location_id, new URL(request.url).searchParams.get("location")), photoId = optionalId(input.photo_id), replyTo = optionalId(input.reply_to);
  if (id === null || locationId === null || photoId === undefined || replyTo === undefined || replyTo === id || !text(input.body, 4000)) return invalid();
  try { return success(await msgTeamSend(policyPool(), { ...ctx, id, locationId, body: input.body, ...(photoId === null ? {} : { photoId }), ...(replyTo === null ? {} : { replyTo }) }), 201); } catch (e) { return refused(e); }
}
/** PATCH /api/v1/messages/team/{id} {body, expected_version} : edit your own team message. */
export async function messageTeamItemPATCH(request: Request, { params }: IdParams) {
  const ctx = await session(request, { write: "messages.write" }); if (ctx instanceof Response) return ctx;
  const id = uuidString((await params).id), input = strictObjectBody(await body(request), ["body", "expected_version"]);
  if (id === null || input === null || !text(input.body, 4000) || !version(input.expected_version)) return invalid();
  try { return success(await msgTeamEdit(policyPool(), { ...ctx, id, body: input.body, expectedVersion: input.expected_version })); } catch (e) { return refused(e); }
}

// ---------- reading and removing, any kind ----------
/** POST /api/v1/messages/reads {ids, versions} : these were on the person's screen, in these versions. */
export async function messageReadsPOST(request: Request) {
  const ctx = await session(request, { write: "messages.reads.write" }); if (ctx instanceof Response) return ctx;
  const input = strictObjectBody(await body(request), ["ids", "versions"]);
  if (input === null || !Array.isArray(input.ids) || input.ids.length < 1 || input.ids.length > 100) return invalid();
  const ids = input.ids.flatMap((value: unknown) => uuidString(value) ?? []);
  if (ids.length !== input.ids.length || !Array.isArray(input.versions) || input.versions.length !== ids.length || !input.versions.every(version)) return invalid();
  try { return success(await msgRead(policyPool(), { ...ctx, ids, versions: input.versions })); } catch (e) { return refused(e); }
}
/** DELETE /api/v1/messages/items/{id} : remove your own announcement, team message or private message. */
export async function messageItemDELETE(request: Request, { params }: IdParams) {
  const ctx = await session(request, { write: "messages.write" }); if (ctx instanceof Response) return ctx;
  const id = uuidString((await params).id); if (id === null) return invalid();
  try { return success(await msgRemove(policyPool(), { ...ctx, id })); } catch (e) { return refused(e); }
}
/** PATCH /api/v1/messages/items/{id} {pinned} : pin a team or private message in its chat, or take the pin away. Anyone in the chat. */
export async function messageItemPATCH(request: Request, { params }: IdParams) {
  const ctx = await session(request, { write: "messages.write" }); if (ctx instanceof Response) return ctx;
  const id = uuidString((await params).id), input = strictObjectBody(await body(request), ["pinned"]);
  if (id === null || input === null || typeof input.pinned !== "boolean") return invalid();
  try { return success(await msgChatPin(policyPool(), { ...ctx, id, pinned: input.pinned })); } catch (e) { return refused(e); }
}
/** GET /api/v1/messages/items/{id}/readers : who read it. Only its sender or poster; everyone else gets 404. */
export async function messageReadersGET(request: Request, { params }: IdParams) {
  const ctx = await session(request, { read: "messages.read" }); if (ctx instanceof Response) return ctx;
  const id = uuidString((await params).id); if (id === null) return invalid();
  try { return success(await msgReaders(policyPool(), { ...ctx, id })); } catch (e) { return refused(e); }
}

// ---------- private chat ----------
/** GET /api/v1/messages/people?location= : who the person can write to at a store. */
export async function messagePeopleGET(request: Request) {
  const ctx = await session(request, { read: "messages.read" }); if (ctx instanceof Response) return ctx;
  const locationId = uuidString(new URL(request.url).searchParams.get("location")); if (locationId === null) return invalid();
  try { return success(await msgPeople(policyPool(), { ...ctx, locationId })); } catch (e) { return refused(e); }
}
/** POST /api/v1/messages/private {user_id} : open the chat with this person (the same one every time). */
export async function messagePrivatePOST(request: Request) {
  const ctx = await session(request, { write: "messages.write" }); if (ctx instanceof Response) return ctx;
  const input = strictObjectBody(await body(request), ["user_id"]), userId = uuidString(input?.user_id); if (userId === null) return invalid();
  try { return success(await msgPrivateOpen(policyPool(), { ...ctx, userId })); } catch (e) { return refused(e); }
}
type ChatParams = { params: Promise<{ chatId: string }> };
/** GET /api/v1/messages/private/{chatId}?before=&after= : encrypted messages and both people's public keys. */
export async function messagePrivateChatGET(request: Request, { params }: ChatParams) {
  const ctx = await session(request, { read: "messages.chat.read" }); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, chatId = uuidString((await params).chatId), range = page(query.get("before"), query.get("after"));
  if (chatId === null || range === null) return invalid();
  try { return success(await msgPrivateMessages(policyPool(), { ...ctx, chatId, ...range })); } catch (e) { return refused(e); }
}
/** POST /api/v1/messages/private/{chatId} {id, envelope, photo_id} : send an encrypted message. 409 KEY_CHANGED: their key is new. */
export async function messagePrivateChatPOST(request: Request, { params }: ChatParams) {
  const ctx = await session(request, { write: "messages.send" }); if (ctx instanceof Response) return ctx;
  const chatId = uuidString((await params).chatId), input = strictObjectBody(await body(request), ["id", "envelope", "photo_id"]); if (chatId === null || input === null) return invalid();
  const id = newId(input.id), sent = strictObjectBody(input.envelope, ["v", "sender_key_id", "recipient_key_id", "salt", "iv", "ciphertext"]), envelope = envelopeOf(sent), photoId = optionalId(input.photo_id);
  if (id === null || envelope === null || photoId === undefined) return invalid();
  try { return success(await msgPrivateSend(policyPool(), { ...ctx, id, chatId, envelope, ...(photoId === null ? {} : { photoId }) }), 201); } catch (e) { return refused(e); }
}
/** PATCH /api/v1/messages/private/{chatId} {id, envelope, expected_version} : new encrypted words for your own message, in place of the old ones. */
export async function messagePrivateChatPATCH(request: Request, { params }: ChatParams) {
  const ctx = await session(request, { write: "messages.write" }); if (ctx instanceof Response) return ctx;
  const chatId = uuidString((await params).chatId), input = strictObjectBody(await body(request), ["id", "envelope", "expected_version"]); if (chatId === null || input === null) return invalid();
  const id = uuidString(input.id), sent = strictObjectBody(input.envelope, ["v", "sender_key_id", "recipient_key_id", "salt", "iv", "ciphertext"]), envelope = envelopeOf(sent);
  if (id === null || envelope === null || !version(input.expected_version)) return invalid();
  try { return success(await msgPrivateEdit(policyPool(), { ...ctx, id, chatId, envelope, expectedVersion: input.expected_version })); } catch (e) { return refused(e); }
}
/** PUT /api/v1/messages/blocks {user_id, blocked} : stop or allow private messages from this person. */
export async function messageBlocksPUT(request: Request) {
  const ctx = await session(request, { write: "messages.write" }); if (ctx instanceof Response) return ctx;
  const input = strictObjectBody(await body(request), ["user_id", "blocked"]), userId = uuidString(input?.user_id), blocked = input?.blocked;
  if (userId === null || typeof blocked !== "boolean") return invalid();
  try { return success(await msgBlock(policyPool(), { ...ctx, userId, blocked })); } catch (e) { return refused(e); }
}

// ---------- photos ----------
async function photoBytes(request: Request): Promise<Buffer | null> {
  if (request.headers.get("content-type") !== "application/octet-stream" || request.body === null) return null;
  if (Number(request.headers.get("content-length") ?? "0") > MAX_MESSAGE_PHOTO_BYTES) return null;
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength; if (size > MAX_MESSAGE_PHOTO_BYTES) return null;
      chunks.push(chunk);
    }
  } catch { return null; }
  return size === 0 ? null : Buffer.concat(chunks);
}
/**
 * POST /api/v1/messages/photos?location= (or ?chat=) : a photo, sent before the message that shows it. For a store it must be
 * a real JPEG, PNG or WebP and is stored as a clean JPEG. For a private chat it must already be encrypted: a picture that
 * can be recognised is refused, so a fault in the app can't store a private photo in the open.
 */
export async function messagePhotosPOST(request: Request) {
  const ctx = await session(request, { write: "messages.photo.write" }); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, inStore = query.get("location"), inChat = query.get("chat");
  const id = newId(request.headers.get("x-photo-id")), type = request.headers.get("x-photo-type"), locationId = uuidString(inStore), chatId = uuidString(inChat);
  if (id === null || type === null || (inStore === null) === (inChat === null) || locationId === null && chatId === null) return invalid();
  if (chatId === null ? !["image/jpeg", "image/png", "image/webp"].includes(type) : !["application/octet-stream", "image/jpeg"].includes(type)) return invalid();
  const sent = await photoBytes(request);
  if (sent === null) return error("INVALID_FIELDS", 422, "Photos can be up to 1 MB.");
  try {
    if (chatId !== null) {
      if (sent.byteLength <= 16 || pictureType(sent) !== null) return error("INVALID_FIELDS", 422, "The photo could not be protected. Try again.");
      return success(await msgPhotoAdd(policyPool(), { ...ctx, id, chatId, mediaType: "application/octet-stream", bytes: sent }), 201);
    }
    const clean = await cleanMessagePhoto(sent);
    if (clean === "busy") {
      const later = error("BUSY", 503, "Many photos are being sent right now. Try again in a moment.");
      later.headers.set("retry-after", "3");
      return later;
    }
    if (clean === null || locationId === null) return error("INVALID_FIELDS", 422, "This photo can't be used. Pick a JPEG, PNG or WebP photo.");
    return success(await msgPhotoAdd(policyPool(), { ...ctx, id, locationId, mediaType: "image/jpeg", bytes: clean }), 201);
  } catch (e) { return refused(e); }
}
/** GET /api/v1/messages/photos/{id} : the picture, or for a private chat the encrypted bytes only its two people can open. */
export async function messagePhotoGET(request: Request, { params }: IdParams) {
  const ctx = await session(request, { read: "messages.photo.read" }); if (ctx instanceof Response) return ctx;
  const id = uuidString((await params).id); if (id === null) return invalid();
  try {
    const photo = await msgPhoto(policyPool(), { ...ctx, id });
    const picture = !photo.encrypted && ["image/jpeg", "image/png", "image/webp"].includes(photo.media_type);
    return new Response(new Uint8Array(photo.bytes), {
      status: 200,
      headers: {
        ...headers, "content-type": picture ? photo.media_type : "application/octet-stream", "content-length": String(photo.bytes.byteLength),
        "content-disposition": picture ? "inline" : "attachment", "content-security-policy": "default-src 'none'; sandbox",
        "cross-origin-resource-policy": "same-origin", "x-content-type-options": "nosniff"
      }
    });
  } catch (e) { return refused(e); }
}

// ---------- keys ----------
/** GET /api/v1/messages/keys : the person's own public key and wrapped private key copies. */
export async function messageKeysGET(request: Request) {
  const ctx = await session(request, { read: "messages.read" }); if (ctx instanceof Response) return ctx;
  try { return success(await msgKeyState(policyPool(), ctx)); } catch (e) { return refused(e); }
}
/** POST /api/v1/messages/keys {key_id, public_key, wraps, replaces} : first setup, or start again with a new key. */
export async function messageKeysPOST(request: Request) {
  const ctx = await session(request, { write: "messages.keys.write" }); if (ctx instanceof Response) return ctx;
  const input = strictObjectBody(await body(request), ["key_id", "public_key", "wraps", "replaces"]); if (input === null) return invalid();
  const id = keyHash(input.key_id), publicKey = encoded(input.public_key, 65), replaces = input.replaces === null ? null : keyHash(input.replaces);
  if (id === null || publicKey === null || replaces === null && input.replaces !== null || replaces === id || !Array.isArray(input.wraps) || input.wraps.length < 1 || input.wraps.length > 10) return invalid();
  const wraps = input.wraps.flatMap((value: unknown) => listedWrap(value) ?? []);
  if (wraps.length !== input.wraps.length || wraps.filter((wrap) => wrap.kind === "recovery").length !== 1 || new Set(wraps.map((wrap) => wrap.credential_id)).size !== wraps.length) return invalid();
  // A real point on the curve whose hash is its id, so nobody is given a key that can't work.
  try { await importPublicKey(publicKey, id); } catch { return invalid(); }
  try { return success(await msgKeyCreate(policyPool(), { ...ctx, keyId: id, publicKey, wraps, replaces }), 201); } catch (e) { return refused(e); }
}
/** PUT /api/v1/messages/keys/{keyId}/wraps {kind, credential_id, prf_salt, salt, iv, wrapped} : a new recovery code, or a passkey. */
export async function messageKeyWrapsPUT(request: Request, { params }: { params: Promise<{ keyId: string }> }) {
  const ctx = await session(request, { write: "messages.keys.write" }); if (ctx instanceof Response) return ctx;
  const input = strictObjectBody(await body(request), ["kind", "credential_id", "prf_salt", "salt", "iv", "wrapped"]), id = keyHash((await params).keyId), wrap = wrapOf(input);
  if (id === null || wrap === null) return invalid();
  try { return success(await msgWrapSet(policyPool(), { ...ctx, keyId: id, wrap })); } catch (e) { return refused(e); }
}

// ---------- People & access: "Pin announcements" ----------
/** GET /api/v1/messages/pin-access?membership=&location= : whether this person may pin at this store. */
export async function messagePinAccessGET(request: Request) {
  const ctx = await session(request, { read: "messages.read" }); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, membershipId = uuidString(query.get("membership")), locationId = uuidString(query.get("location"));
  if (membershipId === null || locationId === null) return invalid();
  try { return success(await msgPinAccess(policyPool(), { ...ctx, membershipId, locationId })); } catch (e) { return refused(e); }
}
/** PUT /api/v1/messages/pin-access {membership_id, location_id, on} : needs a recent passkey sign-in, like other access changes. */
export async function messagePinAccessPUT(request: Request) {
  const ctx = await session(request, { write: "messages.pin_access.write" }); if (ctx instanceof Response) return ctx;
  const input = strictObjectBody(await body(request), ["membership_id", "location_id", "on"]), membershipId = uuidString(input?.membership_id), locationId = uuidString(input?.location_id), on = input?.on;
  if (membershipId === null || locationId === null || typeof on !== "boolean") return invalid();
  try { return success(await msgPinAccessSet(policyPool(), { ...ctx, membershipId, locationId, on })); } catch (e) { return refused(e); }
}
