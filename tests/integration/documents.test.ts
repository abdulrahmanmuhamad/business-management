import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, assignLocation, changeFuelLedgerStart, commitEntryPhotoContent, configureLottery,
  createDatabasePool, createDocumentFolder, documentUploadReady, finishDocumentUpload, fuelReconciliationsDue, reserveDocumentUpload,
  listDocumentFolders, listDocuments, listOperationsPhotos, manageDocument, moveDocument, provisionIdentity, provisionTenantPrimaryOwner,
  readDocumentFile, readDocumentUploadPart, readOperationsPhoto, renameDocument, saveDocumentUploadPart, saveFuelLedgerDay,
  saveFuelReconciliation, saveLotteryDay, startDocumentUpload, startEntryPhotoIntake, withTenantTransaction
} from "@bm/database";
import { createLocalPrivateObjectStorage } from "@bm/integrations";
import { saveDueFuelReconciliations } from "../../apps/worker/src/fuel-reconciliation.js";

// Owner, 16 Nov 2026: Documents (migration 148).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const workerPool = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", owner = "", manager = "", worker = "", worker2 = "";
const today = new Date().toISOString().slice(0, 10);
const refused = (constraint: string) => expect.objectContaining({ constraint });
const names = (list: { items: readonly { name: string }[] }) => list.items.map((item) => item.name);
const at = (sessionId: string, folderId: string | null = null, archived = false) =>
  listDocuments(pool, { sessionId, locationId: location, folderId, archived, query: null });

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function member(name: string, role: "manager" | "employee"): Promise<string> {
  const user = await provisionIdentity(pool, { email: `doc-${name.toLowerCase()}-${randomUUID()}@example.test`, name, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: id, locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: location, membershipId: id, kind: role,
    includeCancel: role === "manager", expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  return session(user);
}
/** A file as the app stores it: parts, then the stored object. */
async function upload(sessionId: string, parentId: string | null, name: string, visibility: "everyone" | "managers" | "owners" = "everyone", locationId: string | null = location) {
  const bytes = Buffer.from(`content of ${name}`);
  const started = await startDocumentUpload(pool, { sessionId, locationId, parentId, name, mediaType: "application/pdf", byteSize: bytes.length, visibility });
  await saveDocumentUploadPart(pool, { sessionId, uploadId: started.upload_id, part: 0, bytes });
  expect(await documentUploadReady(pool, { sessionId, uploadId: started.upload_id })).toMatchObject({ status: "ready", chunks: 1 });
  expect(await readDocumentUploadPart(pool, { sessionId, uploadId: started.upload_id, part: 0 })).toEqual(bytes);
  return finish(sessionId, started.upload_id, bytes.length);
}
// Migration 199 (audit SEC209-02): the file id is the upload's own, recorded as pending before it is stored.
async function finish(sessionId: string, uploadId: string, byteSize: number) {
  const storageKey = `tenants/${tenant}/evidence/${uploadId}/versions/1/original`;
  await reserveDocumentUpload(pool, { sessionId, uploadId, storageKey });
  return finishDocumentUpload(pool, { sessionId, uploadId, objectId: uploadId, storageKey, providerObjectVersion: null, byteSize, sha256: "a".repeat(64) });
}
async function photo(sessionId: string): Promise<string> {
  const checksum = "e".repeat(64);
  const intake = await startEntryPhotoIntake(pool, { sessionId, locationId: location, originalFilename: "report.jpg", declaredMediaType: "image/jpeg",
    declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: randomUUID() });
  await commitEntryPhotoContent(pool, { sessionId, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "image/jpeg",
    actualByteSize: 4, actualChecksumSha256: checksum, storageProvider: "local-private",
    storageKey: `tenants/${tenant}/evidence/${intake.id}/versions/1/original`, idempotencyKey: randomUUID() });
  return intake.id;
}

beforeAll(async () => {
  // The station opens on 1 Oct 2026 (fixed), not at the real time the test runs: the fuel tests below ask what was due "as of"
  // fixed dates in Nov/Dec 2026, and a station created later than that date is correctly not active yet (bm.location_active_at).
  await withTenantTransaction(pool, tenant, async (client) => {
    await client.query("INSERT INTO bm.tenants (id, name) VALUES ($1, 'Synthetic documents')", [tenant]);
    await client.query("INSERT INTO bm.legal_entities (tenant_id, id, name) VALUES ($1, $2, 'Synthetic entity')", [tenant, legalEntity]);
    await client.query(`INSERT INTO bm.locations (tenant_id, id, legal_entity_id, name, location_type, timezone, currency, currency_precision,
        pnc_window_cutoff, business_day_cutoff, created_at)
      VALUES ($1, $2, $3, 'Synthetic doc station', 'gas_station', 'UTC', 'USD', 2, '22:00', '00:00', '2026-10-01T00:00:00Z')`, [tenant, location, legalEntity]);
  });
  ownerUser = await provisionIdentity(pool, { email: `doc-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  manager = await member("Manny", "manager");
  worker = await member("Wendy", "employee");
  worker2 = await member("Walt", "employee");
});
afterAll(async () => { await Promise.all([pool.end(), workerPool.end()]); });

describe("documents", () => {
  let licenses = "", contracts = "", training = "", permit = "";

  it("lets everyone make folders and upload; who can see hides items from those below", async () => {
    licenses = (await createDocumentFolder(pool, { sessionId: manager, locationId: location, parentId: null, name: "Licenses & permits", visibility: "everyone" })).id;
    contracts = (await createDocumentFolder(pool, { sessionId: owner, locationId: location, parentId: null, name: "Contracts", visibility: "owners" })).id;
    training = (await createDocumentFolder(pool, { sessionId: worker, locationId: location, parentId: null, name: "Training", visibility: "everyone" })).id;
    await expect(createDocumentFolder(pool, { sessionId: worker, locationId: location, parentId: null, name: "Secret", visibility: "managers" })).rejects.toEqual(refused("doc_visibility_owner"));
    await expect(createDocumentFolder(pool, { sessionId: manager, locationId: location, parentId: null, name: "Secret", visibility: "owners" })).rejects.toEqual(refused("doc_visibility_owner"));
    await expect(createDocumentFolder(pool, { sessionId: manager, locationId: location, parentId: null, name: "training", visibility: "everyone" })).rejects.toEqual(refused("doc_name_taken"));
    permit = (await upload(worker, licenses, "Fuel permit 2026.pdf")).id;
    expect((await upload(worker, licenses, "Fuel permit 2026.pdf")).name).toBe("Fuel permit 2026 (2).pdf");
    await upload(owner, contracts, "Lease.pdf");
    await upload(manager, null, "Price list.pdf", "managers");

    expect(names(await at(owner))).toEqual(["Contracts", "Licenses & permits", "Training", "Price list.pdf"]);
    expect(names(await at(manager))).toEqual(["Licenses & permits", "Training", "Price list.pdf"]);
    expect(names(await at(worker))).toEqual(["Licenses & permits", "Training"]);
    await expect(at(manager, contracts)).rejects.toEqual(refused("doc_missing"));
    const inside = await at(worker, licenses);
    expect(inside.crumbs).toEqual([{ id: licenses, name: "Licenses & permits" }]);
    expect(names(inside)).toEqual(["Fuel permit 2026 (2).pdf", "Fuel permit 2026.pdf"]);
    // Labels go to managers and owners only.
    expect(inside.items[0]).toMatchObject({ frozen: false, can_rename: true, can_manage: false });
    expect(inside.items[0]).not.toHaveProperty("visibility");
    expect((await at(manager, licenses)).items[0]).toMatchObject({ visibility: "everyone", locked: false, can_manage: true });
    expect((await at(owner)).items.find((item) => item.name === "Licenses & permits")).toMatchObject({ files: 2, folders: 0 });
  });

  it("lets employees rename and move, except in a locked folder, which only looks faded to them", async () => {
    await renameDocument(pool, { sessionId: worker, itemId: permit, name: "Fuel permit.pdf" });
    await moveDocument(pool, { sessionId: worker, itemId: permit, targetId: training });
    await moveDocument(pool, { sessionId: worker, itemId: permit, targetId: licenses });
    await expect(manageDocument(pool, { sessionId: worker, itemId: licenses, action: "lock", locked: true })).rejects.toEqual(refused("doc_manage"));
    await manageDocument(pool, { sessionId: manager, itemId: licenses, action: "lock", locked: true });
    const seen = await at(worker);
    expect(seen.items.find((item) => item.id === licenses)).toMatchObject({ frozen: true, can_rename: false, can_move: false });
    expect(seen.items.find((item) => item.id === licenses)).not.toHaveProperty("locked");
    expect((await at(worker, licenses))).toMatchObject({ can_add: false });
    expect((await at(worker, licenses)).items[0]).toMatchObject({ frozen: true });
    await expect(renameDocument(pool, { sessionId: worker, itemId: permit, name: "x.pdf" })).rejects.toEqual(refused("doc_frozen"));
    await expect(moveDocument(pool, { sessionId: worker, itemId: permit, targetId: training })).rejects.toEqual(refused("doc_frozen"));
    const trainingFile = await upload(worker, training, "Pump safety.pdf");
    await expect(moveDocument(pool, { sessionId: worker, itemId: trainingFile.id, targetId: licenses })).rejects.toEqual(refused("doc_frozen"));
    await expect(upload(worker, licenses, "Late.pdf")).rejects.toEqual(refused("doc_frozen"));
    expect((await listDocumentFolders(pool, { sessionId: worker, locationId: location })).folders.map((f) => [f.name, f.frozen]))
      .toEqual([["Licenses & permits", true], ["Training", false]]);
    // Managers still work inside it.
    await renameDocument(pool, { sessionId: manager, itemId: permit, name: "Fuel permit 2026.pdf" });
    await moveDocument(pool, { sessionId: manager, itemId: trainingFile.id, targetId: licenses });
    await expect(moveDocument(pool, { sessionId: manager, itemId: licenses, targetId: licenses })).rejects.toEqual(refused("doc_move_loop"));
  });

  it("archives (managers and owners see the archive; unarchive puts it back) and deletes", async () => {
    const old = await upload(manager, training, "Menu 2025.pdf");
    await expect(manageDocument(pool, { sessionId: worker, itemId: old.id, action: "archive" })).rejects.toEqual(refused("doc_manage"));
    await manageDocument(pool, { sessionId: manager, itemId: old.id, action: "archive" });
    expect(names(await at(worker, training))).not.toContain("Menu 2025.pdf");
    await expect(at(worker, null, true)).rejects.toEqual(refused("doc_access"));
    const archive = await at(manager, null, true);
    expect(archive.items).toEqual([expect.objectContaining({ name: "Menu 2025.pdf", from: "Training", archived_by: "Manny" })]);
    await manageDocument(pool, { sessionId: owner, itemId: old.id, action: "unarchive" });
    expect(names(await at(worker, training))).toContain("Menu 2025.pdf");
    await manageDocument(pool, { sessionId: manager, itemId: old.id, action: "delete" });
    expect(names(await at(owner, training))).not.toContain("Menu 2025.pdf");
    await expect(readDocumentFile(pool, { sessionId: owner, itemId: old.id })).rejects.toEqual(refused("doc_missing"));
    // Who can see: managers can hide from employees; only owners choose owners only.
    await manageDocument(pool, { sessionId: manager, itemId: training, action: "visibility", visibility: "managers" });
    expect(names(await at(worker))).toEqual(["Licenses & permits"]);
    await expect(manageDocument(pool, { sessionId: manager, itemId: training, action: "visibility", visibility: "owners" })).rejects.toEqual(refused("doc_visibility_owner"));
    const file = await readDocumentFile(pool, { sessionId: worker, itemId: permit });
    expect(file).toMatchObject({ tenant_id: tenant, name: "Fuel permit 2026.pdf", media_type: "application/pdf", object_version: 1 });
  });

  it("keeps a Company area that owners manage and others only read", async () => {
    const handbook = await upload(owner, null, "Employee handbook.pdf", "everyone", null);
    await upload(owner, null, "LLC.pdf", "owners", null);
    await expect(upload(manager, null, "Mine.pdf", "everyone", null)).rejects.toEqual(refused("doc_company"));
    const seen = await listDocuments(pool, { sessionId: worker, locationId: null, folderId: null, archived: false, query: null });
    expect(seen).toMatchObject({ area: "Company", can_add: false });
    expect(names(seen)).toEqual(["Employee handbook.pdf"]);
    await expect(renameDocument(pool, { sessionId: worker, itemId: handbook.id, name: "x.pdf" })).rejects.toEqual(refused("doc_frozen"));
    expect(names(await listDocuments(pool, { sessionId: owner, locationId: null, folderId: null, archived: false, query: null }))).toEqual(["Employee handbook.pdf", "LLC.pdf"]);
  });

  it("finds files by name across the location", async () => {
    const found = await listDocuments(pool, { sessionId: worker, locationId: location, folderId: null, archived: false, query: "permit" });
    expect(found.items.map((item) => [item.name, item.path])).toEqual([["Licenses & permits", ""], ["Fuel permit 2026 (2).pdf", "Licenses & permits"], ["Fuel permit 2026.pdf", "Licenses & permits"]]);
  });

  it("lists the entry photos by section, year, month and day (employees: their own)", async () => {
    await configureLottery(pool, { sessionId: owner, locationId: location, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
    const machine = await photo(worker), register = await photo(worker);
    await saveLotteryDay(pool, { sessionId: worker, locationId: location, businessDate: today, expectedVersion: 0, lottoRegister: 100, lottoActual: 100,
      scratchRegister: null, payoutRegister: null, payoutActual: null, machinePhotos: [machine], registerPhotos: [register] });
    const [y, m, d] = today.split("-").map(Number) as [number, number, number];
    expect((await listOperationsPhotos(pool, { sessionId: manager, locationId: location, path: "" })).items).toEqual([expect.objectContaining({ key: "lottery", count: 2 })]);
    expect((await listOperationsPhotos(pool, { sessionId: manager, locationId: location, path: "lottery" })).items).toEqual([{ key: String(y), count: 2 }]);
    expect((await listOperationsPhotos(pool, { sessionId: manager, locationId: location, path: `lottery/${y}/${m}` })).items).toEqual([{ key: String(d), count: 2 }]);
    const photos = await listOperationsPhotos(pool, { sessionId: worker, locationId: location, path: `lottery/${y}/${m}/${d}` });
    expect(photos.items).toEqual([expect.objectContaining({ name: "report.jpg", created_by: "Wendy" }), expect.objectContaining({ name: "report.jpg" })]);
    expect((await listOperationsPhotos(pool, { sessionId: worker2, locationId: location, path: "" })).items).toEqual([]);
    expect(await readOperationsPhoto(pool, { sessionId: owner, locationId: location, evidenceId: machine })).toMatchObject({ object_id: machine, name: "report.jpg" });
    await expect(readOperationsPhoto(pool, { sessionId: worker2, locationId: location, evidenceId: machine })).rejects.toEqual(refused("doc_missing"));
  });

  it("saves each finished month's fuel table under Fuel reconciliation › year, and a new version when it changes", async () => {
    await changeFuelLedgerStart(pool, { sessionId: owner, locationId: location, starts: [{ product: "regular", start_date: "2026-11-01", opening: 5000 }, { product: "premium", start_date: "2026-11-01", opening: 3000 }] });
    await saveFuelLedgerDay(pool, { sessionId: owner, locationId: location, businessDate: "2026-11-01", entries: [{ product: "regular", field: "sold", value: 400 }, { product: "regular", field: "closing", value: 4590 }] });
    expect((await fuelReconciliationsDue(workerPool, new Date("2026-11-20T12:00:00Z"))).filter((item) => item.location_id === location)).toEqual([]);
    const due = (await fuelReconciliationsDue(workerPool, new Date("2026-12-01T12:00:00Z"))).filter((item) => item.location_id === location);
    expect(due).toEqual([expect.objectContaining({ month: "2026-11", last_version: null, location_name: "Synthetic doc station" })]);
    expect(due[0]?.input).toMatchObject({ today: "2026-11-30", tank_products: ["regular", "premium"], days: [expect.objectContaining({ business_date: "2026-11-01", sold: 400 })] });
    const file = (extension: "pdf" | "xlsx") => { const id = randomUUID();
      return { object_id: id, storage_key: `tenants/${tenant}/evidence/${id}/versions/1/original`, provider_object_version: null, byte_size: 10, sha256: "b".repeat(64),
        media_type: extension === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", extension }; };
    expect(await saveFuelReconciliation(workerPool, { tenantId: tenant, locationId: location, month: "2026-11", contentHash: "h1", files: [file("pdf"), file("xlsx")] })).toEqual({ status: "saved", version: 1 });
    expect(await saveFuelReconciliation(workerPool, { tenantId: tenant, locationId: location, month: "2026-11", contentHash: "h1", files: [file("pdf")] })).toEqual({ status: "unchanged" });
    expect(await saveFuelReconciliation(workerPool, { tenantId: tenant, locationId: location, month: "2026-11", contentHash: "h2", files: [file("pdf"), file("xlsx")] })).toEqual({ status: "saved", version: 2 });
    const root = (await at(manager)).items.find((item) => item.name === "Fuel reconciliation");
    expect(root).toMatchObject({ visibility: "managers", system: true });
    expect(names(await at(worker))).not.toContain("Fuel reconciliation");
    const year = (await at(manager, root?.id ?? null)).items[0];
    expect(year).toMatchObject({ name: "2026", effective_visibility: "managers" });
    expect(names(await at(manager, year?.id ?? null)).sort()).toEqual([
      "Synthetic doc station – Fuel reconciliation – November 2026 (v2).pdf", "Synthetic doc station – Fuel reconciliation – November 2026 (v2).xlsx",
      "Synthetic doc station – Fuel reconciliation – November 2026.pdf", "Synthetic doc station – Fuel reconciliation – November 2026.xlsx"].sort());
    // Managers and owners can rename, move or delete them like any file.
    const first = (await at(manager, year?.id ?? null)).items.find((item) => item.name === "Synthetic doc station – Fuel reconciliation – November 2026.pdf");
    await renameDocument(pool, { sessionId: manager, itemId: first?.id ?? "", name: "November first save.pdf" });
    expect((await fuelReconciliationsDue(workerPool, new Date("2026-12-01T12:00:00Z"))).filter((item) => item.location_id === location))
      .toEqual([expect.objectContaining({ month: "2026-11", last_version: 2, last_hash: "h2" })]);
  });

  it("has the worker draw the month as a PDF and an Excel file", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "bm-docs-"));
    const storage = createLocalPrivateObjectStorage(root);
    expect(await saveDueFuelReconciliations(workerPool, storage, new Date("2026-12-01T12:00:00Z"))).toBeGreaterThanOrEqual(1);
    const root2 = (await at(owner)).items.find((item) => item.name === "Fuel reconciliation");
    const year = (await at(owner, root2?.id ?? null)).items[0];
    const files = (await at(owner, year?.id ?? null)).items.filter((item) => item.name.includes("(v3)"));
    expect(files.map((item) => [item.name, item.media_type])).toEqual([
      ["Synthetic doc station – Fuel reconciliation – November 2026 (v3).pdf", "application/pdf"],
      ["Synthetic doc station – Fuel reconciliation – November 2026 (v3).xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]]);
    const pdf = await readDocumentFile(pool, { sessionId: owner, itemId: files[0]?.id ?? "" });
    expect(readFileSync(resolve(root, pdf.storage_key)).subarray(0, 4).toString()).toBe("%PDF");
    // Nothing changed: nothing new is saved.
    expect(await saveDueFuelReconciliations(workerPool, storage, new Date("2026-12-01T12:00:00Z"))).toBe(0);
  });
});

describe("an upload is filed once (audit SEC209-02, migration 199)", () => {
  const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
  afterAll(async () => { await inspect.end(); });
  async function executor<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, values: unknown[]): Promise<T[]> {
    const c = await inspect.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      const rows = (await c.query<T>(sql, values)).rows; await c.query("COMMIT"); return rows;
    } catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
  }
  async function started(name: string) {
    const bytes = Buffer.from(`content of ${name}`);
    const up = await startDocumentUpload(pool, { sessionId: owner, locationId: location, parentId: null, name, mediaType: "application/pdf", byteSize: bytes.length, visibility: "everyone" });
    await saveDocumentUploadPart(pool, { sessionId: owner, uploadId: up.upload_id, part: 0, bytes });
    return { id: up.upload_id, size: bytes.length };
  }
  const count = async (name: string) => Number((await executor<{ n: string }>(
    "SELECT count(*) n FROM bm.document_items WHERE tenant_id=$1 AND name=$2", [tenant, name]))[0]?.n);
  it("two finishes at the same time file one copy and both answer with it", async () => {
    const up = await started("twice.pdf");
    const [a, b] = await Promise.all([finish(owner, up.id, up.size), finish(owner, up.id, up.size)]);
    expect(await count("twice.pdf")).toBe(1);
    expect(new Set([a.id, b.id]).size).toBe(1);
    expect(await executor("SELECT 1 FROM bm.document_objects_pending WHERE tenant_id=$1 AND upload_id=$2", [tenant, up.id])).toHaveLength(0);
  });
  // Post-#227 audit F08 (migration 214): a reservation that comes while another request is finishing waits for it, sees
  // the upload done and adds no pending row (before, it could reserve right after the finish cleared its reservation).
  it("a reservation during another request's finish waits, answers done and leaves nothing pending", async () => {
    const up = await started("racing.pdf");
    const key = `tenants/${tenant}/evidence/${up.id}/versions/1/original`;
    await reserveDocumentUpload(pool, { sessionId: owner, uploadId: up.id, storageKey: key });
    const first = await pool.connect();
    try {
      await first.query("BEGIN"); await first.query("SET LOCAL ROLE bm_app");
      await first.query("SELECT bm.doc_upload_finish($1,$2,$3,$4,$5,$6,$7)", [owner, up.id, up.id, key, null, up.size, "a".repeat(64)]);
      let settled = false;
      const second = reserveDocumentUpload(pool, { sessionId: owner, uploadId: up.id, storageKey: key }).finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      await first.query("COMMIT");
      expect(await second).toMatchObject({ status: "done" });
    } finally { first.release(); }
    expect(await executor("SELECT 1 FROM bm.document_objects_pending WHERE tenant_id=$1 AND upload_id=$2", [tenant, up.id])).toHaveLength(0);
    expect(await count("racing.pdf")).toBe(1);
  });
  // Post-#252 audit CP07 (migration 228): a second tab's finish, ready or reserve learns that the upload was filed only
  // while the person can still open the filed item; otherwise it is "not found" and the filed item is left as it is.
  it("tells a finished upload's replay about the item only while the uploader can still open it", async () => {
    const bytes = Buffer.from("content of manny-later.pdf");
    const up = await startDocumentUpload(pool, { sessionId: manager, locationId: location, parentId: null, name: "manny-later.pdf", mediaType: "application/pdf", byteSize: bytes.length, visibility: "everyone" });
    await saveDocumentUploadPart(pool, { sessionId: manager, uploadId: up.upload_id, part: 0, bytes });
    const key = `tenants/${tenant}/evidence/${up.upload_id}/versions/1/original`;
    const finishAgain = () => finishDocumentUpload(pool, { sessionId: manager, uploadId: up.upload_id, objectId: up.upload_id, storageKey: key, providerObjectVersion: null, byteSize: bytes.length, sha256: "a".repeat(64) });
    // Request B files it; request A (paused just before its own final finish) comes back while access is unchanged.
    const filed = await finish(manager, up.upload_id, bytes.length);
    expect(await finishAgain()).toEqual({ id: filed.id, status: "done" });
    expect(await documentUploadReady(pool, { sessionId: manager, uploadId: up.upload_id })).toMatchObject({ status: "done", item_id: filed.id });
    // The owner narrows it to owners before request A comes back: every replay is "not found".
    await manageDocument(pool, { sessionId: owner, itemId: filed.id, action: "visibility", visibility: "owners" });
    await expect(finishAgain()).rejects.toMatchObject({ code: "BM404" });
    await expect(documentUploadReady(pool, { sessionId: manager, uploadId: up.upload_id })).rejects.toMatchObject({ code: "BM404" });
    await expect(reserveDocumentUpload(pool, { sessionId: manager, uploadId: up.upload_id, storageKey: key })).rejects.toMatchObject({ code: "BM404" });
    // Nothing was undone or added: one item, one file, nothing pending.
    expect(await count("manny-later.pdf")).toBe(1);
    expect(await executor("SELECT 1 FROM bm.document_objects WHERE tenant_id=$1 AND id=$2", [tenant, up.upload_id])).toHaveLength(1);
    expect(await executor("SELECT 1 FROM bm.document_objects_pending WHERE tenant_id=$1 AND upload_id=$2", [tenant, up.upload_id])).toHaveLength(0);
    // The owner still opens it; put back, the uploader is told again.
    await manageDocument(pool, { sessionId: owner, itemId: filed.id, action: "visibility", visibility: "everyone" });
    expect(await finishAgain()).toEqual({ id: filed.id, status: "done" });
    // Deleted: not found again.
    await executor("UPDATE bm.document_items SET deleted_at = clock_timestamp() WHERE tenant_id=$1 AND id=$2", [tenant, filed.id]);
    await expect(finishAgain()).rejects.toMatchObject({ code: "BM404" });
  });
  it("refuses another business's session the upload, filed or not", async () => {
    const up = await started("cross-tenant.pdf");
    await finish(owner, up.id, up.size);
    const other = await createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
    try {
      const stranger = await provisionIdentity(pool, { email: `doc-stranger-${randomUUID()}@example.test`, name: "Stranger", emailVerified: true });
      const sid = randomUUID();
      await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
        VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),NULL)`, [sid, stranger, randomUUID().replaceAll("-", "")]);
      await expect(finishDocumentUpload(other, { sessionId: sid, uploadId: up.id, objectId: up.id, storageKey: "x", providerObjectVersion: null, byteSize: up.size, sha256: "a".repeat(64) }))
        .rejects.toBeTruthy();
      await expect(documentUploadReady(other, { sessionId: sid, uploadId: up.id })).rejects.toBeTruthy();
    } finally { await other.end(); }
  });
  it("refuses a file id other than the upload's own", async () => {
    const up = await started("other-id.pdf");
    await expect(finishDocumentUpload(pool, { sessionId: owner, uploadId: up.id, objectId: randomUUID(), storageKey: "x", providerObjectVersion: null,
      byteSize: up.size, sha256: "a".repeat(64) })).rejects.toMatchObject({ constraint: "doc_upload_part" });
  });
  it("a file stored but never filed is listed for review after a day, never deleted", async () => {
    const up = await started("never-filed.pdf");
    // As if it had been stored two days ago and the filing never happened.
    await executor("INSERT INTO bm.document_objects_pending (tenant_id, object_id, storage_key, upload_id, reserved_at) VALUES ($1,$2,$3,$2,clock_timestamp() - interval '2 days')",
      [tenant, up.id, `tenants/${tenant}/evidence/${up.id}/versions/1/original`]);
    expect((await reserveDocumentUpload(pool, { sessionId: owner, uploadId: up.id, storageKey: `tenants/${tenant}/evidence/${up.id}/versions/1/original` })).status).toBe("reserved");
    const listed = await executor<{ object_id: string }>("SELECT object_id FROM bm.doc_orphan_candidates() WHERE tenant_id=$1", [tenant]);
    expect(listed.map((row) => row.object_id)).toContain(up.id);
  });
});
