'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Attempt } from './model';

/**
 * Unsent words, kept on this phone so they are still there after the browser reloaded or dropped the page (owner, 27 Dec
 * 2026). In IndexedDB, encrypted with a key that is made here and can't be read out of the browser: no message text lies
 * readable in storage, private or not. Never sent anywhere. They go when the message is sent, at sign-out, and after 7 days.
 */
const DATABASE = 'bm-message-drafts', DRAFTS = 'drafts', KEY = 'key', KEEP_MS = 7 * 86_400_000;
interface Row { readonly id: string; readonly savedAt: number; readonly iv: Uint8Array<ArrayBuffer>; readonly data: ArrayBuffer }

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(DRAFTS, { keyPath: 'id' }); request.result.createObjectStore(KEY); };
    request.onsuccess = () => { const database = request.result; database.onversionchange = () => database.close(); resolve(database); };
    request.onerror = request.onblocked = () => reject(new Error('storage'));
  });
}
async function transact<T>(stores: string[], mode: IDBTransactionMode, work: (transaction: IDBTransaction, give: (value: T) => void) => void): Promise<T | undefined> {
  const database = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const transaction = database.transaction(stores, mode); let result: T | undefined;
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = transaction.onabort = () => reject(new Error('storage'));
      work(transaction, value => { result = value; });
    });
  } finally { database.close(); }
}
async function theKey(): Promise<CryptoKey> {
  const made = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  // One transaction, so two tabs end up with the same key.
  const key = await transact<CryptoKey>([KEY], 'readwrite', (transaction, give) => {
    const store = transaction.objectStore(KEY), request = store.get(KEY) as IDBRequest<CryptoKey | undefined>;
    request.onsuccess = () => { if (request.result === undefined) store.put(made, KEY); give(request.result ?? made); };
  });
  if (key === undefined) throw new Error('storage');
  return key;
}
const bound = (id: string) => new TextEncoder().encode(`bm-draft/v1|${id}`);

/** Writes and deletes happen in the order they were asked for. `cleared` counts sign-outs: nothing is written back after one. */
let queue: Promise<unknown> = Promise.resolve(), cleared = 0;
function inOrder<T>(work: () => Promise<T>): Promise<T> { const run = queue.then(work); queue = run.catch(() => undefined); return run; }

function write(id: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  const since = cleared;
  return inOrder(async () => {
    const key = await theKey(), iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bound(id) }, key, bytes);
    if (since !== cleared) return;
    await transact<undefined>([DRAFTS], 'readwrite', transaction => { transaction.objectStore(DRAFTS).put({ id, savedAt: Date.now(), iv, data } satisfies Row); });
  });
}
function read(id: string): Promise<Uint8Array<ArrayBuffer> | null> {
  return inOrder(async () => {
    const row = await transact<Row>([DRAFTS], 'readwrite', (transaction, give) => {
      const store = transaction.objectStore(DRAFTS), all = store.getAll() as IDBRequest<Row[]>;
      all.onsuccess = () => { for (const item of all.result) if (Date.now() - item.savedAt > KEEP_MS) store.delete(item.id); else if (item.id === id) give(item); };
    });
    if (row === undefined) return null;
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: row.iv, additionalData: bound(id) }, await theKey(), row.data));
  });
}
function erase(id: string): Promise<void> {
  return inOrder(async () => { await transact<undefined>([DRAFTS], 'readwrite', transaction => { transaction.objectStore(DRAFTS).delete(id); }); });
}

/** What a box holds. `attempt`: the send that was under way, so a message whose answer was lost is not sent a second time. */
export interface SavedDraft<T> { readonly value: T; readonly photo: File | null; readonly attempt: Pick<Attempt, 'id' | 'signature'> | null }
interface Written<T> { readonly value: T; readonly photo: { readonly name: string; readonly type: string; readonly lastModified: number } | null; readonly attempt: SavedDraft<T>['attempt'] }

/** The same words in this tab's memory: at once there when moving between chats, and all there is when the phone won't store them. */
const memory = new Map<string, SavedDraft<unknown>>();
/** Sign-out: every unsent message on this phone goes, from the tab and from storage. */
export async function forgetDrafts(): Promise<void> {
  cleared += 1; memory.clear();
  await inOrder(() => transact<undefined>([DRAFTS, KEY], 'readwrite', transaction => { transaction.objectStore(DRAFTS).clear(); transaction.objectStore(KEY).clear(); })).catch(() => undefined);
}

/**
 * Keeps what is typed in one box. `restore` is called once when something was kept. `onPhone` false: this tab only (a shared
 * phone's private chat), and the browser asks before the page goes. `drop`: it was sent, or the person let it go.
 */
export function useSavedDraft<T>({ id, onPhone, value, photo, empty, restore }: {
  readonly id: string; readonly onPhone: boolean; readonly value: T; readonly photo: File | null; readonly empty: boolean; readonly restore: (draft: SavedDraft<T>) => void;
}): { readonly drop: () => void; /** Before a send: waits until the attempt is written down, but not for long. */ readonly sending: (attempt: Attempt) => Promise<void> } {
  const [ready, setReady] = useState(false), put = useRef(restore), attempt = useRef<SavedDraft<T>['attempt']>(null), stored = useRef(false), photoKept = useRef<File | null>(null), landing = useRef(false), blank = useRef(empty);
  useEffect(() => { put.current = restore; blank.current = empty; });
  const land = useCallback((draft: SavedDraft<T>) => { landing.current = true; attempt.current = draft.attempt; put.current(draft); }, []);
  useEffect(() => {
    let live = true;
    const held = memory.get(id) as SavedDraft<T> | undefined;
    void (async () => {
      if (held !== undefined) { land(held); setReady(true); return; }
      if (onPhone) try {
        const text = await read(id), written = text === null ? null : JSON.parse(new TextDecoder().decode(text)) as Written<T>;
        const bytes = written === null || written.photo === null ? null : await read(`${id}|photo`);
        // Someone who was faster than the phone keeps what they typed now.
        if (live && written !== null && blank.current) {
          const file = written.photo === null || bytes === null ? null : new File([bytes], written.photo.name, { type: written.photo.type, lastModified: written.photo.lastModified });
          photoKept.current = file; stored.current = true; land({ value: written.value, photo: file, attempt: written.attempt });
        }
      } catch { /* the phone would not give it back: an empty box */ }
      if (live) setReady(true);
    })();
    return () => { live = false; };
  }, [id, onPhone, land]);

  const json = JSON.stringify(value);
  const save = useCallback(async () => {
    const draft = memory.get(id) as SavedDraft<T> | undefined;
    if (draft === undefined || !onPhone) return;
    try {
      if (draft.photo !== photoKept.current) {
        if (draft.photo === null) await erase(`${id}|photo`); else await write(`${id}|photo`, new Uint8Array(await draft.photo.arrayBuffer()));
        if (memory.has(id)) photoKept.current = draft.photo;
      }
      // Sent or changed while the photo was written: the newer state is written by its own turn.
      if (memory.get(id) !== draft) return;
      const { photo: file } = draft, written: Written<T> = { value: draft.value, attempt: draft.attempt, photo: file === null ? null : { name: file.name, type: file.type, lastModified: file.lastModified } };
      await write(id, new TextEncoder().encode(JSON.stringify(written)));
      if (memory.get(id) === draft) stored.current = true;
    } catch { stored.current = false; }
  }, [id, onPhone]);
  const drop = useCallback(() => {
    memory.delete(id); attempt.current = null; stored.current = false; photoKept.current = null;
    if (onPhone) { void erase(id).catch(() => undefined); void erase(`${id}|photo`).catch(() => undefined); }
  }, [id, onPhone]);
  useEffect(() => {
    if (!ready) return;
    if (landing.current) { landing.current = false; if (empty) return; } // the kept words are on their way into the box
    if (empty) { if (memory.has(id) || stored.current) drop(); return; }
    memory.set(id, { value: JSON.parse(json) as T, photo, attempt: attempt.current }); stored.current = false;
    const timer = window.setTimeout(() => void save(), 150);
    return () => window.clearTimeout(timer);
  }, [ready, json, photo, empty, id, save, drop]);
  useEffect(() => {
    // The page is being put away: write what the short wait still held back.
    const away = () => { if (document.visibilityState === 'hidden' && !stored.current) void save(); };
    // Only words the phone does not keep are lost with the page: then the browser asks first.
    const leaving = (event: BeforeUnloadEvent) => { if (memory.has(id) && !stored.current) event.preventDefault(); };
    document.addEventListener('visibilitychange', away); window.addEventListener('beforeunload', leaving);
    return () => { document.removeEventListener('visibilitychange', away); window.removeEventListener('beforeunload', leaving); if (!stored.current) void save(); };
  }, [id, save]);
  const sending = useCallback(async (now: Attempt) => {
    attempt.current = { id: now.id, signature: now.signature };
    const draft = memory.get(id); if (draft !== undefined) memory.set(id, { ...draft, attempt: attempt.current });
    await Promise.race([save(), new Promise(resolve => window.setTimeout(resolve, 1500))]);
  }, [id, save]);
  return { drop, sending };
}
/** The send that was under way, ready to go on: the same message, with its photo sent afresh. */
export const attemptAgain = (kept: SavedDraft<unknown>['attempt'], uuid: () => string): Attempt | null => kept === null ? null : { ...kept, photoId: uuid(), uploaded: false };
