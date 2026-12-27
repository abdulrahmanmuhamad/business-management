"use client";

import {
  fromBase64Url, generateAccountKey, importPublicKey, MessageCryptoError, newRecoveryCode, normalizeRecoveryCode, toBase64Url, toDeviceKey,
  unwrapWithCode, unwrapWithPrf, wrapWithCode, wrapWithPrf, type Bytes, type KeyOwner, type MsgWrap
} from "./message-crypto";

/**
 * This device's side of private chat (docs/engineering/messages-design.md): the private key in IndexedDB (non-extractable),
 * the wrapped copies on the server, the recovery code and the passkey, and the contact keys this device has seen.
 *
 * Requests here use plain fetch on purpose: the app's saved-command and draft helpers keep a copy of what they send, and
 * nothing about private chat may be kept that way. The code, the PRF output, the private key and message text are never
 * sent, logged or put in an error.
 */
export interface MsgPublicKey { key_id: string; public_key: string; created_at: string; active: boolean }
/** A copy as the server keeps it. Copies of older keys, and codes since replaced, stay for a time: `retired_at` is set. */
export interface MsgStoredWrap extends MsgWrap { key_id: string; retired_at: string | null }
/** `key`: the active one. `keys`: every key of the person, older ones too. */
export interface MsgKeyState { user_id: string; key: MsgPublicKey | null; keys: MsgPublicKey[]; wraps: MsgStoredWrap[] }
export interface DeviceKey { keyId: string; privateKey: CryptoKey }

export type MessageKeysErrorCode =
  | "NOT_SUPPORTED"         // this browser can't do private chat (no WebCrypto, or not https)
  | "NOT_READY"             // called out of order (confirm before prepare; contact keys before loadDeviceKey found a key)
  | "STORAGE"               // this browser would not read or save the contact keys: nothing is trusted
  | "NOT_SET_UP"            // the person has no key yet
  | "CONFLICT"              // already set up or changed on another device or tab: reload the state
  | "PASSKEY_REQUIRED"      // confirm with a passkey sign-in (confirmWithPasskey), then call the same step again
  | "SIGNED_OUT" | "OFFLINE" | "RATE_LIMITED" | "SERVER"
  | "NO_PASSKEY"            // no passkey can open the messages: use the code
  | "PASSKEY_CANCELLED"     // the person closed the prompt, or it timed out
  | "PASSKEY_UNSUPPORTED";  // this browser or passkey can't do it: use the code
const TEXT: Record<MessageKeysErrorCode, string> = {
  NOT_SUPPORTED: "This browser can't open private chat.",
  NOT_READY: "Start again from the first step.",
  STORAGE: "This browser would not open its storage. Reload and try again.",
  NOT_SET_UP: "Private chat is not set up yet.",
  CONFLICT: "Private chat was set up or changed on another device. Reload to continue.",
  PASSKEY_REQUIRED: "Confirm with your passkey, then try again.",
  SIGNED_OUT: "Sign in again.",
  OFFLINE: "No connection. Check it and try again.",
  RATE_LIMITED: "Too many tries. Wait a minute and try again. If it still says this, try again tomorrow.",
  SERVER: "Private chat is unavailable right now. Try again.",
  NO_PASSKEY: "No passkey opens your messages. Use your recovery code.",
  PASSKEY_CANCELLED: "The passkey was not used. Try again or use your recovery code.",
  PASSKEY_UNSUPPORTED: "This passkey can't open messages here. Use your recovery code."
};
export class MessageKeysError extends Error {
  readonly code: MessageKeysErrorCode;
  constructor(code: MessageKeysErrorCode) { super(TEXT[code]); this.name = "MessageKeysError"; this.code = code; }
}
const fail = (code: MessageKeysErrorCode): never => { throw new MessageKeysError(code); };
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
function requireCrypto(): void { if (typeof crypto === "undefined" || (crypto as Partial<Crypto>).subtle === undefined) fail("NOT_SUPPORTED"); }

// ---------- device storage ----------
// A key belongs to a person in one business, and one sign-in can work in several, so a device may hold several keys of the
// same person. Keys and seen contacts are therefore filed under the person and then under the person's own key id.
const DATABASE = "bm-messages", KEYS = "keys", CONTACTS = "contacts";
/** `latest`: the active key id last named by the server. Its private key may be missing when only older ones could be opened. */
interface KeyRecord { userId: string; latest: string; keys: Record<string, CryptoKey> }
/** `seen`: every key id of this contact the person has accepted, old ones included. */
interface ContactKey { keyId: string; seen: string[] }
type ContactKeys = Record<string, ContactKey>;
interface ContactRecord { userId: string; byKey: Record<string, ContactKeys> }

/** Kept in this tab only: on a shared phone, or when the browser would not store the key. */
interface TabMemory { latest: string; keys: Map<string, CryptoKey>; contacts: Map<string, ContactKeys> }
const memory = new Map<string, TabMemory>();
let current: KeyOwner | null = null;
/** Counts sign-outs, so an unlock still running then does not put a key back. */
let signOuts = 0;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(KEYS, { keyPath: "userId" });
      request.result.createObjectStore(CONTACTS, { keyPath: "userId" });
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => { database.close(); };
      resolve(database);
    };
    request.onerror = () => { reject(new Error("storage")); };
    request.onblocked = () => { reject(new Error("storage")); };
  });
}
/** Runs one transaction and resolves only when it is committed. Opened each time, so cleared storage is noticed. */
async function transact<T>(store: string, mode: IDBTransactionMode, work: (objects: IDBObjectStore, give: (value: T) => void) => void): Promise<T | undefined> {
  const database = await openDatabase();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const transaction = database.transaction(store, mode); let result: T | undefined;
      transaction.oncomplete = () => { resolve(result); };
      transaction.onerror = () => { reject(new Error("storage")); };
      transaction.onabort = () => { reject(new Error("storage")); };
      work(transaction.objectStore(store), (value) => { result = value; });
    });
  } finally { database.close(); }
}
const usable = (key: unknown): key is CryptoKey => key instanceof CryptoKey && key.type === "private" && !key.extractable && key.algorithm.name === "ECDH" && key.usages.includes("deriveBits");
const readRecord = (userId: string) => transact<KeyRecord | undefined>(KEYS, "readonly", (objects, give) => {
  const request = objects.get(userId) as IDBRequest<KeyRecord | undefined>; request.onsuccess = () => { give(request.result); };
});
async function readKey(userId: string, keyId: string | undefined): Promise<DeviceKey | null> {
  const found = await readRecord(userId);
  const id = keyId ?? found?.latest, privateKey = id === undefined ? undefined : found?.keys[id];
  return id !== undefined && usable(privateKey) ? { keyId: id, privateKey } : null;
}
const remove = (store: string, userId: string) => transact<undefined>(store, "readwrite", (objects) => { objects.delete(userId); });

/** Keeps every opened key on this device, beside the ones already here. */
async function keep(state: MsgKeyState, opened: ReadonlyMap<string, CryptoKey>, sharedPhone: boolean, startedAt: number): Promise<UnlockResult> {
  const userId = state.user_id, latest = state.key?.key_id ?? fail("NOT_SET_UP"), own = new Set(state.keys.map((key) => key.key_id));
  const copies: [string, CryptoKey][] = [];
  for (const [keyId, key] of opened) copies.push([keyId, await toDeviceKey(key)]);
  // Accepted contacts carry over from the person's key used here before (they started again, on this device or another).
  const last = memory.get(userId)?.latest ?? await readRecord(userId).then((record) => record?.latest, () => undefined);
  const before = last !== undefined && last !== latest && own.has(last) ? await readContacts({ userId, keyId: last }).catch(() => undefined) : undefined;
  if (signOuts !== startedAt) return fail("NOT_READY");
  let stored = false;
  if (!sharedPhone) {
    try {
      await transact<undefined>(KEYS, "readwrite", (objects) => {
        const request = objects.get(userId) as IDBRequest<KeyRecord | undefined>;
        request.onsuccess = () => { objects.put({ userId, latest, keys: { ...request.result?.keys, ...Object.fromEntries(copies) } } satisfies KeyRecord); };
      });
      for (const [keyId] of copies) memory.get(userId)?.keys.delete(keyId);
      stored = true;
    } catch { /* private window, full or blocked storage: this tab only; the code or passkey opens it again */ }
  }
  if (!stored) {
    const tab = memory.get(userId) ?? { latest, keys: new Map<string, CryptoKey>(), contacts: new Map<string, ContactKeys>() };
    tab.latest = latest; for (const [keyId, key] of copies) tab.keys.set(keyId, key);
    memory.set(userId, tab);
    // "This is a shared phone" also takes away what an earlier choice left here.
    if (sharedPhone) { await remove(KEYS, userId).catch(() => undefined); await remove(CONTACTS, userId).catch(() => undefined); }
  }
  const active = opened.has(latest);
  if (active) {
    current = { userId, keyId: latest };
    if (before !== undefined) await changeContacts(current, (contacts) => ({ ...before, ...contacts })).catch(() => undefined);
  }
  return { opened: [...opened.keys()], active, stored };
}

/**
 * This device's key, or null when it has to be unlocked (new device, cleared storage, or a shared phone's tab was closed).
 * Pass the active key id the server names (`home.key.key_id`): null then also means the person started again elsewhere, or
 * works in another business whose key is not on this device yet. Without a key id: the last one used.
 */
export async function loadDeviceKey(userId: string, keyId?: string): Promise<DeviceKey | null> {
  const tab = memory.get(userId), id = keyId ?? tab?.latest, held = id === undefined ? undefined : tab?.keys.get(id);
  const found = id !== undefined && held !== undefined ? { keyId: id, privateKey: held } : await readKey(userId, keyId).catch(() => null);
  current = found === null ? null : { userId, keyId: found.keyId };
  return found;
}
/**
 * The person's own key that one message was made with (pass the envelope's two key ids), or null. After "Start again" a device
 * that still has the older key can go on reading the older messages; other devices can't.
 */
export async function deviceKeyFor(userId: string, keyIds: readonly string[]): Promise<DeviceKey | null> {
  for (const keyId of keyIds) {
    const held = memory.get(userId)?.keys.get(keyId);
    const found = held === undefined ? await readKey(userId, keyId).catch(() => null) : { keyId, privateKey: held };
    if (found !== null) return found;
  }
  return null;
}
/**
 * Every private key of the person on this device, by key id, for reading older messages. Only keys in here count as the
 * person's own: a key the server lists as theirs but that this device can't use never makes a message theirs.
 */
export async function loadDeviceKeys(userId: string): Promise<ReadonlyMap<string, CryptoKey>> {
  const record = await readRecord(userId).catch(() => undefined);
  return new Map([...Object.entries(record?.keys ?? {}).filter(([, key]) => usable(key)), ...(memory.get(userId)?.keys ?? [])]);
}
/** Is this key held by the tab alone (a shared phone, or a browser that would not store it)? Then unsent words are not stored either. */
export function onlyInThisTab(userId: string, keyId: string): boolean { return memory.get(userId)?.keys.has(keyId) ?? false; }
/** For sign-out: drops every key and contact held in this tab's memory, for everyone, at once. Stored keys stay. */
export function forgetSharedPhoneKeys(): void { memory.clear(); current = null; signOuts += 1; }
/** Removes everything about private chat for this person from this device, and every key in this tab's memory. */
export async function forgetDevice(userId: string): Promise<void> {
  forgetSharedPhoneKeys();
  await remove(KEYS, userId).catch(() => undefined);
  await remove(CONTACTS, userId).catch(() => undefined);
}

// ---------- server ----------
async function call(path: string, method: "GET" | "POST" | "PUT", body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, { method, cache: "no-store", credentials: "same-origin",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  } catch { return fail("OFFLINE"); }
  if (response.ok) return await response.json().catch(() => fail("SERVER")) as unknown;
  if (response.status === 403) {
    const refusal: unknown = await response.json().catch(() => null);
    return fail(isObject(refusal) && refusal.code === "PASSKEY_REQUIRED" ? "PASSKEY_REQUIRED" : "SERVER");
  }
  return fail(response.status === 401 ? "SIGNED_OUT" : response.status === 409 ? "CONFLICT" : response.status === 429 ? "RATE_LIMITED" : "SERVER");
}
/** Checks the server's answer before any of it is used: it is this person's, and each key id is the key's own hash. */
async function checkedState(value: unknown, userId: string): Promise<MsgKeyState> {
  if (!isObject(value) || value.user_id !== userId || !Array.isArray(value.wraps) || !Array.isArray(value.keys)) return fail("SERVER");
  const wraps = value.wraps.filter((wrap): wrap is MsgStoredWrap => isObject(wrap) && (wrap.kind === "recovery" || wrap.kind === "passkey") && typeof wrap.key_id === "string"
    && typeof wrap.salt === "string" && typeof wrap.iv === "string" && typeof wrap.wrapped === "string");
  const checked = async (key: unknown): Promise<MsgPublicKey> => {
    if (!isObject(key) || typeof key.key_id !== "string" || typeof key.public_key !== "string") return fail("SERVER");
    await importPublicKey(key.public_key, key.key_id);
    return key as unknown as MsgPublicKey;
  };
  const keys: MsgPublicKey[] = [];
  for (const key of value.keys as unknown[]) keys.push(await checked(key));
  return { user_id: userId, key: value.key === null ? null : await checked(value.key), keys, wraps };
}
const KEYS_PATH = "/api/v1/messages/keys";
export async function serverKeyState(userId: string): Promise<MsgKeyState> {
  requireCrypto();
  return await checkedState(await call(KEYS_PATH, "GET"), userId);
}
async function stateWithKey(userId: string): Promise<{ state: MsgKeyState; ids: KeyOwner }> {
  const state = await serverKeyState(userId);
  return state.key === null ? fail("NOT_SET_UP") : { state, ids: { userId, keyId: state.key.key_id } };
}

// ---------- passkey (WebAuthn PRF) ----------
interface AccountPasskeys { rpId: string | undefined; credentials: { id: string; transports: AuthenticatorTransport[] }[] }
/** The person's own passkeys. Same read the "confirm with your passkey" sign-in uses; its challenge is not used here. */
async function accountPasskeys(): Promise<AccountPasskeys> {
  const value = await call("/api/auth/passkey/generate-authenticate-options", "GET");
  if (!isObject(value)) return fail("SERVER");
  const listed: unknown[] = Array.isArray(value.allowCredentials) ? value.allowCredentials : [];
  return {
    rpId: typeof value.rpId === "string" ? value.rpId : undefined,
    credentials: listed.flatMap((item) => {
      if (!isObject(item) || typeof item.id !== "string") return [];
      try { fromBase64Url(item.id, 1, 1023); } catch { return []; }
      return [{ id: item.id, transports: Array.isArray(item.transports) ? item.transports.filter((name): name is AuthenticatorTransport => typeof name === "string") : [] }];
    })
  };
}
/**
 * Asks one of these passkeys for its secret bytes, for up to two salts each (one touch gives at most two). Everything stays
 * in the browser: the signed answer, which also carries these bytes, is thrown away and must never be sent anywhere.
 */
async function passkeySecrets(passkeys: AccountPasskeys, salts: ReadonlyMap<string, readonly string[]>): Promise<{ credentialId: string; secrets: ReadonlyMap<string, Bytes> }> {
  const allowed = passkeys.credentials.filter((credential) => (salts.get(credential.id)?.length ?? 0) > 0);
  if (allowed.length === 0) return fail("NO_PASSKEY");
  if (typeof PublicKeyCredential === "undefined" || typeof (navigator as Partial<Navigator>).credentials?.get !== "function") return fail("PASSKEY_UNSUPPORTED");
  const asked = allowed.map((credential): AuthenticationExtensionsPRFValues => {
    const [first, second] = salts.get(credential.id) ?? [];
    return { first: fromBase64Url(first, 32), ...(second === undefined ? {} : { second: fromBase64Url(second, 32) }) };
  });
  const same = new Set(allowed.map((credential) => (salts.get(credential.id) ?? []).slice(0, 2).join("|"))).size === 1, [values] = asked;
  // The same salts for all of them: the plain form, which more browsers handle. Otherwise each passkey gets its own.
  const prf: AuthenticationExtensionsPRFInputs = same && values !== undefined ? { eval: values }
    : { evalByCredential: Object.fromEntries(allowed.flatMap((credential, index) => { const own = asked[index]; return own === undefined ? [] : [[credential.id, own] as const]; })) };
  let answer: Credential | null;
  try {
    answer = await navigator.credentials.get({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)), userVerification: "required", timeout: 120_000,
      ...(passkeys.rpId === undefined ? {} : { rpId: passkeys.rpId }),
      allowCredentials: allowed.map((credential) => ({ type: "public-key", id: fromBase64Url(credential.id, 1, 1023), ...(credential.transports.length === 0 ? {} : { transports: credential.transports }) })),
      extensions: { prf }
    } });
  } catch (error) {
    const name = isObject(error) || error instanceof Error ? (error as { name?: unknown }).name : undefined;
    return fail(name === "NotAllowedError" || name === "AbortError" ? "PASSKEY_CANCELLED" : "PASSKEY_UNSUPPORTED");
  }
  if (answer === null) return fail("PASSKEY_CANCELLED");
  const credential = answer as PublicKeyCredential, credentialId = toBase64Url(new Uint8Array(credential.rawId));
  const results = credential.getClientExtensionResults().prf?.results, secrets = new Map<string, Bytes>();
  for (const [index, salt] of (salts.get(credentialId) ?? []).slice(0, 2).entries()) {
    const result = index === 0 ? results?.first : results?.second; if (result === undefined) continue;
    const secret = new Uint8Array(ArrayBuffer.isView(result) ? new Uint8Array(result.buffer, result.byteOffset, result.byteLength) : new Uint8Array(result));
    if (secret.length === 32) secrets.set(salt, secret);
  }
  return secrets.size > 0 ? { credentialId, secrets } : fail("PASSKEY_UNSUPPORTED");
}
/** Whether to offer the passkey. Only a real try tells for sure; when it can't, the calls answer PASSKEY_UNSUPPORTED. */
export async function passkeyUnlockSupported(): Promise<boolean> {
  if (typeof PublicKeyCredential === "undefined" || typeof (navigator as Partial<Navigator>).credentials?.get !== "function") return false;
  const api = PublicKeyCredential as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>>; isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean> };
  try {
    const known = (await api.getClientCapabilities?.())?.["extension:prf"];
    if (known !== undefined) return known;
  } catch { /* ask the older question */ }
  try { return await api.isUserVerifyingPlatformAuthenticatorAvailable?.() ?? false; } catch { return false; }
}

// ---------- setup, unlock, replace ----------
/** `stored: false`: only until this tab closes (shared phone, or the browser would not store it). */
export interface SetupResult { keyId: string; stored: boolean }
/**
 * `opened`: the key ids this code or passkey opened. `active: false`: only older keys (an older code): older messages can be
 * read here, but the current key is still locked, so ask for the newer code before sending.
 */
export interface UnlockResult { opened: string[]; active: boolean; stored: boolean }
export type PasskeyOutcome = "added" | "not_asked" | "none" | "cancelled" | "not_supported";
export interface PrivateChatSetup {
  /** Makes the key and the code. Nothing is sent or stored yet. Call it from a tap: with a passkey it opens the passkey prompt. */
  prepare(): Promise<{ code: string; passkey: PasskeyOutcome }>;
  /** After the person typed two groups back. Safe to call again after OFFLINE, SERVER or PASSKEY_REQUIRED. On CONFLICT reload the state. */
  confirm(): Promise<SetupResult>;
}
export interface SetupOptions { userId: string; sharedPhone: boolean; usePasskey: boolean }

async function addedPasskey(key: CryptoKey, ids: KeyOwner, passkeys: AccountPasskeys, kept: readonly MsgStoredWrap[]): Promise<MsgWrap> {
  // A passkey that already opens an older key keeps its salt, so one touch opens them all. Each copy still has its own HKDF salt.
  const fresh = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const saltOf = (id: string) => kept.find((wrap) => wrap.kind === "passkey" && wrap.credential_id === id && wrap.prf_salt !== null)?.prf_salt ?? fresh;
  const salts = new Map(passkeys.credentials.map((credential) => [credential.id, [saltOf(credential.id)]]));
  const { credentialId, secrets } = await passkeySecrets(passkeys, salts), [found] = secrets;
  if (found === undefined) return fail("PASSKEY_UNSUPPORTED");
  try { return await wrapWithPrf(key, found[1], found[0], credentialId, ids); } finally { found[1].fill(0); }
}
const outcomeOf = (error: unknown): PasskeyOutcome =>
  error instanceof MessageKeysError ? error.code === "NO_PASSKEY" ? "none" : error.code === "PASSKEY_CANCELLED" ? "cancelled" : "not_supported" : "not_supported";

function newKeySetup(options: SetupOptions, startingAgain: boolean): PrivateChatSetup {
  const { userId, sharedPhone, usePasskey } = options;
  let pending: { keyId: string; publicKey: string; privateKey: CryptoKey; wraps: MsgWrap[]; replaces: string | null } | null = null;
  return {
    async prepare() {
      pending = null;
      const [state, passkeys] = await Promise.all([serverKeyState(userId), usePasskey ? accountPasskeys().catch(() => null) : null]);
      if (state.key !== null && !startingAgain) return fail("CONFLICT");
      const made = await generateAccountKey(), ids = { userId, keyId: made.keyId }, code = newRecoveryCode();
      const wraps = [await wrapWithCode(made.privateKey, code, ids)];
      let passkey: PasskeyOutcome = "not_asked";
      if (usePasskey) {
        // The code always exists, so a passkey that can't help never stops setup.
        try { wraps.push(passkeys === null ? fail("PASSKEY_UNSUPPORTED") : await addedPasskey(made.privateKey, ids, passkeys, state.wraps)); passkey = "added"; } catch (error) { passkey = outcomeOf(error); }
      }
      pending = { ...made, wraps, replaces: state.key?.key_id ?? null };
      return { code, passkey };
    },
    async confirm() {
      const mine = pending, startedAt = signOuts; if (mine === null) return fail("NOT_READY");
      let state: MsgKeyState;
      try {
        state = await checkedState(await call(KEYS_PATH, "POST", { key_id: mine.keyId, public_key: mine.publicKey, wraps: mine.wraps, replaces: mine.replaces }), userId);
        if (state.key?.key_id !== mine.keyId) return fail("CONFLICT");
      } catch (error) {
        // The answer may have been lost after the server saved it (or this is a second try): ask what it has now.
        const now = await serverKeyState(userId).catch(() => null);
        if (now === null || now.key?.key_id !== mine.keyId) {
          // Another device or tab won. Its key stays; ours was never used.
          if (error instanceof MessageKeysError && error.code === "CONFLICT") pending = null;
          throw error;
        }
        state = now;
      }
      const { stored } = await keep(state, new Map([[mine.keyId, mine.privateKey]]), sharedPhone, startedAt);
      pending = null;
      return { keyId: mine.keyId, stored };
    }
  };
}
/** First setup. If the person already has a key anywhere, prepare() or confirm() answers CONFLICT: reload and unlock instead. */
export function setUpPrivateChat(options: SetupOptions): PrivateChatSetup { return newKeySetup(options, false); }
/**
 * Every device, passkey and the code are lost: a new key. Older private messages stay unreadable, except where an older key is
 * still on a device (it stays there) or an older code turns up later (unlockWithCode takes it).
 */
export function startAgain(options: SetupOptions): PrivateChatSetup { return newKeySetup(options, true); }

interface Opened { state: MsgKeyState; ids: KeyOwner; keys: Map<string, CryptoKey> }
/** Tries each kept copy; each opens only for its own key id. Copies that don't open belong to another code or passkey. */
async function openAll(wraps: readonly MsgStoredWrap[], open: (wrap: MsgStoredWrap) => Promise<CryptoKey> | null): Promise<Map<string, CryptoKey>> {
  const keys = new Map<string, CryptoKey>();
  for (const wrap of wraps) {
    if (keys.has(wrap.key_id)) continue;
    try { const key = await open(wrap); if (key !== null) keys.set(wrap.key_id, key); } catch { /* not this one */ }
  }
  return keys;
}
async function openWithCode(userId: string, code: string): Promise<Opened> {
  if (normalizeRecoveryCode(code) === null) throw new MessageCryptoError("WRONG_SECRET");
  const { state, ids } = await stateWithKey(userId);
  const keys = await openAll(state.wraps.filter((wrap) => wrap.kind === "recovery"), (wrap) => unwrapWithCode(wrap, code, { userId, keyId: wrap.key_id }));
  if (keys.size === 0) throw new MessageCryptoError("WRONG_SECRET");
  return { state, ids, keys };
}
async function openWithPasskey(userId: string): Promise<Opened> {
  requireCrypto();
  const [{ state, ids }, passkeys] = await Promise.all([stateWithKey(userId), accountPasskeys()]);
  // One touch answers for two salts at most: the current key's copy first, then the oldest, which nobody who came later could have
  // written. Copies added by a stolen session can therefore not hide the real one; the rest are asked for with another touch.
  const mine = state.wraps.filter((wrap) => wrap.kind === "passkey" && wrap.credential_id !== null && wrap.prf_salt !== null)
    .sort((a, b) => Number(b.key_id === ids.keyId && b.retired_at === null) - Number(a.key_id === ids.keyId && a.retired_at === null) || Date.parse(a.retired_at ?? "9999-01-01") - Date.parse(b.retired_at ?? "9999-01-01"));
  const salts = new Map<string, string[]>();
  for (const wrap of mine) if (wrap.credential_id !== null && wrap.prf_salt !== null) salts.set(wrap.credential_id, [...new Set([...(salts.get(wrap.credential_id) ?? []), wrap.prf_salt])]);
  const most = Math.max(0, ...[...salts.values()].map((list) => list.length));
  let keys = new Map<string, CryptoKey>();
  for (let from = 0; from === 0 || (keys.size === 0 && from < most); from += 2) {
    const { credentialId, secrets } = await passkeySecrets(passkeys, new Map([...salts].map(([id, list]) => [id, list.slice(from, from + 2)])));
    keys = await openAll(mine.filter((wrap) => wrap.credential_id === credentialId), (wrap) => {
      const prf = secrets.get(wrap.prf_salt ?? ""); return prf === undefined ? null : unwrapWithPrf(wrap, prf, { userId, keyId: wrap.key_id });
    });
    for (const prf of secrets.values()) prf.fill(0);
  }
  // Some passkeys give other bytes on another device. The code still works, so say that and not "wrong code".
  return keys.size === 0 ? fail("PASSKEY_UNSUPPORTED") : { state, ids, keys };
}
/** The current code opens the current key; an older code opens the older keys it was made for. None: MessageCryptoError "WRONG_SECRET". */
export async function unlockWithCode(code: string, options: { userId: string; sharedPhone: boolean }): Promise<UnlockResult> {
  const startedAt = signOuts, { state, keys } = await openWithCode(options.userId, code);
  return await keep(state, keys, options.sharedPhone, startedAt);
}
export async function unlockWithPasskey(options: { userId: string; sharedPhone: boolean }): Promise<UnlockResult> {
  const startedAt = signOuts, { state, keys } = await openWithPasskey(options.userId);
  return await keep(state, keys, options.sharedPhone, startedAt);
}

async function putWrap(ids: KeyOwner, wrap: MsgWrap): Promise<void> {
  const saved = (state: MsgKeyState | null) => state?.key?.key_id === ids.keyId && state.wraps.some((item) => item.key_id === ids.keyId && item.retired_at === null && item.kind === wrap.kind && item.wrapped === wrap.wrapped);
  try {
    if (!saved(await checkedState(await call(`${KEYS_PATH}/${ids.keyId}/wraps`, "PUT", wrap), ids.userId))) fail("CONFLICT");
  } catch (error) { if (!saved(await serverKeyState(ids.userId).catch(() => null))) throw error; }
}
/** How the person proves they can open their messages now: this device's own copy can't be read out to wrap it again. */
export type CurrentAccess = { code: string } | { passkey: true };
/** A new code for the same key. The server keeps the old copy for a while (a stolen session must not destroy it), so the old code still opens it. Same two steps as setup. */
export function replaceRecoveryCode(options: { userId: string; current: CurrentAccess }): { prepare(): Promise<{ code: string }>; confirm(): Promise<void> } {
  let pending: { ids: KeyOwner; wrap: MsgWrap } | null = null;
  return {
    async prepare() {
      pending = null;
      const { keys, ids } = "code" in options.current ? await openWithCode(options.userId, options.current.code) : await openWithPasskey(options.userId);
      const key = keys.get(ids.keyId); if (key === undefined) throw new MessageCryptoError("WRONG_SECRET"); // an older code
      const code = newRecoveryCode();
      pending = { ids, wrap: await wrapWithCode(key, code, ids) };
      return { code };
    },
    async confirm() {
      if (pending === null) return fail("NOT_READY");
      await putWrap(pending.ids, pending.wrap);
      pending = null;
    }
  };
}
/** Lets a passkey of this person open the messages too, for example on a new phone after using the code. */
export async function addPasskeyUnlock(options: { userId: string; code: string }): Promise<void> {
  const [{ state, keys, ids }, passkeys] = await Promise.all([openWithCode(options.userId, options.code), accountPasskeys()]);
  const key = keys.get(ids.keyId); if (key === undefined) throw new MessageCryptoError("WRONG_SECRET");
  await putWrap(ids, await addedPasskey(key, ids, passkeys, state.wraps));
}

// ---------- contact keys seen on this device ----------
const requireKey = (): KeyOwner => current ?? fail("NOT_READY");
const inTab = (ids: KeyOwner): TabMemory | undefined => { const tab = memory.get(ids.userId); return tab?.keys.has(ids.keyId) === true ? tab : undefined; };
async function readContacts(ids: KeyOwner): Promise<ContactKeys> {
  const tab = inTab(ids);
  if (tab !== undefined) return tab.contacts.get(ids.keyId) ?? {};
  const found = await transact<ContactRecord | undefined>(CONTACTS, "readonly", (objects, give) => {
    const request = objects.get(ids.userId) as IDBRequest<ContactRecord | undefined>; request.onsuccess = () => { give(request.result); };
  }).catch(() => fail("STORAGE")); // never "nothing seen yet": that would trust a changed key
  return found?.byKey[ids.keyId] ?? {};
}
/** Reads and writes in one step, so two tabs never lose each other's change. */
async function changeContacts(ids: KeyOwner, change: (contacts: ContactKeys) => ContactKeys): Promise<void> {
  const tab = inTab(ids);
  if (tab !== undefined) { tab.contacts.set(ids.keyId, change(tab.contacts.get(ids.keyId) ?? {})); return; }
  await transact<undefined>(CONTACTS, "readwrite", (objects) => {
    const request = objects.get(ids.userId) as IDBRequest<ContactRecord | undefined>;
    request.onsuccess = () => { objects.put({ userId: ids.userId, byKey: { ...request.result?.byKey, [ids.keyId]: change(request.result?.byKey[ids.keyId] ?? {}) } } satisfies ContactRecord); };
  }).catch(() => fail("STORAGE"));
}

/** The key id this device last accepted for this contact, or null the first time. Call loadDeviceKey first. */
export async function knownKey(contactUserId: string): Promise<string | null> {
  return (await readContacts(requireKey()))[contactUserId]?.keyId ?? null;
}
const accept = async (contactUserId: string, keyId: string, also: readonly string[]): Promise<void> => {
  const ids = requireKey();
  if (![keyId, ...also].every((id) => /^[0-9a-f]{64}$/u.test(id))) throw new MessageCryptoError("BAD_INPUT");
  await changeContacts(ids, (contacts) => ({ ...contacts, [contactUserId]: { keyId, seen: [...new Set([...(contacts[contactUserId]?.seen ?? []), ...also, keyId])] } }));
};
/** Accepts this one key as the contact's current key. */
export async function rememberKey(contactUserId: string, keyId: string): Promise<void> { await accept(contactUserId, keyId, []); }
export interface ContactKeyCheck {
  /** "first": nothing seen before, now remembered. "changed": the current key is new: stop sending until the person continues (acceptContactKeys). "none": no current key. */
  state: "first" | "same" | "changed" | "none";
  /** Keys this device never accepted. Never show a message made with one as this contact's, or as the person's own to them. */
  untrusted: string[];
}
/**
 * Checks what the server says this contact's keys are (`keys.theirs`). Only the current key can be "changed" and accepted. An
 * older key first heard of later is never trusted: someone with the database could make one up and write messages in the
 * contact's name with it, so the person is not asked about it either.
 */
export async function checkContactKeys(contactUserId: string, theirs: readonly MsgPublicKey[]): Promise<ContactKeyCheck> {
  for (const key of theirs) await importPublicKey(key.public_key, key.key_id);
  const known = (await readContacts(requireKey()))[contactUserId], active = theirs.find((key) => key.active)?.key_id, all = theirs.map((key) => key.key_id);
  if (known === undefined) {
    if (active === undefined) return { state: "none", untrusted: all };
    await accept(contactUserId, active, all);
    return { state: "first", untrusted: [] };
  }
  return { state: active === undefined ? "none" : active === known.keyId ? "same" : "changed", untrusted: all.filter((id) => !known.seen.includes(id)) };
}
/** The person tapped Continue: the current key counts as this contact's. Older keys never accepted here stay untrusted. */
export async function acceptContactKeys(contactUserId: string, theirs: readonly MsgPublicKey[]): Promise<void> {
  const active = theirs.find((key) => key.active)?.key_id;
  if (active !== undefined) await rememberKey(contactUserId, active);
}
