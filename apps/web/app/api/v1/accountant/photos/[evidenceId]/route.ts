import { readAccountantPhoto, type AccountantPhoto } from "@bm/database";
import { uuidString } from "../../../../../../lib/api-security";
import { contentDisposition, inlineViewable } from "../../../../../../lib/evidence-security";
import {
  cachedThumbnail, photoThumbnail, rememberThumbnail, thumbnailable, thumbnailNotModified, thumbnailResponse, wantsThumbnail
} from "../../../../../../lib/photo-thumbnail";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";
import { evidenceError, privateEvidenceStorage } from "../../../evidence/_shared";

export const runtime = "nodejs";

/**
 * A receipt or invoice photo for the accountant (owner, 20 Nov 2026): only one that belongs to a payout or a fuel delivery at
 * a place and area he may see, with Receipts switched on. Access is checked again before every chunk.
 */
export async function GET(request: Request, context: { params: Promise<{ evidenceId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return evidenceError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { evidenceId } = await context.params;
  if (uuidString(evidenceId) === null) return evidenceError("NOT_FOUND", 404, "Photo was not found.");
  const sessionId = current.session.session.id;
  const load = () => readAccountantPhoto(policyPool(), sessionId, evidenceId).catch(() => null);
  const photo = await load();
  if (photo === null) return evidenceError("NOT_FOUND", 404, "Photo was not found.");
  if (!ready(photo)) return evidenceError("STATE_CONFLICT", 409, "The photo is not available.");
  // A PDF invoice has no picture to shrink: its small view is a plain "PDF · tap to open" tile.
  if (wantsThumbnail(request) && !thumbnailable(photo.media_type)) {
    const kind = photo.media_type === "application/pdf" ? "PDF" : "File";
    return new Response(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"><rect width="400" height="300" fill="#eef1f3"/>`
      + `<text x="200" y="140" text-anchor="middle" font-family="sans-serif" font-size="40" font-weight="700" fill="#075a68">${kind}</text>`
      + `<text x="200" y="185" text-anchor="middle" font-family="sans-serif" font-size="20" fill="#58677a">Tap to open</text></svg>`,
    { status: 200, headers: { "cache-control": "no-store, private, max-age=0", "content-type": "image/svg+xml", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } });
  }
  // Review H4: access was just checked for this request; reuse the phone's copy or one made before.
  const thumb = wantsThumbnail(request) && thumbnailable(photo.media_type)
    ? { tenantId: photo.tenant_id, objectId: photo.id, objectVersion: photo.object_version as number, sha256: photo.sha256 as string } : undefined;
  if (thumb !== undefined) {
    const unchanged = thumbnailNotModified(request, thumb);
    if (unchanged !== null) return unchanged;
    const kept = cachedThumbnail(thumb);
    if (kept !== undefined) return thumbnailResponse(kept, {}, thumb);
  }
  try {
    const storage = privateEvidenceStorage();
    const opened = await storage.open({ tenantId: photo.tenant_id, evidenceId: photo.id, objectVersion: photo.object_version as number,
      key: photo.storage_key as Parameters<typeof storage.open>[0]["key"], ...(photo.provider_object_version === null ? {} : { providerObjectVersion: photo.provider_object_version }) });
    if (opened.byteSize !== BigInt(photo.byte_size as string) || opened.sha256 !== photo.sha256) return evidenceError("UNAVAILABLE", 503, "The photo could not be checked.");
    const recheck = async () => {
      const latest = await load();
      if (latest === null || latest.status !== "clean" || latest.object_version !== photo.object_version) throw new Error("Photo access was revoked.");
    };
    const headers = { "cache-control": "no-store, private, max-age=0", pragma: "no-cache", expires: "0" };
    if (thumb !== undefined) {
      const small = await photoThumbnail(opened.body, recheck);
      if (small === null) return evidenceError("UNAVAILABLE", 503, "The photo could not be opened.");
      rememberThumbnail(thumb, small);
      return thumbnailResponse(small, {}, thumb);
    }
    const iterator = opened.body[Symbol.asyncIterator]();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          await recheck();
          const next = await iterator.next();
          if (next.done) controller.close(); else controller.enqueue(next.value);
        } catch (error) { await iterator.return?.(); controller.error(error); }
      },
      async cancel() { await iterator.return?.(); }
    });
    return new Response(body, { status: 200, headers: { ...headers,
      "content-disposition": contentDisposition(photo.filename as string, inlineViewable(photo.media_type as string)),
      "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      "content-length": photo.byte_size as string, "content-type": photo.media_type as string, "x-content-type-options": "nosniff" } });
  } catch {
    return evidenceError("UNAVAILABLE", 503, "The photo could not be opened.");
  }
}

function ready(p: AccountantPhoto): boolean {
  return p.status === "clean" && p.object_version !== null && p.filename !== null && p.media_type !== null && p.byte_size !== null
    && p.sha256 !== null && p.storage_key !== null && p.storage_provider === "local-private";
}
