"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { preparePhotoForUpload } from "../photo-upload";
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
  const [photo, setPhoto] = useState<EntryPhoto>(empty);
  const generation = useRef(0);
  const preview = useRef<string | null>(null);
  const release = () => { if (preview.current) URL.revokeObjectURL(preview.current); preview.current = null; };
  useEffect(() => () => { generation.current++; release(); }, []);

  const clear = useCallback(() => { generation.current++; release(); setPhoto(empty); }, []);

  const choose = useCallback(async (picked: File | null) => {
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
      await uploadEvidenceContent(`/api/v1/evidence/${id}/content`, file, idempotencyKey("entry-photo-content"));
      if (g !== generation.current) return;
      setPhoto((current) => ({ ...current, status: "checking", evidenceId: id, message: "Checking the photo…" }));
      for (let attempt = 0; attempt < 60; attempt++) {
        await pause(attempt < 5 ? 600 : 1500);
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
  }, [locationId]);

  return { photo, choose, clear, ready: photo.status === "ready" && photo.evidenceId !== null };
}

/** The photo box in a Safe Drop or Payout form: camera on phones, a preview, and the check status. */
export function EntryPhotoField({ label, required, error, photo, onChoose, onClear }: {
  readonly label: string; readonly required: boolean; readonly error?: string | undefined;
  readonly photo: EntryPhoto; readonly onChoose: (file: File | null) => void; readonly onClear: () => void;
}) {
  const inputId = useId(), statusId = useId(), errorId = useId();
  const input = useRef<HTMLInputElement>(null);
  const describedBy = [photo.message ? statusId : "", error ? errorId : ""].filter(Boolean).join(" ") || undefined;
  return (
    <div className="form-field entry-photo">
      <label htmlFor={inputId}><span>{label}{required ? " (required)" : " (optional)"}</span></label>
      <input ref={input} id={inputId} name="photo" type="file" accept="image/*,application/pdf" capture="environment"
        aria-invalid={error ? true : undefined} aria-describedby={describedBy}
        onChange={(event) => onChoose(event.target.files?.[0] ?? null)} />
      {photo.previewUrl ? <span className="entry-photo__preview" role="img" aria-label={`Preview of ${photo.fileName}`}
        style={{ backgroundImage: `url("${photo.previewUrl}")` }} /> : null}
      {photo.message ? (
        <span id={statusId} role="status" className={`entry-photo__status entry-photo__status--${photo.status}`}>
          {photo.status === "ready" ? "✓ " : ""}{photo.message}
        </span>
      ) : null}
      {photo.status !== "none" ? (
        <button type="button" className="module-button module-button--secondary entry-photo__remove"
          onClick={() => { onClear(); if (input.current) input.current.value = ""; }}>Remove photo</button>
      ) : null}
      {error ? <span id={errorId} className="field-error" role="alert">{error}</span> : null}
    </div>
  );
}

/** The photos attached to a Safe Drop or Payout, as thumbnails that open the full file. */
export function EntryPhotoGallery({ evidenceIds, canView }: { readonly evidenceIds: readonly string[]; readonly canView: boolean }) {
  const [types, setTypes] = useState<Readonly<Record<string, string>>>({});
  const key = evidenceIds.join(",");
  useEffect(() => {
    if (!canView || key === "") return;
    let live = true;
    for (const id of key.split(",")) {
      void apiGet<ApiRecord>(`/api/v1/evidence/${id}`)
        .then((record) => { if (live) setTypes((current) => ({ ...current, [id]: String(record.media_type ?? "") })); })
        .catch(() => { if (live) setTypes((current) => ({ ...current, [id]: "unknown" })); });
    }
    return () => { live = false; };
  }, [canView, key]);
  if (evidenceIds.length === 0) return <span className="entry-photo__none">No photo attached</span>;
  if (!canView) return <span>{evidenceIds.length} attachment{evidenceIds.length === 1 ? "" : "s"} (you need report-file access to open)</span>;
  return (
    <span className="entry-photo__gallery">
      {evidenceIds.map((id, index) => {
        const href = `/api/v1/evidence/${id}/download`;
        return (
          <a key={id} className="entry-photo__link" href={href} target="_blank" rel="noreferrer">
            {types[id]?.startsWith("image/")
              ? <span className="entry-photo__thumb" role="img" aria-label={`Photo ${index + 1}`} style={{ backgroundImage: `url("${href}")` }} />
              : <span className="text-link">{types[id] === "application/pdf" ? `Open PDF ${index + 1}` : `Open attachment ${index + 1}`}</span>}
          </a>
        );
      })}
    </span>
  );
}
