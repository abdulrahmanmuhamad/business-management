"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { PhotoViewer, type ViewerItem } from "../photo-viewer";
import { preparePhotoForUpload } from "../photo-upload";
import { cameraLabelClick } from "../in-page-camera";
import { TxIcon } from "./tx-parts";
import { ApiRequestError, apiGet, apiSend, idempotencyKey, sha256Hex, uploadEvidenceContent, type ApiRecord } from "../module-client-utils";

export type EntryPhotoStatus = "none" | "uploading" | "checking" | "ready" | "failed";
export interface EntryPhoto {
  readonly status: EntryPhotoStatus;
  readonly evidenceId: string | null;
  readonly previewUrl: string | null;
  readonly fileName: string;
  readonly message: string;
}
const empty: EntryPhoto = { status: "none", evidenceId: null, previewUrl: null, fileName: "", message: "" };
const accepted = ["image/jpeg", "image/png", "application/pdf"];
const pause = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });

/**
 * Uploads a photo for a Safe Drop or Payout as soon as it is chosen, then waits for the server's file check.
 * `ready` is true once the photo is clean and can be attached to the entry.
 */
export function useEntryPhoto(locationId: string) {
  const [photo, setPhotoState] = useState<EntryPhoto>(empty);
  const latest = useRef<EntryPhoto>(empty);
  const running = useRef<Promise<void>>(Promise.resolve());
  const setPhoto = useCallback((next: EntryPhoto | ((current: EntryPhoto) => EntryPhoto)) => {
    latest.current = typeof next === "function" ? next(latest.current) : next;
    setPhotoState(latest.current);
  }, []);
  const generation = useRef(0);
  const preview = useRef<string | null>(null);
  const release = () => { if (preview.current) URL.revokeObjectURL(preview.current); preview.current = null; };
  useEffect(() => () => { generation.current++; release(); }, []);

  const clear = useCallback(() => { generation.current++; release(); setPhoto(empty); }, [setPhoto]);

  const choose = (picked: File | null): Promise<void> => {
    const work = upload(picked);
    running.current = work;
    return work;
  };

  async function upload(picked: File | null): Promise<void> {
    const g = ++generation.current; release();
    if (picked === null || picked.size === 0) { setPhoto(empty); return; }
    setPhoto({ ...empty, status: "uploading", fileName: picked.name, message: "Preparing the photo…" });
    const file = await preparePhotoForUpload(picked);
    if (g !== generation.current) return;
    if (!accepted.includes(file.type)) {
      setPhoto({ ...empty, status: "failed", fileName: file.name, message: "Choose a JPEG or PNG photo, or a PDF." }); return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setPhoto({ ...empty, status: "failed", fileName: file.name, message: "The photo is larger than 20 MB. Take it again at a lower size." }); return;
    }
    const url = file.type.startsWith("image/") ? URL.createObjectURL(file) : null; preview.current = url;
    setPhoto({ status: "uploading", evidenceId: null, previewUrl: url, fileName: file.name, message: "Uploading the photo…" });
    try {
      const intake = await apiSend<ApiRecord>(`/api/v1/locations/${locationId}/entry-photos`, "POST", {
        filename: file.name, media_type: file.type, byte_size: file.size, sha256: await sha256Hex(file), purpose: "entry_attachment"
      }, idempotencyKey("entry-photo"));
      const id = String(intake.id);
      const uploaded = await uploadEvidenceContent(`/api/v1/evidence/${id}/content`, file, idempotencyKey("entry-photo-content"));
      if (g !== generation.current) return;
      if (typeof uploaded === "object" && uploaded !== null && (uploaded as { status?: unknown }).status === "clean") {
        setPhoto((current) => ({ ...current, status: "ready", evidenceId: id, message: "Photo ready." })); return;
      }
      setPhoto((current) => ({ ...current, status: "checking", evidenceId: id, message: "Finishing the upload…" }));
      for (let attempt = 0; attempt < 60; attempt++) {
        if (attempt > 0) await pause(attempt < 5 ? 600 : 1500);
        if (g !== generation.current) return;
        const record = await apiGet<ApiRecord>(`/api/v1/evidence/${id}`).catch((error: unknown) => {
          if (error instanceof ApiRequestError && error.status === 409) return null;
          throw error;
        });
        const status = record === null ? "" : String(record.status);
        if (status === "clean") {
          setPhoto((current) => ({ ...current, status: "ready", message: "Photo ready." })); return;
        }
        if (status === "rejected" || status === "failed") {
          setPhoto((current) => ({ ...current, status: "failed", evidenceId: null, message: "The photo could not be accepted. Take another one." })); return;
        }
      }
      setPhoto((current) => ({ ...current, status: "failed", evidenceId: null, message: "The photo check is taking too long. Try again." }));
    } catch (error) {
      if (g !== generation.current) return;
      setPhoto((current) => ({ ...current, status: "failed", evidenceId: null,
        message: error instanceof Error && error.message ? error.message : "The photo could not be uploaded. Try again." }));
    }
  }

  /** The photo as it is now, or once a running upload has finished. */
  const settled = useCallback(async (): Promise<EntryPhoto> => {
    for (;;) {
      const work = running.current;
      await work;
      if (work === running.current) return latest.current;
    }
  }, []);

  return { photo, choose, clear, settled, ready: photo.status === "ready" && photo.evidenceId !== null };
}

/** The photo box in a Safe Drop or Payout form: take a photo with the camera, or choose a photo or file. */
export function EntryPhotoField({ label, required, error, photo, onChoose, onClear, note, heading = true }: {
  /** Daily transactions: the short form, with this line under the buttons ("" for none). */
  readonly note?: string; readonly heading?: boolean;
  readonly label: string; readonly required: boolean; readonly error?: string | undefined;
  readonly photo: EntryPhoto; readonly onChoose: (file: File | null) => void; readonly onClear: () => void;
}) {
  const cameraId = useId(), fileId = useId(), statusId = useId(), errorId = useId(), headingId = useId();
  const camera = useRef<HTMLInputElement>(null), files = useRef<HTMLInputElement>(null);
  const describedBy = [photo.message ? statusId : "", error ? errorId : ""].filter(Boolean).join(" ") || undefined;
  const reset = () => { if (camera.current) camera.current.value = ""; if (files.current) files.current.value = ""; };
  const picked = (event: { readonly target: HTMLInputElement }) => onChoose(event.target.files?.[0] ?? null);
  return (
    <div className={`form-field entry-photo${note === undefined ? "" : " entry-photo--short"}`} role="group" aria-labelledby={headingId}>
      <span id={headingId} className={heading ? "entry-photo__label" : "visually-hidden"}>{label}{note !== undefined ? "" : required ? " (required)" : " (optional)"}</span>
      <div className="entry-photo__actions">
        <label htmlFor={cameraId} className="module-button module-button--secondary entry-photo__pick" onClick={(event) => cameraLabelClick(event, onChoose, { title: label })}>{note === undefined ? null : <TxIcon name="camera" />}Take photo</label>
        <input ref={camera} id={cameraId} className="entry-photo__input" name="photo_camera" type="file" accept="image/*" capture="environment"
          aria-label={`${label}: take photo`} aria-invalid={error ? true : undefined} aria-describedby={describedBy} onChange={picked} />
        <label htmlFor={fileId} className="module-button module-button--secondary entry-photo__pick">{note === undefined ? "Choose photo or file" : "Choose file"}</label>
        <input ref={files} id={fileId} className="entry-photo__input" name="photo" type="file" accept="image/*,application/pdf"
          aria-label={`${label}: choose photo or file`} aria-invalid={error ? true : undefined} aria-describedby={describedBy} onChange={picked} />
      </div>
      {note ? <span className="tx-hint">{note}</span> : null}
      {photo.previewUrl ? <span className="entry-photo__preview" role="img" aria-label={`Preview of ${photo.fileName}`}
        style={{ backgroundImage: `url("${photo.previewUrl}")` }} /> : photo.fileName && photo.status !== "failed" ? <span className="entry-photo__file">{photo.fileName}</span> : null}
      {photo.message ? (
        <span id={statusId} role="status" className={`entry-photo__status entry-photo__status--${photo.status}`}>
          {photo.status === "ready" ? "✓ " : ""}{photo.message}
        </span>
      ) : null}
      {photo.status !== "none" ? (
        <button type="button" className="module-button module-button--secondary entry-photo__remove"
          onClick={() => { onClear(); reset(); }}>Remove photo</button>
      ) : null}
      {error ? <span id={errorId} className="field-error" role="alert">{error}</span> : null}
    </div>
  );
}

/** The photos attached to a Safe Drop or Payout, as thumbnails that open in the in-app photo viewer. */
export function EntryPhotoGallery({ evidenceIds, canView, compact = false }: { readonly evidenceIds: readonly string[]; readonly canView: boolean; readonly compact?: boolean }) {
  const [types, setTypes] = useState<Readonly<Record<string, string>>>({});
  const [open, setOpen] = useState<number | null>(null);
  const key = evidenceIds.join(",");
  useEffect(() => {
    if (!canView || key === "") return;
    let live = true;
    for (const id of key.split(",")) {
      void apiGet<ApiRecord>(`/api/v1/evidence/${id}`)
        .then((record) => { if (live) setTypes((current) => ({ ...current, [id]: String(record.media_type ?? "") })); })
        .catch(() => { if (live) setTypes((current) => ({ ...current, [id]: "denied" })); });
    }
    return () => { live = false; };
  }, [canView, key]);
  if (evidenceIds.length === 0) return <span className="entry-photo__none">No photo{compact ? "" : " attached"}</span>;
  if (!canView) return <span>{evidenceIds.length} attachment{evidenceIds.length === 1 ? "" : "s"} (you need report-file access to open)</span>;
  const shown = evidenceIds.filter((id) => types[id] !== "denied");
  const items: ViewerItem[] = shown.map((id, index) => ({ id, mediaType: types[id] ?? "", label: `Photo ${index + 1}` }));
  return (
    <span className={`entry-photo__gallery${compact ? " entry-photo__gallery--compact" : ""}`}>
      {evidenceIds.map((id) => {
        if (types[id] === "denied") return <span key={id} className="entry-photo__none">Photo not available to you</span>;
        const position = shown.indexOf(id);
        return (
          <button key={id} type="button" className="entry-photo__link" onClick={() => setOpen(position)} aria-label={`Open photo ${position + 1}`}>
            {types[id]?.startsWith("image/")
              ? <span className="entry-photo__thumb" role="img" aria-label={`Photo ${position + 1}`} style={{ backgroundImage: `url("/api/v1/evidence/${id}/download?view=1")` }} />
              : <span className="text-link">{types[id] === undefined ? "Loading…" : `Open attachment ${position + 1}`}</span>}
          </button>
        );
      })}
      {open !== null ? <PhotoViewer items={items} start={open} onClose={() => setOpen(null)} /> : null}
    </span>
  );
}
