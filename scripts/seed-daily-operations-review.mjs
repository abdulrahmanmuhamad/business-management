// Reuse the idempotent persisted Fuel oracle, identities, station and restaurant.
import './seed-fuel-review.mjs';
import { randomUUID } from 'node:crypto';
import { createDatabasePool, configureEbt, configureLottery, mutateLottery } from '../packages/database/dist/index.js';
import { loadEnvironment, requireLocalInfrastructure } from './environment.mjs';
loadEnvironment(); requireLocalInfrastructure(process.env);
if (process.env.BM_ENV !== 'development') throw Error('Development-only synthetic Daily Operations review');
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const pool = createDatabasePool(process.env.DATABASE_URL), inspector = createDatabasePool(process.env.MIGRATION_DATABASE_URL);
const tenant = id(2000), locationId = id(2002), sessionId = randomUUID();
try {
  await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,statement_timestamp()+interval '1 hour','passkey',statement_timestamp(),$4)`, [sessionId, id(2010), randomUUID(), tenant]);
  const scope = { sessionId, locationId };
  const lottery = await configureLottery(pool, scope);
  const dateResult = await inspector.query('SELECT min(business_date)::text AS date FROM bm.fuel_worksheets WHERE tenant_id=$1 AND location_id=$2 AND version>=6', [tenant, locationId]);
  const date = dateResult.rows[0]?.date;
  if (!date) throw Error('Fuel oracle date is unavailable; preserve retained data and inspect the seed.');
  if (lottery.version === 0) {
    await configureLottery(pool, { ...scope, enabled: true, expectedVersion: 0, idempotencyKey: 'bm024b-enable-lottery' });
    for (const [component, actual, registered] of [['Lottery Sales', '142000', '140000'], ['Lottery Payouts', '57000', '58000'], ['Scratch-Off Sales', '88000', '90000']]) {
      for (const [field, units] of [['Actual', actual], ['Registered', registered]]) await mutateLottery(pool, { ...scope, action: 'create',
        payload: { business_date: date, component, field, amount: { currency: 'USD', minor_units: units } }, idempotencyKey: `bm024b-${component}-${field}` });
    }
  }
  const ebt = await configureEbt(pool, scope);
  if (ebt.version === 0) await configureEbt(pool, { ...scope, enabled: true, expectedVersion: 0, idempotencyKey: 'bm024b-enable-ebt' });
  console.log(JSON.stringify({ synthetic: true, tenant, locationId, restaurant: id(2003), date,
    accounts: ['owner', 'manager', 'employee-a', 'employee-b'].map(label => `fuel-${label}@example.invalid`),
    url: `${process.env.BETTER_AUTH_URL}/operations?location=${locationId}&date=${date}&module=fuel`,
    expected: { fuel: { expected_closing: '9300', over_short: '-50' }, lottery_differences_minor: ['2000', '-1000', '-2000'], ebt: 'Enabled; missing shifts are not zero' },
    notice: 'Retains owner edits on rerun. UTC synthetic fixture only; no real-site mapping or provider integration. POS/PNC persisted journeys are exercised by browser tests.' }, null, 2));
} finally {
  await pool.query('DELETE FROM bm_auth.sessions WHERE id=$1', [sessionId]);
  await Promise.all([pool.end(), inspector.end()]);
}
