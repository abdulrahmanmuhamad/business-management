import { monthClosedResponse } from "./month-closed";
import { randomUUID } from 'node:crypto';
import { databaseErrorCode, getLocationShiftAccess, getMyShiftStatus, setLocationShiftAccess } from '@bm/database';
import { authenticatedContext, policyPool } from './server-context';
import { requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from './business-rate-limit';
import { posJsonRequest, readPosJson } from './pos-api';

const headers = { 'cache-control': 'no-store, private', pragma: 'no-cache' };
const response = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number) =>
  response({ code, request_id: randomUUID(), message: 'Shift access is unavailable. Please retry.' }, status);
function failure(e: unknown) {
  const monthClosed = monthClosedResponse(e); if (monthClosed) return monthClosed;
  const code = databaseErrorCode(e);
  return ['BM404', '42501', '23503'].includes(code) ? error('NOT_FOUND', 404)
    : ['BM409', '23505', '40001', '40P01'].includes(code) ? error('STATE_CONFLICT', 409)
    : ['BM422', '22P02', '23514'].includes(code) ? error('INVALID_FIELDS', 422) : error('UNAVAILABLE', 503);
}
async function current(request: Request, locationId: string) {
  if (!(request.method === 'GET' ? requireSameOriginRead(request) : requireSameOrigin(request))) return error('FORBIDDEN', 403);
  const c = await authenticatedContext().catch(() => undefined);
  if (c === undefined) return error('UNAVAILABLE', 503);
  if (c === null) return error('UNAUTHENTICATED', 401);
  if (c.policy.supportGrantId || !c.policy.tenantId) return error('NOT_FOUND', 404);
  const limited = request.method === 'GET'
    ? consumeBusinessReadRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, sessionId: c.session.session.id,
        supportGrantId: null, locationId, operation: 'shift_access.read' })
    : consumeBusinessMutationRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, operation: 'shift_access.write' });
  return limited.allowed ? c : error('RATE_LIMITED', 429);
}

/** The location's shift-only switch and grace. Any member reads it; only the owner or a partner changes it. */
export async function shiftAccessRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  try {
    if (request.method === 'GET') {
      if (new URL(request.url).searchParams.size) return error('INVALID_REQUEST', 400);
      return response(await getLocationShiftAccess(policyPool(), { sessionId: c.session.session.id, locationId }));
    }
    if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
    const body = await readPosJson(request).catch(() => null) as { shift_only?: unknown; grace_minutes?: unknown; expected_version?: unknown } | null;
    if (body === null || typeof body !== 'object' || Object.keys(body).sort().join(',') !== 'expected_version,grace_minutes,shift_only' ||
        typeof body.shift_only !== 'boolean' || !Number.isSafeInteger(body.grace_minutes) ||
        Number(body.grace_minutes) < 0 || Number(body.grace_minutes) > 240 ||
        !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 0) return error('INVALID_REQUEST', 400);
    return response(await setLocationShiftAccess(policyPool(), {
      sessionId: c.session.session.id, locationId, shiftOnly: body.shift_only,
      graceMinutes: Number(body.grace_minutes), expectedVersion: Number(body.expected_version)
    }));
  } catch (e) { return failure(e); }
}

/** The signed-in person's shift status at the location: lock, countdown and previous-shift totals. */
export async function myShiftStatusGET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  if (new URL(request.url).searchParams.size) return error('INVALID_REQUEST', 400);
  try { return response(await getMyShiftStatus(policyPool(), { sessionId: c.session.session.id, locationId })); }
  catch (e) { return failure(e); }
}
