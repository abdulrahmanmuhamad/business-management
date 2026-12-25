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
export interface MsgKeyState { user_id: string; key: MsgPublicKey | null; wraps: MsgWrap[] }
export interface DeviceKey { keyId: string; privateKey: CryptoKey }

export type MessageKeysErrorCode =
  | "NOT_SUPPORTED"         // this browser can't do private chat (no WebCrypto, or not https)
  | "NOT_READY"             // called out of order (confirm before prepare; contact keys before loadDeviceKey found a key)
  | "STORAGE"               // this browser would not read or save the contact keys: nothing is trusted
  | "NOT_SET_UP"            // the person has no key yet
  | "CONFLICT"              // already set up or changed on another device or tab: reload the state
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
  SIGNED_OUT: "Sign in again.",
  OFFLINE: "No connection. Check it and try again.",
  RATE_LIMITED: "Too many tries. Wait a minute and try again.",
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
interface KeyRecord { userId: string; latest: string; keys: Record<string, CryptoKey> }
/** `seen`: every key id of this contact the person has accepted, old ones included. */
interface ContactKey { keyId: string; seen: string[] }
type ContactKeys = Record<string, ContactKey>;
interface ContactRecord { userId: string; byKey: Record<string, ContactKeys> }

/** Kept in this tab only: on a shared phone, or when the browser would not store the key. */
interface TabMemory { latest: string; keys: Map<string, CryptoKey>; contacts: Map<string, ContactKeys> }
const memory = new Map<string, TabMemory>();
let current: KeyOwner | null = null;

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
async function readKey(userId: string, keyId: string | undefined): Promise<DeviceKey | null> {
  const found = await transact<KeyRecord | undefined>(KEYS, "readonly", (objects, give) => {
    const request = objects.get(userId) as IDBRequest<KeyRecord | undefined>; request.onsuccess = () => { give(request.result); };
  });
  const id = keyId ?? found?.latest, privateKey = id === undefined ? undefined : found?.keys[id];
  return id !== undefined && usable(privateKey) ? { keyId: id, privateKey } : null;
}
const remove = (store: string, userId: string) => transact<undefined>(store, "readwrite", (objects) => { objects.delete(userId); });

/** Keeps the key on this device. `replaced`: the person's own older key, whose accepted contacts carry over. */
async function keep(ids: KeyOwner, extractable: CryptoKey, sharedPhone: boolean, replaced: string | null = null): Promise<UnlockResult> {
  const { userId, keyId } = ids, privateKey = await toDeviceKey(extractable), before = replaced === null ? undefined : await readContacts({ userId, keyId: replaced }).catch(() => undefined);
  let stored = false;
  if (!sharedPhone) {
    try {
      await transact<undefined>(KEYS, "readwrite", (objects) => {
        const request = objects.get(userId) as IDBRequest<KeyRecord | undefined>;
        request.onsuccess = () => { objects.put({ userId, latest: keyId, keys: { ...request.result?.keys, [keyId]: privateKey } } satisfies KeyRecord); };
      });
      memory.get(userId)?.keys.delete(keyId);
      stored = true;
    } catch { /* private window, full or blocked storage: this tab only; the code or passkey opens it again */ }
  }
  if (!stored) {
    const tab = memory.get(userId) ?? { latest: keyId, keys: new Map<string, CryptoKey>(), contacts: new Map<string, ContactKeys>() };
    tab.latest = keyId; tab.keys.set(keyId, privateKey); memory.set(userId, tab);
    // "This is a shared phone" also takes away what an earlier choice left here.
    if (sharedPhone) { await remove(KEYS, userId).catch(() => undefined); await remove(CONTACTS, userId).catch(() => undefined); }
  }
  current = ids;
  if (before !== undefined) await changeContacts(ids, (contacts) => ({ ...before, ...contacts })).catch(() => undefined);
  return { keyId, stored };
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
/** Removes everything about private chat for this person from this device (sign out on a shared phone, "Forget this device"). */
export async function forgetDevice(userId: string): Promise<void> {
  memory.delete(userId);
  if (current?.userId === userId) current = null;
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
  return fail(response.status === 401 ? "SIGNED_OUT" : response.status === 409 ? "CONFLICT" : response.status === 429 ? "RATE_LIMITED" : "SERVER");
}
/** Checks the server's answer before any of it is used: it is this person's, and the key id is the key's own hash. */
async function checkedState(value: unknown, userId: string): Promise<MsgKeyState> {
  if (!isObject(value) || value.user_id !== userId || !Array.isArray(value.wraps)) return fail("SERVER");
  const wraps = value.wraps.filter((wrap): wrap is MsgWrap => isObject(wrap) && (wrap.kind === "recovery" || wrap.kind === "passkey")
    && typeof wrap.salt === "string" && typeof wrap.iv === "string" && typeof wrap.wrapped === "string");
  if (value.key === null) return { user_id: userId, key: null, wraps };
  if (!isObject(value.key) || typeof value.key.key_id !== "string" || typeof value.key.public_key !== "string") return fail("SERVER");
  await importPublicKey(value.key.public_key, value.key.key_id);
  return { user_id: userId, key: value.key as unknown as MsgPublicKey, wraps };
}
const KEYS_PATH = "/api/v1/messages/keys";
export async function serverKeyState(userId: string): Promise<MsgKeyState> {
  requireCrypto();
  return await checkedState(await call(KEYS_PATH, "GET"), userId);
}
async function stateWithKey(userId: string): Promise<{ ids: KeyOwner; wraps: MsgWrap[] }> {
  const state = await serverKeyState(userId);
  return state.key === null ? fail("NOT_SET_UP") : { ids: { userId, keyId: state.key.key_id }, wraps: state.wraps };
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
/** Asks one of these passkeys for its secret bytes. Everything stays in the browser; the signed answer is thrown away. */
async function passkeySecret(passkeys: AccountPasskeys, salts: ReadonlyMap<string, string>): Promise<{ credentialId: string; prf: Bytes }> {
  const allowed = passkeys.credentials.filter((credential) => salts.has(credential.id));
  if (allowed.length === 0) return fail("NO_PASSKEY");
  if (typeof PublicKeyCredential === "undefined" || typeof (navigator as Partial<Navigator>).credentials?.get !== "function") return fail("PASSKEY_UNSUPPORTED");
  const values = allowed.map((credential) => fromBase64Url(salts.get(credential.id), 32)), distinct = new Set(allowed.map((credential) => salts.get(credential.id)));
  const [first] = values; if (first === undefined) return fail("NO_PASSKEY");
  // One salt for all of them: the plain form, which more browsers handle. Otherwise each passkey gets its own.
  const prf: AuthenticationExtensionsPRFInputs = distinct.size === 1 ? { eval: { first } }
    : { evalByCredential: Object.fromEntries(allowed.map((credential, index) => [credential.id, { first: values[index] ?? first }])) };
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
  const result = credential.getClientExtensionResults().prf?.results?.first;
  if (result === undefined || !salts.has(credentialId)) return fail("PASSKEY_UNSUPPORTED");
  const secret = ArrayBuffer.isView(result) ? new Uint8Array(result.buffer, result.byteOffset, result.byteLength) : new Uint8Array(result);
  return secret.length === 32 ? { credentialId, prf: new Uint8Array(secret) } : fail("PASSKEY_UNSUPPORTED");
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
export interface UnlockResult { keyId: string; /** false: only until this tab closes (shared phone, or the browser would not store it). */ stored: boolean }
export type PasskeyOutcome = "added" | "not_asked" | "none" | "cancelled" | "not_supported";
export interface PrivateChatSetup {
  /** Makes the key and the code. Nothing is sent or stored yet. Call it from a tap: with a passkey it opens the passkey prompt. */
  prepare(): Promise<{ code: string; passkey: PasskeyOutcome }>;
  /** After the person typed two groups back. Safe to call again after OFFLINE or SERVER. On CONFLICT reload the state. */
  confirm(): Promise<UnlockResult>;
}
export interface SetupOptions { userId: string; sharedPhone: boolean; usePasskey: boolean }

async function addedPasskey(key: CryptoKey, ids: KeyOwner, passkeys: AccountPasskeys): Promise<MsgWrap> {
  const salt = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const { credentialId, prf } = await passkeySecret(passkeys, new Map(passkeys.credentials.map((credential) => [credential.id, salt])));
  try { return await wrapWithPrf(key, prf, salt, credentialId, ids); } finally { prf.fill(0); }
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
        try { wraps.push(passkeys === null ? fail("PASSKEY_UNSUPPORTED") : await addedPasskey(made.privateKey, ids, passkeys)); passkey = "added"; } catch (error) { passkey = outcomeOf(error); }
      }
      pending = { ...made, wraps, replaces: state.key?.key_id ?? null };
      return { code, passkey };
    },
    async confirm() {
      const mine = pending; if (mine === null) return fail("NOT_READY");
      try {
        const state = await checkedState(await call(KEYS_PATH, "POST", { key_id: mine.keyId, public_key: mine.publicKey, wraps: mine.wraps, replaces: mine.replaces }), userId);
        if (state.key?.key_id !== mine.keyId) return fail("CONFLICT");
      } catch (error) {
        // The answer may have been lost after the server saved it (or this is a second try): ask what it has now.
        const now = await serverKeyState(userId).catch(() => null);
        if (now?.key?.key_id !== mine.keyId) {
          // Another device or tab won. Its key stays; ours was never used.
          if (error instanceof MessageKeysError && error.code === "CONFLICT") pending = null;
          throw error;
        }
      }
      const kept = await keep({ userId, keyId: mine.keyId }, mine.privateKey, sharedPhone, mine.replaces);
      pending = null;
      return kept;
    }
  };
}
/** First setup. If the person already has a key anywhere, prepare() or confirm() answers CONFLICT: reload and unlock instead. */
export function setUpPrivateChat(options: SetupOptions): PrivateChatSetup { return newKeySetup(options, false); }
/** Every device, passkey and the code are lost: a new key. Older private messages stay unreadable for this person. */
export function startAgain(options: SetupOptions): PrivateChatSetup { return newKeySetup(options, true); }

async function openWithCode(userId: string, code: string): Promise<{ key: CryptoKey; ids: KeyOwner }> {
  if (normalizeRecoveryCode(code) === null) throw new MessageCryptoError("WRONG_SECRET");
  const { ids, wraps } = await stateWithKey(userId), wrap = wraps.find((item) => item.kind === "recovery");
  return wrap === undefined ? fail("SERVER") : { key: await unwrapWithCode(wrap, code, ids), ids };
}
async function openWithPasskey(userId: string): Promise<{ key: CryptoKey; ids: KeyOwner }> {
  requireCrypto();
  const [{ ids, wraps }, passkeys] = await Promise.all([stateWithKey(userId), accountPasskeys()]);
  const mine = wraps.filter((wrap) => wrap.kind === "passkey" && wrap.credential_id !== null && wrap.prf_salt !== null);
  const { credentialId, prf } = await passkeySecret(passkeys, new Map(mine.map((wrap) => [wrap.credential_id ?? "", wrap.prf_salt ?? ""])));
  const wrap = mine.find((item) => item.credential_id === credentialId);
  if (wrap === undefined) return fail("PASSKEY_UNSUPPORTED");
  // Some passkeys give other bytes on another device. The code still works, so say that and not "wrong code".
  try { return { key: await unwrapWithPrf(wrap, prf, ids), ids }; } catch { return fail("PASSKEY_UNSUPPORTED"); } finally { prf.fill(0); }
}
/** A wrong code throws MessageCryptoError "WRONG_SECRET". */
export async function unlockWithCode(code: string, options: { userId: string; sharedPhone: boolean }): Promise<UnlockResult> {
  const { key, ids } = await openWithCode(options.userId, code);
  return await keep(ids, key, options.sharedPhone);
}
export async function unlockWithPasskey(options: { userId: string; sharedPhone: boolean }): Promise<UnlockResult> {
  const { key, ids } = await openWithPasskey(options.userId);
  return await keep(ids, key, options.sharedPhone);
}

async function putWrap(ids: KeyOwner, wrap: MsgWrap): Promise<void> {
  const saved = (state: MsgKeyState | null) => state?.key?.key_id === ids.keyId && state.wraps.some((item) => item.kind === wrap.kind && item.wrapped === wrap.wrapped);
  try {
    if (!saved(await checkedState(await call(`${KEYS_PATH}/${ids.keyId}/wraps`, "PUT", wrap), ids.userId))) fail("CONFLICT");
  } catch (error) { if (!saved(await serverKeyState(ids.userId).catch(() => null))) throw error; }
}
/** How the person proves they can open their messages now: this device's own copy can't be read out to wrap it again. */
export type CurrentAccess = { code: string } | { passkey: true };
/** A new code for the same key. The old code works until confirm() is done. Same two steps as setup. */
export function replaceRecoveryCode(options: { userId: string; current: CurrentAccess }): { prepare(): Promise<{ code: string }>; confirm(): Promise<void> } {
  let pending: { ids: KeyOwner; wrap: MsgWrap } | null = null;
  return {
    async prepare() {
      pending = null;
      const { key, ids } = "code" in options.current ? await openWithCode(options.userId, options.current.code) : await openWithPasskey(options.userId);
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
  const [{ key, ids }, passkeys] = await Promise.all([openWithCode(options.userId, options.code), accountPasskeys()]);
  await putWrap(ids, await addedPasskey(key, ids, passkeys));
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
/** Accepts a contact's key: the first time, and when the person taps Continue after "security key changed". */
export async function rememberKey(contactUserId: string, keyId: string, olderKeyIds: readonly string[] = []): Promise<void> {
  const ids = requireKey();
  if (![keyId, ...olderKeyIds].every((id) => /^[0-9a-f]{64}$/u.test(id))) throw new MessageCryptoError("BAD_INPUT");
  await changeContacts(ids, (contacts) => ({ ...contacts, [contactUserId]: { keyId, seen: [...new Set([...(contacts[contactUserId]?.seen ?? []), ...olderKeyIds, keyId])] } }));
}
export interface ContactKeyCheck {
  /** "first": nothing seen before, now remembered. "changed": stop sending until the person continues (then call acceptContactKeys). */
  state: "first" | "same" | "changed" | "none";
  /** Keys this device never accepted. Do not show messages made with them as this contact's until the person continues. */
  untrusted: string[];
}
/**
 * Checks everything the server says this contact's keys are (`keys.theirs`). Looking at the active key alone is not enough:
 * someone with the database could add a made-up "old" key and write messages in the contact's name with it.
 */
export async function checkContactKeys(contactUserId: string, theirs: readonly MsgPublicKey[]): Promise<ContactKeyCheck> {
  for (const key of theirs) await importPublicKey(key.public_key, key.key_id);
  const known = (await readContacts(requireKey()))[contactUserId], active = theirs.find((key) => key.active)?.key_id;
  if (known === undefined) {
    if (active === undefined) return { state: "none", untrusted: [] };
    await acceptContactKeys(contactUserId, theirs);
    return { state: "first", untrusted: [] };
  }
  const untrusted = theirs.map((key) => key.key_id).filter((id) => !known.seen.includes(id));
  return { state: untrusted.length > 0 || active !== undefined && active !== known.keyId ? "changed" : active === undefined ? "none" : "same", untrusted };
}
/** The person tapped Continue: every key listed now counts as this contact's. */
export async function acceptContactKeys(contactUserId: string, theirs: readonly MsgPublicKey[]): Promise<void> {
  const active = theirs.find((key) => key.active)?.key_id;
  if (active !== undefined) await rememberKey(contactUserId, active, theirs.map((key) => key.key_id));
}
