import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, mutationHeaders, runtimePool } from './bm013-http-helpers';

// Post-#240 audit CP14 (plan R09): the month-reopen request schema in the contract and the real handler agree on the
// structural boundaries. A body the schema rejects gets 400 invalid_request from the handler; a body the schema accepts
// passes the handler's structural check and is then refused (or not) for authorization or the month's state only.
const require = createRequire(new URL('../../packages/contracts/package.json', import.meta.url));
const Ajv = require('ajv/dist/2020.js').default, formats = require('ajv-formats').default;
const ajv = new Ajv({ strict: false }); formats(ajv);
const contract = JSON.parse(readFileSync('docs/m0/contracts/openapi.json', 'utf8'));
const valid = ajv.compile(contract.paths['/months/reopen'].post.requestBody.content['application/json'].schema);

test('Month reopen: contract schema and handler agree on the request boundaries', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Reopen boundaries'), location = target.locations[0] ?? '';
  const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
  const base = { locationId: location, month: '2026-10-01', reason: 'Fix the numbers', managersMayFix: false };
  const withoutLocation: Record<string, unknown> = { ...base }; delete withoutLocation.locationId;
  const cases: readonly [string, Record<string, unknown>, boolean][] = [
    ['one station', base, true],
    ['every station (explicit null)', { ...base, locationId: null }, true],
    ['missing locationId', withoutLocation, false],
    ['a reason of 500 characters', { ...base, reason: 'r'.repeat(500) }, true],
    ['a reason of 501 characters', { ...base, reason: 'r'.repeat(501) }, false],
    ['a month not on day 01', { ...base, month: '2026-10-02' }, false],
    ['a station that is not an id', { ...base, locationId: 'station-1' }, false],
    // Post-#252 audit CP14: the same station id in capitals is accepted by both; a "urn:uuid:" id by neither.
    ['the station id in capitals', { ...base, locationId: location.toUpperCase() }, true],
    ['the station id as a urn', { ...base, locationId: `urn:uuid:${location}` }, false],
    ['an extra field', { ...base, extra: true }, false]
  ];
  try {
    for (const [name, body, accepted] of cases) {
      expect(valid(body), `${name}: contract`).toBe(accepted);
      const reply = await page.request.post('/api/v1/months/reopen', { headers: { ...mutationHeaders(), 'sec-fetch-site': 'same-origin' }, data: body });
      const json = await reply.json() as { error?: string };
      if (accepted) expect(json.error, `${name}: handler`).not.toBe('invalid_request');
      else { expect(reply.status(), `${name}: handler`).toBe(400); expect(json.error).toBe('invalid_request'); }
    }
  } finally { await context.close(); await pool.end(); }
});
