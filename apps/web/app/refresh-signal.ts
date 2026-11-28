'use client';
import { useEffect, useState, useSyncExternalStore } from 'react';

/**
 * One refresh signal for every live view on a page (audit UXN-03, plan R14). Home's overview, the sales chart,
 * My work, the owner confirmation queue and every `useAuthorizedRead` follow it, so they agree after a save.
 *
 * - "mutation": a save in this tab, or in another tab of the same browser (BroadcastChannel), finished.
 * - "return": the page came back on screen (tab switch, phone unlocked).
 * - "history": the page was shown again from the back/forward cache.
 * - "interval": every 30 s while the page is on screen. Nothing runs while the page is hidden.
 * - "manual": the person pressed a refresh button.
 */
export type RefreshReason = 'mutation' | 'return' | 'history' | 'interval' | 'manual';
export interface RefreshSignal { readonly tick: number; readonly reason: RefreshReason | 'start'; readonly at: number }

let state: RefreshSignal = { tick: 0, reason: 'start', at: 0 };
const listeners = new Set<() => void>();
let started = false, channel: BroadcastChannel | null = null, pendingMutation: number | null = null;

function emit(reason: RefreshReason) {
  state = { tick: state.tick + 1, reason, at: Date.now() };
  for (const listener of listeners) listener();
}

function start() {
  if (started || typeof window === 'undefined') return;
  started = true;
  // Coming back fires "focus" and "visibilitychange" together. Each view keeps one read in flight, so the second
  // signal costs nothing; a later return (even a moment later) always checks again.
  const back = () => {
    if (document.visibilityState !== 'visible') return;
    emit('return');
  };
  window.addEventListener('focus', back);
  document.addEventListener('visibilitychange', back);
  window.addEventListener('pageshow', (event) => { if (event.persisted) emit('history'); });
  window.setInterval(() => { if (document.visibilityState === 'visible') emit('interval'); }, 30_000);
  try {
    channel = new BroadcastChannel('bm.refresh');
    channel.onmessage = () => queueMutation(false);
  } catch { channel = null; /* other tabs check again when they are back on screen */ }
}

function queueMutation(broadcast: boolean) {
  // Several saves in a row (a form that sends two requests) give one refresh.
  if (broadcast) { try { channel?.postMessage('changed'); } catch { /* other tabs check on return */ } }
  if (pendingMutation !== null) return;
  pendingMutation = window.setTimeout(() => { pendingMutation = null; emit('mutation'); }, 300);
}

/** Called after a save is committed (apiSend success). Every live view here and in other tabs checks again. */
export function announceChange() {
  if (typeof window === 'undefined') return;
  start();
  queueMutation(true);
}

/** Ask every live view on the page to check again now. */
export function refreshAll() { start(); emit('manual'); }

function subscribe(listener: () => void) { start(); listeners.add(listener); return () => { listeners.delete(listener); }; }
const server: RefreshSignal = { tick: 0, reason: 'start', at: 0 };

export function useRefreshSignal(): RefreshSignal {
  return useSyncExternalStore(subscribe, () => state, () => server);
}

/** The current time, moved forward every 30 s and on every refresh, so "now" never stays at the time the page was drawn. */
export function useLiveNow(initial: string): string {
  const signal = useRefreshSignal();
  const [now, setNow] = useState(initial);
  useEffect(() => {
    const update = () => setNow(new Date().toISOString());
    const first = window.setTimeout(update, 0);
    return () => window.clearTimeout(first);
  }, [signal.tick]);
  return now;
}
