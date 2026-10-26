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
    const timer = window.setInterval(focus, 30_000);
    window.addEventListener('focus', focus);
    const ref = generation;
    return () => { ref.current++; window.clearInterval(timer); window.removeEventListener('focus', focus); };
  }, [refresh]);
  return { ...(result.url === url ? result : { data: null, error: '', denied: false, loading: true }), refresh };
}
