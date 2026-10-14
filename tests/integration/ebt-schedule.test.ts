import { required } from "../support/required-value";
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabasePool, createTenantFoundation, provisionIdentity, provisionTenantPrimaryOwner, addTenantMembership, assignLocation, createScheduleVersion, publishScheduleVersion, applyScheduleOverride, configureEbt, getEbtDay, mutateEbt, discoverEbt } from '@bm/database';
if (existsSync('.env'))
    process.loadEnvFile('.env');
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ''), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? '');
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });
describe('BM-021 immutable business-day and schedule clocks', () => {
    it.each([
        { date: '2026-03-07', next: '2026-03-08', start: '2026-03-08T03:00:00Z', end: '2026-03-08T10:00:00Z', startOffset: -18000, endOffset: -14400, hours: 23 },
        { date: '2026-10-31', next: '2026-11-01', start: '2026-11-01T02:00:00Z', end: '2026-11-01T11:00:00Z', startOffset: -14400, endOffset: -18000, hours: 25 }
    ])('overnight DST $hours-hour day retains original shift, snapshot and contribution through override/replacement', async (f) => {
        const tenant = randomUUID(), location = randomUUID();
        await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: 'Synthetic DST', legalEntityName: 'Synthetic entity', locationName: 'Synthetic station', locationType: 'gas_station', timezone: 'America/New_York', currency: 'USD', currencyPrecision: 2, pncWindowCutoff: '22:00', businessDayCutoff: '04:00' });
        const user = await provisionIdentity(pool, { email: `ebt-dst-${randomUUID()}@example.test`, name: 'Synthetic owner', emailVerified: true });
        await provisionTenantPrimaryOwner(pool, tenant, user);
        const owner = randomUUID();
        await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [owner, user, randomUUID(), tenant]);
        const employee = await provisionIdentity(pool, { email: `ebt-dst-employee-${randomUUID()}@example.test`, name: 'Synthetic employee', emailVerified: true });
        const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: user, subjectUserId: employee, role: 'employee', idempotencyKey: randomUUID() });
        const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: user, membershipId: member, locationId: location, role: 'employee', activeFrom: '2020-01-01', idempotencyKey: randomUUID() });
        const scope = { sessionId: owner, locationId: location };
        await configureEbt(pool, { ...scope, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
        const draft = await createScheduleVersion(pool, { ...scope, label: 'Synthetic draft', idempotencyKey: randomUUID() });
        // Draft IDs and invented assignments never qualify; the failed command rolls back its tentative roster.
        await expect(mutateEbt(pool, { ...scope, action: 'create', idempotencyKey: randomUUID(), payload: { business_date: f.date, shift_assignment_id: draft.scheduleVersionId, amount: { currency: 'USD', minor_units: '0' } } })).rejects.toMatchObject({ code: 'BM404' });
        const assignment = { employeeLocationId: relation, localDate: f.date, localStartAt: f.date + 'T22:00:00', localEndAt: f.next + 'T06:00:00', resolvedStartAt: f.start, resolvedEndAt: f.end, startUtcOffsetSeconds: f.startOffset, endUtcOffsetSeconds: f.endOffset, responsibilities: ['operations'], overlapApproved: false };
        const published = await publishScheduleVersion(pool, { sessionId: owner, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, assignments: [assignment], idempotencyKey: randomUUID() });
        const shift = required(published.assignmentIds[0]);
        const saved = await mutateEbt(pool, { ...scope, action: 'create', idempotencyKey: randomUUID(), payload: { business_date: f.date, shift_assignment_id: shift, amount: { currency: 'USD', minor_units: '0' } } });
        const snapshot = (await inspect.query('SELECT extract(epoch FROM ends_at-starts_at)/3600 AS hours,timezone_snapshot,business_day_cutoff_snapshot FROM bm.business_days WHERE tenant_id=$1 AND location_id=$2 AND business_date=$3', [tenant, location, f.date])).rows[0];
        expect(Number(snapshot?.hours)).toBe(f.hours);
        const overridden = await applyScheduleOverride(pool, { sessionId: owner, targetAssignmentId: shift, expectedTargetVersion: 1, expectedScheduleVersion: published.version,
            replacement: { employeeLocationId: relation, localStartAt: f.date + 'T23:00:00', localEndAt: assignment.localEndAt,
                resolvedStartAt: new Date(Date.parse(f.start) + 3600000).toISOString(), resolvedEndAt: f.end, startUtcOffsetSeconds: f.startOffset, endUtcOffsetSeconds: f.endOffset,
                responsibilities: ['operations'], overlapApproved: false }, reason: 'Synthetic one-date override', idempotencyKey: randomUUID() });
        const after = await getEbtDay(pool, { ...scope, businessDate: f.date });
        expect(after.expected_shift_ids).toEqual([shift]);
        expect(after.subtotal.minor_units).toBe('0');
        expect(after.contributions[0]?.id).toBe(saved.id);
        await expect(mutateEbt(pool, { ...scope, action: 'create', idempotencyKey: randomUUID(), payload: { business_date: f.date, shift_assignment_id: overridden.resultingAssignmentId, amount: { currency: 'USD', minor_units: '1' } } })).rejects.toMatchObject({ code: 'BM404' });
        const replacementDraft = await createScheduleVersion(pool, { ...scope, label: 'Synthetic replacement', idempotencyKey: randomUUID() });
        const replacement = await publishScheduleVersion(pool, { sessionId: owner, scheduleVersionId: replacementDraft.scheduleVersionId, expectedScheduleVersion: replacementDraft.version, assignments: [assignment], idempotencyKey: randomUUID() });
        expect((await getEbtDay(pool, { ...scope, businessDate: f.date })).contributions[0]?.shift_assignment_id).toBe(shift);
        await expect(mutateEbt(pool, { ...scope, action: 'create', idempotencyKey: randomUUID(), payload: { business_date: f.next, shift_assignment_id: replacement.assignmentIds[0], amount: { currency: 'USD', minor_units: '1' } } })).rejects.toMatchObject({ code: 'BM404' });
        await inspect.query("UPDATE bm.locations SET timezone='UTC',business_day_cutoff='00:00',version=version+1 WHERE tenant_id=$1 AND id=$2", [tenant, location]);
        expect((await getEbtDay(pool, { ...scope, businessDate: f.date })).contributions[0]?.business_date).toBe(f.date);
        expect((await getEbtDay(pool, { ...scope, businessDate: f.date })).timezone).toBe('America/New_York');
        const finalSnapshot = (await inspect.query('SELECT extract(epoch FROM ends_at-starts_at)/3600 AS hours,timezone_snapshot,business_day_cutoff_snapshot FROM bm.business_days WHERE tenant_id=$1 AND location_id=$2 AND business_date=$3', [tenant, location, f.date])).rows[0];
        expect(finalSnapshot).toEqual(snapshot);
        const corrected = await mutateEbt(pool, { ...scope, action: 'correct', recordId: String(saved.id), idempotencyKey: randomUUID(), payload: { expected_version: 1, amount: { currency: 'USD', minor_units: '9223372036854775807' }, reason: 'Synthetic historical correction' } });
        expect(corrected.editable_until).toBe(saved.editable_until);
        expect(corrected.author_id).toBe(saved.author_id);
        const history = await discoverEbt(pool, { ...scope, personal: false, collection: 'revisions', contributionId: String(saved.id), limit: 1 });
        expect(history.items).toHaveLength(1);
        expect(history.next).toBe(saved.id);
        await mutateEbt(pool, { ...scope, action: 'correct', recordId: String(saved.id), idempotencyKey: randomUUID(), payload: { expected_version: 2, amount: { currency: 'USD', minor_units: '0' }, reason: 'Synthetic new revision' } });
        const continuation = await discoverEbt(pool, { ...scope, personal: false, collection: 'revisions', contributionId: String(saved.id), limit: 1, afterId: required(history.next), afterVersion: required(history.last_version), asOf: history.as_of, authority: history.authority, headVersion: required(history.head_version) });
        expect(continuation.items.map(i => i.version)).toEqual([2]);
        expect(continuation.next).toBeNull();
    });
});
