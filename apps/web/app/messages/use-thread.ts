'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet } from '../module-client-utils';
import { isStatus } from './messages-api';
import { mergeRows, type Row } from './model';

export interface Page<R> { readonly items: readonly R[]; readonly has_more: boolean }
export interface Thread<T> {
  readonly items: readonly T[]; readonly phase: 'loading' | 'ready' | 'denied' | 'failed'; readonly older: boolean; readonly loadingOlder: boolean;
  /** Two checks in a row failed: what is shown may be behind. */
  readonly offline: boolean;
}
const EVERY = 5000, FULL_EVERY = 6;
/** How many older pages are read again for changes, and how many are loaded to find the original of a reply. */
const OLDER_PAGES = 10;
export type Found = 'here' | 'gone' | 'further' | 'failed';

/**
 * An open chat. It asks for what is new every 5 seconds while the tab is on screen, stops when hidden and asks at once
 * on return. Every sixth time (and on return) it reads the latest page again, which brings edits, removals and "read", and the older pages on screen with it.
 * `open` turns the server's rows into what the screen shows (a private chat opens the messages there) before they are
 * put in the list, so the list never jumps.
 */
export function useThread<R extends Row, T extends Row, P extends Page<R>>(url: string, open: (page: P) => Promise<readonly T[]>) {
  const [thread, setThread] = useState<Thread<T>>({ items: [], phase: 'loading', older: false, loadingOlder: false, offline: false });
  const rows = useRef<readonly T[]>([]), ready = useRef(false), busy = useRef(false), again = useRef(false), failures = useRef(0), round = useRef(0), live = useRef(true), more = useRef(false);
  const opener = useRef(open);
  useEffect(() => { opener.current = open; });
  const page = useCallback((query: Record<string, string>) => apiGet<P>(`${url}${url.includes('?') ? '&' : '?'}${new URLSearchParams(query).toString()}`), [url]);
  const put = useCallback((items: readonly T[], change: Partial<Thread<T>> = {}) => {
    if (!live.current) return;
    rows.current = mergeRows(rows.current, items);
    const shown = rows.current;
    if (change.older !== undefined) more.current = change.older;
    setThread(now => ({ ...now, ...change, items: shown }));
  }, []);

  const check = useCallback(async (full: boolean) => {
    if (busy.current) { again.current ||= full; return; }
    busy.current = true;
    try {
      const last = rows.current.at(-1)?.seq;
      if (!ready.current || full || last === undefined) {
        const latest = await page({});
        const items = await opener.current(latest);
        // Away for a long time: the latest page may not reach back to what is shown. Fill the gap first.
        const first = items[0]?.seq;
        if (last !== undefined && first !== undefined && first > last + 1) await forward(last);
        if (ready.current) { put(items, { offline: false }); await older(items[0]?.seq); }
        else { ready.current = true; put(items, { phase: 'ready', older: latest.has_more, offline: false }); }
      } else { await forward(last); if (live.current) setThread(now => now.offline ? { ...now, offline: false } : now); }
      failures.current = 0;
    } catch (error) {
      failures.current += 1;
      if (!live.current) return;
      if (isStatus(error, 401, 403, 404)) { rows.current = []; ready.current = false; setThread({ items: [], phase: 'denied', older: false, loadingOlder: false, offline: false }); }
      else setThread(now => now.phase === 'loading' ? { ...now, phase: 'failed' } : { ...now, offline: failures.current > 1 });
    } finally {
      busy.current = false;
      if (again.current && live.current) { again.current = false; void check(true); }
    }
    /** Older messages the person loaded can be edited or removed too: read those pages again, up to ten. */
    async function older(from: number | undefined) {
      for (let before = from, turns = 0; before !== undefined && before > (rows.current[0]?.seq ?? before) && turns < OLDER_PAGES; turns += 1) {
        const reread = await page({ before: String(before) });
        put(await opener.current(reread));
        before = reread.items[0]?.seq;
      }
    }
    async function forward(from: number) {
      for (let after = from, turns = 0; turns < 40; turns += 1) {
        const next = await page({ after: String(after) });
        const items = await opener.current(next);
        if (items.length > 0) put(items);
        const reached = next.items.at(-1)?.seq;
        if (!next.has_more || reached === undefined) return;
        after = reached;
      }
    }
  }, [page, put]);

  useEffect(() => {
    live.current = true; rows.current = []; ready.current = false; busy.current = false; more.current = false;
    let timer: number | undefined;
    const tick = () => {
      window.clearTimeout(timer);
      if (document.visibilityState !== 'visible') return;
      round.current += 1;
      void check(round.current % FULL_EVERY === 0).finally(() => { if (live.current && document.visibilityState === 'visible') { window.clearTimeout(timer); timer = window.setTimeout(tick, EVERY); } });
    };
    const back = () => { if (document.visibilityState === 'visible') { round.current = -1; tick(); } else window.clearTimeout(timer); };
    timer = window.setTimeout(tick, 0);
    document.addEventListener('visibilitychange', back);
    window.addEventListener('online', back);
    return () => { live.current = false; window.clearTimeout(timer); document.removeEventListener('visibilitychange', back); window.removeEventListener('online', back); };
  }, [check]);

  const loadOlder = useCallback(async (): Promise<boolean> => {
    const first = rows.current[0]?.seq;
    if (first === undefined) return false;
    setThread(now => ({ ...now, loadingOlder: true }));
    try { const before = await page({ before: String(first) }); put(await opener.current(before), { older: before.has_more, loadingOlder: false }); return live.current; }
    catch { if (live.current) setThread(now => ({ ...now, loadingOlder: false, offline: true })); return false; }
  }, [page, put]);
  /**
   * Makes sure a message is on the screen, loading older pages when it is not. It is never asked for by its id: that
   * would tell the server which message a private reply answers.
   */
  const find = useCallback(async (id: string): Promise<Found> => {
    for (let turns = 0; ; turns += 1) {
      if (rows.current.some(item => item.id === id)) return 'here';
      if (!more.current) return 'gone';
      if (turns >= OLDER_PAGES) return 'further';
      if (!(await loadOlder())) return 'failed';
    }
  }, [loadOlder]);
  return { thread, refresh: check, loadOlder, find, put };
}
