import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, assignLocation, createDatabasePool, createScheduleVersion,
  createTenantFoundation, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion,
  claimNotificationDispatch, readDeliveryChannels, readDeliveryStatus, reportDeliveryChannels
} from "@bm/database";

// Owner, 23 Nov 2026 (Codex NTF-04; migration 183): which channels work, the owner's delivery status, and no late sends.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined || workerUrl === undefined) throw new Error("Tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl), workerPool = createDatabasePool(workerUrl);
const tenant = randomUUID(), location = randomUUID();
interface Person { readonly user: string; readonly member: string; readonly relation: string; readonly session: string }
let owner: Person, manager: Person, closer: Person, cashier: Person;

// A fixed-offset zone where it is about midday now, so shifts around "now" stay on one local date.
const zoneHours = (() => { const h = (12 - new Date().getUTCHours() + 24) % 24; return h > 12 ? h - 24 : h; })();
const zoneName = zoneHours === 0 ? "UTC" : `Etc/GMT${zoneHours > 0 ? "-" : "+"}${Math.abs(zoneHours)}`;
const localIso = (ms: number): string => new Date(ms + zoneHours * 3_600_000).toISOString().slice(0, 19);

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function person(name: string, role: "manager" | "employee"): Promise<Person> {
  const user = await provisionIdentity(pool, { email: `pos-${name.toLowerCase()}-${randomUUID()}@example.test`, name, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: owner.user, subjectUserId: user, role, idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: owner.user, membershipId: member, locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  // Managers hold everything at their store already (migration 154); employees get the standard employee access.
  if (role === "employee") await applyLocationOperationsPreset(pool, { sessionId: owner.session, locationId: location, membershipId: member, kind: role,
    includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  return { user, member, relation, session: await session(user) };
}
async function publish(shifts: readonly { readonly who: Person; readonly duties: readonly string[] }[]): Promise<void> {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const draft = await createScheduleVersion(pool, { sessionId: owner.session, locationId: location, label: `POS ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() });
  const start = now - 3_600_000, end = now + 3_600_000;
  await publishScheduleVersion(pool, { sessionId: owner.session, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: shifts.map((shift) => ({ employeeLocationId: shift.who.relation, localDate: localIso(start).slice(0, 10), localStartAt: localIso(start), localEndAt: localIso(end),
      resolvedStartAt: new Date(start).toISOString(), resolvedEndAt: new Date(end).toISOString(), startUtcOffsetSeconds: zoneHours * 3600,
      endUtcOffsetSeconds: zoneHours * 3600, responsibilities: [...shift.duties], overlapApproved: false })) });
}
beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: "Synthetic delivery", legalEntityName: "Synthetic entity",
    locationName: "Delivery station", locationType: "gas_station", timezone: zoneName, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `mw-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  const ownerMember = await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = { user: ownerUser, member: ownerMember, relation: "", session: await session(ownerUser) };
  manager = await person("Mona", "manager");
  closer = await person("Sam", "employee");
  cashier = await person("Moataz", "employee");
  await publish([{ who: closer, duties: ["pos_report", "pnc_report"] }, { who: cashier, duties: [] }, { who: manager, duties: [] }]);
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), workerPool.end()]); });

describe("Delivery channels and status", () => {
  it("offers a channel only while the worker reports it, and only recently", async () => {
    await reportDeliveryChannels(workerPool, { noticeEmail: true, noticePush: false, accountantEmail: true });
    expect(await readDeliveryChannels(pool)).toMatchObject({ email: true, push: false, accountant_email: true });
    // The app can't report channels; only the worker can.
    await expect(inspect.query("SET ROLE bm_app; SELECT bm.delivery_channels_report(true,true,true)")).rejects.toThrow();
    await inspect.query("RESET ROLE");
    // A report older than 15 minutes doesn't count.
    await inspect.query("UPDATE bm.delivery_channels SET reported_at = clock_timestamp() - interval '16 minutes'");
    expect(await readDeliveryChannels(pool)).toMatchObject({ email: false, push: false, accountant_email: false });
    await reportDeliveryChannels(workerPool, { noticeEmail: true, noticePush: true, accountantEmail: true });
  });

  it("shows the owner what happened to emails and notices, and nobody else", async () => {
    const status = await readDeliveryStatus(pool, owner.session);
    expect(status.channels).toMatchObject({ email: true, push: true, accountant_email: true });
    expect(status.accountant).toMatchObject({ sent: 0, held: 0, failed: 0, unsure: 0, waiting: 0, oldest_waiting_at: null });
    expect(status.notices).toMatchObject({ waiting: 0 });
    await expect(readDeliveryStatus(pool, manager.session)).rejects.toMatchObject({ code: "BM404" });
    await expect(readDeliveryStatus(pool, closer.session)).rejects.toMatchObject({ code: "BM404" });
  });

  it("doesn't send a push or email for a notice made more than 12 hours ago (it stays in the inbox)", async () => {
    await inspect.query("SELECT set_config('app.tenant_id',$1,false)", [tenant]);
    const notice = (await inspect.query<{ id: string }>(`INSERT INTO bm.notification_inbox (tenant_id,sequence,recipient_id,location_id,source_key,kind,target_type,target_id,actor,created_at)
      VALUES ($1,(SELECT COALESCE(max(sequence),0)+1 FROM bm.notification_inbox WHERE tenant_id=$1 AND recipient_id=$2),$2,$3,'late-notice','void_summary','void_summary',gen_random_uuid(),
        '{"kind":"service","service":"notifications-v1"}', clock_timestamp() - interval '13 hours') RETURNING id`, [tenant, owner.member, location])).rows[0]?.id;
    // Queued as the oldest, so the worker reaches it first.
    const dispatch = (await inspect.query<{ id: string }>(`INSERT INTO bm.notification_dispatches (tenant_id,notification_id,channel,available_at)
      VALUES ($1,$2,'email','2000-01-01T00:00:00Z') RETURNING id`, [tenant, notice])).rows[0]?.id;
    expect(await readDeliveryStatus(pool, owner.session)).toMatchObject({ notices: { waiting: 1 } });
    expect(await claimNotificationDispatch(workerPool)).toMatchObject({ status: "suppressed" });
    expect((await inspect.query("SELECT status, outcome_code FROM bm.notification_dispatches WHERE tenant_id=$1 AND id=$2", [tenant, dispatch])).rows[0])
      .toEqual({ status: "suppressed", outcome_code: "STALE_AT_CUTOVER" });
    expect(await readDeliveryStatus(pool, owner.session)).toMatchObject({ notices: { waiting: 0, not_sent: 1 } });
  });
});
