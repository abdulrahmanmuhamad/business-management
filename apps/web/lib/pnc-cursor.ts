import { encodeBoundedCursor, parseBoundedCursor, type BoundedCursorScope } from './bounded-cursor';
import { uuidString } from './api-security';

export interface PncCursorScope {
  readonly actorUserId: string;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly locationId: string;
  readonly supportGrantId: string | null;
  readonly kind: 'candidates' | 'history' | 'report_history' | 'windows' | 'comparison_history';
  readonly recordId: string | null;
  readonly limit: number;
}
export interface PncCursorState {
  readonly afterId: string | null;
  readonly afterVersion: number | null;
  readonly asOf: string;
  readonly authority: string;
}

function scopeFor(scope: PncCursorScope): BoundedCursorScope {
  return { ...scope, collection: `pnc:${scope.kind}:v1`,
    // The version fixes the projection, no-filter policy and SQL ordering.
    filter: JSON.stringify([scope.sessionId, scope.recordId, scope.limit, 'snapshot:v1:id-asc:version-asc']) };
}
function validScope(scope: PncCursorScope): boolean {
  return [scope.actorUserId, scope.sessionId, scope.tenantId, scope.locationId].every(value => Boolean(uuidString(value))) &&
    (scope.supportGrantId === null || Boolean(uuidString(scope.supportGrantId))) &&
    ['candidates', 'history', 'report_history', 'windows', 'comparison_history'].includes(scope.kind) &&
    (['candidates','windows'].includes(scope.kind) ? scope.recordId === null : typeof scope.recordId === 'string' && Boolean(uuidString(scope.recordId))) &&
    Number.isInteger(scope.limit) && scope.limit >= 1 && scope.limit <= 100;
}
function validState(scope: PncCursorScope, state: PncCursorState): boolean {
  return typeof state.asOf === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/u.test(state.asOf) &&
    Number.isFinite(Date.parse(state.asOf)) && typeof state.authority === 'string' && /^[a-f0-9]{64}$/u.test(state.authority) &&
    (['history','comparison_history'].includes(scope.kind)
      ? state.afterId === null && Number.isSafeInteger(state.afterVersion) && Number(state.afterVersion) >= 1
      : typeof state.afterId === 'string' && Boolean(uuidString(state.afterId)) && state.afterVersion === null);
}

// Reuse the reviewed bounded-collection MAC implementation, including canonical
// encoding, version/length checks and constant-time tag comparison. No legacy fallback.
export function encodePncCursor(secret: string, scope: PncCursorScope, state: PncCursorState): string {
  if (!validScope(scope) || !validState(scope, state)) throw new TypeError('Invalid PNC cursor state.');
  return encodeBoundedCursor(secret, scopeFor(scope), {
    lastId: state.afterId ?? (scope.recordId as string),
    snapshot: JSON.stringify({ asOf: state.asOf, authority: state.authority, afterVersion: state.afterVersion })
  });
}
export function parsePncCursor(token: string, secret: string, scope: PncCursorScope, now = Date.now()): PncCursorState | null {
  if (!validScope(scope)) return null;
  const parsed = parseBoundedCursor(token, secret, scopeFor(scope));
  if (!parsed?.snapshot) return null;
  try {
    const snapshot = JSON.parse(parsed.snapshot) as Record<string, unknown>;
    if (snapshot === null || Array.isArray(snapshot) || Object.keys(snapshot).sort().join(',') !== 'afterVersion,asOf,authority') return null;
    const state = { ...snapshot, afterId: ['history','comparison_history'].includes(scope.kind) ? null : parsed.lastId } as unknown as PncCursorState;
    if (!validState(scope, state) || (['history','comparison_history'].includes(scope.kind) && parsed.lastId !== scope.recordId)) return null;
    const age = now - Date.parse(state.asOf);
    // Same fixed snapshot lifetime as Foundation; issuing later pages never renews it.
    return age >= 0 && age < 15 * 60 * 1000 ? state : null;
  } catch { return null; }
}
