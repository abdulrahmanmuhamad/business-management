import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as db from '../packages/database/dist/index.js';
import { loadEnvironment, requireLocalInfrastructure } from './environment.mjs';
loadEnvironment(); requireLocalInfrastructure(process.env);
if (process.env.BM_ENV !== 'development') throw Error('BM025B review setup is local development only.');
const tenant = '00000000-0000-4000-8000-000000025b00', entity = '00000000-0000-4000-8000-000000025b01', station = '00000000-0000-4000-8000-000000025b02';
const accounts = ['owner', 'manager', 'employee', 'support-read', 'support-full'].map((role, index) => ({ role, id: `00000000-0000-4000-8000-000000025b1${index}`, email: `bm025b-${role}@example.invalid` }));
const pool = db.createDatabasePool(process.env.DATABASE_URL), inspect = db.createDatabasePool(process.env.MIGRATION_DATABASE_URL);
const sessions = [];
async function session(userId, tenantId) { const id = randomUUID(); await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,statement_timestamp()+interval '1 hour','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll('-', ''), tenantId]); sessions.push(id); return id; }
try {
  const exists = (await inspect.query('SELECT id FROM bm.tenants WHERE id=$1', [tenant])).rowCount === 1;
  if (!exists) await db.createTenantFoundation(pool, { tenantId: tenant, tenantName: 'Synthetic BM025B Review', legalEntityId: entity, legalEntityName: 'Synthetic BM025B Entity', locationId: station, locationName: 'Synthetic BM025B Station A', locationType: 'gas_station', timezone: 'America/New_York', currency: 'USD', currencyPrecision: 2, pncWindowCutoff: '22:00', businessDayCutoff: '00:00' });
  for (const account of accounts) {
    if (!(await inspect.query('SELECT id FROM bm_auth.users WHERE id=$1 AND email=$2', [account.id, account.email])).rowCount) await db.provisionIdentity(pool, { id: account.id, email: account.email, name: `Synthetic BM025B ${account.role}`, emailVerified: true });
  }
  const owner = accounts[0];
  if (!(await inspect.query('SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2', [tenant, owner.id])).rowCount) await db.provisionTenantPrimaryOwner(pool, tenant, owner.id);
  const ownerSession = await session(owner.id, tenant);
  const locations = [station];
  for (const [suffix, name, type] of [['b', 'Station B', 'gas_station'], ['c', 'Restaurant', 'restaurant']]) {
    const saved = await inspect.query('SELECT id FROM bm.locations WHERE tenant_id=$1 AND name=$2', [tenant, `Synthetic BM025B ${name}`]);
    const result = saved.rows[0] ?? await db.createLocation(pool, { sessionId: ownerSession, legalEntityId: entity, name: `Synthetic BM025B ${name}`, type, timezone: 'America/New_York', currency: 'USD', businessDayCutoff: '00:00', pncReportingPolicy: { cutoffLocalTime: '22:00', toleranceMinorUnits: '0', effectiveFrom: '2020-01-01' }, idempotencyKey: `bm025b-location-${suffix}` }); locations.push(result.id);
  }
  for (const account of accounts.slice(1, 3)) {
    const existing = await inspect.query('SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2', [tenant, account.id]);
    const member = existing.rows[0]?.id ?? await db.addTenantMembership(pool, { tenantId: tenant, actorUserId: owner.id, subjectUserId: account.id, role: account.role, idempotencyKey: `bm025b-member-${account.role}` });
    for (const locationId of account.role === 'manager' ? locations.slice(0, 2) : [station]) {
      if (!(await inspect.query('SELECT id FROM bm.employee_location_assignments WHERE tenant_id=$1 AND employee_membership_id=$2 AND location_id=$3', [tenant, member, locationId])).rowCount) await db.assignLocation(pool, { tenantId: tenant, actorUserId: owner.id, membershipId: member, locationId, role: account.role, activeFrom: '2020-01-01', idempotencyKey: `bm025b-assignment-${account.role}-${locationId}` });
      if (account.role === 'manager') for (const [feature, fields, actions] of [['operations', ['operations.*'], locationId === station ? ['view', 'manage_settings'] : ['view']], ['about', ['locations.settings', 'name', 'location_type', 'timezone', 'currency'], locationId === station ? ['view', 'manage_settings'] : ['view']]]) {
        if (!(await inspect.query('SELECT id FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 AND feature=$4 AND actions @> $5::text[] AND revoked_at IS NULL', [tenant, member, locationId, feature, actions])).rowCount) await db.delegatePermission(pool, { tenantId: tenant, actorUserId: owner.id, subjectMembershipId: member, grant: { locationId, feature, fields, actions, canDelegate: false }, idempotencyKey: `bm025b-grant-${locationId}-${feature}` });
      }
    }
  }
  for (const account of accounts.slice(3)) {
    // Existing local identity provisioning boundary; never a production account.
    await pool.query('INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1) ON CONFLICT DO NOTHING', [account.id]);
    const prior = await inspect.query('SELECT id FROM bm.support_grants WHERE tenant_id=$1 AND administrator_user_id=$2', [tenant, account.id]);
    if (!prior.rowCount) {
      const adminSession = await session(account.id, null), startsAt = new Date(Date.now() - 60_000).toISOString(), endsAt = new Date(Date.now() + 60 * 60_000).toISOString();
      const mode = account.role === 'support-read' ? 'READ_ONLY' : 'FULL', actions = mode === 'FULL' ? ['view', 'settings'] : ['view'], fields = ['operations.*', 'locations.settings', 'name', 'location_type', 'timezone', 'currency'], recordTypes = ['operations', 'locations'];
      const requested = await db.requestSupportGrant(pool, { sessionId: adminSession, administratorId: account.id, locationIds: [station], mode, actions, fields, recordTypes, startsAt, endsAt, notes: 'Synthetic BM025B local review only', idempotencyKey: `bm025b-support-${mode}` });
      await db.approveOrExtendSupportGrant(pool, { sessionId: ownerSession, grantId: requested.id, expectedVersion: requested.version, mode, actions, fields, recordTypes, startsAt, endsAt, idempotencyKey: `bm025b-approve-${mode}` });
    }
  }
  const manifest = { tenant, locations, accounts, note: 'Synthetic local data only. Reruns preserve edits and do not extend expired support access.' };
  mkdirSync('.local/bm025b', { recursive: true }); writeFileSync('.local/bm025b/review-identities.json', JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify(manifest, null, 2));
  console.log('For review, start the app with BM_ENV=test and the same isolated development URLs. Request a fresh OTP at /sign-in; read /api/test/otp using AUTH_TEST_CAPTURE_TOKEN from the ignored .env. No credentials are printed.');
} finally { if (sessions.length) await pool.query('DELETE FROM bm_auth.sessions WHERE id=ANY($1::uuid[])', [sessions]); await pool.end(); await inspect.end(); }
