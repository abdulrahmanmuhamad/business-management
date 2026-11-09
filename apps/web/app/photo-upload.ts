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

/** Returns a clean JPEG copy of a photo, or the original file when it is not a photo or cannot be read. */
export async function preparePhotoForUpload(file: File, maxSide: number = PHOTO_MAX_SIDE, quality: number = QUALITY): Promise<File> {
  if (!isPhoto(file) || typeof document === "undefined") return file;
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
    if (blob === null || blob.size === 0) return file;
    return new File([blob], jpegName(file.name), { type: "image/jpeg", lastModified: file.lastModified });
  } catch {
    return file;
  } finally {
    picture.close();
  }
}
