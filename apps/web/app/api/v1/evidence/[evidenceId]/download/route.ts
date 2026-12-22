import { uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext } from "../../../../../../lib/server-context";
import {
  cachedThumbnail, photoThumbnail, rememberThumbnail, thumbnailable, thumbnailNotModified, thumbnailResponse, wantsThumbnail
} from "../../../../../../lib/photo-thumbnail";
import {
  contentDisposition,
  evidenceError,
  inlineViewable,
  loadAuthorizedEvidenceRecord,
  privateEvidenceStorage,
  refreshEvidencePolicyContext
} from "../../_shared";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ evidenceId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return evidenceError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { evidenceId } = await context.params;
  if (uuidString(evidenceId) === null || current.policy.tenantId === undefined) {
    return evidenceError("NOT_FOUND", 404, "Evidence was not found.");
  }
  try {
    const record = await loadAuthorizedEvidenceRecord(current, evidenceId);
    if (record === undefined) return evidenceError("NOT_FOUND", 404, "Evidence was not found.");
    if (record.status !== "clean" || record.objectVersion === null || record.filename === null ||
        record.mediaType === null || record.byteSize === null || record.sha256 === null ||
        record.storageKey === null || record.storageProvider !== "local-private") {
      return evidenceError("STATE_CONFLICT", 409, "Evidence is not available for download.");
    }
    // Review H4: access was just checked for this request; a copy the phone already has, or one made before, is
    // answered without reading the photo again.
    const thumb = wantsThumbnail(request) && thumbnailable(record.mediaType)
      ? { tenantId: current.policy.tenantId, objectId: record.id, objectVersion: record.objectVersion, sha256: record.sha256 } : undefined;
    if (thumb !== undefined) {
      const unchanged = thumbnailNotModified(request, thumb);
      if (unchanged !== null) return unchanged;
      const kept = cachedThumbnail(thumb);
      if (kept !== undefined) return thumbnailResponse(kept, {}, thumb);
    }
    const storage = privateEvidenceStorage();
    const opened = await storage.open({
      tenantId: current.policy.tenantId,
      evidenceId: record.id,
      objectVersion: record.objectVersion,
      key: record.storageKey as Parameters<typeof storage.open>[0]["key"],
      ...(record.providerObjectVersion === null ? {} : { providerObjectVersion: record.providerObjectVersion })
    });
    if (opened.byteSize !== BigInt(record.byteSize) || opened.sha256 !== record.sha256) {
      return evidenceError("UNAVAILABLE", 503, "Private evidence integrity verification failed.");
    }
    // ?thumb=1 on a photo: a small copy for lists (owner, 18 Nov 2026). Access is checked again before every chunk,
    // as for the full file.
    if (thumb !== undefined) {
      const small = await photoThumbnail(opened.body, async () => {
        const latestContext = await refreshEvidencePolicyContext(current);
        const latest = await loadAuthorizedEvidenceRecord(latestContext, evidenceId);
        if (latest === undefined || latest.status !== "clean" || latest.objectVersion !== record.objectVersion) {
          throw new Error("Evidence access was revoked during streaming.");
        }
      });
      if (small === null) return evidenceError("UNAVAILABLE", 503, "Private evidence could not be opened.");
      rememberThumbnail(thumb, small);
      return thumbnailResponse(small, {}, thumb);
    }
    const iterator = opened.body[Symbol.asyncIterator]();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          // Recheck membership, location, sensitivity, lifecycle, and current
          // object head immediately before each bounded chunk is released.
          const latestContext = await refreshEvidencePolicyContext(current);
          const latest = await loadAuthorizedEvidenceRecord(latestContext, evidenceId);
          if (latest === undefined || latest.status !== "clean" || latest.objectVersion !== record.objectVersion) {
            throw new Error("Evidence access was revoked during streaming.");
          }
          const next = await iterator.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          await iterator.return?.();
          controller.error(error);
        }
      },
      async cancel() { await iterator.return?.(); }
    });
    return new Response(body, {
      status: 200,
      headers: {
        "cache-control": "no-store, private, max-age=0",
        pragma: "no-cache",
        expires: "0",
        // ?view=1 shows a photo or PDF in the browser instead of saving it; anything else still downloads.
        "content-disposition": contentDisposition(record.filename,
          new URL(request.url).searchParams.get("view") === "1" && inlineViewable(record.mediaType)),
        "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
        "content-length": record.byteSize,
        "content-type": record.mediaType,
        "x-content-type-options": "nosniff"
      }
    });
  } catch {
    return evidenceError("UNAVAILABLE", 503, "Private evidence could not be opened.");
  }
}
