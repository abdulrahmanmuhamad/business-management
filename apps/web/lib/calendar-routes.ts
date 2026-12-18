import { monthClosedResponse } from "./month-closed";
import { randomUUID } from 'node:crypto';
import {
  databaseErrorCode, discardCalendarDrafts, copyCalendarDrafts, getCalendarPattern, listCalendar, publishCalendar, removeShiftAssignment, endDuplicateLocationRecord, listShiftsOutsideCalendar, removeShiftsOutsideCalendar, saveCalendarDraft,
  setCalendarDayNeed, setCalendarPattern, readCalendarAutocopy, setCalendarAutocopy, splitShift, undoShiftSplit, type CalendarShiftInput
} from '@bm/database';
import { authenticatedContext, policyPool } from './server-context';
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from './business-rate-limit';
import { posJsonRequest, readPosJson } from './pos-api';

// D-45: the shift pattern behind the calendar (read, save a pattern) and one-day staffing changes.
const headers = { 'cache-control': 'no-store, private', pragma: 'no-cache' };
const response = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = 'The calendar is unavailable. Please retry.') =>
  response({ code, request_id: randomUUID(), message }, status);
function failure(e: unknown) {
  const monthClosed = monthClosedResponse(e); if (monthClosed) return monthClosed;
  const code = databaseErrorCode(e);
  if (['BM404', '42501', '23503'].includes(code)) return error('NOT_FOUND', 404);
  if (['BM409', '23505', '40001', '40P01'].includes(code)) {
    return error('STATE_CONFLICT', 409, 'The shift pattern changed since you opened it. Reload and try again.');
  }
  if (['BM422', '22P02', '22007', '22008', '23514'].includes(code)) {
    const detail = e instanceof Error && code === 'BM422' ? e.message : 'Check the shifts and try again.';
    return error('INVALID_FIELDS', 422, detail);
  }
  return error('UNAVAILABLE', 503);
}
async function current(request: Request, locationId: string) {
  if (!(request.method === 'GET' ? requireSameOriginRead(request) : requireSameOrigin(request))) return error('FORBIDDEN', 403);
  const c = await authenticatedContext().catch(() => undefined);
  if (c === undefined) return error('UNAVAILABLE', 503);
  if (c === null) return error('UNAUTHENTICATED', 401);
  if (c.policy.supportGrantId || !c.policy.tenantId) return error('NOT_FOUND', 404);
  const limited = request.method === 'GET'
    ? consumeBusinessReadRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, sessionId: c.session.session.id,
        supportGrantId: null, locationId, operation: 'schedule.calendar.read' })
    : consumeBusinessMutationRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, operation: 'schedule.calendar.write' });
  return limited.allowed ? c : error('RATE_LIMITED', 429);
}

const isoDate = /^\d{4}-\d{2}-\d{2}$/u;
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const keysAre = (value: Record<string, unknown>, expected: string) => Object.keys(value).sort().join(',') === expected;

/** GET ?from=&through= reads the pattern and each day's shifts; PUT saves the pattern that starts on a date. */
export async function calendarPatternRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  try {
    if (request.method === 'GET') {
      const query = new URL(request.url).searchParams;
      const from = query.get('from'), through = query.get('through');
      if ([...query.keys()].some(key => key !== 'from' && key !== 'through') || from === null || through === null ||
          !isoDate.test(from) || !isoDate.test(through)) return error('INVALID_REQUEST', 400);
      return response(await getCalendarPattern(policyPool(), { sessionId: c.session.session.id, locationId, fromDate: from, throughDate: through }));
    }
    if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
    const body = await readPosJson(request).catch(() => null);
    if (!record(body) || !keysAre(body, 'effective_from,expected_version,shifts') || typeof body.effective_from !== 'string' ||
        !isoDate.test(body.effective_from) || !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 0 ||
        !Array.isArray(body.shifts) || body.shifts.length > 6 ||
        !body.shifts.every(s => record(s) && keysAre(s, 'duties,end,label,staff_needed,start'))) return error('INVALID_REQUEST', 400);
    return response(await setCalendarPattern(policyPool(), {
      sessionId: c.session.session.id, locationId, effectiveFrom: body.effective_from,
      shifts: body.shifts as readonly CalendarShiftInput[], expectedVersion: Number(body.expected_version)
    }));
  } catch (e) { return failure(e); }
}

/** PUT changes the people needed for one shift on one day (staff_needed null puts the pattern value back). */
export async function calendarDayNeedRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || !keysAre(body, 'date,position,reason,staff_needed') || typeof body.date !== 'string' || !isoDate.test(body.date) ||
      !Number.isSafeInteger(body.position) || (body.staff_needed !== null && !Number.isSafeInteger(body.staff_needed)) ||
      (body.reason !== null && typeof body.reason !== 'string')) return error('INVALID_REQUEST', 400);
  try {
    return response(await setCalendarDayNeed(policyPool(), {
      sessionId: c.session.session.id, locationId, date: body.date, position: Number(body.position),
      staffNeeded: body.staff_needed === null ? null : Number(body.staff_needed), reason: body.reason as string | null
    }));
  } catch (e) { return failure(e); }
}

/** GET ?from=&through= (at most 93 days): each day's shifts with every spot's published person and pending draft. */
export async function calendarListGET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  const query = new URL(request.url).searchParams;
  const from = query.get('from'), through = query.get('through');
  if ([...query.keys()].some(key => key !== 'from' && key !== 'through') || from === null || through === null ||
      !isoDate.test(from) || !isoDate.test(through)) return error('INVALID_REQUEST', 400);
  try { return response(await listCalendar(policyPool(), { sessionId: c.session.session.id, locationId, fromDate: from, throughDate: through })); }
  catch (e) { return failure(e); }
}

/** PUT puts a person in a spot as a draft (employee_location_assignment_id null empties the spot). */
export async function calendarDraftRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || !keysAre(body, 'date,employee_location_assignment_id,position,spot') || typeof body.date !== 'string' ||
      !isoDate.test(body.date) || !Number.isSafeInteger(body.position) || !Number.isSafeInteger(body.spot) ||
      (body.employee_location_assignment_id !== null && uuidString(body.employee_location_assignment_id) === null)) return error('INVALID_REQUEST', 400);
  try {
    return response(await saveCalendarDraft(policyPool(), {
      sessionId: c.session.session.id, locationId, date: body.date, position: Number(body.position), spot: Number(body.spot),
      employeeLocationAssignmentId: body.employee_location_assignment_id as string | null
    }));
  } catch (e) { return failure(e); }
}

/** POST throws away one spot's draft (position and spot given) or every draft from `from` to `through`. */
export async function calendarDiscardRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || !keysAre(body, 'from,position,spot,through') || typeof body.from !== 'string' || typeof body.through !== 'string' ||
      !isoDate.test(body.from) || !isoDate.test(body.through) ||
      (body.position !== null && !Number.isSafeInteger(body.position)) || (body.spot !== null && !Number.isSafeInteger(body.spot))) return error('INVALID_REQUEST', 400);
  try {
    return response(await discardCalendarDrafts(policyPool(), {
      sessionId: c.session.session.id, locationId, fromDate: body.from, throughDate: body.through,
      position: body.position === null ? null : Number(body.position), spot: body.spot === null ? null : Number(body.spot)
    }));
  } catch (e) { return failure(e); }
}

/**
 * POST publishes drafts (items null = all). A double-booking comes back as status "review_required" with
 * HTTP 200 and nothing written; send it again with acknowledge_overlaps true (and a new idempotency key).
 */
export async function calendarPublishRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  const key = idempotencyKey(request);
  if (key === null || !posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  const items = record(body) ? body.items : undefined;
  if (!record(body) || !keysAre(body, 'acknowledge_overlaps,items') || typeof body.acknowledge_overlaps !== 'boolean' ||
      !(items === null || (Array.isArray(items) && items.length >= 1 && items.length <= 1000 &&
        items.every(i => record(i) && keysAre(i, 'date,position,spot') && typeof i.date === 'string' && isoDate.test(i.date) &&
          Number.isSafeInteger(i.position) && Number.isSafeInteger(i.spot))))) return error('INVALID_REQUEST', 400);
  try {
    return response(await publishCalendar(policyPool(), {
      sessionId: c.session.session.id, locationId, idempotencyKey: key, acknowledgeOverlaps: body.acknowledge_overlaps,
      items: items === null ? null : (items as { date: string; position: number; spot: number }[])
    }));
  } catch (e) { return failure(e); }
}

/** POST takes a person off one published shift: { assignment_id, expected_version, reason }. */
export async function calendarRemoveShiftRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  const key = idempotencyKey(request);
  if (key === null || !posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || !keysAre(body, 'assignment_id,expected_version,reason') || typeof body.assignment_id !== 'string' ||
      uuidString(body.assignment_id) === null || !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 1 ||
      typeof body.reason !== 'string' || body.reason.length > 500) return error('INVALID_REQUEST', 400);
  try {
    return response(await removeShiftAssignment(policyPool(), {
      sessionId: c.session.session.id, locationId, assignmentId: body.assignment_id,
      expectedVersion: Number(body.expected_version), reason: body.reason, idempotencyKey: key
    }));
  } catch (e) {
    if (['BM409', '40001'].includes(databaseErrorCode(e))) return error('STATE_CONFLICT', 409, 'This shift changed since you opened it. Refresh and try again.');
    return failure(e);
  }
}

const localMinute = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u.test(value);

/**
 * POST splits one published shift between its person and someone who covers the start, middle or end:
 * { assignment_id, expected_version, cover_employee_location_id, cover_start, cover_end, reason } (location time).
 */
export async function calendarSplitShiftRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  const key = idempotencyKey(request);
  if (key === null || !posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || !keysAre(body, 'assignment_id,cover_employee_location_id,cover_end,cover_start,expected_version,reason') ||
      typeof body.assignment_id !== 'string' || uuidString(body.assignment_id) === null ||
      typeof body.cover_employee_location_id !== 'string' || uuidString(body.cover_employee_location_id) === null ||
      !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 1 ||
      !localMinute(body.cover_start) || !localMinute(body.cover_end) ||
      typeof body.reason !== 'string' || body.reason.trim().length === 0 || body.reason.length > 500) return error('INVALID_REQUEST', 400);
  try {
    return response(await splitShift(policyPool(), {
      sessionId: c.session.session.id, locationId, assignmentId: body.assignment_id, expectedVersion: Number(body.expected_version),
      coverEmployeeLocationId: body.cover_employee_location_id, coverStart: body.cover_start, coverEnd: body.cover_end,
      reason: body.reason, idempotencyKey: key
    }));
  } catch (e) {
    if (databaseErrorCode(e) === 'BM409' && e instanceof Error) return error('STATE_CONFLICT', 409, e.message.startsWith('the shift changed') ? 'This shift changed since you opened it. Refresh and try again.' : e.message);
    return failure(e);
  }
}

/** POST puts a split shift back together for its main person: { split_id, expected_version }. */
export async function calendarUndoSplitRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  const key = idempotencyKey(request);
  if (key === null || !posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || !keysAre(body, 'expected_version,split_id') || typeof body.split_id !== 'string' || uuidString(body.split_id) === null ||
      !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 1) return error('INVALID_REQUEST', 400);
  try {
    return response(await undoShiftSplit(policyPool(), {
      sessionId: c.session.session.id, locationId, splitId: body.split_id, expectedVersion: Number(body.expected_version), idempotencyKey: key
    }));
  } catch (e) {
    if (databaseErrorCode(e) === 'BM409' && e instanceof Error) return error('STATE_CONFLICT', 409, e.message.startsWith('the split changed') ? 'This split changed since you opened it. Refresh and try again.' : e.message);
    return failure(e);
  }
}

/** POST ends an extra work record: { record_id, expected_version } (owner or partner). */
export async function endDuplicateRecordRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  const key = idempotencyKey(request);
  if (key === null || !posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || !keysAre(body, 'expected_version,record_id') || typeof body.record_id !== 'string' ||
      uuidString(body.record_id) === null || !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 1) return error('INVALID_REQUEST', 400);
  try {
    return response(await endDuplicateLocationRecord(policyPool(), {
      sessionId: c.session.session.id, locationId, recordId: body.record_id, expectedVersion: Number(body.expected_version), idempotencyKey: key
    }));
  } catch (e) {
    if (['BM409', '40001'].includes(databaseErrorCode(e))) return error('STATE_CONFLICT', 409, 'This work record changed since you opened it. Refresh and try again.');
    return failure(e);
  }
}

/** POST copies a source range (up to 14 days) into drafts on later dates, repeated up to 13 times. */
export async function calendarCopyRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || !keysAre(body, 'repeat,source_days,source_from,target_from') || typeof body.source_from !== 'string' ||
      typeof body.target_from !== 'string' || !isoDate.test(body.source_from) || !isoDate.test(body.target_from) ||
      !Number.isSafeInteger(body.source_days) || !Number.isSafeInteger(body.repeat)) return error('INVALID_REQUEST', 400);
  try {
    return response(await copyCalendarDrafts(policyPool(), {
      sessionId: c.session.session.id, locationId, sourceFrom: body.source_from, sourceDays: Number(body.source_days),
      targetFrom: body.target_from, repeat: Number(body.repeat)
    }));
  } catch (e) { return failure(e); }
}

/** GET lists live and upcoming shifts not in a calendar spot; POST { assignment_ids } removes them (owner or partner). */
export async function outsideCalendarListRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  try {
    return response(await listShiftsOutsideCalendar(policyPool(), { sessionId: c.session.session.id, locationId }));
  } catch (e) { return failure(e); }
}

export async function outsideCalendarRemoveRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  const key = idempotencyKey(request);
  if (key === null || !posJsonRequest(request)) return error('INVALID_REQUEST', 400);
  const body = await readPosJson(request).catch(() => null);
  if (!record(body) || !keysAre(body, 'assignment_ids') || !Array.isArray(body.assignment_ids) || body.assignment_ids.length === 0 ||
      body.assignment_ids.length > 500 || !body.assignment_ids.every((id: unknown) => typeof id === 'string' && uuidString(id) !== null)) {
    return error('INVALID_REQUEST', 400);
  }
  try {
    return response(await removeShiftsOutsideCalendar(policyPool(), {
      sessionId: c.session.session.id, locationId, assignmentIds: body.assignment_ids as string[], idempotencyKey: key
    }));
  } catch (e) {
    if (['BM409', '40001'].includes(databaseErrorCode(e))) return error('STATE_CONFLICT', 409, 'The schedule changed. Refresh and try again.');
    return failure(e);
  }
}

/** GET reads the automatic "copy last week" switch; PUT { enabled } turns it on or off for this location. */
export async function calendarAutocopyRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return error('NOT_FOUND', 404);
  const c = await current(request, locationId); if (c instanceof Response) return c;
  try {
    if (request.method === 'GET') return response(await readCalendarAutocopy(policyPool(), { sessionId: c.session.session.id, locationId }));
    if (!posJsonRequest(request)) return error('INVALID_REQUEST', 400);
    const body = await readPosJson(request).catch(() => null);
    if (!record(body) || !keysAre(body, 'enabled') || typeof body.enabled !== 'boolean') return error('INVALID_REQUEST', 400);
    return response(await setCalendarAutocopy(policyPool(), { sessionId: c.session.session.id, locationId, enabled: body.enabled }));
  } catch (e) { return failure(e); }
}
