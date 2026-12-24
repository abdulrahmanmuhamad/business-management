import { monthClosedResponse } from "./month-closed";
import { randomUUID } from 'node:crypto';
import { databaseErrorCode, discardWorkClock, forceWorkClock, getMyWorkClock, listClockedIn, startWorkClock, updateWorkClock, type WorkClockAction } from '@bm/database';
import { authenticatedContext, policyPool } from './server-context';
import { requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from './business-rate-limit';
import { posJsonRequest, readPosJson } from './pos-api';

// Server-side Clock in / Clock out (migration 130). Messages from the database are shown as they are.
const headers = { 'cache-control': 'no-store, private', pragma: 'no-cache' };
const response = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = 'The clock is unavailable. Please retry.') =>
  response({ code, request_id: randomUUID(), message }, status);
function failure(e: unknown) {
  const monthClosed = monthClosedResponse(e); if (monthClosed) return monthClosed;
  const code = databaseErrorCode(e), text = e instanceof Error ? e.message : '';
  if (['42501'].includes(code)) return error('FORBIDDEN', 403, 'The clock is not available to you.');
  if (code === 'BM404') return error('NOT_FOUND', 404, text || 'Not found.');
  if (['BM409', '23505', '40001'].includes(code)) return error('STATE_CONFLICT', 409, code === 'BM409' && text ? text : 'Your clock changed. Refresh.');
  if (['BM422', '22P02', '22007', '22008', '23514'].includes(code)) return error('INVALID_FIELDS', 422, code === 'BM422' && text ? text : 'Check the times and try again.');
  return error('UNAVAILABLE', 503);
}
async function current(request: Request, locationId: string | null) {
  if (!(request.method === 'GET' ? requireSameOriginRead(request) : requireSameOrigin(request))) return error('FORBIDDEN', 403);
  const c = await authenticatedContext().catch(() => undefined);
  if (c === undefined) return error('UNAVAILABLE', 503);
  if (c === null) return error('UNAUTHENTICATED', 401);
  if (c.policy.supportGrantId || !c.policy.tenantId) return error('NOT_FOUND', 404);
  const limited = request.method === 'GET'
    ? consumeBusinessReadRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, sessionId: c.session.session.id,
        supportGrantId: null, locationId: locationId ?? 'me', operation: 'workforce.clock.read' })
    : consumeBusinessMutationRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, operation: 'workforce.clock.write' });
  return limited.allowed ? c : error('RATE_LIMITED', 429);
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const instant = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/u.test(value) && Number.isFinite(Date.parse(value));

/** GET my open clock; POST { location_id, kind, source_id, started_at|null } clocks in. */
export async function myClockRoute(request: Request) {
  const c = await current(request, null); if (c instanceof Response) return c;
  try {
    if (request.method === 'GET') return response(await getMyWorkClock(policyPool(), { sessionId: c.session.session.id }));
    if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
    const body = await readPosJson(request).catch(() => null);
    if (!record(body) || Object.keys(body).sort().join(',') !== 'kind,location_id,source_id,started_at' ||
        typeof body.location_id !== 'string' || uuidString(body.location_id) === null || typeof body.source_id !== 'string' ||
        uuidString(body.source_id) === null || (body.kind !== 'shift' && body.kind !== 'coverage') ||
        !(body.started_at === null || instant(body.started_at))) return error('INVALID_REQUEST', 400);
    return response(await startWorkClock(policyPool(), { sessionId: c.session.session.id, locationId: body.location_id,
      kind: body.kind, sourceId: body.source_id, startedAt: body.started_at as string | null }), 201);
  } catch (e) { return failure(e); }
}

const actions: readonly WorkClockAction[] = ['adjust_start', 'break_start', 'break_end', 'stop', 'finish'];
/** POST { action, expected_version, started_at|null } changes my running clock. */
export async function myClockActionRoute(request: Request, context: { params: Promise<{ clockId: string }> }) {
  const { clockId } = await context.params;
  if (uuidString(clockId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, null); if (c instanceof Response) return c;
  if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || Object.keys(body).sort().join(',') !== 'action,expected_version,started_at' ||
      !actions.includes(body.action as WorkClockAction) || !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 1 ||
      !(body.started_at === null || instant(body.started_at))) return error('INVALID_REQUEST', 400);
  try {
    return response(await updateWorkClock(policyPool(), { sessionId: c.session.session.id, clockId, expectedVersion: Number(body.expected_version),
      action: body.action as WorkClockAction, startedAt: body.started_at as string | null }));
  } catch (e) { return failure(e); }
}

/** POST { expected_version, reason } discards my running clock; the team can see it and the reason. */
export async function myClockDiscardRoute(request: Request, context: { params: Promise<{ clockId: string }> }) {
  const { clockId } = await context.params;
  if (uuidString(clockId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, null); if (c instanceof Response) return c;
  if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || Object.keys(body).sort().join(',') !== 'expected_version,reason' || !Number.isSafeInteger(body.expected_version) ||
      Number(body.expected_version) < 1 || typeof body.reason !== 'string') return error('INVALID_REQUEST', 400);
  if (body.reason.trim() === '' || body.reason.trim().length > 400) return error('INVALID_FIELDS', 422, 'Say why you are discarding this clock, in at most 400 characters.');
  try {
    return response(await discardWorkClock(policyPool(), { sessionId: c.session.session.id, clockId, expectedVersion: Number(body.expected_version), reason: body.reason }));
  } catch (e) { return failure(e); }
}

/** GET who is clocked in now at a location (owners, partners, managers). */
export async function clockedInRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  try { return response(await listClockedIn(policyPool(), { sessionId: c.session.session.id, locationId })); }
  catch (e) { return failure(e); }
}

/** POST { end_at, reason|null } closes someone's open clock (owners, partners, managers). The end is between the clock-in and the shift end. */
export async function forceClockRoute(request: Request, context: { params: Promise<{ locationId: string; clockId: string }> }) {
  const { locationId, clockId } = await context.params;
  if (uuidString(locationId) === null || uuidString(clockId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || Object.keys(body).sort().join(',') !== 'end_at,reason' || !instant(body.end_at) ||
      !(body.reason === null || (typeof body.reason === 'string' && body.reason.length <= 400))) return error('INVALID_REQUEST', 400);
  try {
    return response(await forceWorkClock(policyPool(), { sessionId: c.session.session.id, locationId, clockId, endAt: body.end_at,
      reason: body.reason as string | null }));
  } catch (e) { return failure(e); }
}
