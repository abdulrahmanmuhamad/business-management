import sharp from "sharp";

/**
 * Small copies of photos for lists and thumbnails (owner, 18 Nov 2026: "low memory" on phones). The phone gets a
 * JPEG of at most 480 px instead of the full photo (about 0.03 MB instead of 1-5 MB to download, and about 1 MB
 * instead of 12-48 MB of phone memory). Only JPEG, PNG and WebP photos are shrunk; SVG and anything else is never
 * passed to the image library. Nothing is stored: the copy is made when asked for.
 */
export const THUMBNAIL_MAX_SIDE = 480;
const SHRINKABLE = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_INPUT_BYTES = 60 * 1024 * 1024;
const MAX_INPUT_PIXELS = 100_000_000;
sharp.cache(false);
sharp.concurrency(1);

export const wantsThumbnail = (request: Request) => new URL(request.url).searchParams.get("thumb") === "1";
export const thumbnailable = (mediaType: string | null) => mediaType !== null && SHRINKABLE.has(mediaType.toLowerCase());

/**
 * Reads the photo and returns the small JPEG, or null when it cannot be read as a picture. `recheck` (the caller's
 * current-access check for the same tenant, photo and version) runs before each chunk and, post-#240 audit CP06, once
 * more after the conversion: access lost while the picture was being shrunk stops the reply (recheck throws).
 */
export async function photoThumbnail(chunks: AsyncIterable<Uint8Array>, beforeEachChunk?: () => Promise<void>): Promise<Buffer | null> {
  const parts: Uint8Array[] = []; let total = 0;
  for await (const chunk of chunks) {
    if (beforeEachChunk) await beforeEachChunk();
    total += chunk.byteLength;
    if (total > MAX_INPUT_BYTES) return null;
    parts.push(chunk);
  }
  let small: Buffer;
  try {
    small = await sharp(Buffer.concat(parts), { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" })
      .rotate()
      .resize(THUMBNAIL_MAX_SIDE, THUMBNAIL_MAX_SIDE, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 76 })
      .toBuffer();
  } catch {
    return null;
  }
  parts.length = 0;
  if (beforeEachChunk) await beforeEachChunk();
  return small;
}

export function thumbnailResponse(body: Buffer, extraHeaders: Record<string, string>): Response {
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      ...extraHeaders,
      "content-type": "image/jpeg",
      "content-length": String(body.byteLength),
      "content-disposition": "inline",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff"
    }
  });
}
