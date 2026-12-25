import sharp from "sharp";

/** Photos in Messages: what may be stored, checked from the bytes and never from what the phone says they are. */
export const MAX_MESSAGE_PHOTO_BYTES = 1_100_000;
const MAX_SIDE = 2048;
const MAX_INPUT_PIXELS = 50_000_000;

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
export async function cleanMessagePhoto(bytes: Buffer): Promise<Buffer | null> {
  if (pictureType(bytes) === null) return null;
  for (const [side, quality] of [[MAX_SIDE, 82], [1600, 72], [1200, 60]] as const) {
    let clean: Buffer;
    try {
      clean = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" }).rotate()
        .resize(side, side, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality }).toBuffer();
    } catch { return null; }
    if (clean.byteLength <= MAX_MESSAGE_PHOTO_BYTES) return clean;
  }
  return null;
}
