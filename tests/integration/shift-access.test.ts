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
  getLocationShiftAccess,
  setLocationShiftAccess,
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

const tenant = randomUUID(), location = randomUUID();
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
const zoneHours = (() => { const h = (12 - new Date().getUTCHours() + 36) % 24; return h > 12 ? h - 24 : h; })();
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

const intake = (who: Person) => startEvidenceIntake(pool, {
  tenantId: tenant, actorId: who.user, locationId: location, originalFilename: "report.pdf", declaredMediaType: "application/pdf",
  declaredByteSize: 8, declaredChecksumSha256: sha, purpose: "pos_report", idempotencyKey: randomUUID()
});
const minute = 60_000;

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: "Synthetic shift access", legalEntityName: "Synthetic entity",
    locationName: "Synthetic shift station", locationType: "gas_station", timezone: zoneName, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `access-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  const ownerMember = await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = { user: ownerUser, member: ownerMember, relation: "", session: await session(ownerUser) };
  people.manager = await person("manager", "manager");
  people.endedEarlier = await person("ended-earlier", "employee");
  people.startsSoon = await person("starts-soon", "employee");
  people.endedRecently = await person("ended-recently", "employee");
  // Each shift carries its own grace (30 minutes before, 60 after) from the schedule defaults.
  await publish([
    // Ended 90 minutes ago: outside its own 60-minute grace after.
    { who: p("endedEarlier"), duties: ["pos_report"], startOffsetMs: -240 * minute, endOffsetMs: -90 * minute },
    // Starts in 50 minutes: outside its own 30-minute grace before.
    { who: p("startsSoon"), duties: ["pos_report"], startOffsetMs: 50 * minute, endOffsetMs: 110 * minute },
    // Ended 30 minutes ago: inside its own grace.
    { who: p("endedRecently"), duties: ["pos_report"], startOffsetMs: -240 * minute, endOffsetMs: -30 * minute }
  ]);
});

afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("shift-only switch and single grace (Phase 2b, D-44)", () => {
  it("is off by default with a 60-minute grace, readable by every member, editable by owners only", async () => {
    await expect(getLocationShiftAccess(pool, { sessionId: p("startsSoon").session, locationId: location }))
      .resolves.toEqual({ location_id: location, shift_only: false, grace_minutes: 60, version: 0, can_edit: false });
    await expect(getLocationShiftAccess(pool, { sessionId: owner.session, locationId: location }))
      .resolves.toMatchObject({ shift_only: false, version: 0, can_edit: true });
  });

  it("refuses edits from managers and employees, stale versions and nonsense values", async () => {
    const change = (who: Person, version: number, grace = 60) =>
      setLocationShiftAccess(pool, { sessionId: who.session, locationId: location, shiftOnly: true, graceMinutes: grace, expectedVersion: version });
    await expect(change(p("manager"), 0)).rejects.toMatchObject({ code: "42501" });
    await expect(change(p("startsSoon"), 0)).rejects.toMatchObject({ code: "42501" });
    await expect(change(owner, 5)).rejects.toMatchObject({ code: "BM409" });
    await expect(change(owner, 0, 241)).rejects.toMatchObject({ code: "BM422" });
    await expect(change(owner, 0, -1)).rejects.toMatchObject({ code: "BM422" });
    await expect(getLocationShiftAccess(pool, { sessionId: owner.session, locationId: location })).resolves.toMatchObject({ shift_only: false, version: 0 });
  });

  it("leaves each published shift's own grace in force while the switch is off", async () => {
    await expect(intake(p("endedEarlier"))).rejects.toMatchObject({ code: "42501" });
    await expect(intake(p("startsSoon"))).rejects.toMatchObject({ code: "42501" });
    await expect(intake(p("endedRecently"))).resolves.toMatchObject({ state: "awaiting_content" });
  });

  it("applies the location grace to shifts that have not ended when the switch goes on, and not to ones that had ended", async () => {
    const on = await setLocationShiftAccess(pool, { sessionId: owner.session, locationId: location, shiftOnly: true, graceMinutes: 60, expectedVersion: 0 });
    expect(on).toEqual({ location_id: location, shift_only: true, grace_minutes: 60, version: 1, can_edit: true });
    // Starts in 50 minutes: now inside the 60-minute grace before.
    await expect(intake(p("startsSoon"))).resolves.toMatchObject({ state: "awaiting_content" });
    // Ended 90 minutes ago, before the switch went on: keeps its own grace and stays refused.
    await expect(intake(p("endedEarlier"))).rejects.toMatchObject({ code: "42501" });
    // A shorter grace takes effect for shifts that had not ended when the switch went on, and keeps the original switch moment.
    const shorter = await setLocationShiftAccess(pool, { sessionId: owner.session, locationId: location, shiftOnly: true, graceMinutes: 20, expectedVersion: 1 });
    expect(shorter).toMatchObject({ grace_minutes: 20, version: 2 });
    await expect(intake(p("startsSoon"))).rejects.toMatchObject({ code: "42501" });
    await expect(intake(p("endedRecently"))).resolves.toMatchObject({ state: "awaiting_content" });
  });

  it("restores each shift's own grace when the switch goes off, and records an audit entry for every change", async () => {
    await setLocationShiftAccess(pool, { sessionId: owner.session, locationId: location, shiftOnly: true, graceMinutes: 60, expectedVersion: 2 });
    await expect(intake(p("startsSoon"))).resolves.toMatchObject({ state: "awaiting_content" });
    const off = await setLocationShiftAccess(pool, { sessionId: owner.session, locationId: location, shiftOnly: false, graceMinutes: 60, expectedVersion: 3 });
    expect(off).toMatchObject({ shift_only: false, version: 4 });
    await expect(intake(p("startsSoon"))).rejects.toMatchObject({ code: "42501" });
    const audit = await inspect.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM bm.audit_events WHERE tenant_id=$1 AND location_id=$2 AND action='settings.shift_access.changed'", [tenant, location]);
    expect(audit.rows[0]?.n).toBe("4");
  });
});
