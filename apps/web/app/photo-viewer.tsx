"use client";

import { useEffect, useRef, useState } from "react";

export interface ViewerItem { readonly id: string; readonly mediaType: string; readonly label: string }

const viewUrl = (id: string) => `/api/v1/evidence/${id}/download?view=1`;
const downloadUrl = (id: string) => `/api/v1/evidence/${id}/download`;

/**
 * Opens a private photo inside the app (owner, 12 Nov 2026: open the image, not only download it). Full screen,
 * tap the photo to zoom, previous / next between the photos of one record, and a separate Download.
 * The server still decides who may open each file.
 */
export function PhotoViewer({ items, start, onClose }: { readonly items: readonly ViewerItem[]; readonly start: number; readonly onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState(start);
  const [zoomed, setZoomed] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const item = items[index];
  if (item === undefined) return null;
  const move = (step: number) => { setIndex((index + step + items.length) % items.length); setZoomed(false); setFailed(false); };
  return <dialog ref={dialog} className="photo-viewer" aria-label={`Photo viewer: ${item.label}`} onCancel={event => { event.preventDefault(); onClose(); }}
    onKeyDown={event => { if (event.key === "ArrowRight" && items.length > 1) move(1); if (event.key === "ArrowLeft" && items.length > 1) move(-1); }}>
    <div className="photo-viewer__bar">
      <strong>{item.label}{items.length > 1 ? ` (${index + 1} of ${items.length})` : ""}</strong>
      <div className="button-cluster">
        {items.length > 1 && <button type="button" className="module-button module-button--secondary" onClick={() => move(-1)}>Previous</button>}
        {items.length > 1 && <button type="button" className="module-button module-button--secondary" onClick={() => move(1)}>Next</button>}
        <a className="module-button module-button--secondary" href={downloadUrl(item.id)} download>Download</a>
        <button type="button" className="module-button" onClick={onClose}>Close</button>
      </div>
    </div>
    <div className={`photo-viewer__stage${zoomed ? " photo-viewer__stage--zoomed" : ""}`}>
      {failed ? <p className="module-message module-message--error" role="alert">This file could not be shown. You may no longer have access to it.</p>
        : !item.mediaType.startsWith("image/")
          ? <p className="field-note">This file is not a photo. Use Download to open it.</p>
          : /* eslint-disable-next-line @next/next/no-img-element -- private, authenticated file served by the app */
            <img src={viewUrl(item.id)} alt={item.label} onError={() => setFailed(true)} onClick={() => setZoomed(value => !value)}
              title={zoomed ? "Tap to fit" : "Tap to zoom"} />}
    </div>
  </dialog>;
}
