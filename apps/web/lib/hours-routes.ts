import { databaseErrorCode, readClockHistory, readHoursRequests, readMyHours, readTeamHours, saveHoursSettings } from "@bm/database";
import { randomUUID } from "node:crypto";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

/** Hours redesign (owner, 14 Nov 2026): the team week, my week, and a location's Hours settings. Migration 141. */
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "Hours are unavailable right now.") => success({ code, request_id: randomUUID(), message }, status);
const invalid = () => error("INVALID_REQUEST", 400, "Check the values and try again.");
const isMonday = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).getUTCDay() === 1;
const minutes = (value: unknown, max: number): value is number => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= max;

function refused(value: unknown): Response {
  const code = databaseErrorCode(value);
  if (code === "BM403" || code === "42501") return error("FORBIDDEN", 403, "Only the owner, or a manager allowed to change settings here, can change this.");
  if (code === "BM404") return error("NOT_FOUND", 404, "Team hours are not available for you here.");
  if (["BM409", "40001", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Someone else changed these settings. Reload and try again.");
  if (["BM422", "22003", "22007", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the values and try again.");
  return error("UNAVAILABLE", 503);
}

async function context(request: Request, mutation: boolean, bucket: "workforce.hours.read" | "workforce.hours.requests.read" = "workforce.hours.read") {
  if (!(mutation ? requireSameOrigin(request) : requireSameOriginRead(request))) return error("FORBIDDEN", 403);
  const value = await authenticatedContext().catch(() => undefined);
  if (value === undefined) return error("UNAVAILABLE", 503);
  if (value === null) return error("UNAUTHENTICATED", 401);
  if (value.policy.tenantId === undefined || (value.policy.supportGrantId ?? null) !== null) return error("NOT_FOUND", 404);
  const limited = mutation
    ? consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation: "workforce.hours.settings" })
    : consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, sessionId: value.session.session.id,
        supportGrantId: null, locationId: "00000000-0000-0000-0000-000000000000", operation: bucket });
  if (!limited.allowed) return error("RATE_LIMITED", 429);
  return { sessionId: value.session.session.id };
}

/** GET /api/v1/hours/team?week=YYYY-MM-DD (a Monday)[&location=uuid] */
export async function teamHoursGET(request: Request) {
  const ctx = await context(request, false); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, week = query.get("week"), raw = query.get("location");
  const location = raw === null || raw === "" ? null : uuidString(raw);
  if (!isMonday(week) || (raw !== null && raw !== "" && location === null) || [...query.keys()].some((key) => !["week", "location"].includes(key))) return invalid();
  try { return success(await readTeamHours(policyPool(), { sessionId: ctx.sessionId, locationId: location, weekStart: week })); }
  catch (e) { return refused(e); }
}

/** GET /api/v1/hours/requests?since=YYYY-MM-DD[&location=uuid]: waiting extra-time requests and those decided since the date,
 * with names, what is already clocked and who decided (owner, 18 Dec 2026; migration 273). Its own read allowance. */
export async function hoursRequestsGET(request: Request) {
  const ctx = await context(request, false, "workforce.hours.requests.read"); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, since = query.get("since"), raw = query.get("location");
  const location = raw === null || raw === "" ? null : uuidString(raw);
  const validDate = typeof since === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(since) && !Number.isNaN(Date.parse(`${since}T00:00:00Z`));
  if (!validDate || (raw !== null && raw !== "" && location === null) || [...query.keys()].some((key) => !["since", "location"].includes(key))) return invalid();
  try { return success(await readHoursRequests(policyPool(), { sessionId: ctx.sessionId, locationId: location, decidedSince: since })); }
  catch (e) { return refused(e); }
}

/** GET /api/v1/hours/clock-history?from=YYYY-MM-DD&through=YYYY-MM-DD[&location=uuid]: each clock with when it was pressed, later
 * starts and discards (owner, 23 Dec 2026; migration 282). At most 62 days. */
export async function clockHistoryGET(request: Request) {
  const ctx = await context(request, false, "workforce.hours.requests.read"); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, from = query.get("from"), through = query.get("through"), raw = query.get("location");
  const location = raw === null || raw === "" ? null : uuidString(raw);
  const date = (value: string | null): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
  if (!date(from) || !date(through) || (raw !== null && raw !== "" && location === null) || [...query.keys()].some((key) => !["from", "through", "location"].includes(key))) return invalid();
  try { return success(await readClockHistory(policyPool(), { sessionId: ctx.sessionId, locationId: location, from, through })); }
  catch (e) { return refused(e); }
}

/** GET /api/v1/me/hours?week=YYYY-MM-DD (a Monday) */
export async function myHoursGET(request: Request) {
  const ctx = await context(request, false); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, week = query.get("week");
  if (!isMonday(week) || [...query.keys()].some((key) => key !== "week")) return invalid();
  try { return success(await readMyHours(policyPool(), { sessionId: ctx.sessionId, weekStart: week })); }
  catch (e) { return refused(e); }
}

/** POST /api/v1/locations/:id/hours-settings { on_time_minutes, clock_in_reminder_minutes, clock_out_reminder_minutes, expected_version } */
export async function hoursSettingsPOST(request: Request, route: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await route.params;
  if (uuidString(locationId) === null) return error("NOT_FOUND", 404);
  const ctx = await context(request, true); if (ctx instanceof Response) return ctx;
  if (!posJsonRequest(request)) return invalid();
  const body = await readPosJson(request).catch(() => null) as Record<string, unknown> | null;
  if (body === null || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).sort().join(",") !== "clock_in_reminder_minutes,clock_out_reminder_minutes,expected_version,on_time_minutes" ||
      !minutes(body.on_time_minutes, 60) || !minutes(body.clock_in_reminder_minutes, 120) || !minutes(body.clock_out_reminder_minutes, 120) ||
      !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 0) return invalid();
  try {
    return success(await saveHoursSettings(policyPool(), { sessionId: ctx.sessionId, locationId, onTimeMinutes: Number(body.on_time_minutes),
      clockInReminderMinutes: Number(body.clock_in_reminder_minutes), clockOutReminderMinutes: Number(body.clock_out_reminder_minutes),
      expectedVersion: Number(body.expected_version) }));
  } catch (e) { return refused(e); }
}
