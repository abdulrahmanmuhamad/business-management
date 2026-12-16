'use client';

import { useEffect, useRef, useState } from 'react';

/** Draws every page of a PDF in the page (phones cannot show a PDF inside a page on their own). */
export function PdfPages({ url, name }: { readonly url: string; readonly name: string }) {
  const holder = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    let live = true;
    const element = holder.current;
    void (async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();
        const bytes = await (await fetch(url, { credentials: 'same-origin' })).arrayBuffer();
        // Owner, 16 Dec 2026: scanned PDFs opened as empty pages. Their pictures need pdf.js's decoders, and PDFs
        // without their own fonts need its font data; app/pdfjs serves both for this exact pdf.js version.
        const base = `/pdfjs/${pdfjs.version}`;
        const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes), wasmUrl: `${base}/wasm/`, standardFontDataUrl: `${base}/fonts/`,
          cMapUrl: `${base}/cmaps/`, cMapPacked: true, iccUrl: `${base}/iccs/` }).promise;
        if (!live || element === null) return;
        element.replaceChildren();
        const width = Math.min(element.clientWidth || 360, 900);
        for (let index = 1; index <= Math.min(pdf.numPages, 60) && live; index += 1) {
          const page = await pdf.getPage(index);
          const base = page.getViewport({ scale: 1 }), scale = (width / base.width) * Math.min(2, window.devicePixelRatio || 1);
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement('canvas');
          canvas.width = Math.floor(viewport.width); canvas.height = Math.floor(viewport.height);
          canvas.style.width = `${Math.floor(width)}px`;
          canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', `${name}, page ${index} of ${pdf.numPages}`);
          element.appendChild(canvas);
          await page.render({ canvas, viewport }).promise;
        }
        if (live) setState('ready');
      } catch { if (live) setState('failed'); }
    })();
    return () => { live = false; };
  }, [url, name]);
  return <>
    {state === 'loading' && <p className="dc-note" role="status">Opening the PDF…</p>}
    {state === 'failed' && <p className="dc-note">This PDF can&apos;t be shown here. Use Download to open it.</p>}
    <div ref={holder} style={{ display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'center', width: '100%' }} />
  </>;
}
