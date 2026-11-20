import { monthClosedResponse } from "./month-closed";
import { randomUUID } from 'node:crypto';
import { databaseErrorCode, getPncAutoPost, listPncAutoPosts, setPncAutoPost } from '@bm/database';
import { authenticatedContext, policyPool } from './server-context';
import { requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from './business-rate-limit';
import { posJsonRequest, readPosJson } from './pos-api';

// D-47: the per-location PNC auto-post switch and the list of reports posted automatically.
const headers = { 'cache-control': 'no-store, private', pragma: 'no-cache' };
const response = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number) =>
  response({ code, request_id: randomUUID(), message: 'PNC auto-post is unavailable. Please retry.' }, status);
function failure(e: unknown) {
  const monthClosed = monthClosedResponse(e); if (monthClosed) return monthClosed;
  const code = databaseErrorCode(e);
  return ['BM404', '42501', '23503'].includes(code) ? error('NOT_FOUND', 404)
    : ['BM409', '23505', '40001', '40P01'].includes(code) ? error('STATE_CONFLICT', 409)
    : ['BM422', '22P02', '22007', '22008', '23514'].includes(code) ? error('INVALID_FIELDS', 422) : error('UNAVAILABLE', 503);
}
async function current(request: Request, locationId: string) {
  if (!(request.method === 'GET' ? requireSameOriginRead(request) : requireSameOrigin(request))) return error('FORBIDDEN', 403);
  const c = await authenticatedContext().catch(() => undefined);
  if (c === undefined) return error('UNAVAILABLE', 503);
  if (c === null) return error('UNAUTHENTICATED', 401);
  if (c.policy.supportGrantId || !c.policy.tenantId) return error('NOT_FOUND', 404);
  const limited = request.method === 'GET'
    ? consumeBusinessReadRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, sessionId: c.session.session.id,
        supportGrantId: null, locationId, operation: 'ingestion.pnc.read' })
    : consumeBusinessMutationRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, operation: 'location.settings' });
  return limited.allowed ? c : error('RATE_LIMITED', 429);
}

/** Any member reads the switch; only the owner or a partner changes it. */
export async function pncAutoPostRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  try {
    if (request.method === 'GET') {
      if (new URL(request.url).searchParams.size) return error('INVALID_REQUEST', 400);
      return response(await getPncAutoPost(policyPool(), { sessionId: c.session.session.id, locationId }));
    }
    if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
    const body = await readPosJson(request).catch(() => null) as { enabled?: unknown; expected_version?: unknown } | null;
    if (body === null || typeof body !== 'object' || Object.keys(body).sort().join(',') !== 'enabled,expected_version' ||
        typeof body.enabled !== 'boolean' || !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 0) {
      return error('INVALID_REQUEST', 400);
    }
    return response(await setPncAutoPost(policyPool(), {
      sessionId: c.session.session.id, locationId, enabled: body.enabled, expectedVersion: Number(body.expected_version)
    }));
  } catch (e) { return failure(e); }
}

const isoDate = /^\d{4}-\d{2}-\d{2}$/u;
/** Reports posted automatically between `from` and `to` (local dates, at most 92 days apart). */
export async function pncAutoPostsGET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  const query = new URL(request.url).searchParams;
  const from = query.get('from'), to = query.get('to');
  if ([...query.keys()].some(key => key !== 'from' && key !== 'to') || from === null || to === null || !isoDate.test(from) || !isoDate.test(to)) {
    return error('INVALID_REQUEST', 400);
  }
  try { return response({ items: await listPncAutoPosts(policyPool(), { sessionId: c.session.session.id, locationId, fromDate: from, toDate: to }) }); }
  catch (e) { return failure(e); }
}
