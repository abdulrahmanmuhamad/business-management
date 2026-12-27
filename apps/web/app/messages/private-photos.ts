'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PrivateContent } from '../../lib/message-crypto';
import { openPhoto, type OpenedMessage } from './private-open';

/** How many of the newest photos a private chat loads by itself. */
const NEWEST = 20;
const nameOf = ({ photo }: PrivateContent) => photo === null ? '' : `${photo.id}|${photo.key}|${photo.sha256}`;

/**
 * The photos of one private chat, opened on this phone and kept in this page's memory only.
 *
 * A reply shows a small copy of the photo it answers. Asking the server for that photo at that moment would tell it which
 * message the reply answers, so a quote never asks: `opened` gives it only what the chat has loaded for its own sake. For that
 * the newest photos are always loaded, newest first, in the same way whether or not anything answers them.
 */
export function usePrivatePhotos(chatId: string, items: readonly OpenedMessage[]): { readonly load: (content: PrivateContent) => Promise<Blob>; readonly opened: (content: PrivateContent) => Blob | null } {
  const [ready, setReady] = useState<ReadonlyMap<string, Blob>>(new Map()), started = useRef(new Map<string, Promise<Blob>>());
  const load = useCallback((content: PrivateContent) => {
    const name = nameOf(content), before = started.current.get(name);
    if (before !== undefined) return before;
    const now = openPhoto(content, chatId);
    started.current.set(name, now);
    now.then(blob => setReady(map => new Map(map).set(name, blob)), () => { started.current.delete(name); });
    return now;
  }, [chatId]);
  const newest = useMemo(() => items.flatMap(item => item.opened.state === 'open' && item.opened.content.photo !== null ? [item.opened.content] : []).slice(-NEWEST).reverse(), [items]);
  useEffect(() => {
    let live = true;
    void (async () => { for (const content of newest) { if (!live) return; await load(content).catch(() => undefined); } })();
    return () => { live = false; };
  }, [newest, load]);
  const opened = useCallback((content: PrivateContent) => ready.get(nameOf(content)) ?? null, [ready]);
  return { load, opened };
}
