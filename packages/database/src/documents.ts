import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from "./pool.js";

/**
 * Documents (owner, 16 Nov 2026, migration 148): files and folders for each location and the Company area, the
 * Operations photos by section and day, and the monthly fuel reconciliation the worker keeps.
 */
export type DocumentVisibility = "everyone" | "managers" | "owners";
export interface DocumentItem {
  readonly id: string; readonly kind: "folder" | "file"; readonly name: string; readonly parent_id: string | null;
  readonly media_type: string | null; readonly byte_size: number | null; readonly created_at: string; readonly updated_at: string;
  readonly created_by: string | null; readonly files: number; readonly folders: number; readonly archived: boolean;
  readonly archived_at: string | null; readonly archived_by: string | null; readonly system: boolean;
  readonly can_rename: boolean; readonly can_move: boolean; readonly can_manage: boolean; readonly version: number;
  /** Managers and owners only. */
  readonly visibility?: DocumentVisibility; readonly effective_visibility?: DocumentVisibility; readonly locked?: boolean; readonly in_locked?: boolean;
  /** Employees only: the item sits in (or is) a locked folder. */
  readonly frozen?: boolean;
  readonly path?: string; readonly from?: string;
}
export interface DocumentList {
  readonly area: string; readonly level: 0 | 1 | 2; readonly can_add: boolean; readonly manage: boolean; readonly owner: boolean; readonly timezone: string;
  readonly folder: DocumentItem | null; readonly crumbs: readonly { readonly id: string; readonly name: string }[]; readonly items: readonly DocumentItem[];
}
export interface DocumentFolderChoice { readonly id: string; readonly parent_id: string | null; readonly name: string; readonly depth: number; readonly frozen: boolean }
export interface StoredDocumentFile {
  readonly tenant_id: string; readonly object_id: string; readonly object_version: number; readonly storage_key: string;
  readonly provider_object_version: string | null; readonly byte_size: number; readonly sha256: string; readonly media_type: string; readonly name: string;
}
export interface OperationsListing {
  readonly area: string; readonly level: number; readonly path: readonly string[];
  readonly items: readonly ({ readonly key: string; readonly count: number; readonly updated?: string } | {
    readonly evidence_id: string; readonly name: string; readonly media_type: string; readonly byte_size: number;
    readonly business_date: string; readonly created_at: string; readonly created_by: string | null })[];
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Documents unavailable.");
    return row;
  });
}
type Session = { readonly sessionId: string };
type Area = Session & { readonly locationId: string | null };

export const listDocuments = (pool: DatabasePool, input: Area & { readonly folderId: string | null; readonly archived: boolean; readonly query: string | null }) =>
  call<DocumentList>(pool, "SELECT bm.doc_list($1,$2,$3,$4,$5) AS result", [input.sessionId, input.locationId, input.folderId, input.archived, input.query]);
export const listDocumentFolders = (pool: DatabasePool, input: Area) =>
  call<{ can_top: boolean; folders: DocumentFolderChoice[] }>(pool, "SELECT bm.doc_folders($1,$2) AS result", [input.sessionId, input.locationId]);
export const createDocumentFolder = (pool: DatabasePool, input: Area & { readonly parentId: string | null; readonly name: string; readonly visibility: DocumentVisibility }) =>
  call<{ id: string; name: string }>(pool, "SELECT bm.doc_new_folder($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.locationId, input.parentId, input.name, input.visibility]);
export const startDocumentUpload = (pool: DatabasePool, input: Area & {
  readonly parentId: string | null; readonly name: string; readonly mediaType: string; readonly byteSize: number; readonly visibility: DocumentVisibility;
}) => call<{ upload_id: string; chunk_size: number; chunks: number }>(pool, "SELECT bm.doc_upload_start($1,$2,$3,$4,$5,$6,$7) AS result",
  [input.sessionId, input.locationId, input.parentId, input.name, input.mediaType, input.byteSize, input.visibility]);
export const saveDocumentUploadPart = (pool: DatabasePool, input: Session & { readonly uploadId: string; readonly part: number; readonly bytes: Buffer }) =>
  call<{ status: "received" }>(pool, "SELECT bm.doc_upload_part($1,$2,$3,$4) AS result", [input.sessionId, input.uploadId, input.part, input.bytes]);
export const documentUploadReady = (pool: DatabasePool, input: Session & { readonly uploadId: string }) =>
  call<{ status: "ready"; tenant_id: string; byte_size: number; chunks: number; media_type: string } | { status: "done"; item_id: string }>(pool,
    "SELECT bm.doc_upload_ready($1,$2) AS result", [input.sessionId, input.uploadId]);
export async function readDocumentUploadPart(pool: DatabasePool, input: Session & { readonly uploadId: string; readonly part: number }): Promise<Buffer> {
  return withApplicationTransaction(pool, async (client) => {
    const row = (await client.query<{ result: Buffer }>("SELECT bm.doc_upload_read($1,$2,$3) AS result", [input.sessionId, input.uploadId, input.part])).rows[0];
    if (row === undefined) throw new Error("Upload part unavailable.");
    return row.result;
  });
}
/** Records the upload's file as pending before it is stored (migration 199, audit SEC209-02). */
export const reserveDocumentUpload = (pool: DatabasePool, input: Session & { readonly uploadId: string; readonly storageKey: string }) =>
  call<{ status: "reserved"; object_id: string } | { status: "done"; id: string }>(pool, "SELECT bm.doc_upload_reserve($1,$2,$3) AS result",
    [input.sessionId, input.uploadId, input.storageKey]);
export const finishDocumentUpload = (pool: DatabasePool, input: Session & {
  readonly uploadId: string; readonly objectId: string; readonly storageKey: string; readonly providerObjectVersion: string | null;
  readonly byteSize: number; readonly sha256: string;
}) => call<{ id: string; name: string; status: string }>(pool, "SELECT bm.doc_upload_finish($1,$2,$3,$4,$5,$6,$7) AS result",
  [input.sessionId, input.uploadId, input.objectId, input.storageKey, input.providerObjectVersion, input.byteSize, input.sha256]);
export const renameDocument = (pool: DatabasePool, input: Session & { readonly itemId: string; readonly name: string }) =>
  call<{ status: "saved"; name: string }>(pool, "SELECT bm.doc_rename($1,$2,$3) AS result", [input.sessionId, input.itemId, input.name]);
export const moveDocument = (pool: DatabasePool, input: Session & { readonly itemId: string; readonly targetId: string | null }) =>
  call<{ status: "saved" }>(pool, "SELECT bm.doc_move($1,$2,$3) AS result", [input.sessionId, input.itemId, input.targetId]);
export const manageDocument = (pool: DatabasePool, input: Session & {
  readonly itemId: string; readonly action: "visibility" | "lock" | "archive" | "unarchive" | "delete";
  readonly visibility?: DocumentVisibility; readonly locked?: boolean;
}) => call<{ status: "saved" }>(pool, "SELECT bm.doc_manage($1,$2,$3,$4,$5) AS result",
  [input.sessionId, input.itemId, input.action, input.visibility ?? null, input.locked ?? null]);
export const readDocumentFile = (pool: DatabasePool, input: Session & { readonly itemId: string }) =>
  call<StoredDocumentFile>(pool, "SELECT bm.doc_file($1,$2) AS result", [input.sessionId, input.itemId]);
export const listOperationsPhotos = (pool: DatabasePool, input: Session & { readonly locationId: string; readonly path: string }) =>
  call<OperationsListing>(pool, "SELECT bm.doc_ops_list($1,$2,$3) AS result", [input.sessionId, input.locationId, input.path]);
export const readOperationsPhoto = (pool: DatabasePool, input: Session & { readonly locationId: string; readonly evidenceId: string }) =>
  call<StoredDocumentFile>(pool, "SELECT bm.doc_ops_file($1,$2,$3) AS result", [input.sessionId, input.locationId, input.evidenceId]);

/** Worker: months of fuel tables to save (new, or maybe changed). */
export interface FuelReconciliationDue {
  readonly tenant_id: string; readonly location_id: string; readonly location_name: string; readonly month: string;
  readonly last_version: number | null; readonly last_hash: string | null;
  readonly input: {
    readonly today: string; readonly settings: { readonly mid_mode: "none" | "split" | "tank" }; readonly tank_products: readonly string[];
    readonly starts: readonly { readonly product: string; readonly start_date: string; readonly opening: number }[];
    readonly days: readonly Record<string, unknown>[]; readonly deliveries: readonly Record<string, unknown>[];
    readonly explanations: Readonly<Record<string, string>>;
  };
}
export async function fuelReconciliationsDue(pool: DatabasePool, asOf?: Date): Promise<readonly FuelReconciliationDue[]> {
  return withWorkerTransaction(pool, async (client) => {
    const row = (await client.query<{ result: { items: FuelReconciliationDue[] } }>("SELECT bm.doc_fuel_due($1) AS result", [asOf ?? null])).rows[0];
    return row?.result.items ?? [];
  });
}
export async function saveFuelReconciliation(pool: DatabasePool, input: {
  readonly tenantId: string; readonly locationId: string; readonly month: string; readonly contentHash: string;
  readonly files: readonly { readonly object_id: string; readonly storage_key: string; readonly provider_object_version: string | null;
    readonly byte_size: number; readonly sha256: string; readonly media_type: string; readonly extension: "pdf" | "xlsx" }[];
}): Promise<{ status: "saved" | "unchanged"; version?: number }> {
  return withWorkerTransaction(pool, async (client) => {
    const row = (await client.query<{ result: { status: "saved" | "unchanged"; version?: number } }>("SELECT bm.doc_fuel_save($1,$2,$3,$4,$5::jsonb) AS result",
      [input.tenantId, input.locationId, input.month, input.contentHash, JSON.stringify(input.files)])).rows[0];
    if (row === undefined) throw new Error("Fuel reconciliation unavailable.");
    return row.result;
  });
}
