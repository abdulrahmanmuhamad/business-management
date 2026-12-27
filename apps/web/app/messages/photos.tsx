'use client';
import { useEffect, useRef, useState } from 'react';
import { ModalDialog } from '../modal-dialog';
import { inPageCameraAvailable, takePhoto } from '../in-page-camera';
import { preparePhotoForUpload } from '../photo-upload';
import { PlainProblem } from './messages-api';

const LIMIT = 1_000_000;
/** One photo per message, made at most 1 MB here on the device. */
export async function smallJpeg(file: File): Promise<File> {
  for (const [side, quality] of [[1600, 0.82], [1280, 0.75], [1000, 0.7], [800, 0.6]] as const) {
    const made = await preparePhotoForUpload(file, side, quality);
    if (made.type !== 'image/jpeg') break;
    if (made.size <= LIMIT) {
      // A file that could not be redrawn comes back unchanged: only a picture this browser can open is sent.
      const picture = await createImageBitmap(made).catch(() => null);
      if (picture === null) break;
      picture.close();
      return made;
    }
  }
  throw new PlainProblem('This photo could not be used. Try another one.');
}

export function CameraIcon() {
  return <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round"><path d="M3 8h4l2-3h6l2 3h4v11H3z" /><circle cx="12" cy="13" r="3.5" /></svg>;
}

/** "Add a photo": on a phone it asks camera or gallery; on a computer it opens the file picker. */
export function PhotoButton({ onPhoto, onProblem, disabled, compact = false }: { readonly onPhoto: (file: File) => void; readonly onProblem: (text: string) => void; readonly disabled: boolean; readonly compact?: boolean }) {
  const chooser = useRef<HTMLInputElement>(null), camera = useRef<HTMLInputElement>(null);
  const [asking, setAsking] = useState(false), [busy, setBusy] = useState(false);
  const add = (file: File | undefined) => {
    setAsking(false);
    if (file === undefined) return;
    setBusy(true);
    void smallJpeg(file).then(onPhoto, error => onProblem(error instanceof PlainProblem ? error.message : 'This photo could not be used. Try another one.')).finally(() => setBusy(false));
  };
  return <>
    <button type="button" className={compact ? 'msg-photo-button' : 'module-button module-button--secondary'} disabled={disabled || busy} {...(compact ? { 'aria-label': busy ? 'Preparing the photo' : 'Add a photo' } : {})}
      onClick={() => { if (inPageCameraAvailable()) setAsking(true); else chooser.current?.click(); }}>{compact ? <CameraIcon /> : busy ? 'Preparing the photo…' : 'Add a photo'}</button>
    <input ref={chooser} type="file" accept="image/*" hidden aria-label="Choose a photo" onChange={event => { add(event.target.files?.[0]); event.target.value = ''; }} />
    <input ref={camera} type="file" accept="image/*" capture="environment" hidden aria-label="Take a photo" onChange={event => { add(event.target.files?.[0]); event.target.value = ''; }} />
    {asking && <ModalDialog title="Add a photo" panel onClose={() => setAsking(false)}><div className="msg-sheet">
      <button type="button" className="module-button" onClick={() => takePhoto(camera.current, add, { title: 'Message photo', maxSide: 1600 })}>Take a photo</button>
      <button type="button" className="module-button module-button--secondary" onClick={() => chooser.current?.click()}>Choose a photo</button></div></ModalDialog>}
  </>;
}
/** The chosen photo before it is sent. */
export function PhotoDraft({ file, onRemove, disabled }: { readonly file: File; readonly onRemove: () => void; readonly disabled: boolean }) {
  const url = useObjectUrl(file);
  return <div className="msg-draft-photo">
    {/* eslint-disable-next-line @next/next/no-img-element -- a photo still on this device */}
    {url !== null && <img src={url} alt="Photo to send" />}
    <button type="button" className="msg-link" disabled={disabled} onClick={onRemove}>Remove photo</button></div>;
}
export function useObjectUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (blob === null) return;
    const made = URL.createObjectURL(blob);
    const show = window.setTimeout(() => setUrl(made), 0);
    return () => { window.clearTimeout(show); URL.revokeObjectURL(made); setUrl(null); };
  }, [blob]);
  return url;
}

/** A photo in a message: a small picture that opens full screen. `load` is used for a private photo, opened on this device. */
export function MessagePhoto({ src, load, alt }: { readonly src?: string; readonly load?: () => Promise<Blob>; readonly alt: string }) {
  const [near, setNear] = useState(false), [blob, setBlob] = useState<Blob | null>(null), [failed, setFailed] = useState(false), [open, setOpen] = useState(false);
  const box = useRef<HTMLButtonElement>(null), loader = useRef(load);
  useEffect(() => { loader.current = load; });
  useEffect(() => {
    const element = box.current;
    if (element === null) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { setNear(true); observer.disconnect(); } }, { rootMargin: '200px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!near || failed || loader.current === undefined) return;
    let live = true;
    loader.current().then(value => { if (live) setBlob(value); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [near, failed]);
  const made = useObjectUrl(blob), shown = src ?? made;
  if (failed) return <span className="msg-photo-failed">This photo can&rsquo;t be opened. <button type="button" className="msg-link" onClick={() => setFailed(false)}>Try again</button></span>;
  return <>
    <button ref={box} type="button" className="msg-photo" aria-label={`Open ${alt}`} onClick={() => { if (shown !== null) setOpen(true); }}>
      {/* eslint-disable-next-line @next/next/no-img-element -- a private photo streamed by the app or opened on this device */}
      {near && shown !== null ? <img src={shown} alt="" decoding="async" onError={() => setFailed(true)} /> : <span className="msg-photo__wait">Photo</span>}</button>
    {open && shown !== null && <PhotoFull src={shown} alt={alt} onClose={() => setOpen(false)} />}
  </>;
}
/** The small photo of the message a reply answers. The words beside it say "Photo", so it is only a picture here. */
export function QuotePhoto({ src, blob = null }: { readonly src?: string; readonly blob?: Blob | null }) {
  const made = useObjectUrl(blob), shown = src ?? made, [failed, setFailed] = useState<string | null>(null);
  return <span className="msg-quote__photo" aria-hidden="true">
    {/* eslint-disable-next-line @next/next/no-img-element -- as above */}
    {shown !== null && failed !== shown ? <img src={shown} alt="" loading="lazy" decoding="async" onError={() => setFailed(shown)} /> : <CameraIcon />}</span>;
}
function PhotoFull({ src, alt, onClose }: { readonly src: string; readonly alt: string; readonly onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null), [zoomed, setZoomed] = useState(false);
  useEffect(() => { const from = document.activeElement; dialog.current?.showModal(); return () => { if (from instanceof HTMLElement && from.isConnected) from.focus({ preventScroll: true }); }; }, []);
  return <dialog ref={dialog} className="photo-viewer" aria-label={alt} onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="photo-viewer__bar"><strong>{alt}</strong><button type="button" className="module-button" onClick={onClose}>Close</button></div>
    <div className={`photo-viewer__stage${zoomed ? ' photo-viewer__stage--zoomed' : ''}`}>
      {/* eslint-disable-next-line @next/next/no-img-element -- as above */}
      <img src={src} alt={alt} title={zoomed ? 'Tap to fit' : 'Tap to zoom'} onClick={() => setZoomed(value => !value)} /></div></dialog>;
}
