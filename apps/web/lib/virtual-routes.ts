import {
  askAutoClockDay, checkAutoClockWeek, createVirtualEmployee, databaseErrorCode, databaseErrorConstraint, decideAutoClockAsk, deleteVirtualEmployee, isPasskeyStepUp, listAutoClockAsks,
  listVirtualEmployees, PASSKEY_STEP_UP_MESSAGE, readAutoClock, readMyAutoClock, readVirtualRights, readVirtualSummary, saveVirtualEmployee, setAutoClock, setAutoClockDay, setVirtualRights, virtualRights,
  type AutoDayChange, type VirtualRight, type VirtualStoreInput
} from "@bm/database";
import { randomUUID } from "node:crypto";
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

/** Virtual employees and automatic clock in and out (owner, 31 Dec 2026, migration 291). */
/** Next gives a route without a dynamic part no params at all. */
type Params = { params: Promise<{ employeeId?: string; locationId?: string; membershipId?: string; shiftId?: string; askId?: string } | undefined> };
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "This isn’t available right now. Try again.") => success({ code, request_id: randomUUID(), message }, status);
const invalid = () => error("INVALID_REQUEST", 400, "Check the values and try again.");
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value: object, expected: string) => Object.keys(value).sort().join(",") === expected;
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const isDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const isInstant = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/u.test(value) && !Number.isNaN(Date.parse(value));
const isVersion = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 1;

function stores(value: unknown): VirtualStoreInput[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) return null;
  const out: VirtualStoreInput[] = [];
  for (const item of value) {
    const id = record(item) && keys(item, "hourly_rate,location_id") && typeof item.location_id === "string" ? uuidString(item.location_id) : null;
    if (id === null || !record(item) || typeof item.hourly_rate !== "number" || !Number.isFinite(item.hourly_rate) || item.hourly_rate < 0 || item.hourly_rate >= 100_000) return null;
    out.push({ location_id: id, hourly_rate: item.hourly_rate });
  }
  return out;
}

function refused(value: unknown): Response {
  if (isPasskeyStepUp(value)) return error("PASSKEY_REQUIRED", 403, PASSKEY_STEP_UP_MESSAGE);
  const detail = record(value) && typeof value.detail === "string" ? value.detail : undefined;
  const plain: Record<string, [number, string]> = {
    virtual_name: [422, "Enter the first and last name."],
    virtual_stores: [422, "Pick at least one store."],
    virtual_rate: [422, "Enter an hourly rate from 0 to 99,999 for each store."],
    virtual_start: [422, "The start must be today or later."],
    virtual_version: [409, "Someone changed this just now. Reload and try again."],
    virtual_access: [404, "This isn’t available for you here."],
    virtual_owner_only: [403, "Only the owner or a partner can do this."],
    virtual_shift_running: [409, `A shift is running${detail === undefined ? "" : ` until ${detail}`}. Try again after it ends, or take the person off the schedule from tomorrow.`],
    virtual_hours_right: [403, "You can’t change this person’s hours. Ask the owner."],
    pay_rate_closed_month: [409, `${detail ?? "That month"} is closed. The owner must reopen it before the rate can change.`],
    pay_closed_month_effect: [409, "That month is closed. The owner must reopen it before hours can change."],
    auto_clock_virtual: [422, "Virtual employees are always counted from the schedule."],
    auto_clock_not_here: [409, "This day isn’t counted from the schedule. Fix the clock time instead."],
    auto_clock_not_started: [422, "This shift hasn’t started yet. Change it on the schedule."],
    auto_clock_times: [422, "Check the times. They must be over already and overlap the shift."],
    auto_clock_window: [403, "The time to change this day is over. Ask the owner."],
    auto_clock_own_day: [403, "Someone else must decide about your own day."],
    auto_clock_reason: [422, "Say what was different."],
    auto_clock_asked: [409, "You already asked to change this day."],
    auto_clock_decided: [409, "Someone already decided this. Reload to see it."]
  };
  const constraint = databaseErrorConstraint(value), hit = constraint === undefined ? undefined : plain[constraint];
  if (hit) return error(hit[0] === 409 ? "STATE_CONFLICT" : hit[0] === 404 ? "NOT_FOUND" : hit[0] === 403 ? "FORBIDDEN" : "INVALID_FIELDS", hit[0], hit[1]);
  const code = databaseErrorCode(value);
  if (code === "BM403") return error("FORBIDDEN", 403, "You can’t change this. The time to change it may be over; ask the owner.");
  if (["BM404", "42501", "23503"].includes(code)) return error("NOT_FOUND", 404, "This isn’t available for you here.");
  if (["BM409", "40001", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Someone changed this just now. Reload and try again.");
  if (["BM422", "22003", "22007", "22008", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the values and try again.");
  return error("UNAVAILABLE", 503);
}

type Area = "people.virtual" | "workforce.auto_clock";
async function context(request: Request, params: Params["params"], write: boolean, area: Area) {
  if (!(write ? requireSameOrigin(request) : requireSameOriginRead(request))) return error("FORBIDDEN", 403);
  const value = await authenticatedContext().catch(() => undefined);
  if (value === undefined) return error("UNAVAILABLE", 503);
  if (value === null) return error("UNAUTHENTICATED", 401);
  if (value.policy.tenantId === undefined || value.policy.supportGrantId !== undefined) return error("NOT_FOUND", 404);
  const raw = (await params) ?? {}, ids = { employeeId: "", locationId: "", membershipId: "", shiftId: "", askId: "" };
  for (const name of Object.keys(ids) as (keyof typeof ids)[]) {
    const given = raw[name]; if (given === undefined) continue;
    const id = uuidString(given); if (id === null) return error("NOT_FOUND", 404);
    ids[name] = id;
  }
  const limited = write
    ? consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation: `${area}.write` })
    : consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, sessionId: value.session.session.id, supportGrantId: null,
        locationId: new URL(request.url).pathname, operation: `${area}.read` });
  if (!limited.allowed) return error("RATE_LIMITED", 429, "Too many changes in a minute. Wait a moment and try again.");
  return { sessionId: value.session.session.id, ...ids };
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (!posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null);
  return record(value) ? value : null;
}

/** GET: the virtual employees of the stores this person runs, and what they may do there. */
export async function virtualEmployeesGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false, "people.virtual"); if (ctx instanceof Response) return ctx;
  try { return success(await listVirtualEmployees(policyPool(), ctx)); } catch (e) { return refused(e); }
}
/** POST { first_name, last_name, starts_on, stores: [{ location_id, hourly_rate }] }: add a virtual employee. Needs a recent passkey sign-in. */
export async function virtualEmployeesPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params, true, "people.virtual"); if (ctx instanceof Response) return ctx;
  const input = await body(request), list = input === null ? null : stores(input.stores);
  if (input === null || list === null || !keys(input, "first_name,last_name,starts_on,stores") || !text(input.first_name, 60) || !text(input.last_name, 60) || !isDate(input.starts_on)) return invalid();
  try { return success(await createVirtualEmployee(policyPool(), { sessionId: ctx.sessionId, firstName: input.first_name, lastName: input.last_name, startsOn: input.starts_on, stores: list }), 201); }
  catch (e) { return refused(e); }
}
/** GET: one virtual employee's week at each store, and what deleting would leave. */
export async function virtualEmployeeGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false, "people.virtual"); if (ctx instanceof Response) return ctx;
  try { return success(await readVirtualSummary(policyPool(), { sessionId: ctx.sessionId, id: ctx.employeeId })); } catch (e) { return refused(e); }
}
/** PUT { expected_version, first_name, last_name, stores }: name, stores and rates. A new rate starts today and needs a recent passkey sign-in. */
export async function virtualEmployeePUT(request: Request, { params }: Params) {
  const ctx = await context(request, params, true, "people.virtual"); if (ctx instanceof Response) return ctx;
  const input = await body(request), list = input === null ? null : stores(input.stores);
  if (input === null || list === null || !keys(input, "expected_version,first_name,last_name,stores") || !isVersion(input.expected_version) || !text(input.first_name, 60) || !text(input.last_name, 60)) return invalid();
  try { return success(await saveVirtualEmployee(policyPool(), { sessionId: ctx.sessionId, id: ctx.employeeId, expectedVersion: input.expected_version, firstName: input.first_name, lastName: input.last_name, stores: list })); }
  catch (e) { return refused(e); }
}
/** POST { expected_version }: delete a virtual employee (owner and partners). Hours, pay and what is still due stay. */
export async function virtualEmployeeDeletePOST(request: Request, { params }: Params) {
  const ctx = await context(request, params, true, "people.virtual"); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "expected_version") || !isVersion(input.expected_version)) return invalid();
  try { return success(await deleteVirtualEmployee(policyPool(), { sessionId: ctx.sessionId, id: ctx.employeeId, expectedVersion: input.expected_version })); } catch (e) { return refused(e); }
}
/** GET: what a manager may do with virtual employees at this store. */
export async function virtualRightsGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false, "people.virtual"); if (ctx instanceof Response) return ctx;
  try { return success(await readVirtualRights(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, membershipId: ctx.membershipId })); } catch (e) { return refused(e); }
}
/** PUT { rights: ["add"|"edit"|"hours"|"shifts"] }: owner and partners. An empty list switches it off. Needs a recent passkey sign-in. */
export async function virtualRightsPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params, true, "people.virtual"); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "rights") || !Array.isArray(input.rights) || input.rights.length > 4 || !input.rights.every((item) => (virtualRights as readonly unknown[]).includes(item))) return invalid();
  try { return success(await setVirtualRights(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, membershipId: ctx.membershipId, rights: input.rights as VirtualRight[] })); } catch (e) { return refused(e); }
}
/** GET: automatic clock in and out at this store, for the whole store and person by person (owner and partners). */
export async function autoClockGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false, "workforce.auto_clock"); if (ctx instanceof Response) return ctx;
  try { return success(await readAutoClock(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId })); } catch (e) { return refused(e); }
}
/** PUT { employee_location_id|null, on }: switch one person, or everyone at the store (null). It decides shifts that start afterwards. */
export async function autoClockPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params, true, "workforce.auto_clock"); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "employee_location_id,on") || typeof input.on !== "boolean") return invalid();
  const person = input.employee_location_id === null ? null : typeof input.employee_location_id === "string" ? uuidString(input.employee_location_id) : null;
  if (input.employee_location_id !== null && person === null) return invalid();
  try { return success(await setAutoClock(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, employeeLocationId: person, on: input.on })); } catch (e) { return refused(e); }
}
const dayBody = (input: Record<string, unknown>) => (input.what === "times" ? isInstant(input.starts_at) && isInstant(input.ends_at) : input.starts_at === null && input.ends_at === null);
/** PUT { what: "scheduled"|"times"|"absent", starts_at, ends_at, reason } with an idempotency-key header: change a day counted from the schedule. */
export async function autoClockDayPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params, true, "workforce.auto_clock"); if (ctx instanceof Response) return ctx;
  const key = idempotencyKey(request), input = await body(request);
  if (key === null || input === null || !keys(input, "ends_at,reason,starts_at,what") || !(input.what === "scheduled" || input.what === "times" || input.what === "absent") || !dayBody(input)
    || !(input.reason === null || text(input.reason, 500))) return invalid();
  try { return success(await setAutoClockDay(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, shiftId: ctx.shiftId, what: input.what as AutoDayChange,
    startsAt: input.starts_at as string | null, endsAt: input.ends_at as string | null, reason: input.reason, key })); } catch (e) { return refused(e); }
}
/** GET: the stores where my hours come from the schedule, and what I asked to change. */
export async function myAutoClockGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false, "workforce.auto_clock"); if (ctx instanceof Response) return ctx;
  try { return success(await readMyAutoClock(policyPool(), ctx)); } catch (e) { return refused(e); }
}
/** POST { what: "times"|"absent", starts_at, ends_at, reason }: ask to change my own day. A manager or the owner decides. */
export async function myAutoClockAskPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params, true, "workforce.auto_clock"); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "ends_at,reason,starts_at,what") || !(input.what === "times" || input.what === "absent") || !dayBody(input) || !text(input.reason, 500)) return invalid();
  try { return success(await askAutoClockDay(policyPool(), { sessionId: ctx.sessionId, shiftId: ctx.shiftId, what: input.what, startsAt: input.starts_at as string | null, endsAt: input.ends_at as string | null, reason: input.reason }), 201); }
  catch (e) { return refused(e); }
}
/** GET [?location=uuid]: waiting requests to change a day counted from the schedule. */
export async function autoClockAsksGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false, "workforce.auto_clock"); if (ctx instanceof Response) return ctx;
  const raw = new URL(request.url).searchParams.get("location"), location = raw === null || raw === "" ? null : uuidString(raw);
  if (raw !== null && raw !== "" && location === null) return invalid();
  try { return success(await listAutoClockAsks(policyPool(), { sessionId: ctx.sessionId, locationId: location })); } catch (e) { return refused(e); }
}
/** POST { approve }: decide a request. */
export async function autoClockAskPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params, true, "workforce.auto_clock"); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "approve") || typeof input.approve !== "boolean") return invalid();
  try { return success(await decideAutoClockAsk(policyPool(), { sessionId: ctx.sessionId, askId: ctx.askId, approve: input.approve })); } catch (e) { return refused(e); }
}
/** POST { week }: last week's automatic hours at this store look right (owner and partners). */
export async function autoClockWeekPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params, true, "workforce.auto_clock"); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "week") || !isDate(input.week)) return invalid();
  try { return success(await checkAutoClockWeek(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, week: input.week })); } catch (e) { return refused(e); }
}
