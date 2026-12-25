'use client';
import { useEffect, useState } from 'react';
import { inView } from './model';
import { API, isStatus, send } from './messages-api';
import { messagesChanged } from './unread';

/**
 * Reading is recorded by itself (owner, 25 Dec 2026): there is no button. An item counts once it has been on screen for
 * about a second in a visible tab. Ids are sent together; one that could not be sent is tried again.
 */
const LOOK = 1000;
/** What this page already recorded, by person, item and version: an edited item is unread again and counts again. */
const done = new Set<string>(), waiting = new Map<string, Seen>();
const readers = new Set<(ids: readonly string[]) => void>();
let timer: number | undefined, sending = false;

function flush(delay: number) {
  if (timer !== undefined || waiting.size === 0) return;
  timer = window.setTimeout(() => { timer = undefined; void post(); }, delay);
}
async function post() {
  if (sending) { flush(500); return; }
  const marks = [...waiting].slice(0, 100), ids = marks.map(([, item]) => item.id);
  if (ids.length === 0) return;
  sending = true;
  let wait = 300;
  try {
    await send(`${API}/reads`, 'POST', { ids, versions: marks.map(([, item]) => item.version) });
    for (const [mark] of marks) if (waiting.delete(mark)) done.add(mark);
    for (const listener of readers) listener(ids);
    messagesChanged();
  } catch (error) {
    // Refused for good: do not ask for ever. Anything else is tried again.
    if (isStatus(error, 400, 401, 403, 404, 422)) for (const [mark] of marks) waiting.delete(mark);
    else wait = 10_000;
  } finally { sending = false; flush(wait); }
}
/** Called with the ids once the server has them, so the lists here can drop "New". */
export function onRead(listener: (ids: readonly string[]) => void): () => void { readers.add(listener); return () => { readers.delete(listener); }; }

/** Sign-out: what one person read is never carried to the next. */
export function forgetSeen(): void { window.clearTimeout(timer); timer = undefined; done.clear(); waiting.clear(); }

/** `me` is the reader; `version` goes up when the item is edited. */
export interface Seen { readonly me: string; readonly id: string; readonly version: number }
/** A ref for one item. `item` is null for one's own, removed or unopened items: those are never recorded. */
export function useSeen(item: Seen | null): (element: HTMLElement | null) => void {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const me = item?.me ?? '', id = item?.id ?? null, version = item?.version ?? 0, mark = item === null ? '' : `${item.me}:${item.id}:${item.version}`;
  useEffect(() => {
    if (element === null || id === null || done.has(mark)) return;
    let look: number | undefined, showing = false;
    const check = () => {
      const now = showing && document.visibilityState === 'visible';
      if (!now) { window.clearTimeout(look); look = undefined; return; }
      look ??= window.setTimeout(() => { waiting.set(mark, { me, id, version }); flush(200); observer.disconnect(); }, LOOK);
    };
    const observer = new IntersectionObserver(entries => {
      const entry = entries.at(-1);
      if (entry === undefined) return;
      showing = entry.isIntersecting && inView(entry.intersectionRatio, entry.intersectionRect.height, entry.rootBounds?.height ?? window.innerHeight);
      check();
    }, { threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] });
    observer.observe(element);
    document.addEventListener('visibilitychange', check);
    return () => { window.clearTimeout(look); observer.disconnect(); document.removeEventListener('visibilitychange', check); };
  }, [element, me, id, version, mark]);
  return setElement;
}
