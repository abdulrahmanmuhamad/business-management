import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  applyLocationOperationsPreset,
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
  startEntryPhotoIntake,
  listOperationsPhotos,
  readOperationsPhoto,
  photoSensitivityAllows,
  setManagerAccess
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
  // Checked while uploading: the photo is ready at once, with no background job (migration 125).
  expect(await getEntryPhotoRecord(runtime, { sessionId, evidenceId: photo.id }))
    .toMatchObject({ id: photo.id, status: "clean", sensitivity: "operational", purpose: "entry_attachment" });
  const queued = await inspector.query(
    `SELECT count(*)::int AS n FROM bm.outbox_deliveries d JOIN bm.outbox_events e ON e.tenant_id=d.tenant_id AND e.id=d.event_id
      WHERE e.tenant_id=$1 AND e.aggregate_id=$2 AND d.consumer='evidence-verify-job-enqueuer'`, [tenantId, photo.id]);
  expect(queued.rows[0]?.n).toBe(0);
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

describe("Who can open a Safe Drop or Payout photo, and PNC Safe drops (migration 126)", () => {
  it("lets the person who attached it, owners, managers and (D-49) the location's employees open a saved entry's photo", async () => {
    const f = await fixture();
    const managerId = randomUUID();
    await provisionIdentity(runtime, { id: managerId, email: `manager-${managerId}@example.invalid`, name: "Synthetic manager", emailVerified: true });
    const ownerUser = (await inspector.query<{ user_id: string }>("SELECT user_id FROM bm_auth.sessions WHERE id=$1", [f.owner])).rows[0]?.user_id ?? "";
    const membershipId = await addTenantMembership(runtime, { tenantId: f.tenantId, actorUserId: ownerUser, subjectUserId: managerId, role: "manager", idempotencyKey: randomUUID() });
    await assignLocation(runtime, { tenantId: f.tenantId, actorUserId: ownerUser, membershipId, locationId: f.locationId, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    await applyLocationOperationsPreset(runtime, { sessionId: f.owner, locationId: f.locationId, membershipId, kind: "manager",
      includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
    const manager = await session(managerId, f.tenantId);

    const photo = await cleanPhoto(f.tenantId, f.locationId, f.employee, "a");
    await drop(f.employee, f.locationId, [photo]);
    for (const viewer of [f.employee, f.owner, manager]) {
      expect(await getEntryPhotoRecord(runtime, { sessionId: viewer, evidenceId: photo })).toMatchObject({ id: photo, status: "clean" });
    }
    // Owner decision D-49 (12 Nov 2026): employees see the whole day's entries at their location with photos.
    expect(await getEntryPhotoRecord(runtime, { sessionId: f.coworker, evidenceId: photo })).toMatchObject({ id: photo, status: "clean" });
    // A photo not yet on a saved entry stays with the person who uploaded it.
    const unsaved = await cleanPhoto(f.tenantId, f.locationId, f.employee, "d");
    expect(await getEntryPhotoRecord(runtime, { sessionId: f.coworker, evidenceId: unsaved })).toBeNull();
  });

  it("saves PNC Safe drops at a location that has no PNC safe yet, and reuses the one it creates", async () => {
    const f = await fixture();
    const pnc = (sessionId: string) => createSafeDrop(runtime, {
      sessionId, locationId: f.locationId, occurredAt: new Date().toISOString(), shiftAssignmentId: null, category: "PNC Safe",
      amount: { currency: "USD", minorUnits: "16900" }, pncMachineId: null, evidenceIds: [], notes: "", idempotencyKey: randomUUID()
    });
    await expect(pnc(f.owner)).resolves.toMatchObject({ category: "PNC Safe" });
    await expect(pnc(f.owner)).resolves.toMatchObject({ category: "PNC Safe" });
    const safes = await inspector.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM bm.pnc_machines WHERE tenant_id=$1 AND location_id=$2", [f.tenantId, f.locationId]);
    expect(safes.rows[0]?.n).toBe(1);
    // All three categories work.
    for (const category of ["Reg Safe", "Liquid Cash"] as const) {
      await expect(createSafeDrop(runtime, { sessionId: f.owner, locationId: f.locationId, occurredAt: new Date().toISOString(),
        shiftAssignmentId: null, category, amount: { currency: "USD", minorUnits: "500" }, pncMachineId: null, evidenceIds: [], notes: "",
        idempotencyKey: randomUUID() })).resolves.toMatchObject({ category });
    }
  });
});

// Post-#227 audit F01 (migration 207): a Payroll payout's photo follows current payroll access on every path,
// including Documents, which listed and served every operations photo to any location manager.
describe("payroll payout photos in Documents", () => {
  it("a manager without Employee pay access cannot list, count or open another person's payroll photo", async () => {
    const f = await fixture();
    const managerId = randomUUID();
    await provisionIdentity(runtime, { id: managerId, email: `pay-manager-${managerId}@example.invalid`, name: "Synthetic pay manager", emailVerified: true });
    const ownerUser = (await inspector.query<{ user_id: string }>("SELECT user_id FROM bm_auth.sessions WHERE id=$1", [f.owner])).rows[0]?.user_id ?? "";
    const membershipId = await addTenantMembership(runtime, { tenantId: f.tenantId, actorUserId: ownerUser, subjectUserId: managerId, role: "manager", idempotencyKey: randomUUID() });
    await assignLocation(runtime, { tenantId: f.tenantId, actorUserId: ownerUser, membershipId, locationId: f.locationId, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    await applyLocationOperationsPreset(runtime, { sessionId: f.owner, locationId: f.locationId, membershipId, kind: "manager",
      includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
    const manager = await session(managerId, f.tenantId);
    const subject = (await inspector.query<{ id: string }>(`SELECT a.id FROM bm.employee_location_assignments a
      JOIN bm.tenant_memberships m ON m.tenant_id = a.tenant_id AND m.id = a.employee_membership_id
      JOIN bm_auth.sessions s ON s.user_id = m.user_id WHERE s.id = $1 AND a.tenant_id = $2`, [f.employee, f.tenantId])).rows[0]?.id ?? "";
    const photo = await cleanPhoto(f.tenantId, f.locationId, f.owner, "e");
    await createPayout(runtime, { sessionId: f.owner, locationId: f.locationId, occurredAt: new Date().toISOString(), shiftAssignmentId: null,
      method: "Cash", purpose: "Payroll", paySubjectId: subject, amount: { currency: "USD", minorUnits: "5000" }, evidenceIds: [photo], notes: "",
      idempotencyKey: randomUUID() });
    const cash = async (sessionId: string) => ((await listOperationsPhotos(runtime, { sessionId, locationId: f.locationId, path: "" })).items as { key: string; count: number }[])
      .find((item) => item.key === "cash")?.count ?? 0;
    // With Employee pay access the manager sees it, as before.
    expect(await cash(manager)).toBe(1);
    expect(await readOperationsPhoto(runtime, { sessionId: manager, locationId: f.locationId, evidenceId: photo })).toMatchObject({ object_id: photo });
    await setManagerAccess(runtime, { sessionId: f.owner, locationId: f.locationId, membershipId, area: "pay", on: false });
    expect(await cash(manager)).toBe(0);
    await expect(readOperationsPhoto(runtime, { sessionId: manager, locationId: f.locationId, evidenceId: photo })).rejects.toMatchObject({ constraint: "doc_missing" });
    expect(await getEntryPhotoRecord(runtime, { sessionId: manager, evidenceId: photo })).toBeNull();
    expect(await photoSensitivityAllows(runtime, { sessionId: manager, evidenceId: photo })).toBe(false);
    // The owner, who attached it, still opens it.
    expect(await cash(f.owner)).toBe(1);
    expect(await photoSensitivityAllows(runtime, { sessionId: f.owner, evidenceId: photo })).toBe(true);
  });
  // Post-#240 audit CP08 (migration 217): a support session is judged by the grant it selected. An owner-approved
  // grant with the payroll field opens the payroll photo; one without it, or once revoked or expired, does not.
  it("support with an approved grant that includes payroll opens the payroll photo; a grant without payroll, revoked or expired, does not", async () => {
    const f = await fixture();
    const ownerUser = (await inspector.query<{ user_id: string }>("SELECT user_id FROM bm_auth.sessions WHERE id=$1", [f.owner])).rows[0]?.user_id ?? "";
    const subject = (await inspector.query<{ id: string }>(`SELECT a.id FROM bm.employee_location_assignments a
      JOIN bm.tenant_memberships m ON m.tenant_id = a.tenant_id AND m.id = a.employee_membership_id
      JOIN bm_auth.sessions s ON s.user_id = m.user_id WHERE s.id = $1 AND a.tenant_id = $2`, [f.employee, f.tenantId])).rows[0]?.id ?? "";
    const photo = await cleanPhoto(f.tenantId, f.locationId, f.owner, "f");
    await createPayout(runtime, { sessionId: f.owner, locationId: f.locationId, occurredAt: new Date().toISOString(), shiftAssignmentId: null,
      method: "Cash", purpose: "Payroll", paySubjectId: subject, amount: { currency: "USD", minorUnits: "5000" }, evidenceIds: [photo], notes: "",
      idempotencyKey: randomUUID() });
    const admin = randomUUID();
    await provisionIdentity(runtime, { id: admin, email: `support-${admin}@example.invalid`, name: "Synthetic support", emailVerified: true });
    await inspector.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [admin]);
    const grant = async (fields: string[], ends = "clock_timestamp()+interval '1 hour'") => {
      const id = randomUUID();
      await inspector.query(`INSERT INTO bm.support_grants(tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,starts_at,ends_at,status,
        requested_by_user_id,approved_by_membership_id,approved_at,record_types,public_actions,public_fields,scope_contract_version)
        VALUES($1,$2,$3,'READ_ONLY',ARRAY[$4]::uuid[],bm.support_internal_features(ARRAY['operations']),bm.support_internal_actions(ARRAY['view']),
        bm.support_internal_fields($5::text[]),clock_timestamp()-interval '2 minutes',${ends},'approved',$3,
        (SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$6),clock_timestamp()-interval '2 minutes',ARRAY['operations'],ARRAY['view'],$5::text[],1)`,
        [f.tenantId, id, admin, f.locationId, fields, ownerUser]);
      const sessionId = await session(admin, f.tenantId);
      await inspector.query("UPDATE bm_auth.sessions SET selected_support_grant_id=$2 WHERE id=$1", [sessionId, id]);
      return { id, sessionId };
    };
    const withPayroll = await grant(["operations.*", "payroll"]), withoutPayroll = await grant(["operations.*"]);
    expect(await photoSensitivityAllows(runtime, { sessionId: withPayroll.sessionId, evidenceId: photo })).toBe(true);
    expect(await photoSensitivityAllows(runtime, { sessionId: withoutPayroll.sessionId, evidenceId: photo })).toBe(false);
    await inspector.query("UPDATE bm.support_grants SET status='revoked', revoked_at=clock_timestamp(), revoked_by_user_id=$3, revoked_actor_kind='owner' WHERE tenant_id=$1 AND id=$2", [f.tenantId, withPayroll.id, ownerUser]);
    expect(await photoSensitivityAllows(runtime, { sessionId: withPayroll.sessionId, evidenceId: photo })).toBe(false);
    const expired = await grant(["operations.*", "payroll"], "clock_timestamp()-interval '1 second'");
    expect(await photoSensitivityAllows(runtime, { sessionId: expired.sessionId, evidenceId: photo })).toBe(false);
  });
});
