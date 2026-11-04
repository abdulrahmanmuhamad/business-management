import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  commitEvidenceContent,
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
  throw new Error("Employee report upload tests require isolated test database URLs.");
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

const intake = (who: Person, purpose: "pos_report" | "pnc_report" | "entry_attachment", at = location) => startEvidenceIntake(pool, {
  tenantId: tenant, actorId: who.user, locationId: at, originalFilename: "report.pdf", declaredMediaType: "application/pdf",
  declaredByteSize: 8, declaredChecksumSha256: sha, purpose, idempotencyKey: randomUUID()
});

const commit = (who: Person, evidenceId: string) => commitEvidenceContent(pool, {
  tenantId: tenant, actorId: who.user, evidenceId, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "application/pdf",
  actualByteSize: 8, actualChecksumSha256: sha, storageProvider: "local-test",
  storageKey: `tenants/${tenant}/evidence/${evidenceId}/versions/1/original`, idempotencyKey: randomUUID()
});

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: "Synthetic report duty", legalEntityName: "Synthetic entity",
    locationName: "Synthetic duty station", locationType: "gas_station", timezone: zoneName, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `duty-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  const ownerMember = await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = { user: ownerUser, member: ownerMember, relation: "", session: await session(ownerUser) };
  const legalEntity = (await inspect.query<{ id: string }>("SELECT legal_entity_id AS id FROM bm.locations WHERE tenant_id=$1 AND id=$2", [tenant, location])).rows[0]?.id;
  await inspect.query(
    `INSERT INTO bm.locations (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$3,'Synthetic other station','gas_station',$4,'USD',2,'22:00','00:00')`, [tenant, otherLocation, legalEntity, zoneName]);
  people.pos = await person("pos", "employee");
  people.pnc = await person("pnc", "employee");
  people.both = await person("both", "employee");
  people.plain = await person("plain", "employee");
  people.ended = await person("ended", "employee");
  people.future = await person("future", "employee");
  people.other = await person("other-site", "employee", otherLocation);
  people.manager = await person("manager", "manager");
  const hour = 3_600_000;
  await publish([
    { who: p("pos"), duties: ["pos_report"], startOffsetMs: -hour, endOffsetMs: hour },
    { who: p("pnc"), duties: ["pnc_report"], startOffsetMs: -hour, endOffsetMs: hour },
    { who: p("both"), duties: ["pos_report", "pnc_report"], startOffsetMs: -hour, endOffsetMs: hour },
    { who: p("plain"), duties: ["operations"], startOffsetMs: -hour, endOffsetMs: hour },
    // Ended three hours ago: well outside any grace period.
    { who: p("ended"), duties: ["pos_report"], startOffsetMs: -5 * hour, endOffsetMs: -3 * hour },
    // Starts in three hours: not yet.
    { who: p("future"), duties: ["pos_report"], startOffsetMs: 3 * hour, endOffsetMs: 5 * hour }
  ]);
  await publish([{ who: p("other"), duties: ["pos_report"], startOffsetMs: -hour, endOffsetMs: hour, at: otherLocation }]);
});

afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("employee report upload (Phase 2a, D-44)", () => {
  it("lets an employee on a shift with the POS duty start and commit a POS report, and see only its status", async () => {
    const pos = p("pos");
    const started = await intake(pos, "pos_report");
    expect(started.state).toBe("awaiting_content");
    await commit(pos, started.id);
    const mine = await getMyReportEvidenceRecord(pool, { sessionId: pos.session, evidenceId: started.id });
    expect(mine).toMatchObject({ id: started.id, purpose: "pos_report", status: expect.any(String), filename: null, storageKey: null });
    // Nothing that would let the file be downloaded, and no general read access.
    await expect(getAuthorizedEvidenceRecord(pool, { tenantId: tenant, actorId: pos.user, evidenceId: started.id })).resolves.toBeNull();
  });

  it("matches the duty to the report type", async () => {
    await expect(intake(p("pos"), "pnc_report")).rejects.toMatchObject({ code: "42501" });
    await expect(intake(p("pnc"), "pos_report")).rejects.toMatchObject({ code: "42501" });
    await expect(intake(p("pnc"), "pnc_report")).resolves.toMatchObject({ state: "awaiting_content" });
    await expect(intake(p("both"), "pos_report")).resolves.toMatchObject({ state: "awaiting_content" });
    await expect(intake(p("both"), "pnc_report")).resolves.toMatchObject({ state: "awaiting_content" });
  });

  it("refuses an employee whose shift has no report duty, has ended, has not started, or is at another site", async () => {
    await expect(intake(p("plain"), "pos_report")).rejects.toMatchObject({ code: "42501" });
    await expect(intake(p("ended"), "pos_report")).rejects.toMatchObject({ code: "42501" });
    await expect(intake(p("future"), "pos_report")).rejects.toMatchObject({ code: "42501" });
    // On duty at another site, not here.
    await expect(intake(p("other"), "pos_report")).rejects.toMatchObject({ code: "42501" });
    await expect(intake(p("other"), "pos_report", otherLocation)).resolves.toMatchObject({ state: "awaiting_content" });
  });

  it("never opens the general attachment path to an employee on duty", async () => {
    await expect(intake(p("both"), "entry_attachment")).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps an upload private to the employee who started it", async () => {
    const started = await intake(p("pos"), "pos_report");
    await expect(commit(p("both"), started.id)).rejects.toMatchObject({ code: "42501" });
    await expect(getMyReportEvidenceRecord(pool, { sessionId: p("both").session, evidenceId: started.id })).resolves.toBeNull();
    await expect(commit(p("pos"), started.id)).resolves.toBeDefined();
  });

  it("applies the shift's own grace before and after, and nothing beyond", async () => {
    const live = (minutes: number) => inspect.query<{ ok: boolean }>(
      "SELECT bm.employee_report_duty_live($1,$2,$3,'pos_report',statement_timestamp() + $4 * interval '1 minute') AS ok",
      [tenant, location, p("pos").user, minutes]).then((result) => result.rows[0]?.ok);
    // Shift runs from one hour ago to one hour ahead, with 30 minutes of grace before and 60 after.
    await expect(live(0)).resolves.toBe(true);
    await expect(live(119)).resolves.toBe(true);      // ends in 60 min + 60 min grace
    await expect(live(121)).resolves.toBe(false);
    await expect(live(-89)).resolves.toBe(true);      // started 60 min ago + 30 min grace
    await expect(live(-91)).resolves.toBe(false);
  });

  it("runs the whole upload in the order the web route does, for the uploader only", async () => {
    const pos = p("pos"), both = p("both");
    // `pos` was a fresh on-duty employee at the start of the file; use `both` for the full run.
    const started = await intake(both, "pos_report");
    const context = await getEvidenceUploadContext(pool, { sessionId: both.session, evidenceId: started.id });
    expect(context).not.toBeNull();
    // Another employee on duty, an employee with the other duty, an off-duty one and a manager learn nothing.
    await expect(getEvidenceUploadContext(pool, { sessionId: pos.session, evidenceId: started.id })).resolves.toBeNull();
    await expect(getEvidenceUploadContext(pool, { sessionId: p("pnc").session, evidenceId: started.id })).resolves.toBeNull();
    await expect(getEvidenceUploadContext(pool, { sessionId: p("plain").session, evidenceId: started.id })).resolves.toBeNull();
    await expect(getEvidenceUploadContext(pool, { sessionId: p("manager").session, evidenceId: started.id })).resolves.toBeNull();
    // Commit, then replay the identical command.
    const key = randomUUID();
    await commitEvidenceContent(pool, {
      tenantId: tenant, actorId: both.user, evidenceId: started.id, expectedEvidenceVersion: 1, objectVersion: 1,
      actualMediaType: "application/pdf", actualByteSize: 8, actualChecksumSha256: sha, storageProvider: "local-test",
      storageKey: `tenants/${tenant}/evidence/${started.id}/versions/1/original`, idempotencyKey: key });
    await expect(getMyReportContentReplay(pool, { sessionId: both.session, evidenceId: started.id, idempotencyKey: key }))
      .resolves.toMatchObject({ status: "replay", objectVersion: 1, actualByteSize: 8, actualChecksumSha256: sha, storageProvider: "local-test" });
    await expect(getMyReportContentReplay(pool, { sessionId: both.session, evidenceId: started.id, idempotencyKey: randomUUID() }))
      .resolves.toEqual({ status: "none" });
    // Someone else cannot read the stored result of that command.
    await expect(getMyReportContentReplay(pool, { sessionId: pos.session, evidenceId: started.id, idempotencyKey: key }))
      .resolves.toEqual({ status: "conflict" });
  });

  it("limits the reconciliation marker to the employee's own report upload", async () => {
    const started = await intake(p("both"), "pos_report");
    await commit(p("both"), started.id);
    const marker = (who: Person) => recordEvidenceReconciliationMarker(pool, {
      tenantId: tenant, actorId: who.user, evidenceId: started.id, objectVersion: 1, storageProvider: "local-test",
      storageKey: `tenants/${tenant}/evidence/${started.id}/versions/1/original`, observedByteSize: 8,
      observedChecksumSha256: sha, idempotencyKey: randomUUID() });
    await expect(marker(p("pos"))).rejects.toMatchObject({ code: "42501" });
    await expect(marker(p("both"))).resolves.toMatchObject({ evidence_id: started.id });
  });

  it("reports the live duties for the screens", async () => {
    await expect(getMyReportDuty(pool, { sessionId: p("pnc").session, locationId: location })).resolves.toEqual({ pos_report: false, pnc_report: true });
    await expect(getMyReportDuty(pool, { sessionId: p("both").session, locationId: location })).resolves.toEqual({ pos_report: true, pnc_report: true });
    await expect(getMyReportDuty(pool, { sessionId: p("plain").session, locationId: location })).resolves.toEqual({ pos_report: false, pnc_report: false });
    await expect(getMyReportDuty(pool, { sessionId: owner.session, locationId: location })).resolves.toEqual({ pos_report: false, pnc_report: false });
  });

  it("leaves owner and manager uploads as they were", async () => {
    await expect(intake(owner, "pos_report")).resolves.toMatchObject({ state: "awaiting_content" });
    await expect(intake(owner, "entry_attachment")).resolves.toMatchObject({ state: "awaiting_content" });
    // A manager has no evidence grant until the owner gives one, exactly as before.
    await expect(intake(p("manager"), "pos_report")).rejects.toMatchObject({ code: "42501" });
  });
});
