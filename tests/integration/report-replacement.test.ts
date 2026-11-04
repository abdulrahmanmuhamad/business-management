import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  listPosReportVersions,
  listPersonalNotifications,
  submitPosReport,
  recordEvidencedSales,
  createDatabasePool,
  createScheduleVersion,
  createTenantFoundation,
  getAuthorizedEvidenceRecord,
  getEvidenceUploadContext,
  getMyReportContentReplay,
  getMyReportDuty,
  recordEvidenceReconciliationMarker,
  getMyReportEvidenceRecord,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  startEvidenceIntake
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) {
  throw new Error("Report replacement tests require isolated test database URLs.");
}
const pool = createDatabasePool(runtimeUrl);
const inspect = createDatabasePool(migrationUrl);

interface Person { readonly user: string; readonly member: string; readonly relation: string; readonly session: string }

const tenant = randomUUID(), location = randomUUID(), otherLocation = randomUUID();
let owner: Person;
const people: Record<string, Person> = {};
const sha = "a".repeat(64);
function p(name: string): Person {
  const found = people[name];
  if (found === undefined) throw new Error(`Missing fixture person ${name}.`);
  return found;
}

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}

async function person(label: string, role: "employee" | "manager", at = location): Promise<Person> {
  const user = await provisionIdentity(pool, { email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: owner.user, subjectUserId: user, role, idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: owner.user, membershipId: member, locationId: at, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { user, member, relation, session: await session(user) };
}

// The location sits in a fixed-offset zone where it is about midday right now, so shifts around "now"
// never cross a local midnight whatever time of day the suite runs.
const zoneHours = (() => { const h = (12 - new Date().getUTCHours() + 24) % 24; return h > 12 ? h - 24 : h; })();
const zoneName = zoneHours === 0 ? "UTC" : `Etc/GMT${zoneHours > 0 ? "-" : "+"}${Math.abs(zoneHours)}`;
const localIso = (ms: number): string => new Date(ms + zoneHours * 3_600_000).toISOString().slice(0, 19);

/** Publishes shifts around "now"  for the given people, each with its own duties. */
async function publish(shifts: readonly { readonly who: Person; readonly duties: readonly string[]; readonly startOffsetMs: number; readonly endOffsetMs: number; readonly at?: string }[]): Promise<void> {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const at = shifts[0]?.at ?? location;
  const draft = await createScheduleVersion(pool, { sessionId: owner.session, locationId: at, label: `Report duty ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() });
  const assignments = shifts.map((shift) => {
    const start = now + shift.startOffsetMs, end = now + shift.endOffsetMs;
    return {
      employeeLocationId: shift.who.relation, localDate: localIso(start).slice(0, 10),
      localStartAt: localIso(start), localEndAt: localIso(end),
      resolvedStartAt: new Date(start).toISOString(), resolvedEndAt: new Date(end).toISOString(),
      startUtcOffsetSeconds: zoneHours * 3600, endUtcOffsetSeconds: zoneHours * 3600, responsibilities: [...shift.duties], overlapApproved: false
    };
  });
  await publishScheduleVersion(pool, { sessionId: owner.session, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, assignments, idempotencyKey: randomUUID() });
}

const hour = 3_600_000;

/** A clean POS report file recorded directly (the file check itself is covered elsewhere). */
async function cleanPosFile(actor: string, at = location): Promise<string> {
  const id = randomUUID(), client = await inspect.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query("SET CONSTRAINTS ALL DEFERRED");
    await client.query(
      `INSERT INTO bm.evidence_objects (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)
       VALUES ($1,$2,$3,'pos_report','manual_upload','operational','clean',1,$4)`, [tenant, id, at, actor]);
    await client.query(
      `INSERT INTO bm.evidence_object_versions (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)
       VALUES ($1,$2,1,'evidence.pdf','application/pdf',32,$3,'local_private',$4,$5)`,
      [tenant, id, randomUUID().replaceAll("-", "").repeat(2), `tenants/${tenant}/evidence/${id}/versions/1/original`, actor]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  return id;
}

const businessDate = localIso(Date.now()).slice(0, 10);
const assignmentOf = async (who: Person): Promise<string | null> => who.relation === "" ? null : (await inspect.query<{ id: string }>(
  "SELECT id FROM bm.shift_assignments WHERE tenant_id=$1 AND employee_location_assignment_id=$2 ORDER BY resolved_start_at DESC LIMIT 1",
  [tenant, who.relation])).rows[0]?.id ?? null;
const submit = async (who: Person, replaces?: { id: string; version: number }) => submitPosReport(pool, {
  sessionId: who.session, locationId: location, business_date: businessDate,
  shift_assignment_id: await assignmentOf(who), ...(who.relation === "" || (await assignmentOf(who)) === null ? { override_note: "Manager upload" } : {}),
  evidence_id: await cleanPosFile(who.user), evidence_version: 1,
  ...(replaces === undefined ? {} : { replaces_report_id: replaces.id, expected_replaced_version: replaces.version }),
  idempotencyKey: randomUUID()
});
const inbox = async (who: Person) => (await listPersonalNotifications(pool, { sessionId: who.session })).items.filter((item) => item.kind === "report_replaced");

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: "Synthetic replacement", legalEntityName: "Synthetic entity",
    locationName: "Synthetic replacement station", locationType: "gas_station", timezone: zoneName, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `rep-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  const ownerMember = await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = { user: ownerUser, member: ownerMember, relation: "", session: await session(ownerUser) };
  people.first = await person("first", "employee");
  people.second = await person("second", "employee");
  people.ended = await person("ended", "employee");
  await publish([
    { who: p("first"), duties: ["pos_report"], startOffsetMs: -hour, endOffsetMs: hour },
    { who: p("second"), duties: ["pos_report"], startOffsetMs: -hour, endOffsetMs: hour },
    { who: p("ended"), duties: ["pos_report"], startOffsetMs: -5 * hour, endOffsetMs: -3 * hour }
  ]);
});

afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("report replacement (Phase 2 step 5, D-44)", () => {
  it("lets the second person on duty replace the report, with both names and the notices", async () => {
    const first = await submit(p("first"));
    const second = await submit(p("second"), first);
    expect(second.version).toBe(first.version + 1);
    const versions = await listPosReportVersions(pool, { sessionId: p("second").session, locationId: location, businessDate });
    expect(versions).toHaveLength(2);
    expect(versions?.[0]).toMatchObject({ version: second.version, is_current: true, replaces_version: first.version, submitted_by: { id: p("second").user, name: "Synthetic second" } });
    expect(versions?.[1]).toMatchObject({ version: first.version, is_current: false, submitted_by: { id: p("first").user, name: "Synthetic first" } });
    // The first person and the owner are told; the person who replaced is not.
    expect((await inbox(p("first"))).length).toBe(1);
    expect((await inbox(owner)).length).toBe(1);
    expect((await inbox(p("second"))).length).toBe(0);
  });

  it("refuses an employee whose shift ended, and a replacement of a different employee's untouched report is fine for the owner any time", async () => {
    const current = (await listPosReportVersions(pool, { sessionId: owner.session, locationId: location, businessDate }))?.[0];
    if (current === undefined) throw new Error("Expected a current report.");
    await expect(submit(p("ended"), { id: current.id, version: current.version })).rejects.toMatchObject({ code: "42501" });
    await expect(submit(owner, { id: current.id, version: current.version })).resolves.toMatchObject({ version: current.version + 1 });
  });

  it("stops employee replacement once sales are recorded, but not the owner", async () => {
    const current = (await listPosReportVersions(pool, { sessionId: owner.session, locationId: location, businessDate }))?.[0];
    if (current === undefined) throw new Error("Expected a current report.");
    const base = { sessionId: owner.session, locationId: location, business_date: businessDate, report_id: current.id, report_version: current.version,
      gross_sales: { currency: "USD", minor_units: "1000" }, void_total: null, categories: [], evidence_id: (await inspect.query<{ evidence_id: string }>(
        "SELECT evidence_id FROM bm.pos_reports WHERE tenant_id=$1 AND id=$2", [tenant, current.id])).rows[0]?.evidence_id ?? "", idempotencyKey: randomUUID() };
    await recordEvidencedSales(pool, base);
    const after = (await listPosReportVersions(pool, { sessionId: owner.session, locationId: location, businessDate }))?.[0];
    expect(after?.sales_recorded).toBe(true);
    await expect(submit(p("first"), { id: current.id, version: current.version })).rejects.toMatchObject({ code: "BM409" });
    await expect(submit(owner, { id: current.id, version: current.version })).resolves.toBeDefined();
  });

  it("shows the version list to the people on duty", async () => {
    await expect(listPosReportVersions(pool, { sessionId: p("first").session, locationId: location, businessDate })).resolves.not.toBeNull();
  });
});
