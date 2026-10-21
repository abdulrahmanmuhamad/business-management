import * as db from '@bm/database';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it, onTestFinished } from 'vitest';
import { pncFixture, pncSyntheticFields, pncSyntheticRefs } from '../support/pnc-ingestion-fixture.js';
import { createOwnedDatabasePool, endOwnedDatabasePool } from '../support/owned-database-pool.js';
import { cleanupDisposableDatabase } from '../support/disposable-database.mjs';

if (existsSync('.env')) process.loadEnvFile('.env');
const head = '074_shift_assignment_scope_statistics.sql';
const migrations = 'packages/database/migrations';

async function fixture() {
  const admin = db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? '');
  const name = 'mg05_' + randomUUID().replaceAll('-', '') + '_test';
  const url = new URL(process.env.TEST_MIGRATION_DATABASE_URL ?? ''); url.pathname = '/' + name;
  const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? ''); runtimeUrl.pathname = '/' + name;
  const owner = createOwnedDatabasePool(url.toString()), runtime = createOwnedDatabasePool(runtimeUrl.toString());
  mkdirSync('.local', { recursive: true });
  const directory = mkdtempSync(resolve('.local/statistics-migration-'));
  const scripts = resolve(directory, 'packages/database/scripts'), copied = resolve(directory, migrations);
  mkdirSync(scripts, { recursive: true }); mkdirSync(copied, { recursive: true });
  symlinkSync(resolve('packages/database/node_modules'), resolve(directory, 'packages/database/node_modules'), 'junction');
  for (const file of ['migrate.mjs', 'migration-checksum.mjs']) copyFileSync(resolve('packages/database/scripts', file), resolve(scripts, file));
  for (const file of readdirSync(migrations).filter(n => /^\d{3}_.*\.sql$/u.test(n) && n < '074_').sort()) copyFileSync(resolve(migrations, file), resolve(copied, file));
  await admin.query(`CREATE DATABASE "${name}"`);
  const run = () => {
    const result = spawnSync(process.execPath, [resolve(scripts, 'migrate.mjs')], {
      encoding: 'utf8', env: { ...process.env, MIGRATION_DATABASE_URL: url.toString() }
    });
    console.log(result.stdout, result.stderr);
    if (result.error) throw result.error;
    return result;
  };
  const add074 = (fault = false) => writeFileSync(resolve(copied, head), Buffer.concat([
    readFileSync(resolve(migrations, head)), Buffer.from(fault ? '\nSELECT 1/0;\n' : '')
  ]));
  const fingerprint = async (tenant?: string) => {
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      if (tenant) await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
      const tables = await client.query("SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('bm','bm_auth','bm_migrations') ORDER BY 1,2");
      const rows: Record<string, unknown> = {};
      for (const table of tables.rows) {
        const relation = `"${String(table.schemaname)}"."${String(table.tablename)}"`;
        rows[relation] = (await client.query(`SELECT to_jsonb(t) AS row FROM ${relation} t ORDER BY to_jsonb(t)::text`)).rows;
      }
      await client.query('COMMIT'); return rows;
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  };
  return { owner, runtime, run, add074, fingerprint, close: async () => {
    onTestFinished(async () => {
      try { await cleanupDisposableDatabase({ admin, name, owned: true, closeClients: async () => {
        const closed = await Promise.allSettled([endOwnedDatabasePool(runtime), endOwnedDatabasePool(owner)]);
        const errors = closed.filter(result => result.status === 'rejected').map(result => result.reason);
        if (errors.length) throw new AggregateError(errors, 'Migration fixture client shutdown failed.');
      } }); } finally { rmSync(directory, { recursive: true, force: true }); }
    }, 60_000);
  } };
}

it('applies all 74 migrations on a clean PostgreSQL database and replays without changing history', async () => {
  const f = await fixture();
  try {
    f.add074(); expect(f.run().status).toBe(0);
    const history = (await f.owner.query('SELECT * FROM bm_migrations.applied ORDER BY name')).rows;
    expect(history).toHaveLength(74); expect(history.at(-1)?.name).toBe(head);
    expect((await f.owner.query("SELECT stxkind::text[] AS kinds FROM pg_statistic_ext WHERE stxname='shift_assignments_scope_statistics'")).rows[0]?.kinds).toEqual(['f', 'm']);
    expect(f.run().status).toBe(0);
    expect((await f.owner.query('SELECT * FROM bm_migrations.applied ORDER BY name')).rows).toEqual(history);
  } finally { await f.close(); }
});

it('preserves populated 073 and rolls back faulted 074 DDL and ledger through the real runner', async () => {
  const f = await fixture();
  try {
    expect(f.run().status).toBe(0);
    const pnc = await pncFixture(f.runtime, f.owner, db);
    const candidate = await db.capturePncCandidate(f.runtime, { ...pnc.base, evidenceId: await pnc.evidence(), evidenceVersion: 1,
      shiftAssignmentId: null, overrideNote: 'Synthetic populated 073', idempotencyKey: randomUUID() });
    await db.resolveAndPostPncCandidate(f.runtime, { ...pnc.base, candidateId: candidate.id, expectedVersion: candidate.version,
      fields: pncSyntheticFields, fieldEvidence: pncSyntheticRefs, idempotencyKey: randomUUID() });
    await db.pncSiteSettings(f.runtime, { ...pnc.base, command: { expected_version: 1, site_name: 'PRESERVED_073', safe_serial: null,
      mapping_evidence_id: await pnc.evidence(), mapping_evidence_version: 1, approval_note: 'Synthetic preservation', idempotency_key: randomUUID() } });
    const employee = await db.provisionIdentity(f.runtime, { email: `statistics-${randomUUID()}@example.invalid`, name: 'Synthetic employee', emailVerified: true });
    const membership = await db.addTenantMembership(f.runtime, { tenantId: pnc.tenant, actorUserId: pnc.actor, subjectUserId: employee, role: 'employee', idempotencyKey: randomUUID() });
    const assignment = await db.assignLocation(f.runtime, { tenantId: pnc.tenant, actorUserId: pnc.actor, membershipId: membership,
      locationId: pnc.location, role: 'employee', activeFrom: '2026-01-01', idempotencyKey: randomUUID() });
    const snapshot = randomUUID(), schedule = randomUUID();
    const client = await f.owner.connect();
    try {
      await client.query('BEGIN'); await client.query("SELECT set_config('app.tenant_id',$1,true)", [pnc.tenant]);
      await client.query(`INSERT INTO bm.schedule_configuration_snapshots
        (tenant_id,id,location_id,timezone,location_version,settings_version,grace_before_seconds,grace_after_seconds,created_by_actor_id)
        VALUES($1,$2,$3,'UTC',1,1,900,1800,$4)`, [pnc.tenant, snapshot, pnc.location, pnc.actor]);
      await client.query(`INSERT INTO bm.schedule_versions
        (tenant_id,id,location_id,configuration_snapshot_id,label,status,version,created_by_actor_id,published_by_actor_id,published_at)
        VALUES($1,$2,$3,$4,'Synthetic preservation','published',1,$5,$5,statement_timestamp())`, [pnc.tenant, schedule, pnc.location, snapshot, pnc.actor]);
      await client.query(`INSERT INTO bm.shift_assignments
        (tenant_id,id,location_id,employee_location_assignment_id,schedule_version_id,configuration_snapshot_id,
         local_assignment_date,local_start_at,local_end_at,resolved_start_at,resolved_end_at,timezone_snapshot,
         start_utc_offset_seconds,end_utc_offset_seconds,grace_before_seconds,grace_after_seconds,state,version,created_by_actor_id,published_by_actor_id)
        VALUES($1,$2,$3,$4,$5,$6,'2026-10-19','2026-10-19 08:00','2026-10-19 16:00',
          '2026-10-19 08:00Z','2026-10-19 16:00Z','UTC',0,0,900,1800,'published',1,$7,$7)`,
      [pnc.tenant, randomUUID(), pnc.location, assignment, schedule, snapshot, pnc.actor]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    const before = await f.fingerprint(pnc.tenant);
    f.add074(true); const fault = f.run();
    expect(fault.status).not.toBe(0); expect(fault.stderr).toContain('division by zero');
    expect((await f.owner.query("SELECT count(*)::int AS count FROM pg_statistic_ext WHERE stxname='shift_assignments_scope_statistics'")).rows[0]?.count).toBe(0);
    expect(await f.fingerprint(pnc.tenant)).toEqual(before);
    f.add074(); expect(f.run().status).toBe(0);
    const after = await f.fingerprint(pnc.tenant);
    expect(after['"bm_migrations"."applied"']).toHaveLength(74);
    expect((after['"bm_migrations"."applied"'] as unknown[]).slice(0, 73)).toEqual(before['"bm_migrations"."applied"']);
    delete before['"bm_migrations"."applied"']; delete after['"bm_migrations"."applied"'];
    expect(after).toEqual(before);
  } finally { await f.close(); }
});
