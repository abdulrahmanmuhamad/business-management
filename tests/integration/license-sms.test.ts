import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { addTenantMembership, assignLocation, authorizeLicenseSms, claimLicenseSms, confirmLicenseSmsPhone, createDatabasePool, disableLicenseSmsPhone,
  licenseSmsContact, licenseSmsHealthy, licenseSmsSettings, provisionIdentity, provisionTenantPrimaryOwner, receiveLicenseSmsEvent, requestLicenseSmsPhone,
  saveLicense, scheduleDueLicenseReminders, scheduleLicenseSms, settleLicenseSms, withTenantTransaction, type LicenseRecord, type LicenseFields } from '@bm/database';
import { processOneLicenseSms } from '../../apps/worker/src/license-sms.js';

if (existsSync(resolve('.env'))) process.loadEnvFile(resolve('.env'));
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ''), worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? ''), admin = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? '');
const tenant = randomUUID(), entity = randomUUID(), location = randomUUID(), number = '+12025550102';
let owner = '', ownerUser = '', ownerId = '', manager = '', managerId = '', employee = '';
const fields: LicenseFields = { name: 'Synthetic SMS permit', number: 'SMS-001', issuer: null, issue_date: null, effective_date: null, expiry_date: '2030-12-31', no_expiration: false, licensed_business: null, address: null, notes: null, renewal_approach: null, renewal_method: 'other', renewal_url: null, renewal_address: null };
async function fixture<T>(fn: (c: PoolClient) => Promise<T>) {
  const c = await admin.connect(); try { await c.query('BEGIN; SET LOCAL ROLE bm_queue_executor'); const result = await fn(c); await c.query('COMMIT'); return result; }
  catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
async function session(user: string) {
  const id = randomUUID(); await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','email_otp',clock_timestamp(),$4)`, [id, user, randomUUID(), tenant]); return id;
}
async function enroll(sid = owner) {
  await fixture(c => c.query("UPDATE bm.license_sms_contacts SET requested_at=NULL,request_count=0 WHERE tenant_id=$1", [tenant]));
  const challenge = randomUUID(); expect(await requestLicenseSmsPhone(pool, sid, number, challenge, 'a'.repeat(64))).toBe(true);
  expect(await confirmLicenseSmsPhone(pool, sid, challenge, 'a'.repeat(64))).toBe(true);
}
async function license(recipient = ownerId) {
  const l = await saveLicense(pool, { sessionId: owner, locationId: location, licenseId: null, expectedVersion: null, documentId: null, fields, reminders: [{ days_before: 1, time: '09:00' }], recipients: [], confirm: true, renewal: false, key: randomUUID() });
  const settings = await licenseSmsSettings(pool, { sessionId: owner, locationId: location, licenseId: l.id });
  await licenseSmsSettings(pool, { sessionId: owner, locationId: location, licenseId: l.id, version: settings.version, revision: settings.revision, members: [recipient] }); return l;
}
async function due(l: LicenseRecord, timely = true) {
  await fixture(async c => {
    await c.query("UPDATE bm.license_reminder_events SET scheduled_at=clock_timestamp()-interval '1 minute' WHERE tenant_id=$1 AND license_id=$2", [tenant, l.id]);
    if (timely) {
      await c.query("UPDATE bm.license_sms_contacts SET consented_at=clock_timestamp()-interval '2 minutes' WHERE tenant_id=$1", [tenant]);
      await c.query("UPDATE bm.license_sms_recipients SET selected_at=clock_timestamp()-interval '2 minutes' WHERE tenant_id=$1 AND license_id=$2", [tenant, l.id]);
    }
  });
  for (let i = 0; i < 50; i++) { if ((await scheduleDueLicenseReminders(worker)).status === 'idle') break; }
  for (let i = 0; i < 50; i++) { if (!await scheduleLicenseSms(worker)) break; }
}
beforeAll(async () => {
  await withTenantTransaction(pool, tenant, async c => {
    await c.query("INSERT INTO bm.tenants(id,name) VALUES($1,'SMS fixture [full managers]')", [tenant]);
    await c.query("INSERT INTO bm.legal_entities(tenant_id,id,name) VALUES($1,$2,'Synthetic LLC')", [tenant, entity]);
    await c.query(`INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
      VALUES($1,$2,$3,'SMS fixture [full managers]','gas_station','America/New_York','USD',2,'22:00','00:00')`, [tenant, location, entity]);
  });
  ownerUser = await provisionIdentity(pool, { email: `sms-${randomUUID()}@example.invalid`, name: 'SMS owner', emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser); owner = await session(ownerUser);
  ownerId = await fixture(async c => (await c.query('SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2', [tenant, ownerUser])).rows[0].id);
  for (const role of ['manager', 'employee'] as const) {
    const user = await provisionIdentity(pool, { email: `sms-${role}-${randomUUID()}@example.invalid`, name: `SMS ${role}`, emailVerified: true });
    const id = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
    await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: id, locationId: location, role, activeFrom: '2020-01-01', idempotencyKey: randomUUID() });
    if (role === 'manager') { manager = await session(user); managerId = id; } else employee = await session(user);
  }
});
afterAll(async () => { await Promise.all([pool.end(), worker.end(), admin.end()]); });

it('requires self-owned verified consent, rate limits codes and rejects employees', async () => {
  expect(await licenseSmsContact(pool, owner)).toMatchObject({ phone: null, opted_in: false, verified: false });
  await expect(licenseSmsContact(pool, employee)).rejects.toMatchObject({ code: 'BM404' });
  const challenge = randomUUID(); expect(await requestLicenseSmsPhone(pool, owner, number, challenge, 'a'.repeat(64))).toBe(true);
  expect(await requestLicenseSmsPhone(pool, owner, number, randomUUID(), 'a'.repeat(64))).toBe(false);
  for (let i = 0; i < 5; i++) expect(await confirmLicenseSmsPhone(pool, owner, challenge, 'b'.repeat(64))).toBe(false);
  expect(await confirmLicenseSmsPhone(pool, owner, challenge, 'a'.repeat(64))).toBe(false);
  await fixture(c => c.query("UPDATE bm.license_sms_contacts SET requested_at=NULL,request_count=5 WHERE tenant_id=$1", [tenant]));
  expect(await requestLicenseSmsPhone(pool, owner, number, randomUUID(), 'a'.repeat(64))).toBe(false);
  await enroll(); expect(await licenseSmsContact(pool, owner)).toMatchObject({ phone: number, opted_in: true, verified: true, challenge_id: null });
  expect(await licenseSmsContact(pool, manager)).toMatchObject({ phone: null, opted_in: false });
});
it('rejects expired codes and refuses direct table access or rewriting consent history', async () => {
  const challenge = randomUUID(); await fixture(c => c.query('UPDATE bm.license_sms_contacts SET requested_at=NULL,request_count=0 WHERE tenant_id=$1', [tenant]));
  await requestLicenseSmsPhone(pool, owner, number, challenge, 'a'.repeat(64));
  await fixture(c => c.query("UPDATE bm.license_sms_contacts SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1", [tenant]));
  expect(await confirmLicenseSmsPhone(pool, owner, challenge, 'a'.repeat(64))).toBe(false);
  await expect(pool.query('SELECT * FROM bm.license_sms_contacts')).rejects.toMatchObject({ code: '42501' });
  await expect(worker.query('SELECT * FROM bm.license_sms_contacts')).rejects.toMatchObject({ code: '42501' });
  await expect(fixture(c => c.query("UPDATE bm.license_sms_consent_events SET action='disabled' WHERE tenant_id=$1", [tenant]))).rejects.toMatchObject({ code: '42501' });
  await enroll();
});
it('requires opted-in eligible recipients and serializes concurrent SMS selections independently of license edits', async () => {
  const l = await license(); const s = await licenseSmsSettings(pool, { sessionId: owner, locationId: location, licenseId: l.id });
  expect(JSON.stringify(s)).not.toContain(number);
  await expect(licenseSmsSettings(pool, { sessionId: owner, locationId: location, licenseId: l.id, version: s.version, revision: s.revision, members: [managerId] })).rejects.toMatchObject({ code: 'BM422' });
  const attempts = await Promise.allSettled([[], [ownerId]].map(members => licenseSmsSettings(pool, { sessionId: owner, locationId: location, licenseId: l.id, version: s.version, revision: s.revision, members })));
  expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(1);
  expect(attempts.filter(x => x.status === 'rejected').map(x => x.reason.code)).toEqual(['BM409']);
});
it('sends a due occasion once and distinguishes provider acceptance, final failure and replayed events', async () => {
  const l = await license(); await due(l); let sends = 0; const messageId = randomUUID();
  const result = await processOneLicenseSms(worker, { send: async e => { sends++; expect(e.to).toBe(number); expect(e.body).toContain(`/documents/licenses?location=${location}&license=${l.id}`); expect(e.body).not.toContain('SMS-001'); return { status: 'accepted', messageSid: messageId }; } }, 'https://app.example.invalid');
  expect(result.status).toBe('accepted'); expect(sends).toBe(1);
  expect((await claimLicenseSms(worker)).status).toBe('idle');
  const d = await fixture(async c => (await c.query('SELECT id FROM bm.license_sms_deliveries WHERE tenant_id=$1 AND provider_message_id=$2', [tenant, messageId])).rows[0]);
  const event = { eventId: randomUUID(), kind: 'status', messageId, occurredAt: new Date().toISOString(), from: '+12025550101', to: number, deliveryId: d.id, status: 'delivery_failed', errorCode: '40010' };
  expect(await receiveLicenseSmsEvent(pool, event)).toBe(true); expect(await receiveLicenseSmsEvent(pool, event)).toBe(true);
  await receiveLicenseSmsEvent(pool, { ...event, eventId: randomUUID(), status: 'sent', errorCode: null });
  const s = await licenseSmsSettings(pool, { sessionId: owner, locationId: location, licenseId: l.id });
  expect(s.deliveries).toHaveLength(1); expect(s.deliveries[0]).toMatchObject({ status: 'delivery_failed', error_code: '40010' });
  expect(await licenseSmsHealthy(worker)).toBe(false);
});
it('does not consume a receipt when message identity or attempt correlation fails', async () => {
  const event = { eventId: randomUUID(), kind: 'status', messageId: randomUUID(), occurredAt: new Date().toISOString(), from: '+12025550101', to: number, deliveryId: randomUUID(), status: 'delivered', errorCode: null };
  await expect(receiveLicenseSmsEvent(pool, event)).rejects.toMatchObject({ code: 'BM409' });
  const count = await fixture(async c => (await c.query('SELECT count(*)::int n FROM bm.license_sms_receipts WHERE id=$1', [event.eventId])).rows[0].n);
  expect(count).toBe(0);
});
it('STOP removes current and pending consent across memberships and is durably deduplicated', async () => {
  await enroll(manager); const event = { eventId: randomUUID(), kind: 'stop', messageId: randomUUID(), occurredAt: new Date().toISOString(), from: number, to: '+12025550101', deliveryId: null, status: null, errorCode: null };
  await receiveLicenseSmsEvent(pool, event); await receiveLicenseSmsEvent(pool, event);
  expect((await licenseSmsContact(pool, owner)).opted_in).toBe(false); expect((await licenseSmsContact(pool, manager)).opted_in).toBe(false);
  const count = await fixture(async c => (await c.query("SELECT count(*)::int n FROM bm.license_sms_consent_events WHERE tenant_id=$1 AND action='stop'", [tenant])).rows[0].n); expect(count).toBe(2);
  await enroll();
});
it('does not backfill an occasion when consent or selection happened after its scheduled time', async () => {
  const l = await license(); await due(l, false);
  const s = await licenseSmsSettings(pool, { sessionId: owner, locationId: location, licenseId: l.id }); expect(s.deliveries).toHaveLength(0);
});
it('suppresses a claimed reminder after opt-out and never resends an uncertain crashed send', async () => {
  const l = await license(); await due(l); const claim = await claimLicenseSms(worker); expect(claim.status).toBe('claimed'); if (claim.status !== 'claimed') throw Error('Missing claim');
  await disableLicenseSmsPhone(pool, owner); expect(await authorizeLicenseSms(worker, claim.id, claim.token)).toMatchObject({ status: 'suppressed' });
  await enroll(); const next = await license(); await due(next); const second = await claimLicenseSms(worker); if (second.status !== 'claimed') throw Error('Missing second claim');
  await fixture(c => c.query("UPDATE bm.license_sms_deliveries SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [second.id]));
  expect(await claimLicenseSms(worker)).toMatchObject({ status: 'unknown' }); expect(await claimLicenseSms(worker)).toMatchObject({ status: 'idle' });
  expect(await settleLicenseSms(worker, second.id, second.token, 'accepted', randomUUID())).toBe(false);
});
it('preserves a delivered callback that arrives before the send response settles', async () => {
  const l = await license(); await due(l); const claim = await claimLicenseSms(worker); if (claim.status !== 'claimed') throw Error('Missing claim');
  const messageId = randomUUID(); await receiveLicenseSmsEvent(pool, { eventId: randomUUID(), kind: 'status', messageId, occurredAt: new Date().toISOString(), from: '+12025550101', to: number, deliveryId: claim.id, status: 'delivered', errorCode: null });
  expect(await settleLicenseSms(worker, claim.id, claim.token, 'accepted', randomUUID())).toBe(false);
  expect(await settleLicenseSms(worker, claim.id, claim.token, 'accepted', messageId)).toBe(true);
  expect((await licenseSmsSettings(pool, { sessionId: owner, locationId: location, licenseId: l.id })).deliveries[0]).toMatchObject({ status: 'delivered' });
});

it('rechecks current location authority and suppresses an old reminder cycle after renewal', async () => {
  await enroll(manager); const managed = await license(managerId); await due(managed); const first = await claimLicenseSms(worker); if (first.status !== 'claimed') throw Error('Missing manager claim');
  await fixture(c => c.query("UPDATE bm.employee_location_assignments SET status='inactive' WHERE tenant_id=$1 AND employee_membership_id=$2", [tenant, managerId]));
  expect(await authorizeLicenseSms(worker, first.id, first.token)).toMatchObject({ status: 'suppressed' });
  const current = await license(); await due(current); const second = await claimLicenseSms(worker); if (second.status !== 'claimed') throw Error('Missing current claim');
  await saveLicense(pool, { sessionId: owner, locationId: location, licenseId: current.id, expectedVersion: current.version, documentId: null, fields: { ...fields, expiry_date: '2031-12-31' }, reminders: [{ days_before: 1, time: '09:00' }], recipients: [], confirm: true, renewal: true, key: randomUUID() });
  expect(await authorizeLicenseSms(worker, second.id, second.token)).toMatchObject({ status: 'suppressed' });
});

// These are isolated transaction-consistency fixtures. Normal queued commands
// must cancel if their signed-in context changes while waiting for their row.
async function guardedWrite(kind: 'contact' | 'license', id: string, sql: string, args: readonly unknown[], changeContext: (c: PoolClient) => Promise<unknown>) {
  const holder = await admin.connect(), writer = await pool.connect();
  let waiting: Promise<{ error: unknown; result: unknown }> | undefined;
  try {
    await holder.query('BEGIN; SET LOCAL ROLE bm_queue_executor');
    await holder.query(kind === 'contact' ? 'SELECT membership_id FROM bm.license_sms_contacts WHERE tenant_id=$1 AND membership_id=$2 FOR UPDATE' : 'SELECT id FROM bm.location_licenses WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, id]);
    await writer.query('BEGIN; SET LOCAL ROLE bm_app');
    const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]?.pid;
    if (!pid) throw Error('Missing transaction identity');
    waiting = writer.query(sql, [...args]).then(result => ({ error: null, result }), (error: unknown) => ({ error, result: null }));
    let observed = false;
    for (let i = 0; i < 500; i++) {
      const row = (await admin.query<{ blocked: boolean }>('SELECT cardinality(pg_blocking_pids($1))>0 blocked', [pid])).rows[0];
      if (row?.blocked) { observed = true; break; }
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect(observed).toBe(true); await changeContext(holder); await holder.query('COMMIT');
    const outcome = await waiting; expect(outcome.error).toMatchObject({ code: 'BM404' });
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await waiting; await writer.query('ROLLBACK').catch(() => undefined); holder.release(); writer.release();
  }
}
it('cancels waiting contact changes after session expiry without changing phone or consent', async () => {
  for (const action of ['request', 'confirm', 'disable'] as const) {
    await enroll();
    const challenge = randomUUID();
    if (action === 'confirm') {
      await fixture(c => c.query('UPDATE bm.license_sms_contacts SET requested_at=NULL,request_count=0 WHERE tenant_id=$1 AND membership_id=$2', [tenant, ownerId]));
      await requestLicenseSmsPhone(pool, owner, number, challenge, 'a'.repeat(64));
    }
    const before = await fixture(async c => (await c.query('SELECT version,phone,verified_at,consented_at,challenge_id FROM bm.license_sms_contacts WHERE tenant_id=$1 AND membership_id=$2', [tenant, ownerId])).rows[0]);
    const sql = action === 'request' ? 'SELECT bm.license_sms_request($1,$2,$3,$4)' : action === 'confirm' ? 'SELECT bm.license_sms_confirm($1,$2,$3)' : 'SELECT bm.license_sms_disable($1)';
    const args = action === 'request' ? [owner, number, randomUUID(), 'b'.repeat(64)] : action === 'confirm' ? [owner, challenge, 'a'.repeat(64)] : [owner];
    try {
      await guardedWrite('contact', ownerId, sql, args, async c => { await c.query('RESET ROLE'); await c.query("UPDATE bm_auth.sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [owner]); });
    } finally { await pool.query("UPDATE bm_auth.sessions SET expires_at=clock_timestamp()+interval '4 hours' WHERE id=$1", [owner]); }
    const after = await fixture(async c => (await c.query('SELECT version,phone,verified_at,consented_at,challenge_id FROM bm.license_sms_contacts WHERE tenant_id=$1 AND membership_id=$2', [tenant, ownerId])).rows[0]);
    expect(after).toEqual(before);
  }
});
it('cancels waiting settings reads and writes after management access changes', async () => {
  await enroll(); const l = await license();
  for (const write of [false, true]) {
    await fixture(c => c.query("UPDATE bm.employee_location_assignments SET status='active' WHERE tenant_id=$1 AND employee_membership_id=$2", [tenant, managerId]));
    const before = await licenseSmsSettings(pool, { sessionId: owner, locationId: location, licenseId: l.id });
    try {
      await guardedWrite('license', l.id, 'SELECT bm.license_sms_settings($1,$2,$3,$4,$5::jsonb,$6)', [manager, location, l.id, write ? before.version : null, write ? '[]' : null, write ? before.revision : null],
        c => c.query("UPDATE bm.employee_location_assignments SET status='inactive' WHERE tenant_id=$1 AND employee_membership_id=$2", [tenant, managerId]));
      const after = await licenseSmsSettings(pool, { sessionId: owner, locationId: location, licenseId: l.id });
      expect(after).toMatchObject({ version: before.version, revision: before.revision, deliveries: before.deliveries });
      expect(after.recipients.filter(p => p.selected)).toEqual(before.recipients.filter(p => p.selected));
      expect(after.recipients.some(p => p.membership_id === managerId)).toBe(false);
    } finally { await fixture(c => c.query("UPDATE bm.employee_location_assignments SET status='active' WHERE tenant_id=$1 AND employee_membership_id=$2", [tenant, managerId])); }
  }
});
it('keeps a waiting contact command bound to its original business', async () => {
  await enroll(); const other = randomUUID();
  await withTenantTransaction(pool, other, c => c.query("INSERT INTO bm.tenants(id,name) VALUES($1,'Synthetic alternate SMS business')", [other]));
  await provisionTenantPrimaryOwner(pool, other, ownerUser);
  const before = await licenseSmsContact(pool, owner);
  try {
    await guardedWrite('contact', ownerId, 'SELECT bm.license_sms_disable($1)', [owner], async c => { await c.query('RESET ROLE'); await c.query('UPDATE bm_auth.sessions SET selected_tenant_id=$1 WHERE id=$2', [other, owner]); });
  } finally { await pool.query('UPDATE bm_auth.sessions SET selected_tenant_id=$1 WHERE id=$2', [tenant, owner]); }
  expect(await licenseSmsContact(pool, owner)).toEqual(before);
});
it('preserves provider-final uncertain delivery across settlement and delayed events without retry', async () => {
  await enroll(); const l = await license(); await due(l); const claim = await claimLicenseSms(worker); if (claim.status !== 'claimed') throw Error('Missing final-outcome fixture');
  const event = { eventId: randomUUID(), kind: 'status', messageId: randomUUID(), occurredAt: new Date().toISOString(), from: '+12025550101', to: number, deliveryId: claim.id, status: 'delivery_unconfirmed', errorCode: null };
  expect(await receiveLicenseSmsEvent(pool, event)).toBe(true);
  expect(await settleLicenseSms(worker, claim.id, claim.token, 'accepted', event.messageId)).toBe(true);
  await receiveLicenseSmsEvent(pool, { ...event, eventId: randomUUID(), status: 'sent' });
  const settings = await licenseSmsSettings(pool, { sessionId: owner, locationId: location, licenseId: l.id }); expect(settings.deliveries[0]?.status).toBe('delivery_unconfirmed');
  expect(await licenseSmsHealthy(worker)).toBe(false); expect((await claimLicenseSms(worker)).status).toBe('idle');
});
