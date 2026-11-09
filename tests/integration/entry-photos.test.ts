import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  commitEntryPhotoContent,
  createDatabasePool,
  createPayout,
  createSafeDrop,
  createTenantFoundation,
  getEntryPhotoRecord,
  getEntryPhotoRule,
  getEntryPhotoUploadContext,
  getSafeDrop,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  setEntryPhotoRule,
  startEntryPhotoIntake
} from "@bm/database";

if (existsSync(".env")) process.loadEnvFile(".env");
if (process.env.TEST_DATABASE_URL === undefined || process.env.TEST_MIGRATION_DATABASE_URL === undefined) {
  throw new Error("Entry photo integration tests require isolated test database URLs.");
}
const runtime = createDatabasePool(process.env.TEST_DATABASE_URL);
const inspector = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL);
afterAll(async () => Promise.all([runtime.end(), inspector.end()]));

async function session(userId: string, tenantId: string): Promise<string> {
  const sessionId = randomUUID();
  await inspector.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [sessionId, userId, randomUUID().replaceAll("-", ""), tenantId]
  );
  return sessionId;
}

async function fixture() {
  const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
  const ownerId = randomUUID(), employeeId = randomUUID(), coworkerId = randomUUID();
  await createTenantFoundation(runtime, {
    tenantId, legalEntityId, locationId, tenantName: "Synthetic photo tenant", legalEntityName: "Synthetic photo entity",
    locationName: "Synthetic photo station", locationType: "gas_station", timezone: "America/New_York",
    currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
  });
  for (const [id, label] of [[ownerId, "owner"], [employeeId, "employee"], [coworkerId, "coworker"]] as const) {
    await provisionIdentity(runtime, { id, email: `${label}-${id}@example.invalid`, name: `Synthetic ${label}`, emailVerified: true });
  }
  await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
  for (const userId of [employeeId, coworkerId]) {
    const membershipId = await addTenantMembership(runtime, {
      tenantId, actorUserId: ownerId, subjectUserId: userId, role: "employee", idempotencyKey: randomUUID()
    });
    await assignLocation(runtime, {
      tenantId, actorUserId: ownerId, membershipId, locationId, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
  }
  return {
    tenantId, locationId,
    owner: await session(ownerId, tenantId), employee: await session(employeeId, tenantId), coworker: await session(coworkerId, tenantId)
  };
}

async function cleanPhoto(tenantId: string, locationId: string, sessionId: string, byte: string): Promise<string> {
  const photo = await startEntryPhotoIntake(runtime, {
    sessionId, locationId, originalFilename: "drop-slip.jpg", declaredMediaType: "image/jpeg",
    declaredByteSize: 4, declaredChecksumSha256: byte.repeat(64), idempotencyKey: randomUUID()
  });
  expect(await getEntryPhotoUploadContext(runtime, { sessionId, evidenceId: photo.id }))
    .toMatchObject({ metadataVersion: 1, nextObjectVersion: 1, purpose: "entry_attachment" });
  await commitEntryPhotoContent(runtime, {
    sessionId, evidenceId: photo.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "image/jpeg",
    actualByteSize: 4, actualChecksumSha256: byte.repeat(64), storageProvider: "local-private",
    storageKey: `tenants/${tenantId}/evidence/${photo.id}/versions/1/original`, idempotencyKey: randomUUID()
  });
  expect(await getEntryPhotoRecord(runtime, { sessionId, evidenceId: photo.id })).toMatchObject({ status: "quarantined" });
  const verifier = await inspector.connect();
  try {
    await verifier.query("SET ROLE bm_queue_executor");
    await verifier.query(
      "UPDATE bm.evidence_objects SET status='clean',version=version+1 WHERE tenant_id=$1 AND id=$2 AND status='quarantined'",
      [tenantId, photo.id]);
    await verifier.query("RESET ROLE");
  } finally { verifier.release(); }
  expect(await getEntryPhotoRecord(runtime, { sessionId, evidenceId: photo.id }))
    .toMatchObject({ id: photo.id, status: "clean", sensitivity: "operational", purpose: "entry_attachment" });
  return photo.id;
}

const drop = (sessionId: string, locationId: string, evidenceIds: string[], minorUnits = "2500") => createSafeDrop(runtime, {
  sessionId, locationId, occurredAt: new Date().toISOString(), shiftAssignmentId: null, category: "Reg Safe",
  amount: { currency: "USD", minorUnits }, pncMachineId: null, evidenceIds, notes: "", idempotencyKey: randomUUID()
});
const payout = (sessionId: string, locationId: string, evidenceIds: string[]) => createPayout(runtime, {
  sessionId, locationId, occurredAt: new Date().toISOString(), shiftAssignmentId: null, method: "Cash", purpose: "Owner Expense",
  amount: { currency: "USD", minorUnits: "1200" }, evidenceIds, notes: "", idempotencyKey: randomUUID()
});

describe("Photo with every employee Safe Drop and Payout (migration 123)", () => {
  it("lets only owners change the rule, refuses employee entries without a photo, and accepts them with one", async () => {
    const f = await fixture();
    expect(await getEntryPhotoRule(runtime, { sessionId: f.employee, locationId: f.locationId }))
      .toEqual({ location_id: f.locationId, required: false, version: 0, can_edit: false });
    await expect(setEntryPhotoRule(runtime, { sessionId: f.employee, locationId: f.locationId, required: true, expectedVersion: 0 }))
      .rejects.toThrow(/not authorized/iu);
    expect(await setEntryPhotoRule(runtime, { sessionId: f.owner, locationId: f.locationId, required: true, expectedVersion: 0 }))
      .toMatchObject({ required: true, version: 1, can_edit: true });
    await expect(setEntryPhotoRule(runtime, { sessionId: f.owner, locationId: f.locationId, required: false, expectedVersion: 0 }))
      .rejects.toThrow(/stale/iu);

    await expect(drop(f.employee, f.locationId, [])).rejects.toThrow(/photo is required/iu);
    await expect(payout(f.employee, f.locationId, [])).rejects.toThrow(/photo is required/iu);

    const photo = await cleanPhoto(f.tenantId, f.locationId, f.employee, "c");
    // Another employee cannot read or upload into someone else's photo.
    expect(await getEntryPhotoRecord(runtime, { sessionId: f.coworker, evidenceId: photo })).toBeNull();
    expect(await getEntryPhotoUploadContext(runtime, { sessionId: f.coworker, evidenceId: photo })).toBeNull();

    const saved = await drop(f.employee, f.locationId, [photo]);
    expect(saved.evidenceIds).toEqual([photo]);
    // The owner sees the photo on the employee's Safe Drop.
    expect(await getSafeDrop(runtime, { sessionId: f.owner, locationId: f.locationId, recordId: saved.id }))
      .toMatchObject({ id: saved.id, evidenceIds: [photo] });
    const payoutPhoto = await cleanPhoto(f.tenantId, f.locationId, f.employee, "d");
    await expect(payout(f.employee, f.locationId, [payoutPhoto])).resolves.toMatchObject({ evidenceIds: [payoutPhoto] });

    // Owners and managers are never required to attach a photo.
    await expect(drop(f.owner, f.locationId, [])).resolves.toMatchObject({ evidenceIds: [] });

    // With the rule off an employee may save without a photo again.
    await setEntryPhotoRule(runtime, { sessionId: f.owner, locationId: f.locationId, required: false, expectedVersion: 1 });
    await expect(drop(f.employee, f.locationId, [])).resolves.toMatchObject({ evidenceIds: [] });
  });

  it("refuses a photo upload from someone who cannot create entries at the location", async () => {
    const f = await fixture(), other = await fixture();
    await expect(startEntryPhotoIntake(runtime, {
      sessionId: f.employee, locationId: other.locationId, originalFilename: "slip.jpg", declaredMediaType: "image/jpeg",
      declaredByteSize: 4, declaredChecksumSha256: "e".repeat(64), idempotencyKey: randomUUID()
    })).rejects.toThrow(/not authorized/iu);
  });

  it("starts every location created in the app with the rule on", async () => {
    const patched = await inspector.query<{ name: string; patched: boolean }>(
      `SELECT p.proname AS name, position('entry_photo_rule_default' IN p.prosrc) > 0 AS patched
         FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname IN ('bootstrap_first_business','create_location_v1')
        ORDER BY p.proname`);
    expect(patched.rows).toEqual([{ name: "bootstrap_first_business", patched: true }, { name: "create_location_v1", patched: true }]);
  });
});
