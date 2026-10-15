import { describe, it, expect } from 'vitest';
import { encodePncCursor, parsePncCursor, type PncCursorScope } from '../../apps/web/lib/pnc-cursor';
import { encodeBoundedCursor } from '../../apps/web/lib/bounded-cursor';

const id = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
const secret = 'synthetic-pnc-cursor-secret-with-at-least-32-bytes';
const scope: PncCursorScope = { actorUserId: id, sessionId: id, tenantId: id, locationId: id, supportGrantId: null, kind: 'candidates', recordId: null, limit: 2 };
const state = { afterId: id, afterVersion: null, asOf: '2026-10-15T00:00:00.000000Z', authority: 'a'.repeat(64) };
const now = Date.parse(state.asOf) + 1000;

describe('R1 PNC adapter of reviewed bounded cursors', () => {
  it.each(['candidates', 'history', 'report_history'] as const)('round trips %s with fixed snapshot expiry', kind => {
    const s = { ...scope, kind, recordId: kind === 'candidates' ? null : id };
    const p = kind === 'history' ? { ...state, afterId: null, afterVersion: 2 } : state;
    const token = encodePncCursor(secret, s, p);
    expect(token).toMatch(/^v1\.[\w-]+\.[\w-]{43}$/u);
    expect(parsePncCursor(token, secret, s, now)).toEqual(p);
    expect(parsePncCursor(token, secret, s, Date.parse(p.asOf) + 899999)).toEqual(p);
    expect(parsePncCursor(token, secret, s, Date.parse(p.asOf) + 900000)).toBeNull();
    expect(parsePncCursor(token, secret, s, Date.parse(p.asOf) - 1)).toBeNull();
  });
  it.each(['actorUserId', 'sessionId', 'tenantId', 'locationId', 'supportGrantId', 'recordId', 'limit', 'kind'] as const)('binds %s', field => {
    const token = encodePncCursor(secret, scope, state);
    const changed = { ...scope, [field]: field === 'limit' ? 3 : field === 'kind' ? 'history' : other };
    expect(parsePncCursor(token, secret, changed as PncCursorScope, now)).toBeNull();
  });
  it('rejects unsigned, malformed, truncated, noncanonical and unsupported tokens', () => {
    const token = encodePncCursor(secret, scope, state);
    for (const bad of ['', '???', 'x'.repeat(2001), token.slice(0, -1), token + '=', token.replace('v1.', 'v2.'),
      Buffer.from(JSON.stringify(state)).toString('base64url'), token.replace(/\./u, '.='),
      encodePncCursor(secret + 'rotated', scope, state)]) {
      expect(parsePncCursor(bad, secret, scope, now)).toBeNull();
    }
  });
  it.each(['k', 's', 'v'] as const)('rejects unauthenticated changes to %s', field => {
    const parts = encodePncCursor(secret, scope, state).split('.');
    const p = JSON.parse(Buffer.from((parts[1] as string), 'base64url').toString()) as Record<string, unknown>;
    p[field] = field === 'k' ? other : field === 'v' ? 2 : JSON.stringify({ ...state, asOf: '2026-10-15T00:01:00Z' });
    parts[1] = Buffer.from(JSON.stringify(p)).toString('base64url');
    expect(parsePncCursor(parts.join('.'), secret, scope, now)).toBeNull();
  });
  it('rejects signed invalid snapshot/position structures and incompatible collections', () => {
    const bounded = { ...scope, collection: 'pnc:candidates:v1', filter: JSON.stringify([scope.sessionId, null, 2, 'snapshot:v1:id-asc:version-asc']) };
    for (const snapshot of ['null', '[]', '{}', JSON.stringify({ asOf: state.asOf, authority: state.authority, afterVersion: 1 }),
      JSON.stringify({ asOf: 'yesterday', authority: state.authority, afterVersion: null })]) {
      expect(parsePncCursor(encodeBoundedCursor(secret, bounded, { lastId: id, snapshot }), secret, scope, now)).toBeNull();
    }
    expect(() => encodePncCursor(secret, scope, { ...state, afterId: null })).toThrow();
  });
});
