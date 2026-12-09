import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as db from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";
import { outageDatabase } from "../support/outage-database.mjs";
import { createOwnedDatabasePool, endOwnedDatabasePool } from "../support/owned-database-pool.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const isolated = outageDatabase(process.env, db.createDatabasePool);
const runtime = createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_DATABASE_URL ?? "");
const inspector = createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_MIGRATION_DATABASE_URL ?? "");
const worker = createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_WORKER_DATABASE_URL ?? "");
let target: Awaited<ReturnType<typeof createPosMigrationTenant>>, foreign: Awaited<ReturnType<typeof createPosMigrationTenant>>, recipient: string;
const fields: db.LicenseFields = { name: "Synthetic permit", number: "0000123", issuer: "Synthetic county", issue_date: "2026-01-01", effective_date: null,
  expiry_date: "2035-12-31", no_expiration: false, licensed_business: "Synthetic LLC", address: null, notes: null,
  renewal_approach: "Renew at the county office", renewal_method: "in_person", renewal_url: null, renewal_address: "123 Synthetic Road" };
const observe = <T>(promise: Promise<T>) => promise.then(value => ({ value, error: null }), error => ({ value: null, error }));
async function blocked(pid: number, blocker: number) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const row = (await inspector.query<{ blockers: number[] }>("SELECT pg_blocking_pids($1) blockers", [pid])).rows[0];
    if (row?.blockers.includes(blocker)) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error("Expected the canonical command to reach its held lock boundary.");
}
function save(tenant = target, name = fields.name, documentId: string | null = null, confirm = true) {
  return db.saveLicense(runtime, { sessionId: tenant.owner.sessionId, locationId: tenant.locations[0], licenseId: null, expectedVersion: null,
    documentId, fields: { ...fields, name }, reminders: [{ days_before: 7, time: "09:00" }],
    recipients: tenant === target ? [{ membership_id: recipient, app: true, email: true }] : [], confirm, renewal: false, key: randomUUID() });
}
async function due(licenseId: string) {
  await inspector.query("UPDATE bm.license_reminder_events SET scheduled_at=clock_timestamp()-interval '1 minute' WHERE tenant_id=$1 AND license_id=$2", [target.tenantId, licenseId]);
}
async function sourceDocument() {
  const bytes = Buffer.from("Synthetic retained license original");
  const upload = await db.startDocumentUpload(runtime, { sessionId: target.owner.sessionId, locationId: target.locations[0], parentId: null,
    name: "synthetic-permit.pdf", mediaType: "application/pdf", byteSize: bytes.length, visibility: "managers" });
  await db.saveDocumentUploadPart(runtime, { sessionId: target.owner.sessionId, uploadId: upload.upload_id, part: 0, bytes });
  const storageKey = `tenants/${target.tenantId}/evidence/${upload.upload_id}/versions/1/original`;
  await db.reserveDocumentUpload(runtime, { sessionId: target.owner.sessionId, uploadId: upload.upload_id, storageKey });
  const result = await db.finishDocumentUpload(runtime, { sessionId: target.owner.sessionId, uploadId: upload.upload_id, objectId: upload.upload_id,
    storageKey, providerObjectVersion: null, byteSize: bytes.length, sha256: "a".repeat(64) });
  return { ...result, object_id: upload.upload_id };
}
beforeAll(async () => {
  await isolated.setup();
  target = await createPosMigrationTenant(runtime, "Synthetic license integration");
  foreign = await createPosMigrationTenant(runtime, "Synthetic foreign license");
  const user = await db.provisionIdentity(runtime, { email: `license-partner-${randomUUID()}@example.invalid`, name: "Synthetic license partner", emailVerified: true });
  recipient = await db.addTenantMembership(runtime, { tenantId: target.tenantId, actorUserId: target.owner.userId, subjectUserId: user, role: "partner", idempotencyKey: randomUUID() });
  await db.delegatePermission(runtime, { tenantId: target.tenantId, actorUserId: target.owner.userId, subjectMembershipId: recipient,
    grant: { locationId: target.locations[0], feature: "operations", actions: ["view"], fields: ["operations.*"], canDelegate: false }, idempotencyKey: randomUUID() });
  runtime.options.max = 1; worker.options.max = 1;
});
afterAll(async () => {
  try { await Promise.all([endOwnedDatabasePool(runtime), endOwnedDatabasePool(inspector), endOwnedDatabasePool(worker)]); }
  finally { await isolated.close(); }
});

describe("license integration with customer portability and financial notification locks", () => {
  it("takes the location lock before inbox locks while a first ordinary PNC Safe Drop is held", async () => {
    const license = await save(); await due(license.id);
    const app = await runtime.connect(), appPid = (await app.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0]?.pid; app.release();
    const background = await worker.connect(), workerPid = (await background.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0]?.pid; background.release();
    const barrier = await inspector.connect(), barrierPid = (await barrier.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0]?.pid;
    if (appPid === undefined || workerPid === undefined || barrierPid === undefined) throw new Error("Expected isolated backend identities.");
    const barrierKey = 25601, key = randomUUID();
    let saving: ReturnType<typeof observe<Awaited<ReturnType<typeof db.createSafeDrop>>>> | undefined;
    let scheduling: ReturnType<typeof observe<Awaited<ReturnType<typeof db.scheduleDueLicenseReminders>>>> | undefined;
    try {
      await inspector.query(`CREATE FUNCTION bm.test_license_pnc_pause() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog
        AS $$ BEGIN PERFORM pg_advisory_xact_lock(${barrierKey}); RETURN NEW; END $$;
        CREATE TRIGGER test_license_pnc_pause AFTER INSERT ON bm.pnc_machines FOR EACH ROW EXECUTE FUNCTION bm.test_license_pnc_pause()`);
      await barrier.query("BEGIN"); await barrier.query("SELECT pg_advisory_xact_lock($1)", [barrierKey]);
      saving = observe(db.createSafeDrop(runtime, { sessionId: target.owner.sessionId, locationId: target.locations[0], occurredAt: new Date().toISOString(),
        category: "PNC Safe", pncMachineId: null, amount: { currency: "USD", minorUnits: "40000" }, idempotencyKey: key }));
      await blocked(appPid, barrierPid);
      scheduling = observe(db.scheduleDueLicenseReminders(worker));
      await blocked(workerPid, appPid);
      expect((await inspector.query("SELECT count(*)::int n FROM pg_locks WHERE pid=$1 AND locktype='advisory'", [workerPid])).rows[0]?.n).toBe(0);
      await barrier.query("COMMIT");
      const [saved, scheduled] = await Promise.all([saving, scheduling]);
      expect(saved.error).toBeNull(); expect(scheduled.error).toBeNull(); expect(scheduled.value).toEqual({ status: "processed" });
      if (saved.value === null) throw new Error("Expected the original financial acknowledgement.");
      expect((await inspector.query("SELECT amount_minor_units::text amount FROM bm.safe_drop_revisions WHERE tenant_id=$1 AND operation_record_id=$2", [target.tenantId, saved.value.id])).rows).toEqual([{ amount: "40000" }]);
      expect((await inspector.query("SELECT count(*)::int n FROM bm.pnc_machines WHERE tenant_id=$1 AND location_id=$2", [target.tenantId, target.locations[0]])).rows[0]?.n).toBe(1);
      expect((await inspector.query("SELECT recipient_id FROM bm.notification_inbox WHERE tenant_id=$1 AND kind='license_expiry'", [target.tenantId])).rows).toEqual([{ recipient_id: recipient }]);
      expect((await inspector.query("SELECT status FROM bm.license_reminder_events WHERE tenant_id=$1 AND license_id=$2", [target.tenantId, license.id])).rows).toEqual([{ status: "processed" }]);
    } finally {
      await barrier.query("ROLLBACK"); barrier.release();
      await Promise.all([saving, scheduling]);
      await inspector.query("DROP TRIGGER IF EXISTS test_license_pnc_pause ON bm.pnc_machines; DROP FUNCTION IF EXISTS bm.test_license_pnc_pause()");
    }
  });

  it("captures all license histories and original references while excluding worker capabilities and other customers", async () => {
    const document = await sourceDocument();
    let license = await save(target, "PORTABLE_LICENSE_ONLY_A", document.id, false);
    const reading = await db.claimLicenseReading(worker);
    expect(reading.status).toBe("claimed"); if (reading.status !== "claimed") throw new Error("Expected license reading claim.");
    // Preserve a genuine reading lease in the snapshot to prove its capability is redacted.
    license = await db.saveLicense(runtime, { sessionId: target.owner.sessionId, locationId: target.locations[0], licenseId: license.id, expectedVersion: license.version,
      documentId: document.id, fields: license.fields, reminders: [{ days_before: 7, time: "09:00" }], recipients: [{ membership_id: recipient, app: true, email: true }],
      confirm: true, renewal: false, key: randomUUID() });
    await due(license.id); expect(await db.scheduleDueLicenseReminders(worker)).toEqual({ status: "processed" });
    const delivery = await db.claimLicenseReminderDelivery(worker);
    expect(delivery.status).toBe("claimed"); if (delivery.status !== "claimed") throw new Error("Expected delivery capability.");
    await save(foreign, "FOREIGN_LICENSE_MUST_STAY_PRIVATE");
    const request = await db.requestCustomerExport(runtime, { sessionId: target.owner.sessionId, tenantId: target.tenantId, idempotencyKey: randomUUID(), formatVersion: 1 });
    const claim = await db.claimCustomerExport(worker);
    expect(claim.status).toBe("claimed"); if (claim.status !== "claimed") throw new Error("Expected export capability.");
    expect(claim.id).toBe(request.id);
    const snapshot = await db.captureCustomerExportSnapshot(worker, claim);
    const names = ["location_licenses", "license_history", "license_readings", "license_reminder_events", "license_deliveries", "license_delivery_attempts"];
    for (const table of names) {
      const coverage = snapshot.coverage.find(row => row.relation === `bm.${table}`);
      expect(coverage).toBeDefined(); expect(coverage?.scope).toBe("tenant"); expect(BigInt(coverage?.row_count ?? "0")).toBeGreaterThan(0n);
      const buffers: Buffer[] = []; let ordinal = "1", offset = "0";
      for (;;) {
        const chunk = await db.readCustomerExportChunk(worker, claim, `bm.${table}`, ordinal, offset);
        if (chunk.done) break;
        if (chunk.bytes === null) throw new Error("Expected archived license bytes.");
        buffers.push(chunk.bytes); ordinal = chunk.next_ordinal; offset = chunk.next_offset;
      }
      const text = Buffer.concat(buffers).toString();
      expect(text).not.toContain(foreign.tenantId); expect(text).not.toContain("FOREIGN_LICENSE_MUST_STAY_PRIVATE");
      expect(text).not.toContain(reading.token); expect(text).not.toContain(delivery.token); expect(text).not.toContain("bm_test_worker_runtime");
      if (table === "location_licenses" || table === "license_history") { expect(text).toContain("PORTABLE_LICENSE_ONLY_A"); expect(text).toContain("Renew at the county office"); expect(text).toContain(document.id); }
      if (["license_readings", "license_deliveries", "license_delivery_attempts"].includes(table)) {
        expect(coverage?.excluded_fields).toEqual(["token", "principal"]);
        for (const line of text.trim().split("\n")) {
          const row = JSON.parse(line) as Record<string, unknown>; expect(row).not.toHaveProperty("token"); expect(row).not.toHaveProperty("principal");
        }
      }
    }
    expect((await db.readCustomerExportFiles(worker, claim)).items).toContainEqual(expect.objectContaining({ kind: "document", object_id: document.object_id, sha256: "a".repeat(64) }));
    const policies = (await inspector.query("SELECT tablename,cmd,roles::text[] roles,qual FROM pg_policies WHERE schemaname='bm' AND tablename=ANY($1::text[]) AND policyname='customer_export_reader' ORDER BY tablename", [names])).rows;
    expect(policies).toHaveLength(6); expect(policies.every(row => row.cmd === "SELECT" && JSON.stringify(row.roles) === JSON.stringify(["bm_bootstrap_owner"]) && String(row.qual).includes("app.customer_export_tenant"))).toBe(true);
    for (const table of names) expect((await inspector.query("SELECT has_table_privilege('bm_app',$1,'SELECT') app,has_table_privilege('bm_worker',$1,'SELECT') worker", [`bm.${table}`])).rows[0]).toEqual({ app: false, worker: false });
    await db.failCustomerExport(worker, claim, "EXPORT_FAILED");
  });
});
