import { required } from "../support/required-value";
import { seedEbtPos } from "../support/ebt-pos-fixture";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { writeQueryPlanEvidence } from "../support/test-evidence";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { submitPosReport, recordEvidencedSales, createDatabasePool, createTenantFoundation, provisionIdentity, provisionTenantPrimaryOwner, addTenantMembership, assignLocation, createScheduleVersion, publishScheduleVersion, revokeShiftAssignment, configureEbt, getEbtDay, mutateEbt, discoverEbt, delegatePermission, requestSupportGrant, approveOrExtendSupportGrant, revokeSupportGrant } from "@bm/database";
import { restrictPartner } from "../support/restricted-partner.js";
if (existsSync(".env"))
    process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), location = randomUUID();
let owner: string, ownerId: string, date: string, version: number;
const employees: {
    session: string;
    user: string;
    member: string;
    assignment: string;
}[] = [];
const s1Key=randomUUID();
const delegated: Partial<Record<"manager" | "partner", string>> = {};
const base = () => ({ sessionId: owner, locationId: location });
const create = (i: number, units: string, key = randomUUID()) => mutateEbt(pool, { sessionId: required(employees[i]).session, locationId: location, action: "create", idempotencyKey: key,
    payload: { business_date: date, shift_assignment_id: required(employees[i]).assignment, amount: { currency: "USD", minor_units: units } } });
const session = async (user: string) => {
    const id = randomUUID();
    await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, user, randomUUID(), tenant]);
    return id;
};
describe("BM-021 AT-20 persisted EBT and authority", () => {
    beforeAll(async () => {
        await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: "Synthetic EBT", legalEntityName: "Synthetic entity",
            locationName: "Synthetic EBT station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
        ownerId = await provisionIdentity(pool, { email: `ebt-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
        await provisionTenantPrimaryOwner(pool, tenant, ownerId);
        owner = await session(ownerId);
        const relations: string[] = [];
        for (let i = 0; i < 2; i++) {
            const user = await provisionIdentity(pool, { email: `ebt-${randomUUID()}@example.test`, name: `Synthetic S${i + 1}`, emailVerified: true });
            const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerId, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
            relations.push(await assignLocation(pool, { tenantId: tenant, actorUserId: ownerId, membershipId: member, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() }));
            employees.push({ session: await session(user), user, member, assignment: "" });
        }
        const now = Math.floor(Date.now() / 1000) * 1000, start = new Date(Math.max(now - 3600000, Date.parse(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z"))), end = new Date(now + 3600000);
        date = new Date(now).toISOString().slice(0, 10);
        const draft = await createScheduleVersion(pool, { ...base(), label: "Synthetic EBT S1 S2", idempotencyKey: randomUUID() });
        const published = await publishScheduleVersion(pool, { sessionId: owner, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
            assignments: relations.map(employeeLocationId => ({ employeeLocationId, localDate: start.toISOString().slice(0, 10), localStartAt: start.toISOString().slice(0, 19), localEndAt: end.toISOString().slice(0, 19),
                resolvedStartAt: start.toISOString(), resolvedEndAt: end.toISOString(), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false })), idempotencyKey: randomUUID() });
        published.assignmentIds.forEach((id, i) => { required(employees[i]).assignment = id; });
        version = published.version;
    });
    afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });
    it("disabled direct commands leave no records, audit, outbox, day or idempotency residue", async () => {
        const effects = async () => JSON.stringify((await inspect.query(`SELECT (SELECT count(*) FROM bm.ebt_contributions WHERE tenant_id=$1) AS records,
      (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1) AS audits,(SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1) AS outbox,
      (SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1) AS commands,(SELECT count(*) FROM bm.business_days WHERE tenant_id=$1) AS days`, [tenant])).rows);
        const before = await effects();
        await expect(create(0, "0")).rejects.toMatchObject({ code: "BM404" });
        await expect(getEbtDay(pool, { ...base(), businessDate: date })).rejects.toMatchObject({ code: "BM404" });
        expect(await effects()).toBe(before);
        await configureEbt(pool, { ...base(), enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
        const beforeRead = await effects();
        await getEbtDay(pool, { ...base(), businessDate: date });
        expect(await effects()).toBe(beforeRead);
    });
    it("S1 explicit zero is received, S2 missing; S2 100.00 completes coverage without changing POS", async () => {
        const pos = async () => JSON.stringify((await inspect.query("SELECT to_jsonb(s) AS value FROM bm.evidenced_sales s WHERE tenant_id=$1 ORDER BY id", [tenant])).rows);
        await seedEbtPos({ submitPosReport, recordEvidencedSales }, pool, inspect, { tenant, location, ownerId, sessionId: owner, date });
        const before = await pos();
        expect(JSON.parse(before)).toHaveLength(1);
        await create(0, "0", s1Key);
        let day = await getEbtDay(pool, { ...base(), businessDate: date });
        expect(day.subtotal).toEqual({ currency: "USD", minor_units: "0" });
        expect(day.missing_shift_ids).toEqual([required(employees[1]).assignment]);
        expect(day.contributions).toHaveLength(1);
        expect(await pos()).toBe(before);
        await create(1, "10000");
        day = await getEbtDay(pool, { ...base(), businessDate: date });
        expect(day.subtotal).toEqual({ currency: "USD", minor_units: "10000" });
        expect(day.missing_shift_ids).toEqual([]);
        expect(await pos()).toBe(before);
    });
    it("denies duplicate active, other shift, actor substitution, wrong location and stale version", async () => {
        await expect(create(0, "1")).rejects.toMatchObject({ code: "23505" });
        const page = await getEbtDay(pool, { ...base(), businessDate: date });
        const record = required(page.contributions.find(c => c.shift_assignment_id === required(employees[1]).assignment));
        await expect(mutateEbt(pool, { sessionId: required(employees[0]).session, locationId: location, action: "correct", recordId: String(record.id), payload: { expected_version: 1, amount: { currency: "USD", minor_units: "2" }, reason: "forged" }, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM404" });
        await expect(mutateEbt(pool, { ...base(), action: "create", payload: { business_date: date, shift_assignment_id: randomUUID(), amount: { currency: "USD", minor_units: "0" }, author_id: ownerId }, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM422" });
        await expect(getEbtDay(pool, { ...base(), locationId: randomUUID(), businessDate: date })).rejects.toMatchObject({ code: "BM404" });
    });
    it("cancellation restores missing; parallel create yields exactly one effect and replay is canonical", async () => {
        const day = await getEbtDay(pool, { ...base(), businessDate: date });
        const record = required(day.contributions.find(c => c.shift_assignment_id === required(employees[1]).assignment));
        await mutateEbt(pool, { ...base(), action: "cancel", recordId: String(record.id), payload: { expected_version: 1, reason: "Duplicate entered" }, idempotencyKey: randomUUID() });
        expect((await getEbtDay(pool, { ...base(), businessDate: date })).missing_shift_ids).toEqual([required(employees[1]).assignment]);
        const keys = [randomUUID(), randomUUID()];
        const results = await Promise.allSettled(keys.map(key => create(1, "10000", key)));
        expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
        expect((await inspect.query("SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1 AND idempotency_key=ANY($2::text[])", [tenant, keys])).rows[0]?.count).toBe("1");
        const index = results.findIndex(r => r.status === "fulfilled"), result = required(results[index]);
        expect(await create(1, "10000", keys[index])).toEqual(result.status === "fulfilled" ? result.value : null);
        await expect(create(1, "10001", keys[index])).rejects.toMatchObject({ code: "BM409", constraint: "ebt_idempotency_conflict" });
    });
    it("assignment-only reads use Operations defaults without manufacturing shift writes", async () => {
        const user = await provisionIdentity(pool, { email: `ebt-reader-${randomUUID()}@example.test`, name: "Synthetic assignment reader", emailVerified: true });
        const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerId, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
        const actor = await session(user), scope = { sessionId: actor, locationId: location };
        await expect(configureEbt(pool, scope)).rejects.toMatchObject({ code: "BM404" });
        const relationship = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerId, membershipId: member, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
        const settings = await configureEbt(pool, scope);
        expect(settings.enabled).toBe(true);
        const day = await getEbtDay(pool, { ...scope, businessDate: date });
        expect(day.shifts).toHaveLength(2);
        expect(day.shifts.every(shift => shift.can_contribute === false)).toBe(true);
        expect(JSON.stringify(day)).not.toMatch(/payroll|permission|support_grant|outbox|audit|notes|reason/u);
        for (const employee of employees) {
            await expect(mutateEbt(pool, { ...scope, action: "create", idempotencyKey: randomUUID(), payload: { business_date: date, shift_assignment_id: employee.assignment, amount: { currency: "USD", minor_units: "1" } } })).rejects.toMatchObject({ code: "BM404" });
        }
        for (const record of day.contributions) for (const action of ["correct", "cancel"] as const) {
            await expect(mutateEbt(pool, { ...scope, action, recordId: String(record.id), idempotencyKey: randomUUID(), payload: { expected_version: record.version, reason: "Forged coworker mutation", ...(action === "correct" ? { amount: { currency: "USD", minor_units: "1" } } : {}) } })).rejects.toMatchObject({ code: "BM404" });
        }
        await expect(getEbtDay(pool, { ...scope, locationId: randomUUID(), businessDate: date })).rejects.toMatchObject({ code: "BM404" });
        const foreignTenant = randomUUID(), foreignLocation = randomUUID(), foreignSession = randomUUID();
        await createTenantFoundation(pool, { tenantId: foreignTenant, legalEntityId: randomUUID(), locationId: foreignLocation, tenantName: "Synthetic foreign EBT", legalEntityName: "Synthetic foreign entity", locationName: "Synthetic foreign station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
        await provisionTenantPrimaryOwner(pool, foreignTenant, ownerId);
        await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
            VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [foreignSession, ownerId, randomUUID(), foreignTenant]);
        await expect(configureEbt(pool, { sessionId: foreignSession, locationId: location })).rejects.toMatchObject({ code: "BM404" });
        await expect(getEbtDay(pool, { sessionId: foreignSession, locationId: location, businessDate: date })).rejects.toMatchObject({ code: "BM404" });
        await expect(configureEbt(pool, { ...scope, locationId: foreignLocation })).rejects.toMatchObject({ code: "BM404" });
        for (const change of ["active_from='2099-01-01'", "active_from='2020-01-01',active_until='2020-01-02'", "active_until=NULL,status='inactive'"]) {
            await inspect.query(`UPDATE bm.employee_location_assignments SET ${change},version=version+1 WHERE tenant_id=$1 AND id=$2`, [tenant, relationship]);
            await expect(configureEbt(pool, scope)).rejects.toMatchObject({ code: "BM404" });
            await expect(getEbtDay(pool, { ...scope, businessDate: date })).rejects.toMatchObject({ code: "BM404" });
        }
        await inspect.query("UPDATE bm.employee_location_assignments SET status='active',active_from='2020-01-01',active_until=NULL,version=version+1 WHERE tenant_id=$1 AND id=$2", [tenant, relationship]);
        expect((await configureEbt(pool, scope)).enabled).toBe(true);
        await inspect.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2", [tenant, member]);
        await expect(configureEbt(pool, scope)).rejects.toMatchObject({ code: "BM404" });
        await expect(discoverEbt(pool, { sessionId: actor, personal: true, collection: "contributions" })).rejects.toMatchObject({ code: "BM404" });
    });
    it("live loss retains private own discovery and history, revoked membership closes it", async () => {
        await revokeShiftAssignment(pool, { sessionId: owner, assignmentId: required(employees[0]).assignment, expectedAssignmentVersion: 1, expectedScheduleVersion: version, reason: "Synthetic live loss", idempotencyKey: randomUUID() });
        expect((await getEbtDay(pool, { sessionId: required(employees[0]).session, locationId: location, businessDate: date })).shifts).toHaveLength(2);
        await expect(create(0,"0",s1Key)).rejects.toMatchObject({code:"BM404"});
        const page = await discoverEbt(pool, { sessionId: required(employees[0]).session, personal: true, collection: "contributions" });
        expect(page.items).toHaveLength(1);
        expect(JSON.stringify(page.items)).not.toMatch(/subtotal|missing_shift_ids|notes|reason|outbox|audit|support_grant/u);
        const history = await discoverEbt(pool, { sessionId: required(employees[0]).session, personal: true, collection: "revisions", contributionId: String(required(page.items[0]).id) });
        expect(history.items).toHaveLength(1);
        await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive',version=version+1 WHERE tenant_id=$1 AND employee_membership_id=$2", [tenant, required(employees[0]).member]);
        await expect(getEbtDay(pool, { sessionId: required(employees[0]).session, locationId: location, businessDate: date })).rejects.toMatchObject({ code: "BM404" });
        expect((await discoverEbt(pool, { sessionId: required(employees[0]).session, personal: true, collection: "detail", contributionId: String(required(page.items[0]).id) })).items).toBeUndefined();
        await inspect.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2", [tenant, required(employees[0]).member]);
        await expect(discoverEbt(pool, { sessionId: required(employees[0]).session, personal: true, collection: "contributions" })).rejects.toMatchObject({ code: "BM404" });
    });
    it("strict 36-hour oracle has an exclusive exact boundary", async () => {
        const row = (await inspect.query(`SELECT bm.ebt_within_deadline('2026-10-01T12:00Z','2026-10-03T00:00Z') AS exact,
      bm.ebt_within_deadline('2026-10-01T12:00Z','2026-10-02T23:59:59.999999Z') AS before`)).rows[0];
        expect(row).toEqual({ exact: false, before: true });
    });
    it("manager and partner need their exact delegated location/action scope", async () => {
        for (const role of ["manager", "partner"] as const) {
            const user = await provisionIdentity(pool, { email: `ebt-${role}-${randomUUID()}@example.test`, name: `Synthetic ${role}`, emailVerified: true });
            const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerId, subjectUserId: user, role, idempotencyKey: randomUUID() });
            if (role === "partner")
                await restrictPartner(pool, { tenantId: tenant, ownerUserId: ownerId, membershipId: member });
            if (role === "manager")
                await assignLocation(pool, { tenantId: tenant, actorUserId: ownerId, membershipId: member, locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
            const actor = await session(user);
            delegated[role] = actor;
            await expect(getEbtDay(pool, { sessionId: actor, locationId: location, businessDate: date })).rejects.toMatchObject({ code: "BM404" });
            await delegatePermission(pool, { tenantId: tenant, actorUserId: ownerId, subjectMembershipId: member, grant: { locationId: location, feature: "operations", actions: ["view", "edit"], fields: ["operations.*"], canDelegate: false }, idempotencyKey: randomUUID() });
            const day = await getEbtDay(pool, { sessionId: actor, locationId: location, businessDate: date });
            expect(day.subtotal.minor_units).toBe("10000");
            await expect(getEbtDay(pool, { sessionId: actor, locationId: randomUUID(), businessDate: date })).rejects.toMatchObject({ code: "BM404" });
            await expect(mutateEbt(pool, { sessionId: actor, locationId: location, action: "create", payload: { business_date: date, shift_assignment_id: required(employees[1]).assignment, amount: { currency: "USD", minor_units: "0" } }, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM404" });
        }
    });
    it("platform administrator has no access; support is field/action/location scoped and rechecked on replay", async () => {
        const user = await provisionIdentity(pool, { email: `ebt-admin-${randomUUID()}@example.test`, name: "Synthetic support", emailVerified: true });
        await inspect.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)", [user]);
        const actor = await session(user);
        await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL WHERE id=$1", [actor]);
        await expect(getEbtDay(pool, { sessionId: actor, locationId: location, businessDate: date })).rejects.toMatchObject({ code: "BM404" });
        for (const mode of ["READ_ONLY", "FULL"] as const) {
            const startsAt = new Date(Date.now() - 60000).toISOString(), endsAt = new Date(Date.now() + 600000).toISOString();
            const actions = mode === "FULL" ? ["view", "edit"] as const : ["view"] as const;
            const requested = await requestSupportGrant(pool, { sessionId: actor, administratorId: user, locationIds: [location], mode, recordTypes: ["operations"], actions, fields: ["operations.*"], startsAt, endsAt, idempotencyKey: randomUUID() });
            const grant = await approveOrExtendSupportGrant(pool, { sessionId: owner, grantId: requested.id, expectedVersion: requested.version, mode, recordTypes: ["operations"], actions, fields: ["operations.*"], startsAt, endsAt, idempotencyKey: randomUUID() });
            await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=$3 WHERE id=$1", [actor, tenant, grant.id]);
            const scope = { sessionId: actor, supportGrantId: grant.id, locationId: location };
            const day = await getEbtDay(pool, { ...scope, businessDate: date });
            expect(day.subtotal.minor_units).toBe("10000");
            await expect(discoverEbt(pool, { sessionId: actor, personal: true, collection: "contributions" })).rejects.toMatchObject({ code: "BM404" });
            await expect(getEbtDay(pool, { ...scope, locationId: randomUUID(), businessDate: date })).rejects.toMatchObject({ code: "BM404" });
            const r = required(day.contributions.find(c => c.shift_assignment_id === required(employees[1]).assignment));
            const command = { ...scope, action: "correct" as const, recordId: String(r.id), payload: { expected_version: r.version, amount: { currency: "USD", minor_units: "10000" }, reason: "Scoped support correction" }, idempotencyKey: randomUUID() };
            if (mode === "READ_ONLY")
                await expect(mutateEbt(pool, command)).rejects.toMatchObject({ code: "BM404" });
            else
                expect((await mutateEbt(pool, command)).actor_id).toBe(user);
            await revokeSupportGrant(pool, { sessionId: owner, grantId: grant.id, expectedVersion: grant.version, idempotencyKey: randomUUID() });
            await expect(getEbtDay(pool, { ...scope, businessDate: date })).rejects.toMatchObject({ code: "BM404" });
            if (mode === "FULL")
                await expect(mutateEbt(pool, command)).rejects.toMatchObject({ code: "BM404" });
            await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL,selected_support_grant_id=NULL WHERE id=$1", [actor]);
        }
    });
    it("assignment loss denies continuation of shared revision pages", async () => {
        const user = await provisionIdentity(pool, { email: `ebt-pages-${randomUUID()}@example.test`, name: "Synthetic page reader", emailVerified: true });
        const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerId, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
        const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerId, membershipId: member, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
        const actor = await session(user);
        const record = required((await getEbtDay(pool, { ...base(), businessDate: date })).contributions.find(c => c.shift_assignment_id === required(employees[1]).assignment));
        const scope = { sessionId: actor, locationId: location, personal: false, collection: "revisions" as const, contributionId: String(record.id), limit: 1 };
        const page = await discoverEbt(pool, scope);
        expect(page.items).toHaveLength(1);
        expect(page.next).not.toBeNull();
        expect(page.last_version).toBe(1);
        await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive',version=version+1 WHERE tenant_id=$1 AND id=$2", [tenant, relation]);
        await expect(discoverEbt(pool, { ...scope, afterVersion: required(page.last_version), asOf: page.as_of, authority: page.authority, headVersion: required(page.head_version) })).rejects.toMatchObject({ code: "BM404" });
    });
    it("correction versus cancellation has one versioned winner and cancellation replay retains history", async () => {
        const r = required((await getEbtDay(pool, { ...base(), businessDate: date })).contributions.find(c => c.shift_assignment_id === required(employees[1]).assignment));
        const first = r.created_at, deadline = r.editable_until;
        const outcomes = await Promise.allSettled(["correct", "cancel"].map(action => mutateEbt(pool, { ...base(), action: action as "correct" | "cancel", recordId: String(r.id),
            payload: { expected_version: r.version, ...(action === "correct" ? { amount: { currency: "USD", minor_units: "10000" } } : {}), reason: "Synthetic race" }, idempotencyKey: randomUUID() })));
        expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1);
        expect(outcomes.filter(o => o.status === "rejected")).toHaveLength(1);
        const winner = required(outcomes.find(o => o.status === "fulfilled"));
        if (winner.status !== "fulfilled")
            throw Error("winner absent");
        expect(winner.value.created_at).toBe(first);
        expect(winner.value.editable_until).toBe(deadline);
        if (winner.value.status === "active") {
            const command = { ...base(), action: "cancel" as const, recordId: String(r.id), payload: { expected_version: winner.value.version, reason: "Cancel race result" }, idempotencyKey: randomUUID() };
            const cancelled = await mutateEbt(pool, command);
            expect(await mutateEbt(pool, command)).toEqual(cancelled);
        }
        expect((await getEbtDay(pool, { ...base(), businessDate: date })).missing_shift_ids).toContain(required(employees[1]).assignment);
    });
    it("persisted late employee/manager commands deny while scoped owner-authority preserves immutable facts", async () => {
        const id = randomUUID(), day = (await inspect.query("SELECT business_day_id FROM bm.ebt_day_shifts WHERE tenant_id=$1 AND shift_assignment_id=$2", [tenant, required(employees[1]).assignment])).rows[0]?.business_day_id;
        await inspect.query(`INSERT INTO bm.ebt_contributions VALUES($1,$2,$3,$4,$5,$6,$7,'tenant_membership',statement_timestamp()-interval '36 hours',1,'active')`, [tenant, location, id, day, required(employees[1]).assignment, required(employees[1]).user, required(employees[1]).member]);
        await inspect.query("INSERT INTO bm.ebt_revisions VALUES($1,$2,$3,1,0,$4,'active',NULL,statement_timestamp())", [tenant, location, id, required(employees[1]).user]);
        const body = { expected_version: 1, amount: { currency: "USD", minor_units: "0" }, reason: "Synthetic late correction" };
        for (const sessionId of [required(employees[1]).session, required(delegated.manager)])
            await expect(mutateEbt(pool, { sessionId, locationId: location, action: "correct", recordId: id, payload: body, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM404" });
        const first = await mutateEbt(pool, { ...base(), action: "correct", recordId: id, payload: body, idempotencyKey: randomUUID() });
        const next = await mutateEbt(pool, { sessionId: required(delegated.partner), locationId: location, action: "correct", recordId: id, payload: { ...body, expected_version: 2 }, idempotencyKey: randomUUID() });
        expect(next.created_at).toBe(first.created_at);
        expect(next.editable_until).toBe(first.editable_until);
        expect(next.author_id).toBe(required(employees[1]).user);
        await expect(mutateEbt(pool, { ...base(), action: "correct", recordId: id, payload: body, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM409" });
        await expect(inspect.query("UPDATE bm.ebt_contributions SET first_saved_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2", [tenant, id])).rejects.toMatchObject({ code: "23514" });
    });
    it("representative personal traversal is bounded and uses natural PostgreSQL plans", async () => {
        const day = (await inspect.query("SELECT business_day_id FROM bm.ebt_day_shifts WHERE tenant_id=$1 AND shift_assignment_id=$2", [tenant, required(employees[1]).assignment])).rows[0]?.business_day_id;
        const ownerMember = (await inspect.query("SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [tenant, ownerId])).rows[0]?.id;
        for (const [count, member, user] of [[600, required(employees[1]).member, required(employees[1]).user], [50000, ownerMember, ownerId]]) {
          // Preserve the full planner workload without one oversized fixture
          // statement competing with the pool's unchanged query deadline.
          for(let remaining=Number(count);remaining>0;remaining-=5000) {
            await inspect.query(`WITH records AS(
      INSERT INTO bm.ebt_contributions(tenant_id,location_id,id,business_day_id,shift_assignment_id,original_author_id,original_membership_id,original_author_kind,version,status)
      SELECT $1,$2,gen_random_uuid(),$3,$4,$5,$6,'tenant_membership',1,'cancelled' FROM generate_series(1,$7::integer) RETURNING *)
      INSERT INTO bm.ebt_revisions(tenant_id,location_id,contribution_id,version,minor_units,actor_id,status)
      SELECT tenant_id,location_id,id,1,0,original_author_id,'cancelled' FROM records`, [tenant, location, day, required(employees[1]).assignment, user, member, Math.min(remaining,5000)]);
          }
        }
        await inspect.query("ANALYZE bm.ebt_contributions; ANALYZE bm.ebt_revisions");
        const scope = { sessionId: required(employees[1]).session, personal: true, collection: "contributions" as const, limit: 37 };
        let page = await discoverEbt(pool, scope);
        const ids: string[] = [];
        let pages = 0;
        while (true) {
            pages++;
            expect(page.items.length).toBeLessThanOrEqual(37);
            ids.push(...page.items.map(i => String(i.id)));
            if (page.next === null)
                break;
            page = await discoverEbt(pool, { ...scope, afterId: page.next, asOf: page.as_of, authority: page.authority });
        }
        const count = (await inspect.query("SELECT count(*) FROM bm.ebt_contributions WHERE tenant_id=$1 AND original_membership_id=$2", [tenant, required(employees[1]).member])).rows[0]?.count;
        expect(ids).toHaveLength(Number(count));
        expect(new Set(ids).size).toBe(ids.length);
        const plans = [];
        for (const after of [null, ids[36]]) {
            const plan = (await inspect.query(`EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) SELECT f.id,s.version FROM bm.ebt_contributions f
        CROSS JOIN LATERAL(SELECT r.version FROM bm.ebt_revisions r WHERE r.tenant_id=f.tenant_id AND r.contribution_id=f.id AND r.recorded_at<=statement_timestamp() ORDER BY r.version DESC LIMIT 1) s
        WHERE f.tenant_id=$1 AND f.original_membership_id=$2 AND f.original_author_id=$3 AND f.original_author_kind='tenant_membership'
          AND ($4::uuid IS NULL OR f.id>$4) AND f.first_saved_at<=statement_timestamp() ORDER BY f.id LIMIT 38`, [tenant, required(employees[1]).member, required(employees[1]).user, after ?? null])).rows[0]?.["QUERY PLAN"];
            expect(JSON.stringify(plan)).toContain("ebt_personal_page");
            expect(JSON.stringify(plan)).toContain("ebt_revisions_pkey");
            plans.push(plan);
        }
        const coveragePlan = (await inspect.query(`EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) SELECT COALESCE(sum(r.minor_units),0) FROM bm.ebt_day_shifts s
      LEFT JOIN bm.ebt_contributions c ON c.tenant_id=s.tenant_id AND c.location_id=s.location_id AND c.business_day_id=s.business_day_id AND c.shift_assignment_id=s.shift_assignment_id AND c.status='active'
      LEFT JOIN bm.ebt_revisions r ON r.tenant_id=c.tenant_id AND r.contribution_id=c.id AND r.version=c.version
      WHERE s.tenant_id=$1 AND s.location_id=$2 AND s.business_day_id=$3`, [tenant, location, day])).rows[0]?.["QUERY PLAN"];
        expect(JSON.stringify(coveragePlan)).toContain("ebt_one_active");
        const total = (await inspect.query("SELECT count(*) FROM bm.ebt_contributions WHERE tenant_id=$1", [tenant])).rows[0]?.count;
        writeQueryPlanEvidence({ synthetic: true, total_rows: Number(total), owned: ids.length, pages, plans, coveragePlan });
    });
    it("platform mode cannot borrow an existing business membership without a support grant",async()=>{
      const employee=required(employees[1]);
      await inspect.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)",[employee.user]);
      try {
        await expect(getEbtDay(pool,{sessionId:employee.session,locationId:location,businessDate:date})).rejects.toMatchObject({code:"BM404"});
        await expect(configureEbt(pool,{sessionId:employee.session,locationId:location})).rejects.toMatchObject({code:"BM404"});
        await expect(discoverEbt(pool,{sessionId:employee.session,personal:true,collection:"contributions"})).rejects.toMatchObject({code:"BM404"});
        await expect(create(1,"0")).rejects.toMatchObject({code:"BM404"});
      } finally { await inspect.query("DELETE FROM bm_auth.platform_administrators WHERE user_id=$1",[employee.user]); }
    });
    it("support-origin opaque ID collision never qualifies for employee personal history",async()=>{
      const employee=required(employees[1]);
      const current=(await getEbtDay(pool,{...base(),businessDate:date})).contributions.find(c=>c.shift_assignment_id===employee.assignment);
      if(current)await mutateEbt(pool,{...base(),action:"cancel",recordId:String(current.id),payload:{expected_version:current.version,reason:"Synthetic collision fixture preparation"},idempotencyKey:randomUUID()});
      const admin=await provisionIdentity(pool,{id:employee.member,email:`ebt-collision-${randomUUID()}@example.test`,name:"Synthetic collision support",emailVerified:true});
      await inspect.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)",[admin]);const actor=await session(admin);
      await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL WHERE id=$1",[actor]);
      const startsAt=new Date(Date.now()-60000).toISOString(),endsAt=new Date(Date.now()+600000).toISOString();
      const request=await requestSupportGrant(pool,{sessionId:actor,administratorId:admin,locationIds:[location],mode:"FULL",recordTypes:["operations"],actions:["view","create"],fields:["operations.*"],startsAt,endsAt,idempotencyKey:randomUUID()});
      const grant=await approveOrExtendSupportGrant(pool,{sessionId:owner,grantId:request.id,expectedVersion:request.version,mode:"FULL",recordTypes:["operations"],actions:["view","create"],fields:["operations.*"],startsAt,endsAt,idempotencyKey:randomUUID()});
      await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=$3 WHERE id=$1",[actor,tenant,grant.id]);
      const saved=await mutateEbt(pool,{sessionId:actor,supportGrantId:grant.id,locationId:location,action:"create",payload:{business_date:date,shift_assignment_id:employee.assignment,amount:{currency:"USD",minor_units:"0"}},idempotencyKey:randomUUID()});
      expect(saved.author_id).toBe(employee.member);
      const facts=(await inspect.query("SELECT original_author_kind,original_membership_id FROM bm.ebt_contributions WHERE tenant_id=$1 AND id=$2",[tenant,saved.id])).rows[0];
      expect(facts).toEqual({original_author_kind:"support_user",original_membership_id:null});
      for(const collection of ["detail","revisions"]as const)await expect(discoverEbt(pool,{sessionId:employee.session,personal:true,collection,contributionId:String(saved.id)})).rejects.toMatchObject({code:"BM404"});
    });
    it("Phase 1c: application requests above the location limit need a manager or owner confirmation", async () => {
        const active = (await inspect.query("SELECT id::text, version FROM bm.ebt_contributions WHERE tenant_id=$1 AND status='active' ORDER BY id LIMIT 1", [tenant])).rows[0];
        expect(active).toBeDefined();
        const correction = { ...base(), action: "correct" as const, recordId: String(active.id), enforceLargeAmountCap: true,
            payload: { expected_version: active.version, reason: "Synthetic large amount", amount: { currency: "USD", minor_units: "300000" } } };
        await expect(mutateEbt(pool, { ...correction, idempotencyKey: randomUUID() }))
            .rejects.toMatchObject({ constraint: "large_amount_confirmation_required" });
        const saved = await mutateEbt(pool, { ...correction, largeAmountConfirmed: true, idempotencyKey: randomUUID() });
        expect((saved.amount as Record<string, unknown>).minor_units).toBe("300000");
    });
});
