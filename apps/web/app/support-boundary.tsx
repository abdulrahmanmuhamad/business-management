'use client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { displayDateTime } from './module-client-utils';
import { SupportAuthority } from './support-authority';
import { SupportContext } from './support-context';
function SupportView({ authority, children }: { readonly authority: SupportAuthority; readonly children: ReactNode }) {
  const [view] = useState(() => new SupportAuthority(authority.expiresAt, authority.evaluatedAt, () => authority.invalidate(), authority));
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; queueMicrotask(() => { if (!mounted.current) view.dispose(); }); };
  }, [view]);
  return <SupportContext.Provider value={view}>{children}</SupportContext.Provider>;
}
export function SupportDetails({ mode, expiresAt, names }: { readonly mode: string; readonly expiresAt: string; readonly names: readonly string[] }) {
  return <div className="support-banner" role="status"><div><strong>{mode === 'READ_ONLY' ? 'Read-only support' : 'Full support within approved scope'}</strong><p>{names.join(', ') || 'No approved location information available'}. Expires {displayDateTime(expiresAt)}.</p><p>Actions use your administrator identity. Owner approval is required to extend access; you cannot extend your own grant.</p><a className="text-link" href="/platform">Technical dashboard</a></div></div>;
}
export function SupportBoundary({ children, expiresAt, evaluatedAt, contextKey }: { readonly children: ReactNode; readonly expiresAt: string; readonly evaluatedAt: string; readonly contextKey: string }) {
  const router = useRouter();
  const [lost, setLost] = useState(false);
  const [checkingAt, setCheckingAt] = useState<string | null>(null);
  // This boundary is keyed by server-authorized grant identity. A refresh of a
  // lost grant cannot reopen it. Recovery requires a newly authorized grant.
  const [authority] = useState(() => new SupportAuthority(expiresAt, evaluatedAt, () => setLost(true)));
  const expired = authority.remaining() <= 0;
  const checking = checkingAt === evaluatedAt;
  useEffect(() => {
    const revalidate = () => { authority.active(); setCheckingAt(evaluatedAt); router.refresh(); };
    const interval = window.setInterval(revalidate, 30_000);
    let expiry: number;
    const expire = () => {
      if (authority.remaining() > 0) expiry = window.setTimeout(expire, Math.min(2_147_483_647, Math.ceil(authority.remaining())));
      else revalidate();
    };
    expiry = window.setTimeout(expire, Math.max(0, Math.min(2_147_483_647, Math.ceil(authority.remaining()))));
    const resume = () => { if (document.visibilityState === 'visible') revalidate(); };
    window.addEventListener('focus', revalidate);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', revalidate);
    return () => { window.clearInterval(interval); window.clearTimeout(expiry); window.removeEventListener('focus', revalidate); document.removeEventListener('visibilitychange', resume); window.removeEventListener('pageshow', revalidate); };
  }, [router, authority, evaluatedAt]);
  if (lost || expired) return <section className="module-hero" role="status"><h1>Support access ended</h1><p>Protected information and proposals have been cleared. A new owner-approved grant must be checked before business access returns.</p><a className="text-link" href="/platform">Technical dashboard</a></section>;
  return <SupportView key={contextKey} authority={authority}>{checking && <p role="status">Checking support approval. Actions are paused; your proposal is retained. <button className="module-button module-button--secondary" onClick={() => router.refresh()}>Retry support access</button></p>}<div key={contextKey} inert={checking} data-support-evaluated-at={evaluatedAt} onSubmitCapture={event => { if (!authority.active() || checking) { event.preventDefault(); event.stopPropagation(); } }} onClickCapture={event => { if (!authority.active() || checking) { event.preventDefault(); event.stopPropagation(); } }}>{children}</div></SupportView>;
}
