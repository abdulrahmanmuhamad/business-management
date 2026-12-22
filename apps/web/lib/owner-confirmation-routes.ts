import { monthClosedResponse } from "./month-closed";
import { randomUUID } from 'node:crypto';
import { databaseErrorCode, isPasskeyStepUp, PASSKEY_STEP_UP_MESSAGE, getLocationAmountLimit, setLocationAmountLimit, listOwnerConfirmations, myPendingOwnerConfirmations, resolveOwnerConfirmation, reverseOwnerConfirmation } from '@bm/database';
import { authenticatedContext, policyPool } from './server-context';
import { requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from './business-rate-limit';
import { posJsonRequest, readPosJson } from './pos-api';

const headers = { 'cache-control': 'no-store, private', pragma: 'no-cache' };
const response = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = 'Owner confirmations are unavailable. Please retry.') =>
  response({ code, request_id: randomUUID(), message }, status);
function failure(e: unknown) {
  if (isPasskeyStepUp(e)) return error('PASSKEY_REQUIRED', 403, PASSKEY_STEP_UP_MESSAGE);
  const monthClosed = monthClosedResponse(e); if (monthClosed) return monthClosed;
  const code = databaseErrorCode(e);
  return ['BM404', '42501', '23503'].includes(code) ? error('NOT_FOUND', 404)
    : ['BM409', '23505', '40001', '40P01'].includes(code) ? error('STATE_CONFLICT', 409)
    : ['BM422', '22P02', '23514'].includes(code) ? error('INVALID_FIELDS', 422) : error('UNAVAILABLE', 503);
}
async function current(request: Request) {
  if (!(request.method === 'GET' ? requireSameOriginRead(request) : requireSameOrigin(request))) return error('FORBIDDEN', 403);
  const c = await authenticatedContext().catch(() => undefined);
  if (c === undefined) return error('UNAVAILABLE', 503);
  if (c === null) return error('UNAUTHENTICATED', 401);
  if (c.policy.supportGrantId || !c.policy.tenantId) return error('NOT_FOUND', 404);
  const limited = request.method === 'GET'
    ? consumeBusinessReadRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, sessionId: c.session.session.id,
        supportGrantId: null, locationId: 'personal', operation: 'owner_confirmations.read' })
    : consumeBusinessMutationRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, operation: 'owner_confirmations.write' });
  return limited.allowed ? c : error('RATE_LIMITED', 429);
}
/** Primary owner: the pending queue. */
export async function ownerConfirmationsGET(request: Request) {
  const c = await current(request); if (c instanceof Response) return c;
  if (new URL(request.url).searchParams.size) return error('INVALID_REQUEST', 400);
  try { return response({ items: await listOwnerConfirmations(policyPool(), { sessionId: c.session.session.id }) }); }
  catch (e) { return failure(e); }
}
/** Primary owner: Confirm, or mark Reversed after using the existing undo path. */
export async function ownerConfirmationPOST(request: Request, context: { params: Promise<{ confirmationId: string }> }) {
  const c = await current(request); if (c instanceof Response) return c;
  const { confirmationId } = await context.params;
  if (uuidString(confirmationId) === null) return error('NOT_FOUND', 404);
  if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null) as { decision?: unknown; reason?: unknown } | null;
  if (body === null || typeof body !== 'object') return error('INVALID_REQUEST', 400);
  const keys = Object.keys(body).sort().join(',');
  const sessionId = c.session.session.id;
  try {
    if (body.decision === 'confirmed' && keys === 'decision')
      return response(await resolveOwnerConfirmation(policyPool(), { sessionId, id: confirmationId, decision: 'confirmed' }));
    if (body.decision === 'reversed' && keys === 'decision,reason' && typeof body.reason === 'string' &&
        body.reason.trim().length >= 1 && body.reason.length <= 500)
      return response(await reverseOwnerConfirmation(policyPool(), { sessionId, id: confirmationId, reason: body.reason.trim() }));
    return error('INVALID_REQUEST', 400);
  } catch (e) { return failure(e); }
}
/** Anyone: their own items still awaiting owner approval. */
export async function myOwnerConfirmationsGET(request: Request) {
  const c = await current(request); if (c instanceof Response) return c;
  if (new URL(request.url).searchParams.size) return error('INVALID_REQUEST', 400);
  try { return response({ items: await myPendingOwnerConfirmations(policyPool(), { sessionId: c.session.session.id }) }); }
  catch (e) { return failure(e); }
}

/** Large-amount limit for one location. Any member reads it; only the owner or a partner changes it. */
export async function amountLimitRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const c = await current(request); if (c instanceof Response) return c;
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  try {
    if (request.method === 'GET') {
      if (new URL(request.url).searchParams.size) return error('INVALID_REQUEST', 400);
      return response(await getLocationAmountLimit(policyPool(), { sessionId: c.session.session.id, locationId }));
    }
    if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
    const body = await readPosJson(request).catch(() => null) as { large_amount_minor_units?: unknown; expected_version?: unknown } | null;
    if (body === null || typeof body !== 'object' || Object.keys(body).length !== 2 ||
        typeof body.large_amount_minor_units !== 'string' || !/^[1-9][0-9]{2,11}$/u.test(body.large_amount_minor_units) ||
        !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 0) return error('INVALID_REQUEST', 400);
    return response(await setLocationAmountLimit(policyPool(), {
      sessionId: c.session.session.id, locationId, minorUnits: body.large_amount_minor_units, expectedVersion: Number(body.expected_version)
    }));
  } catch (e) { return failure(e); }
}
