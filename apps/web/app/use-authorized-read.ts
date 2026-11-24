'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, ApiRequestError } from './module-client-utils';
import { useSupportAuthority } from './support-context';

export function authorityLost(error: unknown): boolean {
  return error instanceof ApiRequestError && [401, 403, 404].includes(error.status);
}
// Each endpoint identity owns its results. A refresh preserves valid context on
// transport failure; a confirmed authority loss removes the protected projection.
export function useAuthorizedRead<T>(url: string,notificationContext?:string) {
  const authority = useSupportAuthority();
  const [result, setResult] = useState<{ url: string; data: T | null; error: string; denied: boolean; loading: boolean }>({ url, data: null, error: '', denied: false, loading: true });
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const g = ++generation.current;
    setResult(previous => ({ url, data: previous.url === url ? previous.data : null, error: '', denied: false, loading: true }));
    try {
      const data = await apiGet<T>(url, authority,notificationContext);
      if (g === generation.current) setResult({ url, data, error: '', denied: false, loading: false });
      return g === generation.current ? data : null;
    } catch (error) {
      if (g === generation.current) setResult(previous => ({ url, data: authorityLost(error) ? null : previous.data, denied: authorityLost(error), loading: false,
        error: authorityLost(error) ? 'Access denied or revoked. Protected information has been cleared.' : 'Temporarily unavailable. Your last successful view may be stale. Retry to check current information.' }));
      return null;
    }
  }, [url, authority,notificationContext]);
  useEffect(() => {
    void refresh();
    const focus = () => { void refresh(); };
    // Owner, 18 Nov 2026: a page that is open but not on screen (another tab, the phone locked) does not keep asking
    // the server; it checks again as soon as it is back on screen.
    const tick = () => { if (document.visibilityState === 'visible') focus(); };
    const timer = window.setInterval(tick, 30_000);
    // Back/forward can show the page from the browser's cache; check again then too (Codex DASH-05).
    const shown = (event: PageTransitionEvent) => { if (event.persisted) focus(); };
    window.addEventListener('focus', focus);
    window.addEventListener('pageshow', shown);
    document.addEventListener('visibilitychange', tick);
    const ref = generation;
    return () => { ref.current++; window.clearInterval(timer); window.removeEventListener('focus', focus); window.removeEventListener('pageshow', shown); document.removeEventListener('visibilitychange', tick); };
  }, [refresh]);
  return { ...(result.url === url ? result : { data: null, error: '', denied: false, loading: true }), refresh };
}
