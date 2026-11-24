'use client';
import { useEffect, useRef, useState } from 'react';
import { OutlineIcon } from '@bm/ui';

/**
 * The top-bar bell with its unread count (owner, 23 Nov 2026; Codex NTF-01), on phone and desktop. It starts with the
 * count the page was drawn with and reads it again when the inbox changes in any open tab, when the tab comes back
 * on screen, and every 2 minutes while on screen. One read at a time.
 */
export const NOTICES_CHANGED = 'bm-notifications-changed';
/** This tab's id: a tab ignores its own announcements on the shared channel (it already knows). */
export const TAB_ID = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Math.random());
export function announceNoticesChanged() {
  window.dispatchEvent(new Event(NOTICES_CHANGED));
  try { const channel = new BroadcastChannel(NOTICES_CHANGED); channel.postMessage(TAB_ID); channel.close(); } catch { /* old browser: this tab only */ }
}

const label = (value: { unread_count: number; unread_capped: boolean }) => value.unread_count > 0 ? `${value.unread_count}${value.unread_capped ? '+' : ''}` : undefined;

export function NotificationBell({ initial }: { readonly initial?: string }) {
  const [count, setCount] = useState<string | undefined>(initial);
  const busy = useRef(false);
  useEffect(() => {
    const read = () => {
      if (busy.current || document.visibilityState !== 'visible') return;
      busy.current = true;
      void fetch('/api/v1/me/notifications/unread', { credentials: 'same-origin', headers: { accept: 'application/json' } })
        .then((response) => response.ok ? response.json() as Promise<{ unread_count: number; unread_capped: boolean }> : undefined)
        .then((value) => { if (value !== undefined) setCount(label(value)); })
        .catch(() => undefined)
        .finally(() => { busy.current = false; });
    };
    let channel: BroadcastChannel | undefined;
    try { channel = new BroadcastChannel(NOTICES_CHANGED); channel.onmessage = (event: MessageEvent) => { if (event.data !== TAB_ID) read(); }; } catch { channel = undefined; }
    const timer = window.setInterval(read, 120_000);
    window.addEventListener(NOTICES_CHANGED, read);
    document.addEventListener('visibilitychange', read);
    return () => { channel?.close(); window.clearInterval(timer); window.removeEventListener(NOTICES_CHANGED, read); document.removeEventListener('visibilitychange', read); };
  }, []);
  return <a className="header-notifications" href="/notifications" aria-label={count === undefined ? 'Notifications' : `Notifications, ${count} unread`}>
    <OutlineIcon name="notifications" />{count === undefined ? null : <span className="header-notifications__count" aria-hidden="true">{count}</span>}
  </a>;
}
