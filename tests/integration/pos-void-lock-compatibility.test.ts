import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import * as db from '@bm/database';
import { migrationFixture } from '../support/settings-migration-fixture.js';
import { createPosMigrationTenant, createPosMigrationEvidence } from '../support/pos-migration-fixture.js';
import { writeTestEvidence } from '../support/test-evidence.js';
import { required } from '../support/required-value.js';

const head = '093_pos_void_lock_compatibility.sql';
type Fixture = Awaited<ReturnType<typeof migrationFixture>>;
const signatures = [
  'bm.submit_pos_report(uuid,uuid,uuid,date,uuid,uuid,integer,uuid,text,integer,text)',
  'bm.record_evidenced_sales(uuid,uuid,uuid,date,uuid,integer,text,text,text,text,jsonb,uuid,text)'
];
async function definitions(f: Fixture) {
  return (await f.owner.query(`SELECT p.oid::regprocedure::text signature, pg_get_functiondef(p.oid) definition,
    pg_get_userbyid(proowner) owner, prosecdef, proconfig, proacl::text acl,
    has_function_privilege('bm_app',p.oid,'EXECUTE') app,
    has_function_privilege('bm_worker',p.oid,'EXECUTE') worker,
    EXISTS(SELECT 1 FROM aclexplode(proacl) a WHERE a.grantee=0 AND privilege_type='EXECUTE') public
    FROM pg_proc p WHERE p.oid=ANY($1::regprocedure[]) ORDER BY 1`, [signatures])).rows;
}
async function blocked(owner: db.DatabasePool, pid: number, blocker: number) {
  // Observe an actual lock edge; no elapsed-time sleep or deadlock retries.
  for (let i = 0; i < 500; i++) {
    const row = required((await owner.query('SELECT pg_blocking_pids($1) blockers', [pid])).rows[0]);
    if ((row.blockers as number[]).includes(blocker)) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error(`Expected backend ${pid} to wait for ${blocker}`);
}
const observe = <T>(p: Promise<T>) => p.then(value => ({ value, code: null }), (error: unknown) => ({
  value: null, code: (error as { code?: string }).code, error
}));

for (const kind of ['sales', 'replacement'] as const) {
  for (const candidate of [false, true]) {
    it(`093 ${candidate ? 'candidate completes' : 'parent reproduces 40P01'}: ${kind} versus Void FK with controlled separate sessions`, async () => {
      const f = await migrationFixture(head);
      expect(f.run().status).toBe(0);
      if (candidate) { f.add(); expect(f.run().status).toBe(0); }
      const t = await createPosMigrationTenant(f.runtime, `Synthetic lock ${kind}`), loc = t.locations[0];
      const evidence = await createPosMigrationEvidence(f.owner, t, loc);
      const report = await db.submitPosReport(f.runtime, { sessionId: t.owner.sessionId, locationId: loc,
        business_date: '2026-09-18', shift_assignment_id: null, evidence_id: evidence, evidence_version: 1,
        override_note: 'Synthetic closed-day lock-order proof', idempotencyKey: randomUUID() });
      const replacementEvidence = kind === 'replacement' ? await createPosMigrationEvidence(f.owner, t, loc) : evidence;
      const workerUrl = new URL(process.env.TEST_WORKER_DATABASE_URL ?? '');
      workerUrl.pathname = '/' + String(required((await f.owner.query('SELECT current_database() name')).rows[0]).name);
      const worker = db.createDatabasePool(workerUrl.toString());
      // Bind each normal wrapper to its own prewarmed, restricted service backend.
      f.runtime.options.max = 1; worker.options.max = 1;
      const a = await f.runtime.connect();
      const appPid = required((await a.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]).pid; a.release();
      const w = await worker.connect();
      const workerPid = required((await w.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]).pid; w.release();
      const barrier = await f.owner.connect();
      const barrierPid = required((await barrier.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]).pid;
      const key = 93001;
      const commandKey = randomUUID();
      const mutate = async () => kind === 'sales'
        ? db.recordEvidencedSales(f.runtime, { sessionId: t.owner.sessionId, locationId: loc,
          business_date: report.business_date, report_id: report.id, report_version: report.version,
          evidence_id: evidence, gross_sales: { currency: 'USD', minor_units: '9223372036854775807' },
          void_total: { currency: 'USD', minor_units: '0' }, categories: [], idempotencyKey: commandKey })
        : db.submitPosReport(f.runtime, { sessionId: t.owner.sessionId, locationId: loc,
          business_date: report.business_date, shift_assignment_id: null, evidence_id: replacementEvidence,
          evidence_version: 1, replaces_report_id: report.id, expected_replaced_version: report.version,
          override_note: 'Synthetic revision lock proof', idempotencyKey: commandKey });
      let appRun: ReturnType<typeof observe<Awaited<ReturnType<typeof mutate>>>> | undefined;
      let workerRun: ReturnType<typeof observe<Awaited<ReturnType<typeof db.scheduleOneVoidSummary>>>> | undefined;
      try {
        // Fixture-only pause after the real command's report lock, before dirty insertion.
        // The replacement trigger fires alphabetically before notification_void_changed.
        // Neither command body, lock mode, role nor authority is altered by this barrier.
        await f.owner.query(`CREATE FUNCTION bm.test_pos_lock_barrier() RETURNS trigger LANGUAGE plpgsql
          SET search_path=pg_catalog AS $$ BEGIN PERFORM pg_advisory_xact_lock(${key}); RETURN NEW; END $$;
          CREATE TRIGGER aaa_pos_lock_barrier ${kind === 'sales' ? 'BEFORE INSERT ON bm.evidenced_sales' : 'AFTER UPDATE OF is_current ON bm.pos_reports'}
          FOR EACH ROW EXECUTE FUNCTION bm.test_pos_lock_barrier()`);
        await barrier.query('BEGIN');
        await barrier.query('SELECT pg_advisory_xact_lock($1)', [key]);
        appRun = observe(mutate());
        await blocked(f.owner, appPid, barrierPid);
        workerRun = observe(db.scheduleOneVoidSummary(worker));
        if (!candidate) await blocked(f.owner, workerPid, appPid);
        else expect((await workerRun).code).toBeNull(); // FK KEY SHARE must finish while app still holds its report lock.
        const edges = (await f.owner.query('SELECT pid,pg_blocking_pids(pid) blockers FROM pg_stat_activity WHERE pid=ANY($1::int[])', [[appPid, workerPid, barrierPid]])).rows;
        await barrier.query('COMMIT'); // Pause holder is absent from the final two-command cycle.
        const results = await Promise.all([appRun, workerRun]);
        writeTestEvidence(`pos-void-${kind}-${candidate ? 'candidate' : 'parent'}.json`, { appPid, workerPid, barrierPid, edges, results });
        if (!candidate) {
          expect(results.map(r => r.code)).toContain('40P01');
          return;
        }
        expect(results.every(r => r.code === null)).toBe(true);
        const changed = required((await appRun).value);
        // Worker first saw the old committed state; the resumed mutation must re-dirty it.
        expect((await f.owner.query('SELECT * FROM bm.notification_void_dirty WHERE tenant_id=$1', [t.tenantId])).rows).toHaveLength(1);
        expect(await db.scheduleOneVoidSummary(worker)).toMatchObject({ status: 'processed' });
        const summaries = (await f.owner.query('SELECT version,report_id,sales_id FROM bm.notification_void_summaries WHERE tenant_id=$1 ORDER BY version', [t.tenantId])).rows;
        expect(summaries).toHaveLength(2);
        expect(summaries[0]).toMatchObject({ version: 1, report_id: report.id, sales_id: null });
        expect(summaries[1]).toMatchObject(kind === 'sales'
          ? { version: 2, report_id: report.id, sales_id: changed.id }
          : { version: 2, report_id: changed.id, sales_id: null });
        expect((await f.owner.query('SELECT * FROM bm.notification_void_dirty WHERE tenant_id=$1', [t.tenantId])).rows).toHaveLength(0);
        const notices = await db.listPersonalNotifications(f.runtime, { sessionId: t.owner.sessionId });
        const latest = required(notices.items.find(n => n.kind === 'void_summary'));
        const detail = await db.personalNotification(f.runtime, { sessionId: t.owner.sessionId, id: latest.id });
        expect(detail.summary).toMatchObject(kind === 'sales'
          ? { version: 2, state: 'recorded', void_total: { currency: 'USD', minor_units: '0' } }
          : { version: 2, state: 'not_recorded', void_total: null });
        if (kind === 'sales') expect(required((await f.owner.query(
          'SELECT gross_minor_units::text gross FROM bm.evidenced_sales WHERE tenant_id=$1 AND id=$2',
          [t.tenantId, changed.id])).rows[0]).gross).toBe('9223372036854775807');
        const beforeReplay = await f.fingerprint();
        expect(await mutate()).toMatchObject({ id: changed.id });
        expect(await db.scheduleOneVoidSummary(worker)).toMatchObject({ status: 'idle' });
        expect(await f.fingerprint()).toEqual(beforeReplay); // Includes inbox, dispatch, audit, outbox and command records.
        expect((await f.owner.query('SELECT * FROM bm.notification_inbox WHERE tenant_id=$1 AND kind=$2', [t.tenantId, 'void_summary'])).rows).toHaveLength(2);
        // Wrong location and cross-tenant session cannot use the locked source or replay key.
        const other = await createPosMigrationTenant(f.runtime, 'Synthetic isolated authority');
        const beforeDenied = await f.fingerprint();
        for (const [sid, location, code] of [[t.owner.sessionId, t.locations[1], 'BM409'], [other.owner.sessionId, loc, 'BM503']] as const) {
          await expect(db.recordEvidencedSales(f.runtime, { sessionId: sid, locationId: location,
            business_date: report.business_date, report_id: report.id, report_version: report.version,
            evidence_id: evidence, gross_sales: { currency: 'USD', minor_units: '1' }, void_total: null,
            categories: [], idempotencyKey: randomUUID() })).rejects.toMatchObject({ code });
        }
        if (kind === 'replacement') await expect(db.recordEvidencedSales(f.runtime, {
          sessionId: t.owner.sessionId, locationId: loc, business_date: report.business_date,
          report_id: report.id, report_version: report.version, evidence_id: evidence,
          gross_sales: { currency: 'USD', minor_units: '1' }, void_total: null, categories: [],
          idempotencyKey: randomUUID()
        })).rejects.toMatchObject({ code: 'BM409' });
        expect(await f.fingerprint()).toEqual(beforeDenied);
      } finally {
        await barrier.query('ROLLBACK').catch(() => undefined); barrier.release();
        await Promise.allSettled([appRun, workerRun]);
        await worker.end();
      }
    });
  }
}

it('093 populated upgrade/fault rollback/replay preserves all data and exact function security; only two report lock clauses change', async () => {
  const f = await migrationFixture(head); expect(f.run().status).toBe(0);
  const t = await createPosMigrationTenant(f.runtime, 'Synthetic preserved 092');
  const ev = await createPosMigrationEvidence(f.owner, t, t.locations[0]);
  await db.submitPosReport(f.runtime, { sessionId: t.owner.sessionId, locationId: t.locations[0],
    business_date: '2026-09-18', shift_assignment_id: null, evidence_id: ev, evidence_version: 1,
    override_note: 'Preserved populated source', idempotencyKey: randomUUID() });
  const before = await f.fingerprint(), oldFunctions = await definitions(f);
  f.add(true); const fault = f.run();
  expect(fault.status).not.toBe(0); expect(fault.stderr).toContain('division by zero');
  expect(await f.fingerprint()).toEqual(before); expect(await definitions(f)).toEqual(oldFunctions);
  f.add(); expect(f.run().status).toBe(0);
  const after = await f.fingerprint(), currentFunctions = await definitions(f);
  for (const [table, rows] of Object.entries(before)) if (table !== '"bm_migrations"."applied"') expect(after[table]).toEqual(rows);
  expect(after['"bm_migrations"."applied"']).toHaveLength(93);
  writeTestEvidence('pos-void-function-comparison.json', { oldFunctions, currentFunctions });
  for (let i = 0; i < oldFunctions.length; i++) {
    const old = required(oldFunctions[i]), current = required(currentFunctions[i]);
    expect(current).toMatchObject({ owner: 'bm_queue_executor', prosecdef: true,
      proconfig: ['search_path=pg_catalog'], app: true, worker: false, public: false, acl: old.acl });
    const definition = String(current.definition);
    expect(definition.match(/FOR NO KEY UPDATE/gu)).toHaveLength(1);
    expect({ ...current, definition: definition.replace('FOR NO KEY UPDATE', 'FOR UPDATE') }).toEqual(old);
  }
  expect(f.run().status).toBe(0); expect(await f.fingerprint()).toEqual(after);
  writeTestEvidence('pos-void-migration.json', { oldFunctions, currentFunctions, tablesPreserved: Object.keys(before), migrationCount: 93 });
});

it('093 clean full-chain apply and replay preserve the installed candidate', async () => {
  const f = await migrationFixture(head); f.add(); expect(f.run().status).toBe(0);
  const before = await f.fingerprint(), installed = await definitions(f);
  expect(before['"bm_migrations"."applied"']).toHaveLength(93);
  expect(f.run().status).toBe(0); expect(await f.fingerprint()).toEqual(before);
  expect(await definitions(f)).toEqual(installed);
});
