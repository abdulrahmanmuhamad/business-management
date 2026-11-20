import { monthClosedResponse } from "./month-closed";
import { randomUUID } from 'node:crypto';
import { databaseErrorCode, getCashSettings, setCashSettings } from '@bm/database';
import { authenticatedContext, policyPool } from './server-context';
import { requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from './business-rate-limit';
import { posJsonRequest, readPosJson } from './pos-api';

const headers = { 'cache-control': 'no-store, private', pragma: 'no-cache' };
const response = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number) =>
  response({ code, request_id: randomUUID(), message: 'The cash settings are unavailable. Please retry.' }, status);
function failure(e: unknown) {
  const monthClosed = monthClosedResponse(e); if (monthClosed) return monthClosed;
  const code = databaseErrorCode(e);
  return ['BM404', '42501', '23503'].includes(code) ? error('NOT_FOUND', 404)
    : ['BM409', '23505', '40001', '40P01'].includes(code) ? error('STATE_CONFLICT', 409)
    : ['BM422', '22P02', '23514'].includes(code) ? error('INVALID_FIELDS', 422) : error('UNAVAILABLE', 503);
}
const name = (value: unknown): string | null | undefined =>
  value === null ? null : typeof value === 'string' && value.trim().length <= 40 ? (value.trim() === '' ? null : value.trim()) : undefined;

/** Category names (any member reads) and the "alert over" amount (people who can edit). */
export async function cashSettingsRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  if (!(request.method === 'GET' ? requireSameOriginRead(request) : requireSameOrigin(request))) return error('FORBIDDEN', 403);
  const c = await authenticatedContext().catch(() => undefined);
  if (c === undefined) return error('UNAVAILABLE', 503);
  if (c === null) return error('UNAUTHENTICATED', 401);
  if (c.policy.supportGrantId || !c.policy.tenantId) return error('NOT_FOUND', 404);
  const limited = request.method === 'GET'
    ? consumeBusinessReadRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, sessionId: c.session.session.id,
        supportGrantId: null, locationId, operation: 'cash_settings.read' })
    : consumeBusinessMutationRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, operation: 'cash_settings.write' });
  if (!limited.allowed) return error('RATE_LIMITED', 429);
  try {
    if (request.method === 'GET') {
      if (new URL(request.url).searchParams.size) return error('INVALID_REQUEST', 400);
      return response(await getCashSettings(policyPool(), { sessionId: c.session.session.id, locationId }));
    }
    if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
    const body = await readPosJson(request).catch(() => null) as Record<string, unknown> | null;
    const keys = 'alert_over_minor_units,expected_version,liquid_cash_label,pnc_safe_label,reg_safe_label';
    if (body === null || typeof body !== 'object' || Object.keys(body).sort().join(',') !== keys ||
        !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 0) return error('INVALID_REQUEST', 400);
    const alert = body.alert_over_minor_units;
    if (alert !== null && (typeof alert !== 'string' || !/^[1-9][0-9]{0,11}$/u.test(alert))) return error('INVALID_REQUEST', 400);
    const pnc = name(body.pnc_safe_label), reg = name(body.reg_safe_label), liquid = name(body.liquid_cash_label);
    if (pnc === undefined || reg === undefined || liquid === undefined) return error('INVALID_REQUEST', 400);
    return response(await setCashSettings(policyPool(), {
      sessionId: c.session.session.id, locationId, alertOverMinorUnits: alert, pncSafeLabel: pnc, regSafeLabel: reg,
      liquidCashLabel: liquid, expectedVersion: Number(body.expected_version)
    }));
  } catch (e) { return failure(e); }
}
