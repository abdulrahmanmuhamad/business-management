'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, ApiRequestError } from './module-client-utils';
import { useSupportAuthority } from './support-context';
import { useRefreshSignal } from './refresh-signal';

export function authorityLost(error: unknown): boolean {
  return error instanceof ApiRequestError && [401, 403, 404].includes(error.status);
}
// Each endpoint identity owns its results. A refresh preserves valid context on
// transport failure; a confirmed authority loss removes the protected projection.
/**
 * `refreshOnSave`: also check again right after a save here or in another tab (audit UXN-03). Only the dashboard views
 * that must agree after a save ask for it (My work, My pay, recent entries); every other read checks again on return,
 * back/forward and every 30 s, so a burst of saves does not multiply reads past the business read limit.
 */
export function useAuthorizedRead<T>(url: string,notificationContext?:string, options?: { readonly refreshOnSave?: boolean }) {
  const refreshOnSave = options?.refreshOnSave === true;
  const authority = useSupportAuthority();
  const [result, setResult] = useState<{ url: string; data: T | null; error: string; denied: boolean; loading: boolean; checkedAt: number }>({ url, data: null, error: '', denied: false, loading: true, checkedAt: 0 });
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const g = ++generation.current;
    setResult(previous => ({ url, data: previous.url === url ? previous.data : null, error: '', denied: false, loading: true, checkedAt: previous.url === url ? previous.checkedAt : 0 }));
    try {
      const data = await apiGet<T>(url, authority,notificationContext);
      if (g === generation.current) setResult({ url, data, error: '', denied: false, loading: false, checkedAt: Date.now() });
      return g === generation.current ? data : null;
    } catch (error) {
      if (g === generation.current) setResult(previous => ({ url, data: authorityLost(error) ? null : previous.data, denied: authorityLost(error), loading: false, checkedAt: previous.checkedAt,
        error: authorityLost(error) ? 'Access denied or revoked. Protected information has been cleared.' : 'Temporarily unavailable. Your last successful view may be stale. Retry to check current information.' }));
      return null;
    }
  }, [url, authority,notificationContext]);
  // PR 5: one background check at a time. A refresh the person asks for always runs.
  // Post-#227 audit F11: a signal that arrives while a read is running is kept, and one more read follows when it
  // settles (that read may have started before the save committed). Further signals meanwhile add nothing.
  // Post-#240 audit CP10: busy, pending and the follow-up belong to the address that started them (its epoch). When the
  // address changes (another filter, page or location), an older read that settles later cannot clear the new one's
  // busy flag, start a read of its old address, or supersede the new address's result.
  const busy = useRef(false), pending = useRef(false), epoch = useRef(0);
  const background = useCallback(async () => {
    if (document.visibilityState !== 'visible') return;
    if (busy.current) { pending.current = true; return; }
    const mine = epoch.current;
    busy.current = true;
    try {
      do { pending.current = false; await refresh(); } while (pending.current && epoch.current === mine && document.visibilityState === 'visible');
    } finally { if (epoch.current === mine) busy.current = false; }
  }, [refresh]);
  const latestBackground = useRef(background);
  latestBackground.current = background;
  useEffect(() => {
    const mine = ++epoch.current;
    busy.current = true; pending.current = false;
    void refresh().finally(() => {
      if (epoch.current !== mine) return;
      busy.current = false;
      if (pending.current) { pending.current = false; void latestBackground.current(); }
    });
    const ref = generation;
    return () => { ref.current++; pending.current = false; };
  }, [refresh, background]);
  // Audit UXN-03: the page's one refresh signal (a save here or in another tab, coming back to the tab,
  // back/forward, every 30 s while on screen). Nothing runs while the page is hidden.
  const signal = useRefreshSignal();
  const seen = useRef(signal.tick);
  useEffect(() => {
    if (signal.tick === seen.current) return;
    seen.current = signal.tick;
    if (signal.reason === 'mutation' && !refreshOnSave) return;
    void background();
  }, [signal.tick, signal.reason, background, refreshOnSave]);
  return { ...(result.url === url ? result : { data: null, error: '', denied: false, loading: true, checkedAt: 0 }), refresh };
}
