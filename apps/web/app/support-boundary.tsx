'use client';
import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { displayDateTime } from './module-client-utils';
export function SupportBoundary({ children, mode, expiresAt, names, evaluatedAt }: { readonly children: ReactNode; readonly mode: string; readonly expiresAt: string; readonly names: readonly string[]; readonly evaluatedAt: string }) {
  const router = useRouter();
  const [checkingAt, setCheckingAt] = useState<string | null>(null);
  const checking = checkingAt === evaluatedAt;
  useEffect(() => {
    const revalidate = () => { setCheckingAt(evaluatedAt); router.refresh(); };
    const interval = window.setInterval(revalidate, 30_000);
    const expiry = window.setTimeout(revalidate, Math.max(0, Math.min(2_147_483_647, Date.parse(expiresAt) - Date.now())));
    window.addEventListener('focus', revalidate);
    return () => { window.clearInterval(interval); window.clearTimeout(expiry); window.removeEventListener('focus', revalidate); };
  }, [router, expiresAt, evaluatedAt]);
  return <><div className="support-banner" role="status"><div><strong>{mode === 'READ_ONLY' ? 'Read-only support' : 'Full support within approved scope'}</strong><p>{names.join(', ') || 'No approved location information available'}. Expires {displayDateTime(expiresAt)}.</p><p>Actions use your administrator identity. Owner approval is required to extend access; you cannot extend your own grant.</p><a className="text-link" href="/platform">Technical dashboard</a></div></div>{checking && <p role="status">Checking support approval. Actions are paused; your proposal is retained. <button className="module-button module-button--secondary" onClick={() => router.refresh()}>Retry support access</button></p>}<div inert={checking} data-support-evaluated-at={evaluatedAt}>{children}</div></>;
}
