'use client';
import { useState } from 'react';

/**
 * A thumbnail that asks the server for a small copy of the photo (owner, 18 Nov 2026: "low memory" on phones).
 * The phone downloads and keeps about 0.03 MB instead of the full photo. If the small copy is not available, the
 * photo is shown as before.
 */
export function SmallPhoto({ src, alt, className }: { readonly src: string; readonly alt: string; readonly className?: string }) {
  const small = `${src}${src.includes('?') ? '&' : '?'}thumb=1`;
  const [failed, setFailed] = useState<string | null>(null);
  const shown = failed === small ? src : small;
  return <span className={className}>
    {/* eslint-disable-next-line @next/next/no-img-element -- a private photo streamed by the app */}
    <img src={shown} alt={alt} loading="lazy" decoding="async" onError={() => { if (shown === small) setFailed(small); }} />
  </span>;
}
