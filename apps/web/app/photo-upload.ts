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

/** Width, height and EXIF orientation (1-8) read from a JPEG's first bytes, or null when they are not there. */
export function jpegInfo(bytes: Uint8Array): { readonly width: number; readonly height: number; readonly orientation: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let orientation = 1;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xff) { at++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0);
    if (length < 2) return null;
    const start = at + 4;
    if (marker === 0xe1) orientation = exifOrientation(bytes, start, Math.min(bytes.length, at + 2 + length)) ?? orientation;
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (frame) {
      if (start + 5 > bytes.length) return null;
      const height = ((bytes[start + 1] ?? 0) << 8) | (bytes[start + 2] ?? 0);
      const width = ((bytes[start + 3] ?? 0) << 8) | (bytes[start + 4] ?? 0);
      return width > 0 && height > 0 ? { width, height, orientation } : null;
    }
    at += 2 + length;
  }
  return null;
}

function exifOrientation(bytes: Uint8Array, start: number, end: number): number | null {
  // "Exif\0\0", then a TIFF header ("II" little-endian or "MM" big-endian) and the first directory.
  if (end - start < 14 || bytes[start] !== 0x45 || bytes[start + 1] !== 0x78 || bytes[start + 2] !== 0x69 || bytes[start + 3] !== 0x66) return null;
  const tiff = start + 6;
  const little = bytes[tiff] === 0x49;
  if (!little && bytes[tiff] !== 0x4d) return null;
  const u16 = (at: number) => at + 2 > end ? -1 : little ? (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) : ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
  const u32 = (at: number) => at + 4 > end ? -1 : little
    ? ((bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) | ((bytes[at + 2] ?? 0) << 16)) + (bytes[at + 3] ?? 0) * 0x1000000
    : (bytes[at] ?? 0) * 0x1000000 + (((bytes[at + 1] ?? 0) << 16) | ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0));
  const directory = u32(tiff + 4);
  if (directory < 0) return null;
  const first = tiff + directory, count = u16(first);
  for (let index = 0; index < count && index < 200; index++) {
    const entry = first + 2 + index * 12;
    if (u16(entry) === 0x0112) { const value = u16(entry + 8); return value >= 1 && value <= 8 ? value : null; }
  }
  return null;
}

/** The size the photo is drawn at: at most `maxSide` on its long side and at most MAX_PIXELS in all. */
function targetSize(width: number, height: number, maxSide: number): { readonly width: number; readonly height: number } {
  let scale = Math.min(1, maxSide / Math.max(width, height));
  scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (width * height)));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

type Picture = { readonly source: CanvasImageSource; readonly width: number; readonly height: number; readonly close: () => void };

async function decode(file: File, maxSide: number): Promise<Picture> {
  if (typeof createImageBitmap === "function") {
    // Owner, 15 Dec 2026 (still "low memory" with camera photos): for a JPEG the size is read from the file's first
    // bytes and the browser is asked for the small picture straight away, so a full-size copy of a 50-200 MB camera
    // picture is never kept while the photo is prepared.
    const info = await file.slice(0, 256 * 1024).arrayBuffer().then((buffer) => jpegInfo(new Uint8Array(buffer)), () => null);
    if (info !== null) {
      const turned = info.orientation >= 5;
      const size = targetSize(turned ? info.height : info.width, turned ? info.width : info.height, maxSide);
      if (size.width < (turned ? info.height : info.width)) {
        try {
          const bitmap = await createImageBitmap(file, { imageOrientation: "from-image", resizeWidth: size.width, resizeHeight: size.height, resizeQuality: "high" });
          return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
        } catch { /* try without resizing below */ }
      }
    }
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

/** Photos already made as a clean JPEG here (the in-page camera), with the long side they were made at. */
const prepared = new WeakMap<File, number>();
export function markPrepared(file: File, maxSide: number): File { prepared.set(file, maxSide); return file; }

/** Returns a clean JPEG copy of a photo, or the original file when it is not a photo or cannot be read. */
export function preparePhotoForUpload(file: File, maxSide: number = PHOTO_MAX_SIDE, quality: number = QUALITY): Promise<File> {
  if (!isPhoto(file) || typeof document === "undefined") return Promise.resolve(file);
  const madeAt = prepared.get(file);
  if (madeAt !== undefined && madeAt <= maxSide) return Promise.resolve(file);
  const turn = queue.then(() => prepare(file, maxSide, quality), () => prepare(file, maxSide, quality));
  queue = turn.catch(() => undefined);
  return turn;
}

async function prepare(file: File, maxSide: number, quality: number): Promise<File> {
  let picture;
  try { picture = await decode(file, maxSide); } catch { return file; }
  try {
    if (picture.width < 1 || picture.height < 1) return file;
    const { width, height } = targetSize(picture.width, picture.height, maxSide);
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

