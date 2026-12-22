import {
  cachedThumbnail, photoThumbnail, rememberThumbnail, thumbnailable, thumbnailNotModified, thumbnailResponse, wantsThumbnail
} from "./photo-thumbnail";
import {
  createDocumentFolder, databaseErrorCode, databaseErrorConstraint, documentUploadReady, reserveDocumentUpload, finishDocumentUpload, listDocumentFolders, listDocuments,
  listOperationsPhotos, manageDocument, moveDocument, readDocumentFile, readDocumentUploadPart, readOperationsPhoto, renameDocument,
  saveDocumentUploadPart, startDocumentUpload, type DocumentVisibility, type StoredDocumentFile
} from "@bm/database";
import { buildPrivateEvidenceObjectKey, createLocalPrivateObjectStorage, type PrivateObjectStorage } from "@bm/integrations";
import { createHash, randomUUID } from "node:crypto";
import { requireSameOrigin, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, type BusinessMutationOperation } from "./business-rate-limit";
import { contentDisposition } from "./evidence-security";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

/**
 * Documents (owner, 16 Nov 2026, migration 148). Routes under /api/v1/documents. `scope` is a location id or "company".
 * Files arrive in parts of up to 8 MB (the site takes at most 21 MB per request), then are stored once in the private store.
 */
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "Documents are unavailable right now.") => success({ code, request_id: randomUUID(), message }, status);
const invalid = () => error("INVALID_REQUEST", 400, "Check the values and try again.");
const MAX_BYTES = 50 * 1024 * 1024;
const VISIBILITY: readonly DocumentVisibility[] = ["everyone", "managers", "owners"];
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const idOrNull = (value: unknown): string | null | undefined => value === null ? null : typeof value === "string" ? uuidString(value) ?? undefined : undefined;

function refused(value: unknown): Response {
  const plain: Record<string, [number, string]> = {
    doc_access: [404, "Documents are unavailable here."],
    doc_missing: [404, "This item is no longer here. Reload and try again."],
    doc_frozen: [422, "This can't be changed."],
    doc_company: [403, "Only the owner adds files to Company documents."],
    doc_visibility: [422, "Pick who can see it."],
    doc_visibility_owner: [403, "Only the owner can choose Owners only."],
    doc_name: [422, "Enter a name without / or \\."],
    doc_name_taken: [409, "Something here already has that name."],
    doc_move_loop: [422, "A folder can't go inside itself."],
    doc_size: [422, "Files can be up to 50 MB."],
    doc_upload: [404, "This upload expired. Try again."],
    doc_upload_part: [422, "Part of the file didn't arrive. Try again."],
    doc_upload_done: [409, "This file is already saved."],
    doc_manage: [403, "Only managers and owners can do this."],
    doc_lock: [422, "Only folders can be locked."]
  };
  const constraint = databaseErrorConstraint(value), hit = constraint === undefined ? undefined : plain[constraint];
  if (hit) return error(hit[0] === 409 ? "STATE_CONFLICT" : hit[0] === 404 ? "NOT_FOUND" : hit[0] === 403 ? "FORBIDDEN" : "INVALID_FIELDS", hit[0], hit[1]);
  const code = databaseErrorCode(value);
  if (["BM404", "42501", "23503"].includes(code)) return error("NOT_FOUND", 404, "Documents are unavailable here.");
  if (code === "BM403") return error("FORBIDDEN", 403, "Only managers and owners can do this.");
  if (["BM409", "40001", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Someone changed this just now. Reload and try again.");
  if (["BM422", "22003", "22007", "22008", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the values and try again.");
  return error("UNAVAILABLE", 503);
}

async function session(request: Request, write: BusinessMutationOperation | null) {
  if (write !== null && !requireSameOrigin(request)) return error("FORBIDDEN", 403);
  const value = await authenticatedContext().catch(() => undefined);
  if (value === undefined) return error("UNAVAILABLE", 503);
  if (value === null) return error("UNAUTHENTICATED", 401);
  if (value.policy.supportGrantId !== undefined || value.policy.tenantId === undefined) return error("NOT_FOUND", 404);
  if (write !== null) {
    const limited = consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation: write });
    if (!limited.allowed) return error("RATE_LIMITED", 429, "Too many changes at once. Wait a moment and try again.");
  }
  return { sessionId: value.session.session.id, tenantId: value.policy.tenantId };
}
/** "company" → null; a location id → that id; anything else → undefined. */
function scope(value: unknown): string | null | undefined {
  if (value === "company") return null;
  return typeof value === "string" ? uuidString(value) ?? undefined : undefined;
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (!posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null);
  return record(value) ? value : null;
}

const storageCache = globalThis as typeof globalThis & { bmDocumentStorage?: PrivateObjectStorage; bmDocumentStorageRoot?: string };
function storage(): PrivateObjectStorage {
  const root = process.env.PRIVATE_OBJECT_STORAGE_ROOT;
  if (root === undefined || root.length === 0) throw new Error("PRIVATE_OBJECT_STORAGE_ROOT is required for documents.");
  if (storageCache.bmDocumentStorage === undefined || storageCache.bmDocumentStorageRoot !== root) {
    storageCache.bmDocumentStorage = createLocalPrivateObjectStorage(root, { maximumByteSize: MAX_BYTES });
    storageCache.bmDocumentStorageRoot = root;
  }
  return storageCache.bmDocumentStorage;
}

/** GET ?scope=&folder=&archived=1&q= : a folder's contents. */
export async function documentsGET(request: Request) {
  const ctx = await session(request, null); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, area = scope(query.get("scope")), folder = query.get("folder");
  const folderId = folder === null || folder === "" ? null : uuidString(folder);
  const q = query.get("q");
  if (area === undefined || folderId === undefined || (folder !== null && folder !== "" && folderId === null) || (q !== null && q.length > 100)) return invalid();
  try { return success(await listDocuments(policyPool(), { sessionId: ctx.sessionId, locationId: area, folderId, archived: query.get("archived") === "1", query: q })); }
  catch (e) { return refused(e); }
}

/** GET ?scope= : folders to move into. */
export async function documentFoldersGET(request: Request) {
  const ctx = await session(request, null); if (ctx instanceof Response) return ctx;
  const area = scope(new URL(request.url).searchParams.get("scope"));
  if (area === undefined) return invalid();
  try { return success(await listDocumentFolders(policyPool(), { sessionId: ctx.sessionId, locationId: area })); } catch (e) { return refused(e); }
}

/** POST { scope, parent_id|null, name, visibility }: a new folder. */
export async function documentFoldersPOST(request: Request) {
  const ctx = await session(request, "documents.write"); if (ctx instanceof Response) return ctx;
  const input = await body(request); if (input === null) return invalid();
  const area = scope(input.scope), parent = idOrNull(input.parent_id);
  if (area === undefined || parent === undefined || !text(input.name, 200) || !VISIBILITY.includes(input.visibility as DocumentVisibility)) return invalid();
  try { return success(await createDocumentFolder(policyPool(), { sessionId: ctx.sessionId, locationId: area, parentId: parent, name: input.name,
    visibility: input.visibility as DocumentVisibility }), 201); } catch (e) { return refused(e); }
}

/** POST { scope, parent_id|null, name, media_type, byte_size, visibility }: start an upload. */
export async function documentUploadsPOST(request: Request) {
  const ctx = await session(request, "documents.upload"); if (ctx instanceof Response) return ctx;
  const input = await body(request); if (input === null) return invalid();
  const area = scope(input.scope), parent = idOrNull(input.parent_id);
  if (area === undefined || parent === undefined || !text(input.name, 200) || typeof input.media_type !== "string" || input.media_type.length > 200
    || typeof input.byte_size !== "number" || !Number.isSafeInteger(input.byte_size) || input.byte_size < 1 || !VISIBILITY.includes(input.visibility as DocumentVisibility)) return invalid();
  if (input.byte_size > MAX_BYTES) return error("INVALID_FIELDS", 422, "Files can be up to 50 MB.");
  try { return success(await startDocumentUpload(policyPool(), { sessionId: ctx.sessionId, locationId: area, parentId: parent, name: input.name,
    mediaType: input.media_type, byteSize: input.byte_size, visibility: input.visibility as DocumentVisibility }), 201); } catch (e) { return refused(e); }
}

type UploadParams = { params: Promise<{ uploadId: string; part?: string }> };
/** PUT (application/octet-stream): one part of an upload. */
export async function documentUploadPartPUT(request: Request, { params }: UploadParams) {
  const ctx = await session(request, "documents.part"); if (ctx instanceof Response) return ctx;
  const raw = await params, uploadId = uuidString(raw.uploadId), part = Number(raw.part);
  if (uploadId === null || !Number.isSafeInteger(part) || part < 0 || part > 63) return invalid();
  if (request.headers.get("content-type") !== "application/octet-stream" || request.body === null) return invalid();
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > 8 * 1024 * 1024) return invalid();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength; if (size > 8 * 1024 * 1024) return invalid();
      chunks.push(chunk);
    }
  } catch { return invalid(); }
  try { return success(await saveDocumentUploadPart(policyPool(), { sessionId: ctx.sessionId, uploadId, part, bytes: Buffer.concat(chunks) })); }
  catch (e) { return refused(e); }
}

/** POST: all parts are in; store the file once and add it to its folder. */
export async function documentUploadFinishPOST(request: Request, { params }: UploadParams) {
  const ctx = await session(request, "documents.upload"); if (ctx instanceof Response) return ctx;
  const uploadId = uuidString((await params).uploadId);
  if (uploadId === null) return invalid();
  const pool = policyPool();
  // Post-#240 audit CP07: an upload that is already filed is answered "done" only when this person can still open the
  // filed item now (its visibility, deletion and location access, through the same read the file uses); otherwise it
  // is not theirs to be told about (404).
  const done = async (itemId: string): Promise<Response> => {
    try { await readDocumentFile(pool, { sessionId: ctx.sessionId, itemId }); return success({ id: itemId, status: "done" }); }
    catch { return error("NOT_FOUND", 404, "The file is not available."); }
  };
  // Post-#227 audit F08: when another request (a retry or a second tab) finished this upload while we were reading
  // its parts or storing it, its parts are gone and our read fails. Ask again, through the same signed-in, uploader-only
  // read, and answer with the document it filed instead of an error. Post-#240 audit CP07: only for those race signs
  // (parts gone, upload already done); storage, integrity and access failures keep their own answer.
  const raceSign = (e: unknown) => ["doc_upload_part", "doc_upload_done"].includes(String((e as { constraint?: unknown } | null)?.constraint ?? ""));
  const finishedMeanwhile = async (): Promise<Response | null> => {
    try {
      const again = await documentUploadReady(pool, { sessionId: ctx.sessionId, uploadId });
      return again.status === "done" ? await done(String(again.item_id)) : null;
    } catch { return null; }
  };
  try {
    const ready = await documentUploadReady(pool, { sessionId: ctx.sessionId, uploadId });
    if (ready.status === "done") return await done(String(ready.item_id));
    const parts = Array.from({ length: ready.chunks }, (_, index) => index);
    const digest = createHash("sha256"); let size = 0;
    for (const part of parts) { const bytes = await readDocumentUploadPart(pool, { sessionId: ctx.sessionId, uploadId, part }); digest.update(bytes); size += bytes.byteLength; }
    if (size !== Number(ready.byte_size)) return await finishedMeanwhile() ?? error("INVALID_FIELDS", 422, "Part of the file didn't arrive. Try again.");
    // Audit SEC209-02 (migration 199): the file's id is the upload's own, and it is recorded as pending before it is
    // stored, so a retry or a second tab writes the same file and a failed filing leaves one known file, not a new one.
    const sha256 = digest.digest("hex"), objectId = uploadId, sessionId = ctx.sessionId, id = uploadId;
    const key = buildPrivateEvidenceObjectKey({ tenantId: ctx.tenantId, evidenceId: objectId, objectVersion: 1 });
    const reserved = await reserveDocumentUpload(pool, { sessionId, uploadId, storageKey: key });
    if (reserved.status === "done") return await done(String(reserved.id));
    async function* stream(): AsyncIterable<Uint8Array> { for (const part of parts) yield await readDocumentUploadPart(pool, { sessionId, uploadId: id, part }); }
    const stored = await storage().put({ tenantId: ctx.tenantId, evidenceId: objectId, objectVersion: 1, key, mediaType: ready.media_type,
      expectedByteSize: BigInt(size), expectedSha256: sha256, body: stream() });
    const filed = await finishDocumentUpload(pool, { sessionId: ctx.sessionId, uploadId, objectId, storageKey: stored.key,
      providerObjectVersion: stored.providerObjectVersion ?? null, byteSize: size, sha256 });
    // Post-#252 audit CP07: another request may have filed it first (the final finish then answers "done"); that answer
    // goes through the same current-access read as every other "done" (the database checks it too, migration 228).
    if ((filed as { status?: string }).status === "done") return await done(String(filed.id));
    return success(filed, 201);
  } catch (e) { return (raceSign(e) ? await finishedMeanwhile() : null) ?? refused(e); }
}

type ItemParams = { params: Promise<{ itemId: string }> };
/** PATCH { action: rename|move|visibility|lock|archive|unarchive, name?, target_id?, visibility?, locked? }. */
export async function documentItemPATCH(request: Request, { params }: ItemParams) {
  const ctx = await session(request, "documents.write"); if (ctx instanceof Response) return ctx;
  const itemId = uuidString((await params).itemId), input = await body(request);
  if (itemId === null || input === null) return invalid();
  const pool = policyPool(), base = { sessionId: ctx.sessionId, itemId };
  try {
    switch (input.action) {
      case "rename": return text(input.name, 200) ? success(await renameDocument(pool, { ...base, name: input.name })) : invalid();
      case "move": { const target = idOrNull(input.target_id); return target === undefined ? invalid() : success(await moveDocument(pool, { ...base, targetId: target })); }
      case "visibility": return VISIBILITY.includes(input.visibility as DocumentVisibility)
        ? success(await manageDocument(pool, { ...base, action: "visibility", visibility: input.visibility as DocumentVisibility })) : invalid();
      case "lock": return typeof input.locked === "boolean" ? success(await manageDocument(pool, { ...base, action: "lock", locked: input.locked })) : invalid();
      case "archive": case "unarchive": return success(await manageDocument(pool, { ...base, action: input.action }));
      default: return invalid();
    }
  } catch (e) { return refused(e); }
}
export async function documentItemDELETE(request: Request, { params }: ItemParams) {
  const ctx = await session(request, "documents.write"); if (ctx instanceof Response) return ctx;
  const itemId = uuidString((await params).itemId);
  if (itemId === null) return invalid();
  try { return success(await manageDocument(policyPool(), { sessionId: ctx.sessionId, itemId, action: "delete" })); } catch (e) { return refused(e); }
}

/** Shown in the page: photos, PDFs (drawn by the page), videos and plain text. Everything else downloads. */
const VIEWABLE = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf", "video/mp4", "video/webm", "video/quicktime", "text/plain", "text/csv"]);
export const documentViewable = (mediaType: string) => VIEWABLE.has(mediaType.toLowerCase());

/**
 * Post-#227 audit F09: `recheck` reads the file again through the same authorized SQL (session, membership, item
 * visibility, photo rule) before every chunk and before a thumbnail is returned; when access is gone, or the stored
 * object changed, the stream stops and storage is closed.
 */
export async function serveDocument(request: Request, file: StoredDocumentFile, recheck: () => Promise<StoredDocumentFile>): Promise<Response> {
  const still = async () => {
    const latest = await recheck();
    if (latest.object_id !== file.object_id || latest.object_version !== file.object_version || latest.sha256 !== file.sha256) {
      throw new Error("Document access was revoked during streaming.");
    }
  };
  // Review H4: access was checked for this request before serveDocument; reuse the phone's copy or one made before.
  const thumb = wantsThumbnail(request) && thumbnailable(file.media_type)
    ? { tenantId: file.tenant_id, objectId: file.object_id, objectVersion: file.object_version, sha256: file.sha256 } : undefined;
  if (thumb !== undefined) {
    const unchanged = thumbnailNotModified(request, thumb);
    if (unchanged !== null) return unchanged;
    const kept = cachedThumbnail(thumb);
    if (kept !== undefined) return thumbnailResponse(kept, {}, thumb);
  }
  const total = Number(file.byte_size);
  const view = new URL(request.url).searchParams.get("view") === "1" && documentViewable(file.media_type);
  // Videos ask for parts of the file (needed to play on iPhones). Review H4: a part is read from its first byte.
  const range = thumb === undefined ? /^bytes=(\d*)-(\d*)$/u.exec(request.headers.get("range") ?? "") : null;
  let start = 0, end = total - 1;
  if (range !== null && (range[1] !== "" || range[2] !== "")) {
    if (range[1] === "") { start = Math.max(0, total - Number(range[2])); } else { start = Number(range[1]); end = range[2] === "" ? total - 1 : Math.min(total - 1, Number(range[2])); }
    if (start > end || start >= total) {
      const refusal = error("RANGE_NOT_SATISFIABLE", 416, "That part of the file does not exist.");
      refusal.headers.set("content-range", `bytes */${total}`);
      return refusal;
    }
  }
  const store = storage();
  const opened = await store.open({ tenantId: file.tenant_id, evidenceId: file.object_id, objectVersion: file.object_version,
    key: file.storage_key as Parameters<typeof store.open>[0]["key"], ...(file.provider_object_version === null ? {} : { providerObjectVersion: file.provider_object_version }),
    ...(start > 0 ? { start: BigInt(start) } : {}) });
  if (opened.byteSize !== BigInt(total) || opened.sha256 !== file.sha256) return error("UNAVAILABLE", 503, "This file could not be opened.");
  // ?thumb=1 on a photo: a small copy for lists (owner, 18 Nov 2026). Anything that is not a JPEG/PNG/WebP photo, or
  // cannot be read, falls through to the file itself.
  if (thumb !== undefined) {
    const small = await photoThumbnail(opened.body, still);
    if (small === null) return error("UNAVAILABLE", 503, "This file could not be opened.");
    rememberThumbnail(thumb, small);
    return thumbnailResponse(small, {}, thumb);
  }
  const partial = range !== null && (start !== 0 || end !== total - 1);
  const iterator = opened.body[Symbol.asyncIterator](); let offset = start;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          await still();
          const next = await iterator.next();
          if (next.done || offset > end) { controller.close(); await iterator.return?.(); return; }
          const chunk = next.value, from = offset, to = offset + chunk.byteLength; offset = to;
          if (to <= start) continue;
          controller.enqueue(chunk.subarray(Math.max(0, start - from), Math.min(chunk.byteLength, end + 1 - from)));
          return;
        }
      } catch (e) { await iterator.return?.(); controller.error(e); }
    },
    async cancel() { await iterator.return?.(); }
  });
  return new Response(body, {
    status: partial ? 206 : 200,
    headers: {
      ...headers, expires: "0", "accept-ranges": "bytes",
      ...(partial ? { "content-range": `bytes ${start}-${end}/${total}` } : {}),
      "content-length": String(end - start + 1),
      "content-disposition": contentDisposition(file.name, view),
      "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
      "content-type": view ? (file.media_type.startsWith("text/") ? `${file.media_type}; charset=utf-8` : file.media_type) : file.media_type,
      "x-content-type-options": "nosniff"
    }
  });
}

/** GET ?view=1: the file (shown in place when it can be). */
export async function documentContentGET(request: Request, { params }: ItemParams) {
  const ctx = await session(request, null); if (ctx instanceof Response) return ctx;
  const itemId = uuidString((await params).itemId);
  if (itemId === null) return invalid();
  const read = () => readDocumentFile(policyPool(), { sessionId: ctx.sessionId, itemId });
  try { return await serveDocument(request, await read(), read); } catch (e) { return refused(e); }
}

/** GET ?scope=<location>&path=lottery/2026/11/14 : Operations photos by section, year, month and day. */
export async function operationsPhotosGET(request: Request) {
  const ctx = await session(request, null); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, area = scope(query.get("scope")), path = query.get("path") ?? "";
  if (typeof area !== "string" || path.length > 40 || !/^[a-z0-9/]*$/u.test(path)) return invalid();
  try { return success(await listOperationsPhotos(policyPool(), { sessionId: ctx.sessionId, locationId: area, path })); } catch (e) { return refused(e); }
}
export async function operationsPhotoContentGET(request: Request, { params }: { params: Promise<{ evidenceId: string }> }) {
  const ctx = await session(request, null); if (ctx instanceof Response) return ctx;
  const evidenceId = uuidString((await params).evidenceId), area = scope(new URL(request.url).searchParams.get("scope"));
  if (evidenceId === null || typeof area !== "string") return invalid();
  const read = () => readOperationsPhoto(policyPool(), { sessionId: ctx.sessionId, locationId: area, evidenceId });
  try { return await serveDocument(request, await read(), read); } catch (e) { return refused(e); }
}
