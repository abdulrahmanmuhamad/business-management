import { createGuest, databaseErrorCode, databaseErrorConstraint, endGuest, listGuests, readGuestSchedule, readMyGuestAccess, setGuestDays, type GuestDayInput } from "@bm/database";
import { randomUUID } from "node:crypto";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

/** Guest employees (owner, 15 Nov 2026). Routes under /api/v1/locations/{id}/guests and /api/v1/me/guest. */
type Params = { params: Promise<{ locationId: string; guestId?: string }> };
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "Guests are unavailable right now.") => success({ code, request_id: randomUUID(), message }, status);
const DATE = /^\d{4}-\d{2}-\d{2}$/u, TIME = /^([01]\d|2[0-3]):[0-5]\d$/u;
const isDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const invalid = () => error("INVALID_REQUEST", 400, "Check the values and try again.");
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value: object, expected: string) => Object.keys(value).sort().join(",") === expected;
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max;

/** Days: [{date, start, end}] with start/end "HH:MM" or both null (whole day). */
function days(value: unknown): GuestDayInput[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 62) return null;
  const out: GuestDayInput[] = [];
  for (const item of value) {
    if (!record(item) || !keys(item, "date,end,start") || !isDate(item.date)) return null;
    const whole = item.start === null && item.end === null;
    if (!whole && !(typeof item.start === "string" && TIME.test(item.start) && typeof item.end === "string" && TIME.test(item.end))) return null;
    out.push({ date: item.date, start: whole ? null : item.start as string, end: whole ? null : item.end as string });
  }
  return out;
}

function refused(value: unknown): Response {
  const plain: Record<string, [number, string]> = {
    guest_period: [422, "Pick a period of up to 3 months and at least one work day."],
    guest_day: [422, "A work day is not valid. Check its hours."],
    guest_day_outside: [422, "Work days must be inside the period."],
    guest_day_twice: [422, "A day is picked twice."],
    guest_day_started: [422, "A day that has started cannot be changed or taken off."],
    guest_past: [422, "The period cannot start in the past, and the last work day must still be ahead."],
    guest_name: [422, "Enter the first and last name."],
    guest_email: [422, "Enter a valid email."],
    guest_rate: [422, "Enter an hourly rate from 0 to 99,999."],
    guest_open: [409, "This person already has guest access. Change their days instead."],
    guest_team_member: [409, "This email already belongs to someone on your team."],
    guest_ended: [422, "This guest access has ended. Add them again instead."],
    guest_version: [409, "Someone changed this just now. Reload and try again."],
    guest_access: [404, "Guests are unavailable here."]
  };
  const constraint = databaseErrorConstraint(value), hit = constraint === undefined ? undefined : plain[constraint];
  if (hit) return error(hit[0] === 409 ? "STATE_CONFLICT" : hit[0] === 404 ? "NOT_FOUND" : "INVALID_FIELDS", hit[0], hit[1]);
  const code = databaseErrorCode(value);
  if (["BM404", "BM403", "42501", "23503"].includes(code)) return error("NOT_FOUND", 404, "Guests are unavailable here.");
  if (["BM409", "40001", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Someone changed this just now. Reload and try again.");
  if (["BM422", "22003", "22007", "22008", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the values and try again.");
  return error("UNAVAILABLE", 503);
}

async function session(request: Request, write: boolean) {
  if (!(write ? requireSameOrigin(request) : requireSameOriginRead(request))) return error("FORBIDDEN", 403);
  const value = await authenticatedContext().catch(() => undefined);
  if (value === undefined) return error("UNAVAILABLE", 503);
  if (value === null) return error("UNAUTHENTICATED", 401);
  if (value.policy.supportGrantId !== undefined) return error("NOT_FOUND", 404);
  const limited = write
    ? consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId ?? "none", operation: "guests.write" })
    : consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId ?? "none", sessionId: value.session.session.id,
        supportGrantId: null, locationId: new URL(request.url).pathname, operation: "guests.read" });
  if (!limited.allowed) return error("RATE_LIMITED", 429);
  return value;
}
async function context(request: Request, params: Params["params"], write: boolean) {
  const value = await session(request, write); if (value instanceof Response) return value;
  const raw = await params, locationId = uuidString(raw.locationId), guestId = raw.guestId === undefined ? undefined : uuidString(raw.guestId);
  if (locationId === null || guestId === null) return error("NOT_FOUND", 404);
  if (value.policy.tenantId === undefined || !value.policy.locations.some((item) => item.locationId === locationId)) return error("NOT_FOUND", 404);
  return { sessionId: value.session.session.id, locationId, guestId };
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (!posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null);
  return record(value) ? value : null;
}

/** GET: the location's guests (owners, partners, managers of the location). */
export async function guestsGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false); if (ctx instanceof Response) return ctx;
  try { return success(await listGuests(policyPool(), ctx)); } catch (e) { return refused(e); }
}

/** POST { first_name, last_name, email, period_from, period_to, days, hourly_rate|null }: add a guest. */
export async function guestsPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params, true); if (ctx instanceof Response) return ctx;
  const input = await body(request), list = input === null ? null : days(input.days);
  if (input === null || list === null || !keys(input, "days,email,first_name,hourly_rate,last_name,period_from,period_to")
    || !text(input.first_name, 60) || !text(input.last_name, 60) || !text(input.email, 254) || !isDate(input.period_from) || !isDate(input.period_to)
    || !(input.hourly_rate === null || (typeof input.hourly_rate === "number" && Number.isFinite(input.hourly_rate) && input.hourly_rate >= 0 && input.hourly_rate < 100_000))) return invalid();
  try {
    const created = await createGuest(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, firstName: input.first_name, lastName: input.last_name,
      email: input.email, periodFrom: input.period_from, periodTo: input.period_to, days: list, hourlyRate: input.hourly_rate as number | null });
    return success({ id: created.id, status: created.status, ends_at: created.ends_at,
      invite_url: created.secret === null ? null : `/enroll#token=${encodeURIComponent(created.secret)}` }, 201);
  } catch (e) { return refused(e); }
}

/** PUT { expected_version, period_from, period_to, days }: change the work days (and so the end). */
export async function guestDaysPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params, true); if (ctx instanceof Response) return ctx;
  const input = await body(request), list = input === null ? null : days(input.days);
  if (ctx.guestId === undefined || input === null || list === null || !keys(input, "days,expected_version,period_from,period_to")
    || typeof input.expected_version !== "number" || !Number.isSafeInteger(input.expected_version) || !isDate(input.period_from) || !isDate(input.period_to)) return invalid();
  try { return success(await setGuestDays(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, guestId: ctx.guestId,
    expectedVersion: input.expected_version, periodFrom: input.period_from, periodTo: input.period_to, days: list })); }
  catch (e) { return refused(e); }
}

/** POST (empty body): end the guest's access now. */
export async function guestEndPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params, true); if (ctx instanceof Response) return ctx;
  if (ctx.guestId === undefined) return invalid();
  try { return success(await endGuest(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, guestId: ctx.guestId })); }
  catch (e) { return refused(e); }
}

/** GET ?from=YYYY-MM-DD&through=YYYY-MM-DD: guest work days for the schedule (anyone at the location). */
export async function guestScheduleGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, from = query.get("from"), through = query.get("through");
  if (!isDate(from) || !isDate(through)) return invalid();
  try { return success(await readGuestSchedule(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, from, through })); }
  catch (e) { return refused(e); }
}

/** GET /api/v1/me/guest: the signed-in person's own guest access (or the one that ended last). */
export async function myGuestGET(request: Request) {
  const value = await session(request, false); if (value instanceof Response) return value;
  try { return success(await readMyGuestAccess(policyPool(), value.session.session.id)); } catch { return success({ guest: null }); }
}
