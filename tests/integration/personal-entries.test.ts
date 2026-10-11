import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  cancelPayout,
  cancelSafeDrop,
  changeLocationAssignment,
  changeMembership,
  commitPersonalEntryEvidenceContent,
  correctPayout,
  correctSafeDrop,
  createDatabasePool,
  createPayout,
  createSafeDrop,
  createTenantFoundation,
  delegatePermission,
  getOwnEntry,
  getPersonalEntryEvidenceRecord,
  getPersonalEntryEvidenceUploadContext,
  listOwnEntries,
  listOwnEntryRevisions,
  listPayouts,
  listSafeDrops,
  personalEntryEvidenceChangeAllowed,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  resolvePolicyContext,
  startPersonalEntryEvidenceIntake
} from "@bm/database";

if (existsSync(".env")) process.loadEnvFile(".env");
if (process.env.TEST_DATABASE_URL === undefined || process.env.TEST_MIGRATION_DATABASE_URL === undefined) {
  throw new Error("Personal-entry integration tests require isolated test database URLs.");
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

async function setImmutableRecordFixture(
  tenantId: string, recordId: string, clause: "boundary" | "validated_import"
): Promise<void> {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE bm.operation_records DISABLE TRIGGER USER");
    if (clause === "boundary") {
      await client.query(
        `UPDATE bm.operation_records
            SET first_saved_at=statement_timestamp()-interval '36 hours',
                created_at=statement_timestamp()-interval '36 hours'
          WHERE tenant_id=$1 AND id=$2`,
        [tenantId, recordId]
      );
    } else {
      await client.query(
        "UPDATE bm.operation_records SET source_kind='validated_import' WHERE tenant_id=$1 AND id=$2",
        [tenantId, recordId]
      );
    }
    await client.query("ALTER TABLE bm.operation_records ENABLE TRIGGER USER");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

describe("P1-GAP-01 personal entries on PostgreSQL 18.6", () => {
  it("retains bounded own history after assignment loss without restoring live location access", async () => {
    const tenantId = randomUUID();
    const legalEntityId = randomUUID();
    const locationId = randomUUID();
    const ownerId = randomUUID();
    const employeeId = randomUUID();
    const coworkerId = randomUUID();
    const administratorId = randomUUID();
    await createTenantFoundation(runtime, {
      tenantId, legalEntityId, locationId,
      tenantName: "Synthetic personal-entry tenant",
      legalEntityName: "Synthetic personal-entry entity",
      locationName: "Synthetic former location",
      locationType: "gas_station", timezone: "America/New_York",
      currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
    });
    for (const [id, label] of [[ownerId, "owner"], [employeeId, "employee"], [coworkerId, "coworker"],
      [administratorId,"administrator"]]) {
      await provisionIdentity(runtime, {
        id, email: `${label}-${id}@example.invalid`, name: `Synthetic ${label}`, emailVerified: true
      });
    }
    await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
    const employeeMembershipId = await addTenantMembership(runtime, {
      tenantId, actorUserId: ownerId, subjectUserId: employeeId,
      role: "employee", idempotencyKey: randomUUID()
    });
    const coworkerMembershipId = await addTenantMembership(runtime, {
      tenantId, actorUserId: ownerId, subjectUserId: coworkerId,
      role: "employee", idempotencyKey: randomUUID()
    });
    const assignmentId = await assignLocation(runtime, {
      tenantId, actorUserId: ownerId, membershipId: employeeMembershipId,
      locationId, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
    await assignLocation(runtime, {
      tenantId, actorUserId: ownerId, membershipId: coworkerMembershipId,
      locationId, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
    const ownerSession = await session(ownerId, tenantId);
    const employeeSession = await session(employeeId, tenantId);
    const coworkerSession = await session(coworkerId, tenantId);
    const administratorSession = await session(administratorId, tenantId);
    await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)",[administratorId]);
    await expect(listOwnEntries(runtime,{sessionId:administratorSession,status:"all",type:"all",limit:25}))
      .rejects.toThrow(/not authorized/iu);
    const occurredAt = new Date().toISOString();
    const safeDrop = await createSafeDrop(runtime, {
      sessionId: employeeSession, locationId, occurredAt, shiftAssignmentId: null,
      category: "Reg Safe", amount: { currency: "USD", minorUnits: "123456789012345" },
      pncMachineId: null, evidenceIds: [], notes: "Employee original", idempotencyKey: randomUUID()
    });
    const payout = await createPayout(runtime, {
      sessionId: employeeSession, locationId, occurredAt, shiftAssignmentId: null,
      method: "Cash", purpose: "Owner Expense",
      amount: { currency: "USD", minorUnits: "4250" }, evidenceIds: [],
      notes: "Employee payout", idempotencyKey: randomUUID()
    });
    const boundary = await createSafeDrop(runtime, {
      sessionId: employeeSession, locationId, occurredAt, shiftAssignmentId: null,
      category: "Liquid Cash", amount: { currency: "USD", minorUnits: "100" },
      pncMachineId: null, evidenceIds: [], notes: "Boundary", idempotencyKey: randomUUID()
    });
    const extracted = await createSafeDrop(runtime, {
      sessionId: employeeSession, locationId, occurredAt, shiftAssignmentId: null,
      category: "Liquid Cash", amount: { currency: "USD", minorUnits: "200" },
      pncMachineId: null, evidenceIds: [], notes: "Extracted source", idempotencyKey: randomUUID()
    });
    const race = await createSafeDrop(runtime, {
      sessionId: employeeSession, locationId, occurredAt, shiftAssignmentId: null,
      category: "Liquid Cash", amount: { currency: "USD", minorUnits: "300" },
      pncMachineId: null, evidenceIds: [], notes: "Concurrent", idempotencyKey: randomUUID()
    });
    const transitionRace = await createSafeDrop(runtime, {
      sessionId: employeeSession, locationId, occurredAt, shiftAssignmentId: null,
      category: "Liquid Cash", amount: { currency: "USD", minorUnits: "400" },
      pncMachineId: null, evidenceIds: [], notes: "Correction cancellation race", idempotencyKey: randomUUID()
    });
    const idempotent = await createSafeDrop(runtime, {
      sessionId: employeeSession, locationId, occurredAt, shiftAssignmentId: null,
      category: "Liquid Cash", amount: { currency: "USD", minorUnits: "500" },
      pncMachineId: null, evidenceIds: [], notes: "Idempotent personal command", idempotencyKey: randomUUID()
    });
    const coworkerRecord = await createSafeDrop(runtime, {
      sessionId: coworkerSession, locationId, occurredAt, shiftAssignmentId: null,
      category: "Reg Safe", amount: { currency: "USD", minorUnits: "999" },
      pncMachineId: null, evidenceIds: [], notes: "Coworker private", idempotencyKey: randomUUID()
    });
    const payroll = await createPayout(runtime, {
      sessionId: employeeSession, locationId, occurredAt, shiftAssignmentId: null,
      method: "Cash", purpose: "Payroll", amount: { currency: "USD", minorUnits: "8888" },
      paySubjectId: assignmentId, evidenceIds: [], notes: "Must remain creator-private",
      idempotencyKey: randomUUID()
    });
    expect(payroll).toMatchObject({projection:"creator_amount",amount:{currency:"USD",minorUnits:"8888"}});
    expect(payroll).not.toHaveProperty("paySubjectId");
    expect(payroll).not.toHaveProperty("notes");
    expect(payroll).not.toHaveProperty("evidenceIds");
    expect((await resolvePolicyContext(runtime, employeeId, { selectedTenantId: tenantId })).locations)
      .toEqual([expect.objectContaining({ locationId })]);

    await changeLocationAssignment(runtime, {
      tenantId, actorUserId: ownerId, assignmentId, role: "employee", status: "inactive",
      activeFrom: "2020-01-01", expectedVersion: 1, idempotencyKey: randomUUID()
    });
    expect((await resolvePolicyContext(runtime, employeeId, { selectedTenantId: tenantId })).locations).toEqual([]);
    await expect(createSafeDrop(runtime, {
      sessionId: employeeSession, locationId, occurredAt, shiftAssignmentId: null,
      category: "Reg Safe", amount: { currency: "USD", minorUnits: "1" },
      pncMachineId: null, idempotencyKey: randomUUID()
    })).rejects.toThrow(/not authorized/iu);
    await expect(listSafeDrops(runtime, {
      sessionId: employeeSession, locationId, businessDate: safeDrop.businessDate
    })).rejects.toThrow(/not authorized/iu);

    const evidenceKey = randomUUID();
    const evidence = await startPersonalEntryEvidenceIntake(runtime, {
      sessionId: employeeSession, recordId: safeDrop.id,
      originalFilename: "synthetic-personal-entry.pdf", declaredMediaType: "application/pdf",
      declaredByteSize: 4, declaredChecksumSha256: "a".repeat(64),
      purpose: "entry_attachment", idempotencyKey: evidenceKey
    });
    await expect(startPersonalEntryEvidenceIntake(runtime, {
      sessionId: employeeSession, recordId: safeDrop.id,
      originalFilename: "synthetic-personal-entry.pdf", declaredMediaType: "application/pdf",
      declaredByteSize: 4, declaredChecksumSha256: "a".repeat(64),
      purpose: "entry_attachment", idempotencyKey: evidenceKey
    })).resolves.toEqual(evidence);
    expect(await getPersonalEntryEvidenceUploadContext(runtime, {
      sessionId: employeeSession, evidenceId: evidence.id
    })).toMatchObject({ metadataVersion: 1, nextObjectVersion: 1 });
    const contentKey = randomUUID();
    const committedEvidence = await commitPersonalEntryEvidenceContent(runtime, {
      sessionId: employeeSession, evidenceId: evidence.id,
      expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "application/pdf",
      actualByteSize: 4, actualChecksumSha256: "a".repeat(64),
      storageProvider: "local-private",
      storageKey: `tenants/${tenantId}/evidence/${evidence.id}/versions/1/original`,
      idempotencyKey: contentKey
    });
    await expect(commitPersonalEntryEvidenceContent(runtime, {
      sessionId: employeeSession, evidenceId: evidence.id,
      expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "application/pdf",
      actualByteSize: 4, actualChecksumSha256: "a".repeat(64),
      storageProvider: "local-private",
      storageKey: `tenants/${tenantId}/evidence/${evidence.id}/versions/1/original`,
      idempotencyKey: contentKey
    })).resolves.toEqual(committedEvidence);
    expect(await personalEntryEvidenceChangeAllowed(runtime, {
      sessionId: employeeSession, recordId: safeDrop.id, evidenceIds: [evidence.id]
    })).toBe(false);
    const payoutEvidence = await startPersonalEntryEvidenceIntake(runtime, {
      sessionId: employeeSession, recordId: payout.id,
      originalFilename: "synthetic-personal-payout.pdf", declaredMediaType: "application/pdf",
      declaredByteSize: 5, declaredChecksumSha256: "b".repeat(64),
      purpose: "entry_attachment", idempotencyKey: randomUUID()
    });
    await commitPersonalEntryEvidenceContent(runtime, {
      sessionId: employeeSession, evidenceId: payoutEvidence.id,
      expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "application/pdf",
      actualByteSize: 5, actualChecksumSha256: "b".repeat(64),
      storageProvider: "local-private",
      storageKey: `tenants/${tenantId}/evidence/${payoutEvidence.id}/versions/1/original`,
      idempotencyKey: randomUUID()
    });
    const evidenceVerifier = await inspector.connect();
    try {
      await evidenceVerifier.query("SET ROLE bm_queue_executor");
      await evidenceVerifier.query(
        `UPDATE bm.evidence_objects SET status='clean',version=version+1
          WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND status='quarantined'`,
        [tenantId, [evidence.id, payoutEvidence.id]]
      );
      await evidenceVerifier.query("RESET ROLE");
    } finally { evidenceVerifier.release(); }
    expect(await personalEntryEvidenceChangeAllowed(runtime, {
      sessionId: employeeSession, recordId: safeDrop.id, evidenceIds: [evidence.id]
    })).toBe(true);
    expect(await getPersonalEntryEvidenceRecord(runtime, {
      sessionId: employeeSession, evidenceId: evidence.id
    })).toMatchObject({ id: evidence.id, status: "clean", sensitivity: "operational" });
    expect(await personalEntryEvidenceChangeAllowed(runtime, {
      sessionId: employeeSession, recordId: payout.id, evidenceIds: [payoutEvidence.id]
    })).toBe(true);

    const first = await listOwnEntries(runtime, {
      sessionId: employeeSession, status: "all", type: "all", limit: 2
    });
    expect(first.items).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    expect(first.nextKey).not.toBeNull();
    const second = await listOwnEntries(runtime, {
      sessionId: employeeSession, status: "all", type: "all", limit: 2,
      continuation: {
        asOf: first.asOf, authorityFence: first.authorityFence,
        after: first.nextKey as NonNullable<typeof first.nextKey>
      }
    });
    expect(new Set([...first.items, ...second.items].map((entry) => entry.id)).size)
      .toBe(first.items.length + second.items.length);
    const allOwnEntries=await listOwnEntries(runtime, {
      sessionId: employeeSession, status: "all", type: "all", limit: 100
    });
    expect(allOwnEntries.items.map((entry) => entry.id)).not.toContain(coworkerRecord.id);
    const payrollListItem=allOwnEntries.items.find(entry=>entry.id===payroll.id);
    expect(payrollListItem?.record).toMatchObject({projection:"creator_amount",
      amount:{currency:"USD",minorUnits:"8888"}});
    expect(payrollListItem?.record).not.toHaveProperty("paySubjectId");
    expect(payrollListItem?.record).not.toHaveProperty("notes");
    expect(await getOwnEntry(runtime, { sessionId: employeeSession, recordId: coworkerRecord.id })).toBeNull();
    expect((await getOwnEntry(runtime, { sessionId: employeeSession, recordId: safeDrop.id }))?.amount)
      .toEqual({ currency: "USD", minorUnits: "123456789012345" });
    const payrollDetail=await getOwnEntry(runtime,{sessionId:employeeSession,recordId:payroll.id});
    expect(payrollDetail?.record).toMatchObject({projection:"creator_amount",amount:{currency:"USD",minorUnits:"8888"}});
    expect(payrollDetail?.record).not.toHaveProperty("paySubjectId");
    expect(payrollDetail?.record).not.toHaveProperty("notes");
    expect(payrollDetail?.record).not.toHaveProperty("evidenceIds");
    const payrollHistory=await listOwnEntryRevisions(runtime,{sessionId:employeeSession,recordId:payroll.id,limit:10});
    expect(payrollHistory?.items).toHaveLength(1);
    expect(payrollHistory?.items[0]?.entry.record).toMatchObject({projection:"creator_amount",
      amount:{currency:"USD",minorUnits:"8888"}});
    expect(payrollHistory?.items[0]?.entry.record).not.toHaveProperty("paySubjectId");
    expect(payrollHistory?.items[0]?.entry.record).not.toHaveProperty("notes");

    const corrected = await correctSafeDrop(runtime, {
      sessionId: employeeSession, locationId, recordId: safeDrop.id, expectedVersion: 1,
      occurredAt, category: "Reg Safe", amount: { currency: "USD", minorUnits: "123456789012346" },
      pncMachineId: null, evidenceIds: [evidence.id], notes: "Personal correction", idempotencyKey: randomUUID()
    });
    expect(corrected.safeDrop.version).toBe(2);
    expect(corrected.safeDrop.evidenceIds).toEqual([evidence.id]);
    const correctedPayout = await correctPayout(runtime, {
      sessionId: employeeSession, locationId, recordId: payout.id,
      personalEvidenceRecordId: payout.id, expectedVersion: 1, occurredAt,
      method: "Cash", purpose: "Owner Expense",
      amount: { currency: "USD", minorUnits: "4251" }, evidenceIds: [payoutEvidence.id],
      notes: "Personal payout evidence correction", idempotencyKey: randomUUID()
    });
    expect(correctedPayout.payout).toMatchObject({ version: 2, evidenceIds: [payoutEvidence.id] });
    const cancelled = await cancelPayout(runtime, {
      sessionId: employeeSession, locationId, recordId: payout.id, expectedVersion: 2,
      cancellationReason: "Synthetic personal cancellation", idempotencyKey: randomUUID()
    });
    expect(cancelled.payout).toMatchObject({ status: "cancelled", version: 3 });
    const history = await listOwnEntryRevisions(runtime, {
      sessionId: employeeSession, recordId: safeDrop.id, limit: 1
    });
    expect(history?.items).toHaveLength(1);
    expect(history?.nextRevisionNumber).toBe(1);
    expect((await listOwnEntryRevisions(runtime, {
      sessionId: employeeSession, recordId: safeDrop.id, afterRevisionNumber: 1, limit: 10
    }))?.items).toEqual([expect.objectContaining({ transition: "corrected", version: 2 })]);

    const ownerPayoutPage = await listPayouts(runtime, {
      sessionId: ownerSession, locationId, businessDate: payout.businessDate, status: "all", limit: 25
    });
    expect(ownerPayoutPage.items).toContainEqual(expect.objectContaining({ id: payout.id, status: "cancelled" }));
    const ownerSafeDropPage = await listSafeDrops(runtime, {
      sessionId: ownerSession, locationId, businessDate: safeDrop.businessDate, status: "all", limit: 25
    });
    expect(ownerSafeDropPage.items).toContainEqual(expect.objectContaining({
      id: safeDrop.id, version: 2, amount: { currency: "USD", minorUnits: "123456789012346" }
    }));
    expect(await personalEntryEvidenceChangeAllowed(runtime, {
      sessionId: employeeSession, recordId: safeDrop.id, evidenceIds: []
    })).toBe(false);
    expect(await personalEntryEvidenceChangeAllowed(runtime, {
      sessionId: employeeSession, recordId: race.id, evidenceIds: [evidence.id]
    })).toBe(false);
    expect(await getPersonalEntryEvidenceRecord(runtime, {
      sessionId: coworkerSession, evidenceId: evidence.id
    })).toBeNull();

    await setImmutableRecordFixture(tenantId, boundary.id, "boundary");
    const exactBoundary = await inspector.connect();
    try {
      await exactBoundary.query("BEGIN");
      await exactBoundary.query("SET LOCAL ROLE bm_queue_executor");
      expect((await exactBoundary.query<{ allowed: boolean }>(
        `SELECT COALESCE((bm.safe_drop_mutation_authority(
           $1,$2,$3,'employee',NULL,$4,'tenant_membership',$3,
           record.first_saved_at,'edit',record.first_saved_at+interval '36 hours'
         )->>'allowed')::boolean,false) AS allowed
           FROM bm.operation_records AS record WHERE record.tenant_id=$1 AND record.id=$5`,
        [tenantId, employeeId, employeeMembershipId, locationId, boundary.id]
      )).rows[0]).toEqual({ allowed: false });
      await exactBoundary.query("ROLLBACK");
    } finally {
      exactBoundary.release();
    }
    await expect(correctSafeDrop(runtime, {
      sessionId: employeeSession, locationId, recordId: boundary.id, expectedVersion: 1,
      occurredAt, category: "Liquid Cash", amount: { currency: "USD", minorUnits: "101" },
      pncMachineId: null, evidenceIds: [], notes: "Too late", idempotencyKey: randomUUID()
    })).rejects.toThrow(/not authorized/iu);
    await setImmutableRecordFixture(tenantId, extracted.id, "validated_import");
    await expect(correctSafeDrop(runtime, {
      sessionId: employeeSession, locationId, recordId: extracted.id, expectedVersion: 1,
      occurredAt, category: "Liquid Cash", amount: { currency: "USD", minorUnits: "201" },
      pncMachineId: null, evidenceIds: [], notes: "Imported reject", idempotencyKey: randomUUID()
    })).rejects.toThrow(/not authorized/iu);

    const competing = await Promise.allSettled([
      correctSafeDrop(runtime, {
        sessionId: employeeSession, locationId, recordId: race.id, expectedVersion: 1,
        occurredAt, category: "Liquid Cash", amount: { currency: "USD", minorUnits: "301" },
        pncMachineId: null, evidenceIds: [], notes: "Race one", idempotencyKey: randomUUID()
      }),
      correctSafeDrop(runtime, {
        sessionId: employeeSession, locationId, recordId: race.id, expectedVersion: 1,
        occurredAt, category: "Liquid Cash", amount: { currency: "USD", minorUnits: "302" },
        pncMachineId: null, evidenceIds: [], notes: "Race two", idempotencyKey: randomUUID()
      })
    ]);
    expect(competing.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(competing.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await inspector.query(
      "SELECT count(*)::int AS count FROM bm.operation_record_revisions WHERE tenant_id=$1 AND operation_record_id=$2",
      [tenantId, race.id]
    )).rows[0]).toEqual({ count: 2 });

    const transitionResults=await Promise.allSettled([
      correctSafeDrop(runtime,{sessionId:employeeSession,locationId,recordId:transitionRace.id,
        expectedVersion:1,occurredAt,category:"Liquid Cash",amount:{currency:"USD",minorUnits:"401"},
        pncMachineId:null,evidenceIds:[],notes:"Correction contender",idempotencyKey:randomUUID()}),
      cancelSafeDrop(runtime,{sessionId:employeeSession,locationId,recordId:transitionRace.id,
        expectedVersion:1,cancellationReason:"Cancellation contender",idempotencyKey:randomUUID()})
    ]);
    expect(transitionResults.filter(result=>result.status==="fulfilled")).toHaveLength(1);
    expect(transitionResults.filter(result=>result.status==="rejected")).toHaveLength(1);
    expect((await inspector.query(`SELECT count(*)::int AS count FROM bm.operation_record_revisions
      WHERE tenant_id=$1 AND operation_record_id=$2`,[tenantId,transitionRace.id])).rows[0]).toEqual({count:2});

    const correctionKey=randomUUID();
    const correctionInput={sessionId:employeeSession,locationId,recordId:idempotent.id,expectedVersion:1,
      occurredAt,category:"Liquid Cash" as const,amount:{currency:"USD",minorUnits:"501"},pncMachineId:null,
      evidenceIds:[] as string[],notes:"Idempotent correction",idempotencyKey:correctionKey};
    const idempotentCorrection=await correctSafeDrop(runtime,correctionInput);
    await expect(correctSafeDrop(runtime,correctionInput)).resolves.toEqual(idempotentCorrection);
    await expect(correctSafeDrop(runtime,{...correctionInput,amount:{currency:"USD",minorUnits:"502"}}))
      .rejects.toMatchObject({conflictKind:"IDEMPOTENCY_CONFLICT"});

    const immediateBefore=await inspector.connect();
    try{await immediateBefore.query("BEGIN");await immediateBefore.query("SET LOCAL ROLE bm_queue_executor");
      expect((await immediateBefore.query<{allowed:boolean}>(`SELECT COALESCE((bm.safe_drop_mutation_authority(
        $1,$2,$3,'employee',NULL,$4,'tenant_membership',$3,record.first_saved_at,
        'edit',record.first_saved_at+interval '36 hours'-interval '1 millisecond')->>'allowed')::boolean,false) AS allowed
        FROM bm.operation_records record WHERE record.tenant_id=$1 AND record.id=$5`,
      [tenantId,employeeId,employeeMembershipId,locationId,boundary.id])).rows[0]).toEqual({allowed:true});
      await immediateBefore.query("ROLLBACK");
    }finally{immediateBefore.release();}

    const orphanEvidence=await startPersonalEntryEvidenceIntake(runtime,{
      sessionId:employeeSession,recordId:idempotent.id,originalFilename:"authority-loss.pdf",
      declaredMediaType:"application/pdf",declaredByteSize:6,declaredChecksumSha256:"c".repeat(64),
      purpose:"entry_attachment",idempotencyKey:randomUUID()
    });

    await delegatePermission(runtime, {
      tenantId, actorUserId: ownerId, subjectMembershipId: employeeMembershipId,
      grant: { locationId, feature: "operations", actions: ["view"], fields: ["operations.*"], canDelegate: false },
      idempotencyKey: randomUUID()
    });
    await expect(listOwnEntries(runtime, {
      sessionId: employeeSession, status: "all", type: "all", limit: 2,
      continuation: {
        asOf: first.asOf, authorityFence: first.authorityFence,
        after: first.nextKey as NonNullable<typeof first.nextKey>
      }
    })).rejects.toThrow(/authority changed/iu);
    const readOnly = await getOwnEntry(runtime, { sessionId: employeeSession, recordId: race.id });
    expect(readOnly?.capabilities).toMatchObject({ can_correct: false, can_cancel: false });
    expect(await getPersonalEntryEvidenceUploadContext(runtime, {
      sessionId: employeeSession, evidenceId: evidence.id
    })).toBeNull();
    await expect(commitPersonalEntryEvidenceContent(runtime,{
      sessionId:employeeSession,evidenceId:orphanEvidence.id,expectedEvidenceVersion:1,objectVersion:1,
      actualMediaType:"application/pdf",actualByteSize:6,actualChecksumSha256:"c".repeat(64),
      storageProvider:"local-private",storageKey:`tenants/${tenantId}/evidence/${orphanEvidence.id}/versions/1/original`,
      idempotencyKey:randomUUID()
    })).rejects.toThrow(/not authorized/iu);
    await expect(correctSafeDrop(runtime,correctionInput)).rejects.toThrow(/not authorized/iu);
    const sideEffectsBefore=await inspector.query(`SELECT
      (SELECT count(*)::int FROM bm.economic_events WHERE tenant_id=$1) AS financial,
      (SELECT count(*)::int FROM bm.operation_record_revisions WHERE tenant_id=$1) AS revisions,
      (SELECT count(*)::int FROM bm.operation_revision_evidence WHERE tenant_id=$1) AS links,
      (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) AS audits,
      (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) AS outbox,
      (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1) AS idempotency`,[tenantId]);
    await expect(correctSafeDrop(runtime,{...correctionInput,idempotencyKey:randomUUID(),expectedVersion:2,
      amount:{currency:"USD",minorUnits:"503"}})).rejects.toThrow(/not authorized/iu);
    await expect(startPersonalEntryEvidenceIntake(runtime,{
      sessionId:employeeSession,recordId:idempotent.id,originalFilename:"denied.pdf",
      declaredMediaType:"application/pdf",declaredByteSize:7,declaredChecksumSha256:"d".repeat(64),
      purpose:"entry_attachment",idempotencyKey:randomUUID()
    })).rejects.toThrow(/not authorized/iu);
    expect((await inspector.query(`SELECT
      (SELECT count(*)::int FROM bm.economic_events WHERE tenant_id=$1) AS financial,
      (SELECT count(*)::int FROM bm.operation_record_revisions WHERE tenant_id=$1) AS revisions,
      (SELECT count(*)::int FROM bm.operation_revision_evidence WHERE tenant_id=$1) AS links,
      (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) AS audits,
      (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) AS outbox,
      (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1) AS idempotency`,[tenantId])).rows)
      .toEqual(sideEffectsBefore.rows);
    await expect(startPersonalEntryEvidenceIntake(runtime, {
      sessionId: employeeSession, recordId: safeDrop.id,
      originalFilename: "synthetic-personal-entry.pdf", declaredMediaType: "application/pdf",
      declaredByteSize: 4, declaredChecksumSha256: "a".repeat(64),
      purpose: "entry_attachment", idempotencyKey: evidenceKey
    })).rejects.toThrow(/not authorized/iu);
    await expect(correctSafeDrop(runtime, {
      sessionId: employeeSession, locationId, recordId: race.id, expectedVersion: 2,
      occurredAt, category: "Liquid Cash", amount: { currency: "USD", minorUnits: "303" },
      pncMachineId: null, evidenceIds: [], notes: "Restricted", idempotencyKey: randomUUID()
    })).rejects.toThrow(/not authorized/iu);

    await changeMembership(runtime, {
      tenantId, actorUserId: ownerId, membershipId: employeeMembershipId,
      role: "employee", status: "revoked", expectedVersion: 1, idempotencyKey: randomUUID()
    });
    await expect(listOwnEntries(runtime, {
      sessionId: employeeSession, status: "all", type: "all", limit: 25
    })).rejects.toThrow(/not authorized/iu);
    expect(await getPersonalEntryEvidenceRecord(runtime, {
      sessionId: employeeSession, evidenceId: evidence.id
    })).toBeNull();
  }, 60_000);
});
