import sharp from "sharp";

/** Photos in Messages: what may be stored, checked from the bytes and never from what the phone says they are. */
export const MAX_MESSAGE_PHOTO_BYTES = 1_100_000;
const MAX_SIDE = 2048;
/** The app sends at most 1 MB made smaller on the phone. A small file can still claim a huge picture. */
export const MAX_MESSAGE_PHOTO_PIXELS = 8_000_000;
/** Drawing a picture takes memory and processor time, so few run at once and few may wait. */
export const PHOTOS_AT_ONCE = 2;
export const PHOTOS_WAITING = 6;
sharp.concurrency(1);

let drawing = 0;
const waiting: (() => void)[] = [];
/** "busy": too many are waiting already. */
async function inTurn<T>(work: () => Promise<T>): Promise<T | "busy"> {
  if (drawing >= PHOTOS_AT_ONCE) {
    if (waiting.length >= PHOTOS_WAITING) return "busy";
    await new Promise<void>((go) => { waiting.push(go); }); // the one that finishes hands its place over
  } else drawing += 1;
  try { return await work(); } finally { const next = waiting.shift(); if (next === undefined) drawing -= 1; else next(); }
}

/** The three picture types the app takes, recognised by their first bytes. */
export function pictureType(bytes: Uint8Array): "image/jpeg" | "image/png" | "image/webp" | null {
  const starts = (at: number, ...values: number[]) => bytes.length >= at + values.length && values.every((value, index) => bytes[at + index] === value);
  if (starts(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

/**
 * A photo for an announcement or the team chat, drawn again as a JPEG: hidden data such as the place it was taken is left
 * out, and a file that only looks like a picture is refused (null). Private photos never come here: they arrive encrypted.
 */
export async function cleanMessagePhoto(bytes: Buffer): Promise<Buffer | "busy" | null> {
  return pictureType(bytes) === null ? null : await inTurn(() => redraw(bytes));
}
async function redraw(bytes: Buffer): Promise<Buffer | null> {
  try {
    // Reads the header only; nothing is decoded yet.
    const { width, height } = await sharp(bytes, { limitInputPixels: MAX_MESSAGE_PHOTO_PIXELS }).metadata();
    if (width * height > MAX_MESSAGE_PHOTO_PIXELS) return null;
  } catch { return null; }
  for (const [side, quality] of [[MAX_SIDE, 82], [1600, 72], [1200, 60]] as const) {
    let clean: Buffer;
    try {
      clean = await sharp(bytes, { limitInputPixels: MAX_MESSAGE_PHOTO_PIXELS, failOn: "error" }).rotate()
        .resize(side, side, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality }).toBuffer();
    } catch { return null; }
    if (clean.byteLength <= MAX_MESSAGE_PHOTO_BYTES) return clean;
  }
  return null;
}
