'use client';
import { useSyncExternalStore, type ComponentProps } from 'react';
import { NavigationItem } from '@bm/ui';
import { badge } from './model';

/**
 * The unread count next to Messages in the menu: all locations together. It starts with the count the page was drawn
 * with, and is read again when something was read here, when the tab comes back, and every minute while on screen.
 */
const CHANGED = 'bm-messages-changed';
let count: string | undefined, known = false, started = false, busy = false, again = false;
const listeners = new Set<() => void>();

function read() {
  if (document.visibilityState !== 'visible') return;
  if (busy) { again = true; return; }
  busy = true;
  void fetch('/api/v1/messages/unread', { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } })
    .then(response => response.ok ? response.json() as Promise<{ unread: number; capped: boolean }> : undefined)
    .then(value => { if (value !== undefined) { count = badge(value.unread, value.capped); known = true; for (const listener of listeners) listener(); } })
    .catch(() => undefined)
    .finally(() => { busy = false; if (again) { again = false; read(); } });
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!started) {
    started = true;
    window.addEventListener(CHANGED, read);
    document.addEventListener('visibilitychange', read);
    window.setInterval(read, 60_000);
  }
  return () => { listeners.delete(listener); };
}
export function forgetUnread(): void { count = undefined; known = false; }
export function messagesChanged() { window.dispatchEvent(new Event(CHANGED)); }

export function useUnreadMessages(initial: string | undefined): string | undefined {
  return useSyncExternalStore(subscribe, () => known ? count : initial, () => initial);
}
/** The menu item of Messages, with a live count. */
export function MessagesNavigationItem({ initial, ...item }: ComponentProps<typeof NavigationItem> & { readonly initial?: string | undefined }) {
  const unread = useUnreadMessages(initial);
  return <NavigationItem {...item} {...(unread === undefined ? {} : { count: unread })} />;
}
/** The count on the phone's "More" button, because Messages is inside that menu. */
export function MoreUnread({ initial }: { readonly initial?: string | undefined }) {
  const unread = useUnreadMessages(initial);
  return unread === undefined ? null : <span className="msg-more-count" id="more-unread"><span aria-hidden="true">{unread}</span><span className="visually-hidden">, {unread} unread messages</span></span>;
}
