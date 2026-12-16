"use client";

import { markPrepared, PHOTO_MAX_SIDE } from "./photo-upload";

/**
 * Owner, 15 Dec 2026: "Take photo" on phones often ended with "Unable to complete previous operation due to low
 * memory" and the page reloading. That message comes from Android Chrome: `<input capture>` hands the page to the
 * phone's camera app, and on a phone short of memory Android closes Chrome in the background while the camera is
 * open, so the photo (and what was typed) is lost before it ever reaches the page. Shrinking photos after they come
 * back cannot help with that.
 *
 * On phones and tablets "Take photo" now opens the camera inside the page instead, so Chrome stays in front and is
 * never closed. The photo is made straight away as a small JPEG (2000 px, or what the caller asks for), with no
 * full-size camera picture in memory at all. If the camera cannot open here (permission refused, no camera, an old
 * browser) the box says so and offers the phone's camera app as before. Computers keep the file picker.
 */

const QUALITY = 0.85;

/** Set when the browser refused the camera here: from then on "Take photo" goes straight to the phone camera. */
let refused = false;

export interface CameraOptions {
  /** Longest side of the photo in pixels. */
  readonly maxSide?: number;
  readonly quality?: number;
  /** What the photo is of, read out to screen readers: "Safe Drop photo". */
  readonly title?: string;
}

/** True on phones and tablets that can show the camera inside the page. */
export function inPageCameraAvailable(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined" || !window.isSecureContext) return false;
  if (typeof navigator.mediaDevices?.getUserMedia !== "function") return false;
  return !refused && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
}

/**
 * For a "Take photo" label tied to a camera `<input capture>`: on a phone, opens the in-page camera instead of the
 * input, and hands the photo to `onPhoto`. Elsewhere the label works as before.
 */
export function cameraLabelClick(
  event: { readonly currentTarget: HTMLLabelElement; preventDefault(): void },
  onPhoto: (file: File) => void,
  options: CameraOptions = {}
): void {
  const control = event.currentTarget.control;
  const input = control instanceof HTMLInputElement ? control : null;
  if (input?.disabled === true || !inPageCameraAvailable()) return;
  event.preventDefault();
  void openInPageCamera({ ...options, fallback: input === null ? undefined : () => input.click() }).then((file) => { if (file !== null) onPhoto(file); });
}

/** For a "Take photo" button: the in-page camera on a phone, otherwise the camera input. */
export function takePhoto(input: HTMLInputElement | null, onPhoto: (file: File) => void, options: CameraOptions = {}): void {
  if (input?.disabled === true) return;
  if (!inPageCameraAvailable()) { input?.click(); return; }
  void openInPageCamera({ ...options, fallback: input === null ? undefined : () => input.click() }).then((file) => { if (file !== null) onPhoto(file); });
}

let open: Promise<File | null> | null = null;

/** Shows the camera over the page. Resolves with the photo, or null when the person cancels. */
export function openInPageCamera(options: CameraOptions & { readonly fallback?: (() => void) | undefined } = {}): Promise<File | null> {
  if (open !== null) return Promise.resolve(null);
  const shown = show(options).finally(() => { open = null; });
  open = shown;
  return shown;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ""): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  made.className = className;
  if (text) made.textContent = text;
  return made;
}

function button(className: string, text: string, label?: string): HTMLButtonElement {
  const made = element("button", `cam__btn ${className}`, text);
  made.type = "button";
  if (label) made.setAttribute("aria-label", label);
  return made;
}

function stamp(): string {
  const now = new Date(), two = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

function show(options: CameraOptions & { readonly fallback?: (() => void) | undefined }): Promise<File | null> {
  const maxSide = options.maxSide ?? PHOTO_MAX_SIDE, quality = options.quality ?? QUALITY;
  return new Promise<File | null>((resolve) => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    // Owner, 16 Dec 2026: the camera opened behind the EBT pop-up and could not be used. Pop-ups are modal
    // <dialog>s in the browser's top layer, which make the rest of the page untouchable, so the camera is a modal
    // <dialog> too: opened last, it sits on top of any pop-up and is the one part of the page that takes taps.
    const box = element("dialog", "cam");
    box.setAttribute("aria-label", options.title ? `Take photo: ${options.title}` : "Take photo");
    const stage = element("div", "cam__stage");
    const video = element("video", "cam__video");
    video.muted = true; video.playsInline = true; video.autoplay = true;
    video.setAttribute("playsinline", ""); video.setAttribute("muted", "");
    const still = element("img", "cam__still");
    still.alt = "The photo you took"; still.hidden = true;
    const status = element("p", "cam__status", "Opening the camera…");
    status.setAttribute("role", "status");
    stage.append(video, still, status);
    const bar = element("div", "cam__bar");
    const cancel = button("cam__cancel", "Cancel");
    const shutter = button("cam__shutter", "", "Take the photo");
    shutter.disabled = true;
    const light = button("cam__light", "Light", "Turn the light on");
    light.hidden = true; light.setAttribute("aria-pressed", "false");
    const retake = button("cam__retake", "Retake"); retake.hidden = true;
    const use = button("cam__use", "Use photo"); use.hidden = true;
    const phone = button("cam__phone", "Use the phone camera"); phone.hidden = true;
    bar.append(cancel, light, shutter, retake, use, phone);
    box.append(stage, bar);

    let stream: MediaStream | null = null, photo: Blob | null = null, stillUrl: string | null = null, finished = false;
    const stopStream = () => { for (const track of stream?.getTracks() ?? []) track.stop(); stream = null; video.srcObject = null; };
    const dropStill = () => { if (stillUrl !== null) URL.revokeObjectURL(stillUrl); stillUrl = null; still.removeAttribute("src"); photo = null; };
    const finish = (result: File | null) => {
      if (finished) return;
      finished = true;
      stopStream(); dropStill();
      document.removeEventListener("keydown", keys, true);
      if (box.open) box.close();
      box.remove();
      document.body.style.overflow = overflow;
      before?.focus({ preventScroll: true });
      resolve(result);
    };
    const keys = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(null); return; }
      if (event.key !== "Tab") return;
      const focusable = [...bar.querySelectorAll<HTMLButtonElement>("button")].filter((item) => !item.hidden && !item.disabled);
      if (focusable.length === 0) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    const failed = (message: string) => {
      stopStream();
      video.hidden = true; shutter.hidden = true; light.hidden = true;
      status.textContent = options.fallback ? `${message} You can use the phone camera instead.` : message;
      status.classList.add("cam__status--problem");
      if (options.fallback) { phone.hidden = false; phone.focus(); } else cancel.focus();
    };
    const live = () => { video.hidden = false; still.hidden = true; shutter.hidden = false; retake.hidden = true; use.hidden = true; };

    cancel.addEventListener("click", () => finish(null));
    phone.addEventListener("click", () => {
      const fallback = options.fallback;
      finish(null);
      // Still inside the tap, so the browser lets the camera input open.
      fallback?.();
    });
    light.addEventListener("click", () => {
      const track = stream?.getVideoTracks()[0];
      if (!track) return;
      const on = light.getAttribute("aria-pressed") !== "true";
      void track.applyConstraints({ advanced: [{ torch: on } as MediaTrackConstraintSet] }).then(() => {
        light.setAttribute("aria-pressed", String(on));
        light.setAttribute("aria-label", on ? "Turn the light off" : "Turn the light on");
      }, () => { light.hidden = true; });
    });
    shutter.addEventListener("click", () => {
      const width = video.videoWidth, height = video.videoHeight;
      if (width < 1 || height < 1) return;
      const scale = Math.min(1, maxSide / Math.max(width, height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const context = canvas.getContext("2d");
      if (context === null) { failed("The photo could not be made here."); return; }
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      shutter.disabled = true;
      canvas.toBlob((blob) => {
        canvas.width = 0; canvas.height = 0;
        shutter.disabled = false;
        if (finished) return;
        if (blob === null || blob.size === 0) { status.textContent = "The photo could not be made. Try again."; return; }
        dropStill();
        photo = blob; stillUrl = URL.createObjectURL(blob); still.src = stillUrl;
        video.pause();
        video.hidden = true; still.hidden = false; shutter.hidden = true; light.hidden = true;
        retake.hidden = false; use.hidden = false;
        status.textContent = "Check the photo is clear, then tap Use photo.";
        use.focus();
      }, "image/jpeg", quality);
    });
    retake.addEventListener("click", () => {
      dropStill(); live();
      light.hidden = light.dataset.torch !== "yes";
      status.textContent = "";
      void video.play().catch(() => undefined);
      shutter.focus();
    });
    use.addEventListener("click", () => {
      if (photo === null) return;
      const file = new File([photo], `photo-${stamp()}.jpg`, { type: "image/jpeg", lastModified: Date.now() });
      finish(markPrepared(file, maxSide));
    });

    // Escape on a modal dialog closes it natively; route it through finish so the camera is turned off.
    box.addEventListener("cancel", (event) => { event.preventDefault(); finish(null); });
    document.addEventListener("keydown", keys, true);
    document.body.style.overflow = "hidden";
    document.body.append(box);
    if (typeof box.showModal === "function") box.showModal(); else box.setAttribute("open", "");
    cancel.focus();

    navigator.mediaDevices.getUserMedia({
      audio: false,
      // Ask for a sharp picture; the phone gives the nearest it has. Receipts need the text readable.
      video: { facingMode: { ideal: "environment" }, width: { ideal: 4096 }, height: { ideal: 3072 } }
    }).then(async (got) => {
      if (finished) { for (const track of got.getTracks()) track.stop(); return; }
      stream = got;
      video.srcObject = got;
      await video.play().catch(() => undefined);
      if (video.videoWidth < 1) await new Promise<void>((ready) => { video.addEventListener("loadedmetadata", () => ready(), { once: true }); window.setTimeout(ready, 4000); });
      if (finished) return;
      if (video.videoWidth < 1) { failed("The camera did not start."); return; }
      const track = got.getVideoTracks()[0];
      const capabilities = typeof track?.getCapabilities === "function" ? track.getCapabilities() as MediaTrackCapabilities & { torch?: boolean } : {};
      if (capabilities.torch === true) { light.dataset.torch = "yes"; light.hidden = false; }
      status.textContent = "";
      shutter.disabled = false;
      shutter.focus();
    }, (error: unknown) => {
      if (finished) return;
      const name = error instanceof DOMException ? error.name : "";
      if (name === "NotAllowedError" || name === "SecurityError" || name === "NotFoundError") refused = true;
      failed(name === "NotAllowedError" || name === "SecurityError"
        ? "Camera access is turned off for this site."
        : name === "NotFoundError" || name === "OverconstrainedError" ? "No camera was found." : "The camera could not open here.");
    });
  });
}
