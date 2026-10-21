import * as db from '@bm/database';
import { randomUUID,createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it, onTestFinished } from 'vitest';
import { pncFixture, pncSyntheticFields, pncSyntheticRefs } from '../support/pnc-ingestion-fixture.js';
import { createOwnedDatabasePool, endOwnedDatabasePool } from '../support/owned-database-pool.js';
import { cleanupDisposableDatabase } from '../support/disposable-database.mjs';
import { writeQueryPlanEvidence } from '../support/test-evidence.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const head = '075_bm019_pnc_reconciliation.sql';
const migrations = 'packages/database/migrations';

async function fixture() {
  const admin = db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? '');
  const name = 'mg05_' + randomUUID().replaceAll('-', '') + '_test';
  const url = new URL(process.env.TEST_MIGRATION_DATABASE_URL ?? ''); url.pathname = '/' + name;
  const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? ''); runtimeUrl.pathname = '/' + name;
  const owner = createOwnedDatabasePool(url.toString()), runtime = createOwnedDatabasePool(runtimeUrl.toString());
  mkdirSync('.local', { recursive: true });
  const directory = mkdtempSync(resolve('.local/bm019-migration-'));
  const scripts = resolve(directory, 'packages/database/scripts'), copied = resolve(directory, migrations);
  mkdirSync(scripts, { recursive: true }); mkdirSync(copied, { recursive: true });
  symlinkSync(resolve('packages/database/node_modules'), resolve(directory, 'packages/database/node_modules'), 'junction');
  for (const file of ['migrate.mjs', 'migration-checksum.mjs']) copyFileSync(resolve('packages/database/scripts', file), resolve(scripts, file));
  for (const file of readdirSync(migrations).filter(n => /^\d{3}_.*\.sql$/u.test(n) && n < '075_').sort()) copyFileSync(resolve(migrations, file), resolve(copied, file));
  await admin.query(`CREATE DATABASE "${name}"`);
  const run = () => {
    const result = spawnSync(process.execPath, [resolve(scripts, 'migrate.mjs')], {
      encoding: 'utf8', env: { ...process.env, MIGRATION_DATABASE_URL: url.toString() }
    });
    console.log(result.stdout, result.stderr);
    if (result.error) throw result.error;
    return result;
  };
  const add075 = (fault = false) => writeFileSync(resolve(copied, head), Buffer.concat([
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
  return { owner, runtime, run, add075, fingerprint, close: async () => {
    onTestFinished(async () => {
      try { await cleanupDisposableDatabase({ admin, name, owned: true, closeClients: async () => {
        const closed = await Promise.allSettled([endOwnedDatabasePool(runtime), endOwnedDatabasePool(owner)]);
        const errors = closed.filter(result => result.status === 'rejected').map(result => result.reason);
        if (errors.length) throw new AggregateError(errors, 'Migration fixture client shutdown failed.');
      } }); } finally { rmSync(directory, { recursive: true, force: true }); }
    }, 60_000);
  } };
}


it('BM-019 clean 075 migration/replay and exact populated 074 fault rollback through the real runner',async()=>{
 const f=await fixture();try{
  expect(f.run().status).toBe(0);
  const p=await pncFixture(f.runtime,f.owner,db);
  const drop=await db.createSafeDrop(f.runtime,{...p.base,occurredAt:pncSyntheticFields.starts_at,category:'PNC Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'260000'},idempotencyKey:randomUUID()});
  const candidate=await db.capturePncCandidate(f.runtime,{...p.base,evidenceId:await p.evidence(),evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic 074 preservation',idempotencyKey:randomUUID()});
  const revision=await db.resolvePncCandidate(f.runtime,{...p.base,candidateId:candidate.id,expectedVersion:candidate.version,fields:{...pncSyntheticFields,total:{currency:'USD',minor_units:'260000'}},fieldEvidence:pncSyntheticRefs,idempotencyKey:randomUUID()});
  const report=await db.postPncReport(f.runtime,{...p.base,candidateId:candidate.id,expectedVersion:revision.version,idempotencyKey:randomUUID()});
  const before=await f.fingerprint(p.tenant);
  f.add075(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');
  expect((await f.owner.query("SELECT to_regclass('bm.pnc_comparison_runs') AS relation")).rows[0]?.relation).toBe(null);
  expect(await f.fingerprint(p.tenant)).toEqual(before);
  f.add075();expect(f.run().status).toBe(0);
  const after=await f.fingerprint(p.tenant);expect(after['"bm_migrations"."applied"']).toHaveLength(75);
  expect((after['"bm_migrations"."applied"'] as unknown[]).slice(0,74)).toEqual(before['"bm_migrations"."applied"']);
  delete before['"bm_migrations"."applied"'];delete after['"bm_migrations"."applied"'];
  for(const table of Object.keys(after))if(table.includes('pnc_comparison_')){expect(after[table]).toEqual([]);Reflect.deleteProperty(after,table);}
  expect(after).toEqual(before);
  writeQueryPlanEvidence({ticket:'BM-019',artifact_type:'migration-preservation',base_head:'074_shift_assignment_scope_statistics.sql',head,
   protected_identities:{tenant:p.tenant,location:p.location,machine:p.machine,actor:p.actor,session_id:p.sessionId,
    drop:drop.id,candidate:candidate.id,evidence:candidate.evidence_id,report:report.id,window:report.window_id},
   old_table_row_counts:Object.fromEntries(Object.entries(before).map(([name,rows])=>[name,(rows as unknown[]).length])),
   before_sha256:createHash('sha256').update(JSON.stringify(before)).digest('hex'),after_sha256:createHash('sha256').update(JSON.stringify(after)).digest('hex'),
   migration_hashes:readdirSync(migrations).filter(n=>/^\d{3}_.*\.sql$/u.test(n)).sort().map(name=>({name,sha256:createHash('sha256').update(readFileSync(resolve(migrations,name))).digest('hex')}))});
  const window=await db.readPncComparison<Record<string,unknown>>(f.runtime,{...p.base,kind:'window',recordId:report.window_id});expect(window.id).toBe(report.window_id);expect(drop.version).toBe(1);
  const replayBefore=await f.fingerprint(p.tenant);expect(f.run().status).toBe(0);expect(await f.fingerprint(p.tenant)).toEqual(replayBefore);
 }finally{await f.close();}
});
