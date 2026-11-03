import { randomUUID } from 'node:crypto';
import { databaseErrorCode, listOwnerConfirmations, myPendingOwnerConfirmations, resolveOwnerConfirmation } from '@bm/database';
import { authenticatedContext, policyPool } from './server-context';
import { requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from './business-rate-limit';
import { posJsonRequest, readPosJson } from './pos-api';

const headers = { 'cache-control': 'no-store, private', pragma: 'no-cache' };
const response = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number) =>
  response({ code, request_id: randomUUID(), message: 'Owner confirmations are unavailable. Please retry.' }, status);
function failure(e: unknown) {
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
  const body = await readPosJson(request).catch(() => null) as { decision?: unknown } | null;
  if (body === null || typeof body !== 'object' || Object.keys(body).length !== 1 ||
      (body.decision !== 'confirmed' && body.decision !== 'reversed')) return error('INVALID_REQUEST', 400);
  try { return response(await resolveOwnerConfirmation(policyPool(), { sessionId: c.session.session.id, id: confirmationId, decision: body.decision })); }
  catch (e) { return failure(e); }
}
/** Anyone: their own items still awaiting owner approval. */
export async function myOwnerConfirmationsGET(request: Request) {
  const c = await current(request); if (c instanceof Response) return c;
  if (new URL(request.url).searchParams.size) return error('INVALID_REQUEST', 400);
  try { return response({ items: await myPendingOwnerConfirmations(policyPool(), { sessionId: c.session.session.id }) }); }
  catch (e) { return failure(e); }
}
