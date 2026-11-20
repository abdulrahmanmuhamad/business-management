import { monthClosedResponse } from "./month-closed";
import { randomUUID } from 'node:crypto';
import { databaseErrorCode, getEntryPhotoRule, setEntryPhotoRule } from '@bm/database';
import { authenticatedContext, policyPool } from './server-context';
import { requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from './business-rate-limit';
import { posJsonRequest, readPosJson } from './pos-api';

const headers = { 'cache-control': 'no-store, private', pragma: 'no-cache' };
const response = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number) =>
  response({ code, request_id: randomUUID(), message: 'The photo rule is unavailable. Please retry.' }, status);
function failure(e: unknown) {
  const monthClosed = monthClosedResponse(e); if (monthClosed) return monthClosed;
  const code = databaseErrorCode(e);
  return ['BM404', '42501', '23503'].includes(code) ? error('NOT_FOUND', 404)
    : ['BM409', '23505', '40001', '40P01'].includes(code) ? error('STATE_CONFLICT', 409)
    : ['BM422', '22P02', '23514'].includes(code) ? error('INVALID_FIELDS', 422) : error('UNAVAILABLE', 503);
}

/** Whether a photo is required with employee Safe Drops and Payouts at the location. Any member reads it; the owner or a partner changes it. */
export async function entryPhotoRuleRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  if (!(request.method === 'GET' ? requireSameOriginRead(request) : requireSameOrigin(request))) return error('FORBIDDEN', 403);
  const c = await authenticatedContext().catch(() => undefined);
  if (c === undefined) return error('UNAVAILABLE', 503);
  if (c === null) return error('UNAUTHENTICATED', 401);
  if (c.policy.supportGrantId || !c.policy.tenantId) return error('NOT_FOUND', 404);
  const limited = request.method === 'GET'
    ? consumeBusinessReadRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, sessionId: c.session.session.id,
        supportGrantId: null, locationId, operation: 'entry_photo_rule.read' })
    : consumeBusinessMutationRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, operation: 'entry_photo_rule.write' });
  if (!limited.allowed) return error('RATE_LIMITED', 429);
  try {
    if (request.method === 'GET') {
      if (new URL(request.url).searchParams.size) return error('INVALID_REQUEST', 400);
      return response(await getEntryPhotoRule(policyPool(), { sessionId: c.session.session.id, locationId }));
    }
    if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
    const body = await readPosJson(request).catch(() => null) as { required?: unknown; expected_version?: unknown } | null;
    if (body === null || typeof body !== 'object' || Object.keys(body).sort().join(',') !== 'expected_version,required' ||
        typeof body.required !== 'boolean' || !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 0) {
      return error('INVALID_REQUEST', 400);
    }
    return response(await setEntryPhotoRule(policyPool(), {
      sessionId: c.session.session.id, locationId, required: body.required, expectedVersion: Number(body.expected_version)
    }));
  } catch (e) { return failure(e); }
}
