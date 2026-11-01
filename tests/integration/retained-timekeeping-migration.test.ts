import {randomUUID} from 'node:crypto';
import {expect, it} from 'vitest';
import {submitPosReport} from '@bm/database';
import {migrationFixture} from '../support/settings-migration-fixture.js';
import {createPosMigrationEvidence, createPosMigrationTenant} from '../support/pos-migration-fixture.js';

it('094 populated upgrade rolls back on failure and preserves business/history rows and prior ledger through replay', async () => {
  const fixture = await migrationFixture('094_retained_personal_timekeeping.sql');
  expect(fixture.run().status).toBe(0);
  const tenant = await createPosMigrationTenant(fixture.runtime, 'Synthetic release upgrade');
  const location = tenant.locations[0];
  const evidence = await createPosMigrationEvidence(fixture.owner, tenant, location);
  await submitPosReport(fixture.runtime, {
    sessionId: tenant.owner.sessionId, locationId: location, business_date: '2026-09-18',
    shift_assignment_id: null, evidence_id: evidence, evidence_version: 1,
    override_note: 'Synthetic retained release data', idempotencyKey: randomUUID()
  });
  const before = await fixture.fingerprint();
  expect(before['"bm_migrations"."applied"']).toHaveLength(93);
  const definitions = async () => (await fixture.owner.query(`
    SELECT p.oid::regprocedure::text AS signature, pg_get_functiondef(p.oid) AS definition,
      p.proacl, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='bm' ORDER BY 1
  `)).rows;
  const priorFunctions = await definitions();
  fixture.add(true);
  const fault = fixture.run();
  expect(fault.status).not.toBe(0);
  expect(fault.stderr).toContain('division by zero');
  expect(await fixture.fingerprint()).toEqual(before);
  expect(await definitions()).toEqual(priorFunctions);

  fixture.add();
  expect(fixture.run().status).toBe(0);
  const after = await fixture.fingerprint();
  for (const [table, rows] of Object.entries(before)) {
    if (table !== '"bm_migrations"."applied"') expect(after[table]).toEqual(rows);
  }
  const ledger = after['"bm_migrations"."applied"'] as {row: {name: string}}[];
  expect(ledger).toHaveLength(94);
  expect(ledger.filter(item => item.row.name !== '094_retained_personal_timekeeping.sql'))
    .toEqual(before['"bm_migrations"."applied"']);
  const installedFunctions = await definitions();
  for (const prior of priorFunctions) {
    const installed = installedFunctions.find(item => item.signature === prior.signature);
    expect(installed).toMatchObject({proacl: prior.proacl, prosecdef: prior.prosecdef,
      proconfig: prior.proconfig, owner: prior.owner});
  }
  expect(fixture.run().status).toBe(0);
  expect(await fixture.fingerprint()).toEqual(after);
  expect(await definitions()).toEqual(installedFunctions);
});
