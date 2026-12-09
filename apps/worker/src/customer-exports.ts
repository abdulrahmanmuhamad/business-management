import {
  captureCustomerExportSnapshot, claimCustomerExport, databaseErrorCode, failCustomerExport,
  finishCustomerExport, heartbeatCustomerExport, readCustomerExportChunk, readCustomerExportFiles,
  type CustomerExportClaim, type CustomerExportFailure, type CustomerExportFile, type DatabasePool
} from "@bm/database";
import {
  cleanCustomerExportWorkspace, createCustomerExportWorkspace, CustomerExportCapacityError,
  publishCustomerExportArtifact, writeCustomerExportEntry, type CustomerExportEntry,
  type CustomerExportWorkspace, type PrivateObjectStorage
} from "@bm/integrations";

class ExportIntegrityError extends Error {}
class ExportProviderError extends Error {}
export interface CustomerExportOptions {
  readonly maximumBytes?: bigint;
  readonly minimumFreeBytes?: bigint;
  readonly release?: string;
}
export type CustomerExportWorkResult = { readonly status: "idle" }
  | { readonly status: "ready" | "queued" | "failed" | "authorization_lost" | "stale"; readonly exportId: string; readonly error?: CustomerExportFailure };

async function* dataChunks(pool: DatabasePool, claim: CustomerExportClaim, relation: string, count: string) {
  if (count === "0") return;
  let ordinal = "1", offset = "0";
  for (;;) {
    const chunk = await readCustomerExportChunk(pool, claim, relation, ordinal, offset);
    if (chunk.done) return;
    if (chunk.bytes === null || chunk.bytes.byteLength<1 || chunk.next_ordinal===ordinal && chunk.next_offset===offset) {
      throw new ExportIntegrityError("Export data chunk did not advance.");
    }
    ordinal = chunk.next_ordinal; offset = chunk.next_offset;
    yield chunk.bytes;
  }
}
async function* one(bytes: Uint8Array) {
  for (let offset = 0; offset<bytes.byteLength; offset += 262144) yield bytes.subarray(offset,offset+262144);
}
function failureCode(error: unknown): CustomerExportFailure {
  const code = databaseErrorCode(error);
  if (code === "BM404") return "AUTHORIZATION_LOST";
  if (code === "BM503") return "SCHEMA_COVERAGE";
  if (code === "BM413") return "CAPACITY_UNAVAILABLE";
  if (error instanceof CustomerExportCapacityError) return "CAPACITY_UNAVAILABLE";
  if (error instanceof ExportProviderError) return "PROVIDER_UNAVAILABLE";
  if (error instanceof ExportIntegrityError || code === "ENOENT") return "INTEGRITY_FAILURE";
  if (["40001", "40P01", "57014"].includes(code)) return "SNAPSHOT_FAILED";
  return "EXPORT_FAILED";
}

/** Fixed-purpose owner export. A database claim selects the customer and actor;
 * neither queue payloads nor a supplied tenant header can select financial rows.
 */
export async function processOneCustomerExport(pool: DatabasePool, storage: PrivateObjectStorage,
  storageRoot: string, options: CustomerExportOptions = {}): Promise<CustomerExportWorkResult> {
  const claimed = await claimCustomerExport(pool);
  if (claimed.status === "idle") return claimed;
  return processClaimedCustomerExport(pool,claimed,storage,storageRoot,options);
}

export async function processClaimedCustomerExport(pool: DatabasePool, claim: CustomerExportClaim, storage: PrivateObjectStorage,
  storageRoot: string, options: CustomerExportOptions = {}): Promise<CustomerExportWorkResult> {
  let workspace: CustomerExportWorkspace | undefined;
  const authorize = async () => { await heartbeatCustomerExport(pool, claim); };
  try {
    const snapshot = await captureCustomerExportSnapshot(pool, claim,options.maximumBytes??2_147_483_648n);
    if (snapshot.tenant_id!==claim.tenant_id || snapshot.export_id!==claim.id) throw new ExportIntegrityError("Export claim scope does not match its authoritative snapshot.");
    workspace = await createCustomerExportWorkspace(storageRoot, { tenantId: claim.tenant_id, exportId: claim.id, token: claim.token }, {
      maximumBytes: options.maximumBytes ?? 2_147_483_648n,
      minimumFreeBytes: options.minimumFreeBytes ?? 268_435_456n,
      expectedSourceBytes: BigInt(snapshot.bytes_count) + BigInt(snapshot.files_bytes)
    });
    const active = workspace;
    const tables: (CustomerExportEntry & { readonly relation: string; readonly row_count: string })[] = [];
    for (const covered of snapshot.coverage) {
      if (covered.scope === "excluded") continue;
      await authorize();
      const entry = await writeCustomerExportEntry(active, `data/${covered.relation}.ndjson`,
        dataChunks(pool, claim, covered.relation, covered.row_count), authorize);
      tables.push({ ...entry, relation: covered.relation, row_count: covered.row_count });
    }
    let fileCount = 0n;
    async function* catalog() {
      let after: CustomerExportFile | undefined;
      for (;;) {
        const page = await readCustomerExportFiles(pool, claim, after);
        if (page.items.length === 0) return;
        for (const file of page.items) {
          if (file.storage_provider !== "local-private") throw new ExportProviderError("Private evidence provider is unavailable.");
          const opened = await storage.open({ tenantId: claim.tenant_id, evidenceId: file.object_id, objectVersion: file.object_version,
            key: file.storage_key as Parameters<PrivateObjectStorage["open"]>[0]["key"],
            ...(file.provider_object_version === null ? {} : { providerObjectVersion: file.provider_object_version }) });
          if (opened.byteSize!==BigInt(file.byte_size) || opened.sha256!==file.sha256) throw new ExportIntegrityError("Original evidence integrity mismatch.");
          const path = `${file.kind === "document" ? "documents" : "evidence"}/${file.object_id}/versions/${file.object_version}/original`;
          const entry = await writeCustomerExportEntry(active, path, opened.body, authorize);
          if (entry.byte_size!==file.byte_size || entry.sha256!==file.sha256) throw new ExportIntegrityError("Original evidence changed while exporting.");
          fileCount += 1n;
          after = file;
          yield Buffer.from(`${JSON.stringify({ kind: file.kind, object_id: file.object_id, object_version: String(file.object_version), ...entry })}\n`);
        }
      }
    }
    const files = await writeCustomerExportEntry(active, "files.ndjson", catalog(), authorize);
    if (fileCount!==BigInt(snapshot.files_count)) throw new ExportIntegrityError("Export omitted original evidence versions.");
    const manifest = {
      format: "bm-customer-export-v1", tenant_id: claim.tenant_id, export_id: claim.id,
      numeric_encoding: "exact_decimal_strings_recursively", text_encoding: "UTF-8", rows_format: "NDJSON",
      release: options.release ?? "unknown", snapshot_at: snapshot.snapshot_at, snapshot_id: snapshot.snapshot_id,
      schema_head: snapshot.schema_head, migrations: snapshot.migrations, coverage: snapshot.coverage,
      rows_count: snapshot.rows_count, files_count: fileCount.toString(), tables, files,
      maximum_payload_bytes:snapshot.maximum_bytes,
      globally_redacted_json_fields: ["secret", "password", "access_token", "refresh_token", "id_token", "lease_token"],
      retention: { automatic_deletion: false, policy_status: "awaiting_owner_approval" }
    };
    await writeCustomerExportEntry(active, "manifest.json", one(Buffer.from(`${JSON.stringify(manifest,null,2)}\n`)), authorize);
    const integrity = await publishCustomerExportArtifact(active, authorize);
    await finishCustomerExport(pool, claim, { ...integrity, manifest });
    return { status: "ready", exportId: claim.id };
  } catch (error) {
    if (databaseErrorCode(error) === "BM409") return { status: "stale", exportId: claim.id };
    const code = failureCode(error);
    console.error("BM customer export failed", { exportId: claim.id, code, databaseCode: databaseErrorCode(error) });
    try {
      const state = await failCustomerExport(pool, claim, code);
      return { status: state === "ready" || state === "preparing" ? "stale" : state, exportId: claim.id, error: code };
    } catch (settlementError) {
      if (databaseErrorCode(settlementError) === "BM409") return { status: "stale", exportId: claim.id };
      throw settlementError;
    }
  } finally { if (workspace !== undefined) await cleanCustomerExportWorkspace(workspace); }
}
