"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { preparePhotoForUpload } from "../photo-upload";
import { cameraLabelClick } from "../in-page-camera";
import { ApiRequestError, apiGet, apiSend, idempotencyKey, sha256Hex, uploadEvidenceContent, type ApiRecord } from "../module-client-utils";

/** One invoice photo on its way: uploaded as soon as it is chosen, then checked by the server before it can be attached. */
export interface InvoicePhoto {
  readonly key: string;
  readonly status: "uploading" | "checking" | "ready" | "failed";
  readonly evidenceId: string | null;
  readonly previewUrl: string | null;
  readonly fileName: string;
  readonly message: string;
}

const accepted = ["image/jpeg", "image/png", "application/pdf"];
const pause = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });

/** Several photos at once (Delivery invoices have one photo per page). Same upload path as Safe Drop and Payout photos. */
export function useInvoicePhotos(locationId: string) {
  const [photos, setPhotos] = useState<readonly InvoicePhoto[]>([]);
  const generation = useRef(0);
  const urls = useRef(new Map<string, string>());
  const counter = useRef(0);
  const patch = useCallback((key: string, change: Partial<InvoicePhoto>) =>
    setPhotos((current) => current.map((item) => item.key === key ? { ...item, ...change } : item)), []);
  const stop = useCallback(() => { generation.current++; }, []);
  useEffect(() => {
    const map = urls.current;
    return () => { stop(); for (const url of map.values()) URL.revokeObjectURL(url); map.clear(); };
  }, [stop]);

  async function upload(key: string, picked: File, epoch: number): Promise<void> {
    const current = () => epoch === generation.current;
    const file = await preparePhotoForUpload(picked);
    if (!current()) return;
    // Owner, 18 Nov 2026: the small preview shows the prepared copy, not the full camera original.
    if (file.type.startsWith("image/")) {
      const url = URL.createObjectURL(file), old = urls.current.get(key);
      if (old !== undefined) URL.revokeObjectURL(old);
      urls.current.set(key, url); patch(key, { previewUrl: url });
    }
    if (!accepted.includes(file.type)) { patch(key, { status: "failed", message: "Choose a JPEG or PNG photo, or a PDF." }); return; }
    if (file.size > 20 * 1024 * 1024) { patch(key, { status: "failed", message: "Larger than 20 MB. Take it again at a lower size." }); return; }
    try {
      const intake = await apiSend<ApiRecord>(`/api/v1/locations/${locationId}/entry-photos`, "POST", {
        filename: file.name, media_type: file.type, byte_size: file.size, sha256: await sha256Hex(file), purpose: "entry_attachment"
      }, idempotencyKey("fuel-invoice"));
      const id = String(intake.id);
      const uploaded = await uploadEvidenceContent(`/api/v1/evidence/${id}/content`, file, idempotencyKey("fuel-invoice-content"));
      if (!current()) return;
      if (typeof uploaded === "object" && uploaded !== null && (uploaded as { status?: unknown }).status === "clean") {
        patch(key, { status: "ready", evidenceId: id, message: "Ready" }); return;
      }
      patch(key, { status: "checking", evidenceId: id, message: "Finishing the upload…" });
      for (let attempt = 0; attempt < 60; attempt++) {
        if (attempt > 0) await pause(attempt < 5 ? 600 : 1500);
        if (!current()) return;
        const record = await apiGet<ApiRecord>(`/api/v1/evidence/${id}`).catch((error: unknown) => {
          if (error instanceof ApiRequestError && error.status === 409) return null;
          throw error;
        });
        const status = record === null ? "" : String(record.status);
        if (status === "clean") { patch(key, { status: "ready", message: "Ready" }); return; }
        if (status === "rejected" || status === "failed") { patch(key, { status: "failed", evidenceId: null, message: "The photo could not be accepted. Take another one." }); return; }
      }
      patch(key, { status: "failed", evidenceId: null, message: "The photo check is taking too long. Try again." });
    } catch (error) {
      if (!current()) return;
      patch(key, { status: "failed", evidenceId: null, message: error instanceof Error && error.message ? error.message : "The photo could not be uploaded. Try again." });
    }
  }

  const add = useCallback((files: FileList | readonly File[] | null) => {
    if (files === null) return;
    const epoch = generation.current;
    for (const picked of Array.from(files)) {
      if (picked.size === 0) continue;
      const key = `photo-${++counter.current}`;
      setPhotos((current) => [...current, { key, status: "uploading", evidenceId: null, previewUrl: null, fileName: picked.name, message: "Uploading…" }]);
      void upload(key, picked, epoch);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locationId]);
  const remove = useCallback((key: string) => {
    const url = urls.current.get(key);
    if (url !== undefined) { URL.revokeObjectURL(url); urls.current.delete(key); }
    setPhotos((current) => current.filter((item) => item.key !== key));
  }, []);
  const clear = useCallback(() => {
    stop();
    for (const url of urls.current.values()) URL.revokeObjectURL(url);
    urls.current.clear(); setPhotos([]);
  }, [stop]);
  const ready = photos.filter((item) => item.status === "ready" && item.evidenceId !== null);
  return { photos, add, remove, clear, evidenceIds: ready.map((item) => item.evidenceId as string),
    busy: photos.some((item) => item.status === "uploading" || item.status === "checking"), failed: photos.some((item) => item.status === "failed") };
}

/** Take photo / Choose photos buttons and the thumbnails of what is attached so far. */
export function InvoicePhotoPicker({ label, required, photos, onAdd, onRemove, name = "Invoice", hint = "Add one photo per page of the invoice.", compact = false }: {
  readonly label: string; readonly required: boolean; readonly photos: readonly InvoicePhoto[];
  /** Small buttons in one row (lottery report photos inside the day form). */
  readonly compact?: boolean;
  /** What the photo is of, for the buttons' accessible names ("Invoice: take photo"). */
  readonly name?: string; readonly hint?: string;
  readonly onAdd: (files: FileList | readonly File[] | null) => void; readonly onRemove: (key: string) => void;
}) {
  const cameraId = useId(), filesId = useId(), headingId = useId();
  const camera = useRef<HTMLInputElement>(null), files = useRef<HTMLInputElement>(null);
  const picked = (event: { readonly target: HTMLInputElement }) => { onAdd(event.target.files); event.target.value = ""; };
  const ready = photos.filter((item) => item.status === "ready").length;
  return <div className={`form-field entry-photo fuel-invoice${compact ? " fuel-invoice--compact" : ""}`} role="group" aria-labelledby={headingId}>
    <span id={headingId} className="entry-photo__label">{label}{required ? " (required)" : ""}</span>
    <p className="field-note">{photos.length === 0 ? hint : `${ready} of ${photos.length} ready`}</p>
    <div className="fuel-invoice__thumbs">
      {photos.map((item, index) => <div key={item.key} className="fuel-invoice__thumb">
        {item.previewUrl
          ? <span className="fuel-invoice__image" role="img" aria-label={`${name} photo ${index + 1}`} style={{ backgroundImage: `url("${item.previewUrl}")` }} />
          : <span className="fuel-invoice__image fuel-invoice__image--file">{item.fileName}</span>}
        <span className={`entry-photo__status entry-photo__status--${item.status}`} role="status">{item.status === "ready" ? "✓ Ready" : item.message}</span>
        <button type="button" className="module-button module-button--secondary fuel-invoice__remove" aria-label={`Remove ${name.toLowerCase()} photo ${index + 1}`} onClick={() => onRemove(item.key)}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" /></svg>
        </button>
      </div>)}
      <div className="fuel-invoice__actions">
        <label htmlFor={cameraId} className="module-button module-button--secondary entry-photo__pick" onClick={(event) => cameraLabelClick(event, (file) => onAdd([file]), { title: name })}>Take photo</label>
        <input ref={camera} id={cameraId} className="entry-photo__input" type="file" accept="image/*" capture="environment" aria-label={`${name}: take photo`} onChange={picked} />
        <label htmlFor={filesId} className="module-button module-button--secondary entry-photo__pick">Choose photos</label>
        <input ref={files} id={filesId} className="entry-photo__input" type="file" accept="image/*,application/pdf" multiple aria-label={`${name}: choose photos`} onChange={picked} />
      </div>
    </div>
  </div>;
}
