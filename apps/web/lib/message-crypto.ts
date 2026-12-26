/**
 * Private chat encryption, version 1 (docs/engineering/messages-design.md). Pure functions over WebCrypto: nothing here
 * reads or writes storage, the network or the page. Runs in the browser (and in Node for tests).
 *
 * Fixed choices the design leaves open, part of the version 1 format from now on:
 * - The recovery code goes into HKDF as the UTF-8 bytes of its 28 normalized characters (upper case, no dashes).
 * - A photo's `sha256` is the digest of the encrypted bytes, checked before anything is decrypted.
 * - `ciphertext`/`wrapped` are AES-GCM output with the 16-byte tag at the end, as WebCrypto returns it.
 *
 * Errors carry only a fixed code. They never contain a code, key, PRF output or message text, or the original cause.
 */
export type Bytes = Uint8Array<ArrayBuffer>;
export interface MsgWrap { kind: "recovery" | "passkey"; credential_id: string | null; prf_salt: string | null; salt: string; iv: string; wrapped: string }
export interface MsgEnvelope { v: 1; sender_key_id: string; recipient_key_id: string; salt: string; iv: string; ciphertext: string }
export interface PrivatePhoto { id: string; key: string; iv: string; sha256: string; type: "image/jpeg"; w: number; h: number }
/** What a photo message carries about its photo, before the sender adds the picture's width and height. */
export type PhotoSecret = Omit<PrivatePhoto, "w" | "h">;
/** `reply_to`: the id of the message of the same chat this one answers; left out when it answers none. Only the two people learn it. */
export interface PrivateContent { v: 1; text: string; photo: PrivatePhoto | null; reply_to?: string }
export interface KeyOwner { userId: string; keyId: string }
export interface AccountKey { keyId: string; publicKey: string; /** Extractable: setup only, never stored. */ privateKey: CryptoKey }

export type MessageCryptoErrorCode =
  | "BAD_INPUT"      // a value has the wrong shape
  | "TOO_LONG"       // the message does not fit
  | "KEY_MISMATCH"   // a public key is not the one its key id names
  | "WRONG_SECRET"   // the code (or passkey) does not open this wrapped key
  | "CANNOT_OPEN";   // the message or photo was changed, or is for another key
const TEXT: Record<MessageCryptoErrorCode, string> = {
  BAD_INPUT: "This private message data is not valid.",
  TOO_LONG: "This message is too long.",
  KEY_MISMATCH: "This security key does not match its number.",
  WRONG_SECRET: "That code does not open your messages.",
  CANNOT_OPEN: "This message can't be opened."
};
export class MessageCryptoError extends Error {
  readonly code: MessageCryptoErrorCode;
  constructor(code: MessageCryptoErrorCode) { super(TEXT[code]); this.name = "MessageCryptoError"; this.code = code; }
}
const fail = (code: MessageCryptoErrorCode): never => { throw new MessageCryptoError(code); };

export const MAX_TEXT_LENGTH = 4000;
export const MAX_CIPHERTEXT_BYTES = 24 * 1024;
export const MAX_ENCRYPTED_PHOTO_BYTES = 1_100_000;
const PAD = 256;
const TAG = 16;
const EC = { name: "ECDH", namedCurve: "P-256" } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const KEY_ID = /^[0-9a-f]{64}$/u;

// ---------- encoding ----------
const utf8 = (text: string): Bytes => new TextEncoder().encode(text) as Bytes;
const random = (size: number): Bytes => crypto.getRandomValues(new Uint8Array(size));
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const uuid = (value: unknown): string => typeof value === "string" && UUID.test(value) ? value : fail("BAD_INPUT");
const keyIdText = (value: unknown): string => typeof value === "string" && KEY_ID.test(value) ? value : fail("BAD_INPUT");

export function toBase64Url(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}
/** Strict: only the base64url alphabet, no padding, and only the one canonical spelling. */
export function fromBase64Url(value: unknown, minimum: number, maximum = minimum): Bytes {
  if (typeof value !== "string" || value.length > Math.ceil(maximum * 4 / 3) || value.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/u.test(value)) return fail("BAD_INPUT");
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (bytes.length < minimum || bytes.length > maximum || toBase64Url(bytes) !== value) return fail("BAD_INPUT");
  return bytes;
}
const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

// ---------- keys ----------
/** Checks a public key from the server: 65 raw bytes, a point on the curve, and `key_id` is its hash. */
export async function importPublicKey(publicKey: string, keyId?: string): Promise<{ key: CryptoKey; keyId: string }> {
  const raw = fromBase64Url(publicKey, 65);
  if (raw[0] !== 4) return fail("BAD_INPUT");
  const actual = hex(await crypto.subtle.digest("SHA-256", raw));
  if (keyId !== undefined && keyIdText(keyId) !== actual) return fail("KEY_MISMATCH");
  const key = await crypto.subtle.importKey("raw", raw, EC, true, []).catch(() => fail("BAD_INPUT"));
  return { key, keyId: actual };
}
export async function generateAccountKey(): Promise<AccountKey> {
  const pair = await crypto.subtle.generateKey(EC, true, ["deriveBits"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { keyId: hex(await crypto.subtle.digest("SHA-256", raw)), publicKey: toBase64Url(raw), privateKey: pair.privateKey };
}
/** The copy a device keeps: the same private key, but nothing (this app included) can read it out again. */
export async function toDeviceKey(privateKey: CryptoKey): Promise<CryptoKey> {
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey));
  try { return await crypto.subtle.importKey("pkcs8", pkcs8, EC, false, ["deriveBits"]); } finally { pkcs8.fill(0); }
}
async function keyIdOfPrivate(privateKey: CryptoKey): Promise<string> {
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const raw = new Uint8Array(65);
  raw[0] = 4; raw.set(fromBase64Url(jwk.x, 32), 1); raw.set(fromBase64Url(jwk.y, 32), 33);
  return hex(await crypto.subtle.digest("SHA-256", raw));
}

// ---------- recovery code ----------
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 28;
/** 28 random characters (140 bits), shown as 7 groups of 4: "ABCD-EFGH-…". */
export function newRecoveryCode(): string {
  const text = [...random(CODE_LENGTH)].map((byte) => CROCKFORD.charAt(byte & 31)).join("");
  return recoveryCodeGroups(text).join("-");
}
/** The 28 characters without separators, or null when this can't be a recovery code. */
export function normalizeRecoveryCode(text: string): string | null {
  if (typeof text !== "string" || text.length > 200) return null;
  const code = text.toUpperCase().replace(/[\s\-\u2010-\u2015\u2212]/gu, "").replaceAll("O", "0").replace(/[IL]/gu, "1");
  return code.length === CODE_LENGTH && [...code].every((character) => CROCKFORD.includes(character)) ? code : null;
}
export function recoveryCodeGroups(code: string): string[] {
  return (normalizeRecoveryCode(code) ?? fail("BAD_INPUT")).match(/.{4}/gu) ?? [];
}
/** Setup asks the person to type two groups back. `index` counts from 0 to 6. */
export function recoveryGroupMatches(code: string, index: number, typed: string): boolean {
  const group = recoveryCodeGroups(code)[index];
  return group !== undefined && typed.toUpperCase().replace(/[\s-]/gu, "").replaceAll("O", "0").replace(/[IL]/gu, "1") === group;
}

// ---------- wrapped private key ----------
async function hkdfAesKey(secret: Bytes, salt: Bytes, info: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  return await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: utf8(info) }, base, { name: "AES-GCM", length: 256 }, false, [usage]);
}
const wrapInfo = (kind: MsgWrap["kind"]) => `bm-messages/v1/${kind}`;
const wrapAad = (ids: KeyOwner, kind: MsgWrap["kind"]) => utf8(`bm-messages/v1/wrap|${uuid(ids.userId)}|${keyIdText(ids.keyId)}|${kind}`);

async function wrapKey(privateKey: CryptoKey, secret: Bytes, kind: MsgWrap["kind"], ids: KeyOwner, passkey: { credential_id: string; prf_salt: string } | null): Promise<MsgWrap> {
  const aad = wrapAad(ids, kind), salt = random(32), iv = random(12);
  if (await keyIdOfPrivate(privateKey) !== ids.keyId) return fail("KEY_MISMATCH");
  const key = await hkdfAesKey(secret, salt, wrapInfo(kind), "encrypt");
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey));
  try {
    const wrapped = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, pkcs8);
    return { kind, credential_id: passkey?.credential_id ?? null, prf_salt: passkey?.prf_salt ?? null, salt: toBase64Url(salt), iv: toBase64Url(iv), wrapped: toBase64Url(new Uint8Array(wrapped)) };
  } finally { pkcs8.fill(0); }
}
async function unwrapKey(wrap: MsgWrap, secret: Bytes, kind: MsgWrap["kind"], ids: KeyOwner): Promise<CryptoKey> {
  if (!isObject(wrap) || wrap.kind !== kind) return fail("BAD_INPUT");
  const aad = wrapAad(ids, kind), salt = fromBase64Url(wrap.salt, 32), iv = fromBase64Url(wrap.iv, 12), wrapped = fromBase64Url(wrap.wrapped, 64, 512);
  const key = await hkdfAesKey(secret, salt, wrapInfo(kind), "decrypt");
  const pkcs8 = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, wrapped).catch(() => fail("WRONG_SECRET")));
  try {
    const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, EC, true, ["deriveBits"]).catch(() => fail("BAD_INPUT"));
    return await keyIdOfPrivate(privateKey) === ids.keyId ? privateKey : fail("KEY_MISMATCH");
  } finally { pkcs8.fill(0); }
}
export async function wrapWithCode(privateKey: CryptoKey, code: string, ids: KeyOwner): Promise<MsgWrap> {
  return await wrapKey(privateKey, utf8(normalizeRecoveryCode(code) ?? fail("BAD_INPUT")), "recovery", ids, null);
}
/** The result is extractable: use it to make the device copy (toDeviceKey) or a new wrap, then drop it. */
export async function unwrapWithCode(wrap: MsgWrap, code: string, ids: KeyOwner): Promise<CryptoKey> {
  return await unwrapKey(wrap, utf8(normalizeRecoveryCode(code) ?? fail("BAD_INPUT")), "recovery", ids);
}
/** `prf`: 32 bytes from the passkey. `prfSalt` and `credentialId`: base64url, stored so the same passkey gives the same bytes again. */
export async function wrapWithPrf(privateKey: CryptoKey, prf: Uint8Array, prfSalt: string, credentialId: string, ids: KeyOwner): Promise<MsgWrap> {
  if (prf.length !== 32) return fail("BAD_INPUT");
  fromBase64Url(prfSalt, 32); fromBase64Url(credentialId, 1, 1023);
  return await wrapKey(privateKey, new Uint8Array(prf), "passkey", ids, { credential_id: credentialId, prf_salt: prfSalt });
}
export async function unwrapWithPrf(wrap: MsgWrap, prf: Uint8Array, ids: KeyOwner): Promise<CryptoKey> {
  return prf.length === 32 ? await unwrapKey(wrap, new Uint8Array(prf), "passkey", ids) : fail("BAD_INPUT");
}

// ---------- messages ----------
function photoRef(value: unknown): PrivatePhoto {
  if (!isObject(value) || value.type !== "image/jpeg" || typeof value.key !== "string" || typeof value.iv !== "string") return fail("BAD_INPUT");
  const side = (size: unknown): number => typeof size === "number" && Number.isInteger(size) && size >= 1 && size <= 20_000 ? size : fail("BAD_INPUT");
  fromBase64Url(value.key, 32); fromBase64Url(value.iv, 12);
  return { id: uuid(value.id), key: value.key, iv: value.iv, sha256: keyIdText(value.sha256), type: "image/jpeg", w: side(value.w), h: side(value.h) };
}
function contentOf(value: unknown): PrivateContent {
  if (!isObject(value) || value.v !== 1 || typeof value.text !== "string" || value.photo === undefined) return fail("BAD_INPUT");
  if (value.text.length > MAX_TEXT_LENGTH) return fail("TOO_LONG");
  return { v: 1, text: value.text, photo: value.photo === null ? null : photoRef(value.photo), ...(value.reply_to === undefined || value.reply_to === null ? {} : { reply_to: uuid(value.reply_to) }) };
}
function pad(content: PrivateContent): Bytes {
  const json = utf8(JSON.stringify(content)), size = Math.ceil((json.length + 4) / PAD) * PAD;
  if (size + TAG > MAX_CIPHERTEXT_BYTES) return fail("TOO_LONG");
  const plain = new Uint8Array(size);
  new DataView(plain.buffer).setUint32(0, json.length);
  plain.set(json, 4);
  return plain;
}
function unpad(plain: Uint8Array): PrivateContent {
  if (plain.length < PAD || plain.length % PAD !== 0) return fail("CANNOT_OPEN");
  const length = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(0);
  if (length > plain.length - 4 || Math.ceil((length + 4) / PAD) * PAD !== plain.length || plain.subarray(4 + length).some((byte) => byte !== 0)) return fail("CANNOT_OPEN");
  try { return contentOf(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain.subarray(4, 4 + length)))); } catch { return fail("CANNOT_OPEN"); }
}
async function messageKey(myPrivate: CryptoKey, otherPublic: CryptoKey, salt: Bytes, conversationId: string, keyA: string, keyB: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const [low, high] = keyA < keyB ? [keyA, keyB] : [keyB, keyA];
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: otherPublic }, myPrivate, 256).catch(() => fail("BAD_INPUT")));
  try { return await hkdfAesKey(shared, salt, `bm-messages/v1/message|${conversationId}|${low}|${high}`, usage); } finally { shared.fill(0); }
}
/** The first revision has no number here, so every message from before editing still opens. From the second on the number is sealed in. */
const messageAad = (conversationId: string, messageId: string, senderUserId: string, senderKeyId: string, recipientKeyId: string, revision: number) =>
  utf8(`bm-messages/v1/message|${conversationId}|${messageId}|${senderUserId}|${senderKeyId}|${recipientKeyId}${revision === 1 ? "" : `|${revision}`}`);
const revisionNumber = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : fail("BAD_INPUT");

export interface EncryptMessageInput {
  myPrivate: CryptoKey; myKeyId: string; theirPublicKey: string; theirKeyId: string;
  conversationId: string; messageId: string; senderUserId: string; content: PrivateContent;
  /** For an edit, the version it will be saved as. Left out: 1, a new message. */
  revision?: number;
}
export async function encryptMessage(input: EncryptMessageInput): Promise<MsgEnvelope> {
  const conversationId = uuid(input.conversationId), messageId = uuid(input.messageId), senderUserId = uuid(input.senderUserId), myKeyId = keyIdText(input.myKeyId), revision = revisionNumber(input.revision ?? 1);
  const content = contentOf(input.content);
  if (content.text.trim() === "" && content.photo === null) return fail("BAD_INPUT");
  const theirs = await importPublicKey(input.theirPublicKey, input.theirKeyId);
  if (theirs.keyId === myKeyId) return fail("BAD_INPUT");
  const plain = pad(content), salt = random(16), iv = random(12);
  const key = await messageKey(input.myPrivate, theirs.key, salt, conversationId, myKeyId, theirs.keyId, "encrypt");
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: messageAad(conversationId, messageId, senderUserId, myKeyId, theirs.keyId, revision), tagLength: 128 }, key, plain);
  return { v: 1, sender_key_id: myKeyId, recipient_key_id: theirs.keyId, salt: toBase64Url(salt), iv: toBase64Url(iv), ciphertext: toBase64Url(new Uint8Array(ciphertext)) };
}

export interface DecryptMessageInput {
  myPrivate: CryptoKey;
  /** The other person's key named by the envelope: the sender's for a received message, the recipient's for my own. */
  otherPublicKey: string;
  conversationId: string; messageId: string; senderUserId: string; envelope: MsgEnvelope;
  /** The version the server gives with it (left out: 1). A wrong one does not open. */
  revision?: number;
}
export async function decryptMessage(input: DecryptMessageInput): Promise<PrivateContent> {
  const { envelope } = input;
  const conversationId = uuid(input.conversationId), messageId = uuid(input.messageId), senderUserId = uuid(input.senderUserId), revision = revisionNumber(input.revision ?? 1);
  if (!isObject(envelope) || envelope.v !== 1) return fail("BAD_INPUT");
  const sender = keyIdText(envelope.sender_key_id), recipient = keyIdText(envelope.recipient_key_id);
  const salt = fromBase64Url(envelope.salt, 16), iv = fromBase64Url(envelope.iv, 12), ciphertext = fromBase64Url(envelope.ciphertext, PAD + TAG, MAX_CIPHERTEXT_BYTES);
  const other = await importPublicKey(input.otherPublicKey);
  if (sender === recipient || other.keyId !== sender && other.keyId !== recipient) return fail("KEY_MISMATCH");
  const key = await messageKey(input.myPrivate, other.key, salt, conversationId, sender, recipient, "decrypt");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: messageAad(conversationId, messageId, senderUserId, sender, recipient, revision), tagLength: 128 }, key, ciphertext).catch(() => fail("CANNOT_OPEN"));
  return unpad(new Uint8Array(plain));
}

/**
 * The two keys that open one message, or why it must not be shown. `mine` is whether the server says the person wrote it.
 * `held`: the person's private keys on this device (loadDeviceKeys). `untrusted`: from checkContactKeys. A key is the person's
 * own only when this device holds it, and the other side is the contact's only when it was accepted: what the server lists
 * is not enough, because whoever has the database could list a key of their own making.
 */
export function keysForMessage(envelope: MsgEnvelope, mine: boolean, held: ReadonlyMap<string, CryptoKey>, theirs: readonly { key_id: string; public_key: string }[], untrusted: readonly string[]):
  { state: "ready"; myPrivate: CryptoKey; otherPublicKey: string } | { state: "untrusted" | "locked" } {
  const [ownId, otherId] = mine ? [envelope.sender_key_id, envelope.recipient_key_id] : [envelope.recipient_key_id, envelope.sender_key_id];
  const other = theirs.find((key) => key.key_id === otherId);
  if (other === undefined || untrusted.includes(otherId) || held.has(otherId)) return { state: "untrusted" };
  const myPrivate = held.get(ownId);
  return myPrivate === undefined ? { state: "locked" } : { state: "ready", myPrivate, otherPublicKey: other.public_key };
}

// ---------- photos ----------
const photoAad = (conversationId: string, photoId: string) => utf8(`bm-messages/v1/photo|${uuid(conversationId)}|${uuid(photoId)}`);
/** `bytes`: a JPEG already made smaller on the device. Upload `encrypted`; put `photo` plus the width and height in the message. */
export async function encryptPhoto(bytes: Uint8Array, conversationId: string, photoId: string): Promise<{ encrypted: Bytes; photo: PhotoSecret }> {
  const aad = photoAad(conversationId, photoId);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return fail("BAD_INPUT");
  if (bytes.length + TAG > MAX_ENCRYPTED_PHOTO_BYTES) return fail("TOO_LONG");
  const secret = random(32), iv = random(12);
  const key = await crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["encrypt"]);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, new Uint8Array(bytes)));
  return { encrypted, photo: { id: photoId, key: toBase64Url(secret), iv: toBase64Url(iv), sha256: hex(await crypto.subtle.digest("SHA-256", encrypted)), type: "image/jpeg" } };
}
/** Returns the JPEG. Show it only as a blob of type image/jpeg. */
export async function decryptPhoto(bytes: Uint8Array, photo: PhotoSecret, conversationId: string, photoId: string): Promise<Bytes> {
  const aad = photoAad(conversationId, photoId), encrypted = new Uint8Array(bytes);
  if (!isObject(photo) || photo.id !== photoId || photo.type !== "image/jpeg" || encrypted.length <= TAG || encrypted.length > MAX_ENCRYPTED_PHOTO_BYTES) return fail("BAD_INPUT");
  const secret = fromBase64Url(photo.key, 32), iv = fromBase64Url(photo.iv, 12);
  if (hex(await crypto.subtle.digest("SHA-256", encrypted)) !== keyIdText(photo.sha256)) return fail("CANNOT_OPEN");
  const key = await crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["decrypt"]);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, encrypted).catch(() => fail("CANNOT_OPEN")));
}

// ---------- security number ----------
/**
 * 60 digits as 12 groups of 5, the same on both phones. The stream is SHA-256(prefix + low + high), then the SHA-256 of
 * each block in turn; group n is bytes 5n to 5n+4 as one big-endian number, modulo 100000.
 */
export async function securityNumber(keyIdA: string, keyIdB: string): Promise<string> {
  const [low, high] = [keyIdText(keyIdA), keyIdText(keyIdB)].sort();
  const first = await crypto.subtle.digest("SHA-256", utf8(`bm-messages/v1/number|${low}${high}`));
  const stream = new Uint8Array(64);
  stream.set(new Uint8Array(first), 0); stream.set(new Uint8Array(await crypto.subtle.digest("SHA-256", first)), 32);
  return Array.from({ length: 12 }, (_, group) => {
    const value = stream.subarray(group * 5, group * 5 + 5).reduce((total, byte) => total * 256 + byte, 0);
    return String(value % 100_000).padStart(5, "0");
  }).join(" ");
}
