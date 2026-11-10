import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import * as db from '@bm/database';

if (existsSync('.env')) process.loadEnvFile('.env');
if (process.env.TEST_DATABASE_URL === undefined || process.env.TEST_MIGRATION_DATABASE_URL === undefined) {
  throw new Error('PNC safe tests require isolated test database URLs.');
}
const runtime = db.createDatabasePool(process.env.TEST_DATABASE_URL);
const inspector = db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL);
afterAll(async () => Promise.all([runtime.end(), inspector.end()]));

async function asExecutor(tenant: string, ...statements: Array<[string, unknown[]]>): Promise<void> {
  const client = await inspector.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    for (const [sql, values] of statements) await client.query(sql, values);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}

// A location set up in the app has its 10 pm PNC cut-off but no PNC safe until migration 126 creates one.
async function freshLocation() {
  const tenant = randomUUID(), location = randomUUID(), sessionId = randomUUID();
  await db.createTenantFoundation(runtime, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: 'PNC safe tenant',
    legalEntityName: 'PNC safe entity', locationName: 'PNC safe station', locationType: 'gas_station', timezone: 'America/New_York',
    currency: 'USD', currencyPrecision: 2, pncWindowCutoff: '22:00', businessDayCutoff: '04:00' });
  const actor = await db.provisionIdentity(runtime, { email: `pnc-safe-${randomUUID()}@example.invalid`, name: 'PNC safe owner', emailVerified: true });
  await db.provisionTenantPrimaryOwner(runtime, tenant, actor);
  await runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)",
    [sessionId, actor, randomUUID().replaceAll('-', ''), tenant]);
  await asExecutor(tenant, ["INSERT INTO bm.location_pnc_reporting_policies(tenant_id,location_id,effective_from,cutoff_local_time) VALUES($1,$2,'2020-01-01','22:00') ON CONFLICT DO NOTHING", [tenant, location]]);
  const sample = randomUUID();
  await asExecutor(tenant, ["INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id) VALUES($1,$2,$3,'pnc_report','manual_upload','operational','clean',1,$4)",
    [tenant, sample, location, actor]], ["INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id) VALUES($1,$2,1,'sample.pdf','application/pdf',8,$3,'local-test',$4,$5)",
    [tenant, sample, 'a'.repeat(64), `tenants/${tenant}/evidence/${sample}/versions/1/original`, actor]]);
  return { tenant, location, sessionId, sample };
}

const safes = async (tenant: string, location: string) => (await inspector.query<{ id: string }>(
  'SELECT id FROM bm.pnc_machines WHERE tenant_id=$1 AND location_id=$2', [tenant, location])).rows.map(row => row.id);

describe('The PNC safe a location needs is created when PNC is first used (migration 126)', () => {
  it('lets the owner save the PNC setup at a new location, and PNC Safe drops then use that same safe', async () => {
    const f = await freshLocation();
    expect(await safes(f.tenant, f.location)).toEqual([]);
    const saved = await db.pncSiteSettings(runtime, { sessionId: f.sessionId, locationId: f.location, command: {
      expected_version: 0, site_name: 'crown-belair', safe_serial: 'SAFE-001', mapping_evidence_id: f.sample, mapping_evidence_version: 1,
      approval_note: 'Site name and safe serial from a printed report', idempotency_key: randomUUID() } });
    expect(saved).toMatchObject({ site_name: 'CROWN-BELAIR', safe_serial: 'SAFE-001', version: 1 });
    const created = await safes(f.tenant, f.location);
    expect(created).toHaveLength(1);

    const drop = await db.createSafeDrop(runtime, { sessionId: f.sessionId, locationId: f.location, occurredAt: new Date().toISOString(),
      shiftAssignmentId: null, category: 'PNC Safe', amount: { currency: 'USD', minorUnits: '16900' }, pncMachineId: null, evidenceIds: [],
      notes: '', idempotencyKey: randomUUID() });
    expect(drop).toMatchObject({ category: 'PNC Safe' });
    const linked = await inspector.query<{ pnc_machine_id: string }>(
      'SELECT pnc_machine_id FROM bm.safe_drop_revisions WHERE tenant_id=$1 AND operation_record_id=$2', [f.tenant, drop.id]);
    expect(linked.rows.map(row => row.pnc_machine_id)).toEqual(created);
    expect(await safes(f.tenant, f.location)).toEqual(created);
  });
});
