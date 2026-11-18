'use client';
import { useEffect, useRef, useState } from 'react';
import { smallPhoto } from './photo-upload';

/**
 * A thumbnail that keeps only a small copy of the photo in memory (owner, 18 Nov 2026: "low memory" on phones).
 * It loads when it scrolls into view. If the small copy cannot be made, the photo is shown as before.
 */
export function SmallPhoto({ src, alt, className, maxSide = 480 }: { readonly src: string; readonly alt: string; readonly className?: string; readonly maxSide?: number }) {
  const holder = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState<{ readonly src: string; readonly url: string } | null>(null), [fallback, setFallback] = useState<string | null>(null);
  useEffect(() => {
    let alive = true, url: string | null = null;
    const element = holder.current;
    if (element === null) return;
    const load = async () => {
      try {
        const response = await fetch(src, { credentials: 'same-origin' });
        if (!response.ok) throw new Error('unavailable');
        const small = await smallPhoto(await response.blob(), maxSide);
        if (!alive) return;
        if (small === null) { setFallback(src); return; }
        url = URL.createObjectURL(small); setShown({ src, url });
      } catch { if (alive) setFallback(src); }
    };
    const watcher = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) { watcher?.disconnect(); void load(); } }, { rootMargin: '200px' })
      : null;
    if (watcher) watcher.observe(element); else void load();
    return () => { alive = false; watcher?.disconnect(); if (url !== null) URL.revokeObjectURL(url); };
  }, [src, maxSide]);
  const current = shown !== null && shown.src === src ? shown.url : fallback === src ? src : null;
  return <span ref={holder} className={className}>
    {/* eslint-disable-next-line @next/next/no-img-element -- a private photo streamed by the app */}
    {current !== null && <img src={current} alt={alt} />}
  </span>;
}
