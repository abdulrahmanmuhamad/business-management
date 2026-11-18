"use client";

/**
 * Phone cameras often save photos the server's strict file check refuses: very large pictures
 * (over 16 megapixels or 8192 px a side) and extra camera data stored after the end of the JPEG
 * (Samsung and many other Android phones do this). Before a photo is uploaded it is redrawn in the
 * browser as a plain JPEG, turned the right way up and no larger than `maxSide` pixels on its
 * longest side (2000 px keeps receipts and drop slips sharp while keeping uploads small). PDFs, CSV files and anything the browser cannot read as a picture are sent unchanged.
 */
export const PHOTO_MAX_SIDE = 2000;
const MAX_PIXELS = 12_000_000;
const QUALITY = 0.82;

export function isPhoto(file: File): boolean {
  return file.type.startsWith("image/") || /\.(jpe?g|png|heic|heif|webp)$/iu.test(file.name);
}

async function decode(file: File): Promise<{ readonly source: CanvasImageSource; readonly width: number; readonly height: number; readonly close: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch { /* fall back to an <img> element below */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode();
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, close: () => undefined };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function jpegName(name: string): string {
  const base = name.replace(/\.[^./\\]+$/u, "").trim() || "photo";
  return `${base}.jpg`;
}

/**
 * Owner, 18 Nov 2026 ("low memory" on phones): an opened camera photo takes 50-200 MB of memory, so several photos
 * picked together are prepared one after another, never at the same time. Each caller still gets its own result.
 */
let queue: Promise<unknown> = Promise.resolve();

/** Returns a clean JPEG copy of a photo, or the original file when it is not a photo or cannot be read. */
export function preparePhotoForUpload(file: File, maxSide: number = PHOTO_MAX_SIDE, quality: number = QUALITY): Promise<File> {
  if (!isPhoto(file) || typeof document === "undefined") return Promise.resolve(file);
  const turn = queue.then(() => prepare(file, maxSide, quality), () => prepare(file, maxSide, quality));
  queue = turn.catch(() => undefined);
  return turn;
}

async function prepare(file: File, maxSide: number, quality: number): Promise<File> {
  let picture;
  try { picture = await decode(file); } catch { return file; }
  try {
    if (picture.width < 1 || picture.height < 1) return file;
    let scale = Math.min(1, maxSide / Math.max(picture.width, picture.height));
    scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (picture.width * picture.height)));
    const width = Math.max(1, Math.round(picture.width * scale));
    const height = Math.max(1, Math.round(picture.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (context === null) return file;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.drawImage(picture.source, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, "image/jpeg", quality); });
    canvas.width = 0; canvas.height = 0; // give the picture's memory back now, not when the page is closed
    if (blob === null || blob.size === 0) return file;
    return new File([blob], jpegName(file.name), { type: "image/jpeg", lastModified: file.lastModified });
  } catch {
    return file;
  } finally {
    picture.close();
  }
}

/**
 * A small copy of a photo for lists and thumbnails (owner, 18 Nov 2026). The full photo is opened once, in the same
 * one-at-a-time queue, shrunk to `maxSide` and released, so a page of 30 thumbnails keeps about 30 small pictures
 * in memory instead of 30 full ones. Returns null when the browser cannot read it (the caller shows the original).
 */
export function smallPhoto(blob: Blob, maxSide = 480): Promise<Blob | null> {
  const turn = queue.then(() => shrink(blob, maxSide), () => shrink(blob, maxSide));
  queue = turn.catch(() => undefined);
  return turn;
}

async function shrink(blob: Blob, maxSide: number): Promise<Blob | null> {
  if (typeof document === "undefined") return null;
  let picture;
  try { picture = await decode(new File([blob], "photo", { type: blob.type })); } catch { return null; }
  try {
    if (picture.width < 1 || picture.height < 1) return null;
    const scale = Math.min(1, maxSide / Math.max(picture.width, picture.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(picture.width * scale));
    canvas.height = Math.max(1, Math.round(picture.height * scale));
    const context = canvas.getContext("2d");
    if (context === null) return null;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(picture.source, 0, 0, canvas.width, canvas.height);
    const small = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, "image/jpeg", 0.8); });
    canvas.width = 0; canvas.height = 0;
    return small !== null && small.size > 0 ? small : null;
  } catch {
    return null;
  } finally {
    picture.close();
  }
}
