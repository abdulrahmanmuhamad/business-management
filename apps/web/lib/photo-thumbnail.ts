import sharp from "sharp";

/**
 * Small copies of photos for lists and thumbnails (owner, 18 Nov 2026: "low memory" on phones). The phone gets a
 * JPEG of at most 480 px instead of the full photo (about 0.03 MB instead of 1-5 MB to download, and about 1 MB
 * instead of 12-48 MB of phone memory). Only JPEG, PNG and WebP photos are shrunk; SVG and anything else is never
 * passed to the image library.
 *
 * Review H4 (21 Dec 2026): a small copy used to be rebuilt from the full photo on every view and sent with no-store.
 * Now (1) each made copy is kept in this process's memory, keyed by business, photo, version and digest, within
 * THUMBNAIL_CACHE_BYTES, and (2) it is sent with an ETag and "private, no-cache": the phone keeps it but asks again
 * each time, and the server answers 304 Not Modified only after the caller has checked access again. Nothing is
 * written to disk; the memory is per web process and empties on restart.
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

const THUMBNAIL_CACHE_BYTES = 32 * 1024 * 1024;
const thumbnails = new Map<string, Buffer>();
let thumbnailBytes = 0;

/** One stored object version: the copy for it never changes. */
export interface ThumbnailIdentity { readonly tenantId: string; readonly objectId: string; readonly objectVersion: number; readonly sha256: string }
const cacheKey = (item: ThumbnailIdentity) => `${item.tenantId}:${item.objectId}:${item.objectVersion}:${item.sha256}`;
export const thumbnailEtag = (item: ThumbnailIdentity) => `"t1-${item.objectVersion}-${item.sha256.slice(0, 40)}"`;

export function cachedThumbnail(item: ThumbnailIdentity): Buffer | undefined {
  const key = cacheKey(item), found = thumbnails.get(key);
  if (found !== undefined) { thumbnails.delete(key); thumbnails.set(key, found); } // most recently used last
  return found;
}

export function rememberThumbnail(item: ThumbnailIdentity, body: Buffer): void {
  const key = cacheKey(item);
  if (body.byteLength > THUMBNAIL_CACHE_BYTES / 8 || thumbnails.has(key)) return;
  thumbnails.set(key, body); thumbnailBytes += body.byteLength;
  for (const [oldest, value] of thumbnails) {
    if (thumbnailBytes <= THUMBNAIL_CACHE_BYTES) break;
    thumbnails.delete(oldest); thumbnailBytes -= value.byteLength;
  }
}

/** For tests. */
export function forgetThumbnails(): void { thumbnails.clear(); thumbnailBytes = 0; }

/** The phone already holds this exact copy. Only call after access was checked for this request. */
export function thumbnailNotModified(request: Request, item: ThumbnailIdentity): Response | null {
  const sent = request.headers.get("if-none-match");
  if (sent === null || !sent.split(",").map((tag) => tag.trim().replace(/^W\//u, "")).includes(thumbnailEtag(item))) return null;
  return new Response(null, { status: 304, headers: { etag: thumbnailEtag(item), "cache-control": "private, no-cache", vary: "Cookie" } });
}

export function thumbnailResponse(body: Buffer, extraHeaders: Record<string, string>, item?: ThumbnailIdentity): Response {
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      ...extraHeaders,
      ...(item === undefined ? {} : { etag: thumbnailEtag(item), "cache-control": "private, no-cache", vary: "Cookie" }),
      "content-type": "image/jpeg",
      "content-length": String(body.byteLength),
      "content-disposition": "inline",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff"
    }
  });
}
