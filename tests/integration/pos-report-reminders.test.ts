import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTenantFoundation,
  delegatePermission,
  listPersonalNotifications,
  personalNotification,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  scheduleOnePosReportReminder,
  submitPosReport,
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined || workerUrl === undefined) {
  throw new Error("POS reminder tests require isolated test database URLs.");
}
const pool = createDatabasePool(runtimeUrl);
const inspect = createDatabasePool(migrationUrl);
const worker = createDatabasePool(workerUrl);

interface Person { readonly user: string; readonly member: string; readonly relation: string; readonly session: string }
interface Business { readonly tenant: string; readonly location: string; readonly owner: Person }

// The locations sit in a fixed-offset zone where it is about 10 AM right now: past the 08:00
// missing-report time, and shifts around "now" never cross a local midnight.
const zoneHours = (() => { const h = (10 - new Date().getUTCHours() + 24) % 24; return h > 12 ? h - 24 : h; })();
const zoneName = zoneHours === 0 ? "UTC" : `Etc/GMT${zoneHours > 0 ? "-" : "+"}${Math.abs(zoneHours)}`;
const localIso = (ms: number): string => new Date(ms + zoneHours * 3_600_000).toISOString().slice(0, 19);
const minute = 60_000, hour = 60 * minute;
const today = localIso(Date.now()).slice(0, 10);
const yesterday = localIso(Date.now() - 24 * hour).slice(0, 10);

async function session(tenant: string, userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}

async function business(label: string): Promise<Business> {
  const tenant = randomUUID(), location = randomUUID();
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: `Synthetic ${label}`, legalEntityName: "Synthetic entity",
    locationName: `Synthetic ${label} station`, locationType: "gas_station", timezone: zoneName, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const user = await provisionIdentity(pool, { email: `${label}-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  const member = await provisionTenantPrimaryOwner(pool, tenant, user);
  return { tenant, location, owner: { user, member, relation: "", session: await session(tenant, user) } };
}

async function person(at: Business, label: string, role: "employee" | "manager"): Promise<Person> {
  const user = await provisionIdentity(pool, { email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: at.tenant, actorUserId: at.owner.user, subjectUserId: user, role, idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: at.tenant, actorUserId: at.owner.user, membershipId: member, locationId: at.location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { user, member, relation, session: await session(at.tenant, user) };
}

async function publish(at: Business, shifts: readonly { readonly who: Person; readonly duties: readonly string[]; readonly startOffsetMs: number; readonly endOffsetMs: number }[]): Promise<void> {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const draft = await createScheduleVersion(pool, { sessionId: at.owner.session, locationId: at.location, label: `Reminders ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() });
  const assignments = shifts.map((shift) => {
    const start = now + shift.startOffsetMs, end = now + shift.endOffsetMs;
    return {
      employeeLocationId: shift.who.relation, localDate: localIso(start).slice(0, 10),
      localStartAt: localIso(start), localEndAt: localIso(end),
      resolvedStartAt: new Date(start).toISOString(), resolvedEndAt: new Date(end).toISOString(),
      startUtcOffsetSeconds: zoneHours * 3600, endUtcOffsetSeconds: zoneHours * 3600, responsibilities: [...shift.duties], overlapApproved: false
    };
  });
  await publishScheduleVersion(pool, { sessionId: at.owner.session, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, assignments, idempotencyKey: randomUUID() });
}

async function cleanPosFile(at: Business, actor: string): Promise<string> {
  const id = randomUUID(), client = await inspect.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query("SET CONSTRAINTS ALL DEFERRED");
    await client.query(
      `INSERT INTO bm.evidence_objects (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)
       VALUES ($1,$2,$3,'pos_report','manual_upload','operational','clean',1,$4)`, [at.tenant, id, at.location, actor]);
    await client.query(
      `INSERT INTO bm.evidence_object_versions (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)
       VALUES ($1,$2,1,'evidence.pdf','application/pdf',32,$3,'local_private',$4,$5)`,
      [at.tenant, id, randomUUID().replaceAll("-", "").repeat(2), `tenants/${at.tenant}/evidence/${id}/versions/1/original`, actor]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  return id;
}

const assignmentOf = async (at: Business, who: Person): Promise<string | null> => (await inspect.query<{ id: string }>(
  "SELECT id FROM bm.shift_assignments WHERE tenant_id=$1 AND employee_location_assignment_id=$2 ORDER BY resolved_start_at DESC LIMIT 1",
  [at.tenant, who.relation])).rows[0]?.id ?? null;

async function submit(at: Business, who: Person, businessDate: string): Promise<void> {
  const assignment = who.relation === "" ? null : await assignmentOf(at, who);
  await submitPosReport(pool, {
    sessionId: who.session, locationId: at.location, business_date: businessDate, shift_assignment_id: assignment,
    ...(assignment === null ? { override_note: "Owner upload" } : {}),
    evidence_id: await cleanPosFile(at, who.user), evidence_version: 1, idempotencyKey: randomUUID()
  });
}

/** Runs the worker step until it has nothing left to do (bounded). */
async function drain(): Promise<void> {
  for (let i = 0; i < 500; i++) if ((await scheduleOnePosReportReminder(worker)).status === "idle") return;
  throw new Error("POS reminder step did not settle.");
}
const notices = async (who: Person, kind: string) => (await listPersonalNotifications(pool, { sessionId: who.session })).items.filter((item) => item.kind === kind);

let main: Business, covered: Business;
const people: Record<string, Person> = {};
const p = (name: string): Person => { const found = people[name]; if (found === undefined) throw new Error(`Missing ${name}.`); return found; };

beforeAll(async () => {
  main = await business("reminders");
  people.manager = await person(main, "manager", "manager");
  await delegatePermission(pool, { tenantId: main.tenant, actorUserId: main.owner.user, subjectMembershipId: p("manager").member,
    grant: { locationId: main.location, feature: "operations", actions: ["view"], fields: ["operations.*"], canDelegate: false }, idempotencyKey: randomUUID() });
  people.plainManager = await person(main, "plain-manager", "manager");
  people.ending = await person(main, "ending", "employee");
  people.later = await person(main, "later", "employee");
  people.pnc = await person(main, "pnc", "employee");
  people.yesterday = await person(main, "yesterday", "employee");
  await publish(main, [
    { who: p("ending"), duties: ["pos_report"], startOffsetMs: -6 * hour, endOffsetMs: 20 * minute },
    { who: p("later"), duties: ["pos_report"], startOffsetMs: -hour, endOffsetMs: 3 * hour },
    { who: p("pnc"), duties: ["pnc_report"], startOffsetMs: -6 * hour, endOffsetMs: 20 * minute },
    { who: p("yesterday"), duties: ["pos_report"], startOffsetMs: -21 * hour, endOffsetMs: -19 * hour }
  ]);

  // A second business where both reports are already in: nothing should be sent there.
  covered = await business("covered");
  people.coveredEnding = await person(covered, "covered-ending", "employee");
  people.coveredYesterday = await person(covered, "covered-yesterday", "employee");
  await publish(covered, [
    { who: p("coveredEnding"), duties: ["pos_report"], startOffsetMs: -6 * hour, endOffsetMs: 20 * minute },
    { who: p("coveredYesterday"), duties: ["pos_report"], startOffsetMs: -21 * hour, endOffsetMs: -19 * hour }
  ]);
  await submit(covered, covered.owner, today);
  await submit(covered, covered.owner, yesterday);

  await drain();
});

afterAll(async () => { await Promise.all([pool.end(), inspect.end(), worker.end()]); });

describe("POS report reminders (Phase 4 step 4b)", () => {
  it("reminds only the employee whose POS-duty shift ends within 30 minutes", async () => {
    const due = await notices(p("ending"), "pos_report_due");
    expect(due).toHaveLength(1);
    expect(due[0]?.title).toBe("POS report due before your shift ends");
    const detail = await personalNotification(pool, { sessionId: p("ending").session, id: due[0]?.id ?? "" });
    // The reminder opens the POS page on its own date (NTF-03, migration 180).
    expect(detail.href).toMatch(new RegExp(`^/pos\\?location=${main.location}&date=\\d{4}-\\d{2}-\\d{2}&tab=day$`, "u"));
    for (const name of ["later", "pnc", "yesterday", "manager"]) expect(await notices(p(name), "pos_report_due")).toHaveLength(0);
    expect(await notices(main.owner, "pos_report_due")).toHaveLength(0);
  });

  it("tells owners and managers the next morning when yesterday's POS report is missing", async () => {
    const owner = await notices(main.owner, "pos_report_missing");
    expect(owner).toHaveLength(1);
    expect(owner[0]?.title).toBe("A POS report is missing");
    expect(await notices(p("manager"), "pos_report_missing")).toHaveLength(1);
    // A manager who cannot see operations at the location is not told.
    expect(await notices(p("plainManager"), "pos_report_missing")).toHaveLength(0);
    for (const name of ["ending", "later", "pnc", "yesterday"]) expect(await notices(p(name), "pos_report_missing")).toHaveLength(0);
    const rows = await inspect.query<{ business_date: string }>(
      "SELECT business_date::text FROM bm.pos_report_reminders WHERE tenant_id=$1 AND kind='missing'", [main.tenant]);
    expect(rows.rows).toEqual([{ business_date: yesterday }]);
    // Post-#240 audit CP21 (verification of migration 180): the older day's notice opens that day, not today.
    const opened = await personalNotification(pool, { sessionId: main.owner.session, id: owner[0]?.id ?? "" });
    expect(opened.href).toBe(`/pos?location=${main.location}&date=${yesterday}&tab=day`);
  });

  it("sends nothing where the reports are already in", async () => {
    expect(await notices(p("coveredEnding"), "pos_report_due")).toHaveLength(0);
    expect(await notices(covered.owner, "pos_report_missing")).toHaveLength(0);
  });

  it("does not repeat, and the due reminder leaves the inbox once the report is in", async () => {
    await drain();
    expect(await notices(p("ending"), "pos_report_due")).toHaveLength(1);
    expect(await notices(main.owner, "pos_report_missing")).toHaveLength(1);
    await submit(main, p("ending"), today);
    expect(await notices(p("ending"), "pos_report_due")).toHaveLength(0);
    await drain();
    expect(await notices(p("later"), "pos_report_due")).toHaveLength(0);
  });
});
