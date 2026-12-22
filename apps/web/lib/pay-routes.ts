import { payClosedMonthMessage } from "./month-closed";
import { isPasskeyStepUp, PASSKEY_STEP_UP_MESSAGE,
  databaseErrorCode, databaseErrorConstraint, decideAdvance, readMyPay, readPayAdvances, readPayPerson, readPaySettings, readTeamPay,
  readPayPeriodsForOperations, readPayRangeQuote, recordAdvancePaidBack, recordPay, recordPayFromOperations, recordPayRange, savePaySettings, setPayRate, setPaySchedule, type PayFrequency, type PayMode
} from "@bm/database";
import { randomUUID } from "node:crypto";
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";
import { fieldMessage, fieldProblems, type FieldRule } from "./field-checks";

/** Pay redesign (owner, 14 Nov 2026), migration 142. Routes under /api/v1/pay and /api/v1/locations/:id/pay-settings. */
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "Pay is unavailable right now.", fields?: Readonly<Record<string, string>>) =>
  success({ code, request_id: randomUUID(), message, ...(fields !== undefined && Object.keys(fields).length > 0 ? { fields } : {}) }, status);
const invalid = () => error("INVALID_REQUEST", 400, "Check the values and try again.");
/** FX-02: a refusal that names the fields; 400 with the problems, so the form marks them. */
const invalidFields = (problems: Readonly<Record<string, string>>) => Object.keys(problems).length === 0 ? null : error("INVALID_REQUEST", 400, fieldMessage(problems), problems);
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const isDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const isId = (value: unknown): value is string => typeof value === "string" && uuidString(value) !== null;
const minor = (value: unknown): value is string => typeof value === "string" && /^\d{1,13}$/u.test(value);
const frequencies: readonly PayFrequency[] = ["weekly", "biweekly", "semimonthly", "monthly"];
const MONEY: FieldRule = [minor, "Enter an amount in dollars and cents."];
const PAY_DATE: FieldRule = [isDate, "Enter a valid date."];
const CHECK_NUMBER: FieldRule = [(v) => v === null || (typeof v === "string" && v.length <= 40), "Use 40 characters or fewer."];
const EVIDENCE: FieldRule = [(v) => Array.isArray(v) && v.length <= 5 && v.every(isId), "Attach at most 5 photos."];
const WEEKDAY: FieldRule = [(v) => v === null || (Number.isSafeInteger(v) && Number(v) >= 1 && Number(v) <= 7), "Choose a day of the week."];
const FREQUENCY: FieldRule = [(v) => v === null || frequencies.includes(v as PayFrequency), "Choose how often this person is paid."];
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value: object, expected: string, optional = "") => {
  const allowed = new Set(optional.split(",").filter(Boolean));
  return Object.keys(value).filter((key) => !allowed.has(key)).sort().join(",") === expected;
};

function refused(value: unknown): Response {
  if (isPasskeyStepUp(value)) return error("PASSKEY_REQUIRED", 403, PASSKEY_STEP_UP_MESSAGE);
  const code = databaseErrorCode(value), constraint = databaseErrorConstraint(value);
  const detail = typeof (value as { detail?: unknown } | null)?.detail === "string" ? (value as { detail: string }).detail : undefined;
  if (constraint === "pay_more_than_due") return error("STATE_CONFLICT", 409, "That is more than is still due for this pay period. Reload and check the amount.", { amount_minor: "More than is still due for this pay period." });
  if (constraint === "pay_advance_overage") return error("STATE_CONFLICT", 409, "That is more than is left on the advance.", { advance_minor: "More than is left on the advance.", amount_minor: "More than is left on the advance." });
  if (constraint === "pay_advance_not_open") return error("STATE_CONFLICT", 409, "This advance is not open any more. Reload.");
  if (constraint === "pay_rate_closed_month") return error("STATE_CONFLICT", 409, `This rate would change ${detail ?? "a closed month"}. The owner reopens it first (Reports, Months).`, { effective_from: "This date falls in a closed month." });
  if (constraint === "pay_closed_month_effect") return error("STATE_CONFLICT", 409, payClosedMonthMessage(detail ?? "a closed month"));
  if (constraint === "pay_not_a_period") return error("INVALID_FIELDS", 422, "That is not one of this person's pay periods. Reload and pick the period again.", { from: "Not one of this person's pay periods.", period_date: "Not one of this person's pay periods." });
  if (constraint === "pay_period_overlaps_paid") return error("STATE_CONFLICT", 409, "Part of this period was already paid under the old pay schedule. Ask the owner.");
  if (constraint === "pay_needs_rate") return error("STATE_CONFLICT", 409, "A day in these dates has no hourly rate. Set the rate first.");
  if (constraint === "pay_needs_schedule") return error("STATE_CONFLICT", 409, "This person has no pay schedule yet. Ask the owner to set one in Team Pay.");
  if (constraint === "pay_settings_version_conflict") return error("STATE_CONFLICT", 409, "Someone else changed these settings. Reload and try again.");
  if (code === "BM403" || code === "42501") return error("FORBIDDEN", 403, "You can't do this here. Ask the owner.");
  if (code === "BM404") return error("NOT_FOUND", 404, "This is not available to you.");
  if (["BM409", "40001", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Something changed. Reload and try again.");
  if (["BM422", "22003", "22007", "22008", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the values and try again.");
  return error("UNAVAILABLE", 503);
}

/** Owner, 18 Dec 2026: each Pay screen reads from its own 30-a-minute allowance (team list, one person, settings, advances),
 * keyed by location where the request names one, as other modules do. One shared Pay allowance ran out on a busy pay day
 * ("Pay is unavailable right now. Too many requests at once."). Payments and changes keep their single 30-a-minute limit. */
type PayReadBucket = "payroll.pay.read" | "payroll.pay.team.read" | "payroll.pay.person.read" | "payroll.pay.settings.read" | "payroll.pay.advances.read";
const NO_LOCATION = "00000000-0000-0000-0000-000000000000";

async function context(request: Request, mutation: boolean, bucket: PayReadBucket = "payroll.pay.read", locationId: string = NO_LOCATION) {
  if (!(mutation ? requireSameOrigin(request) : requireSameOriginRead(request))) return error("FORBIDDEN", 403);
  const value = await authenticatedContext().catch(() => undefined);
  if (value === undefined) return error("UNAVAILABLE", 503);
  if (value === null) return error("UNAUTHENTICATED", 401);
  if (value.policy.tenantId === undefined || (value.policy.supportGrantId ?? null) !== null) return error("NOT_FOUND", 404);
  const limited = mutation
    ? consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation: "payroll.pay.mutate" })
    : consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, sessionId: value.session.session.id,
        supportGrantId: null, locationId, operation: bucket });
  if (!limited.allowed) return error("RATE_LIMITED", 429);
  return { sessionId: value.session.session.id };
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (new URL(request.url).searchParams.size !== 0 || !posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null);
  return record(value) ? value : null;
}
const only = (query: URLSearchParams, allowed: readonly string[]) => [...query.keys()].every((key) => allowed.includes(key));

/** GET /api/v1/pay/team?mode=payday|current|last|range&from=&through=[&location=] */
export async function teamPayGET(request: Request) {
  const ctx = await context(request, false, "payroll.pay.team.read"); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, mode = query.get("mode"), from = query.get("from"), through = query.get("through"), raw = query.get("location");
  const location = raw === null || raw === "" ? null : uuidString(raw);
  if (!["payday", "current", "last", "range"].includes(mode ?? "") || !isDate(from) || !isDate(through) || from > through ||
      (raw !== null && raw !== "" && location === null) || !only(query, ["mode", "from", "through", "location"])) return invalid();
  try { return success(await readTeamPay(policyPool(), { sessionId: ctx.sessionId, locationId: location, mode: mode as PayMode, from, through })); }
  catch (e) { return refused(e); }
}

/** GET /api/v1/pay/person?employee_location=&from=&through= */
export async function payPersonGET(request: Request) {
  const ctx = await context(request, false, "payroll.pay.person.read"); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, rel = query.get("employee_location"), from = query.get("from"), through = query.get("through");
  if (!isId(rel) || !isDate(from) || !isDate(through) || from > through || !only(query, ["employee_location", "from", "through"])) return invalid();
  try { return success(await readPayPerson(policyPool(), { sessionId: ctx.sessionId, employeeLocationId: rel, from, through })); }
  catch (e) { return refused(e); }
}

/** POST /api/v1/pay/record (idempotency-key) { employee_location_id, from, through, amount_minor, method, check_number, evidence_ids, advance_id, advance_minor } */
export async function payRecordPOST(request: Request) {
  const ctx = await context(request, true); if (ctx instanceof Response) return ctx;
  const key = idempotencyKey(request), input = await body(request);
  if (key === null || input === null || !keys(input, "advance_id,advance_minor,amount_minor,check_number,employee_location_id,evidence_ids,from,method,through") ||
      !isId(input.employee_location_id) || !(input.advance_id === null || isId(input.advance_id))) return invalid();
  const problems = invalidFields(fieldProblems(input, { from: PAY_DATE, through: PAY_DATE, amount_minor: MONEY, check_number: CHECK_NUMBER, evidence_ids: EVIDENCE,
    method: [(v) => v === null || v === "Cash" || v === "Check", "Choose Cash or Check."],
    advance_minor: [(v) => v === null || minor(v), "Enter the advance amount in dollars and cents."] }));
  if (problems !== null) return problems;
  try {
    return success(await recordPay(policyPool(), { sessionId: ctx.sessionId, employeeLocationId: input.employee_location_id as string, from: input.from as string, through: input.through as string,
      amountMinor: input.amount_minor as string, method: input.method as "Cash" | "Check" | null, checkNumber: input.check_number as string | null,
      evidenceIds: input.evidence_ids as string[], advanceId: input.advance_id as string | null, advanceMinor: input.advance_minor as string | null, key }), 201);
  } catch (e) { return refused(e); }
}

/** GET /api/v1/pay/range?employee_location=&from=&through= — what is due for chosen dates, by pay period (migration 267). */
export async function payRangeGET(request: Request) {
  const ctx = await context(request, false, "payroll.pay.person.read"); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, rel = query.get("employee_location"), from = query.get("from"), through = query.get("through");
  if (!isId(rel) || !isDate(from) || !isDate(through) || from > through || !only(query, ["employee_location", "from", "through"])) return invalid();
  try { return success(await readPayRangeQuote(policyPool(), { sessionId: ctx.sessionId, employeeLocationId: rel, from, through })); }
  catch (e) { return refused(e); }
}

/** POST /api/v1/pay/range (idempotency-key) { employee_location_id, from, through, amount_minor, method, check_number, evidence_ids } (migration 267) */
export async function payRangePOST(request: Request) {
  const ctx = await context(request, true); if (ctx instanceof Response) return ctx;
  const key = idempotencyKey(request), input = await body(request);
  if (key === null || input === null || !keys(input, "amount_minor,check_number,employee_location_id,evidence_ids,from,method,through") ||
      !isId(input.employee_location_id)) return invalid();
  const problems = invalidFields(fieldProblems(input, { from: PAY_DATE, through: PAY_DATE, check_number: CHECK_NUMBER,
    amount_minor: [(v) => minor(v) && v !== "0", "Enter an amount above $0.00."],
    evidence_ids: [(v) => Array.isArray(v) && v.length >= 1 && v.length <= 5 && v.every(isId), "Add the photo of the signed slip or the check."],
    method: [(v) => v === "Cash" || v === "Check", "Choose Cash or Check."] }));
  if (problems !== null) return problems;
  if ((input.from as string) > (input.through as string)) return invalidFields({ through: "The end date is before the start date." }) ?? invalid();
  try {
    return success(await recordPayRange(policyPool(), { sessionId: ctx.sessionId, employeeLocationId: input.employee_location_id as string,
      from: input.from as string, through: input.through as string, amountMinor: input.amount_minor as string, method: input.method as "Cash" | "Check",
      checkNumber: input.check_number as string | null, evidenceIds: input.evidence_ids as string[], key }), 201);
  } catch (e) { return refused(e); }
}

/** POST /api/v1/pay/rate { employee_location_id, hourly_rate, effective_from } */
export async function payRatePOST(request: Request) {
  const ctx = await context(request, true); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "effective_from,employee_location_id,hourly_rate") || !isId(input.employee_location_id)) return invalid();
  const problems = invalidFields(fieldProblems(input, { effective_from: PAY_DATE,
    hourly_rate: [(v) => typeof v === "string" && /^\d{1,5}(\.\d{1,4})?$/u.test(v), "Enter an hourly rate such as 15.50."] }));
  if (problems !== null) return problems;
  try { return success(await setPayRate(policyPool(), { sessionId: ctx.sessionId, employeeLocationId: input.employee_location_id as string, hourlyRate: input.hourly_rate as string, effectiveFrom: input.effective_from as string })); }
  catch (e) { return refused(e); }
}

/** POST /api/v1/pay/schedule { employee_location_ids, frequency|null, pay_weekday|null, anchor|null } */
export async function paySchedulePOST(request: Request) {
  const ctx = await context(request, true); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "anchor,employee_location_ids,frequency,pay_weekday") || !Array.isArray(input.employee_location_ids) ||
      input.employee_location_ids.length > 500 || !input.employee_location_ids.every(isId)) return invalid();
  const problems = invalidFields(fieldProblems(input, { frequency: FREQUENCY, pay_weekday: WEEKDAY,
    employee_location_ids: [(v) => Array.isArray(v) && v.length > 0, "Choose at least one person."],
    anchor: [(v) => v === null || isDate(v), "Enter a valid first pay date."] }));
  if (problems !== null) return problems;
  try {
    return success(await setPaySchedule(policyPool(), { sessionId: ctx.sessionId, employeeLocationIds: input.employee_location_ids as string[],
      frequency: input.frequency as PayFrequency | null, payWeekday: input.pay_weekday as number | null, anchor: input.anchor as string | null }));
  } catch (e) { return refused(e); }
}

/** GET / POST /api/v1/locations/:id/pay-settings */
export async function paySettingsRoute(request: Request, route: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await route.params;
  if (uuidString(locationId) === null) return error("NOT_FOUND", 404);
  const mutation = request.method === "POST";
  const ctx = await context(request, mutation, "payroll.pay.settings.read", locationId); if (ctx instanceof Response) return ctx;
  if (!mutation) {
    try { return success(await readPaySettings(policyPool(), { sessionId: ctx.sessionId, locationId })); } catch (e) { return refused(e); }
  }
  const input = await body(request);
  if (input === null || !keys(input, "default_anchor,default_frequency,default_pay_weekday,expected_version,overtime_after_hours,overtime_enabled,overtime_multiplier,rate_managers") ||
      typeof input.overtime_enabled !== "boolean" ||
      !(input.rate_managers === null || (Array.isArray(input.rate_managers) && input.rate_managers.length <= 200 && input.rate_managers.every(isId))) ||
      !Number.isSafeInteger(input.expected_version) || Number(input.expected_version) < 0) return invalid();
  const problems = invalidFields(fieldProblems(input, { default_frequency: FREQUENCY, default_pay_weekday: WEEKDAY,
    overtime_after_hours: [(v) => typeof v === "string" && /^\d{1,3}(\.\d{1,2})?$/u.test(v), "Enter the weekly hours, such as 40."],
    overtime_multiplier: [(v) => typeof v === "string" && /^\d(\.\d{1,2})?$/u.test(v), "Enter a multiplier such as 1.5."],
    default_anchor: [(v) => v === null || isDate(v), "Enter a valid first pay date."] }));
  if (problems !== null) return problems;
  try {
    return success(await savePaySettings(policyPool(), { sessionId: ctx.sessionId, locationId, overtimeEnabled: input.overtime_enabled,
      overtimeAfterHours: input.overtime_after_hours as string, overtimeMultiplier: input.overtime_multiplier as string, defaultFrequency: input.default_frequency as PayFrequency | null,
      defaultPayWeekday: input.default_pay_weekday as number | null, defaultAnchor: input.default_anchor as string | null,
      rateManagers: input.rate_managers as string[] | null, expectedVersion: Number(input.expected_version) }));
  } catch (e) { return refused(e); }
}

/** GET /api/v1/pay/advances (owner only) */
export async function payAdvancesGET(request: Request) {
  const ctx = await context(request, false, "payroll.pay.advances.read"); if (ctx instanceof Response) return ctx;
  if (new URL(request.url).searchParams.size !== 0) return invalid();
  try { return success(await readPayAdvances(policyPool(), { sessionId: ctx.sessionId })); } catch (e) { return refused(e); }
}

/** POST /api/v1/pay/advances/decide (idempotency-key) { advance_id, approve, expected_version? } (owner only) */
export async function payAdvanceDecidePOST(request: Request) {
  const ctx = await context(request, true); if (ctx instanceof Response) return ctx;
  const key = idempotencyKey(request), input = await body(request);
  if (key === null || input === null || !keys(input, "advance_id,approve", "expected_version") || !isId(input.advance_id) || typeof input.approve !== "boolean"
    || !(input.expected_version === undefined || (Number.isSafeInteger(input.expected_version) && (input.expected_version as number) >= 1))) return invalid();
  try { return success(await decideAdvance(policyPool(), { sessionId: ctx.sessionId, advanceId: input.advance_id, approve: input.approve, key,
    ...(input.expected_version === undefined ? {} : { expectedVersion: input.expected_version as number }) })); }
  catch (e) { return refused(e); }
}

/** POST /api/v1/pay/advances/paid-back (idempotency-key) { advance_id, amount_minor, paid_on, how, note } (owner only) */
export async function payAdvancePaidBackPOST(request: Request) {
  const ctx = await context(request, true); if (ctx instanceof Response) return ctx;
  const key = idempotencyKey(request), input = await body(request);
  if (key === null || input === null || !keys(input, "advance_id,amount_minor,how,note,paid_on") || !isId(input.advance_id)) return invalid();
  const problems = invalidFields(fieldProblems(input, { amount_minor: MONEY, paid_on: PAY_DATE,
    how: [(v) => v === "cash" || v === "pay", "Choose how it was paid back."],
    note: [(v) => v === null || (typeof v === "string" && v.length <= 400), "Use 400 characters or fewer."] }));
  if (problems !== null) return problems;
  try {
    return success(await recordAdvancePaidBack(policyPool(), { sessionId: ctx.sessionId, advanceId: input.advance_id, amountMinor: input.amount_minor as string,
      paidOn: input.paid_on as string, how: input.how as "cash" | "pay", note: input.note as string | null, key }), 201);
  } catch (e) { return refused(e); }
}

/** GET /api/v1/me/pay-periods: my pay, per place I work. */
export async function myPayPeriodsGET(request: Request) {
  const ctx = await context(request, false); if (ctx instanceof Response) return ctx;
  if (new URL(request.url).searchParams.size !== 0) return invalid();
  try { return success(await readMyPay(policyPool(), { sessionId: ctx.sessionId })); } catch (e) { return refused(e); }
}

/** GET /api/v1/locations/:id/pay-employee?employee_location= — the person's last few pay periods (dates only). Migration 195. */
export async function payEmployeePeriodsGET(request: Request, locationId: string) {
  const ctx = await context(request, false, "payroll.pay.read", isId(locationId) ? locationId : NO_LOCATION); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, rel = query.get("employee_location");
  if (!isId(locationId) || !isId(rel) || !only(query, ["employee_location"])) return invalid();
  try { return success(await readPayPeriodsForOperations(policyPool(), { sessionId: ctx.sessionId, locationId, employeeLocationId: rel })); }
  catch (e) { return refused(e); }
}

/**
 * POST /api/v1/locations/:id/pay-employee (idempotency-key) { employee_location_id, period_date, amount_minor, method, check_number,
 * evidence_ids, occurred_at, notes } — Operations "Employee payment" (audit FIN-A, migration 195): the same command as Team Pay.
 */
export async function payEmployeePOST(request: Request, locationId: string) {
  const ctx = await context(request, true); if (ctx instanceof Response) return ctx;
  const key = idempotencyKey(request), input = await body(request);
  if (key === null || input === null || !isId(locationId) ||
      !keys(input, "amount_minor,check_number,employee_location_id,evidence_ids,method,notes,occurred_at,period_date")) return invalid();
  const problems = invalidFields(fieldProblems(input, { period_date: PAY_DATE, check_number: CHECK_NUMBER, evidence_ids: EVIDENCE,
    employee_location_id: [isId, "Choose the person being paid."],
    amount_minor: [(v) => minor(v) && v !== "0", "Enter an amount above $0.00."],
    method: [(v) => v === "Cash" || v === "Check", "Choose Cash or Check."],
    occurred_at: [(v) => typeof v === "string" && !Number.isNaN(Date.parse(v)), "Enter a valid time."],
    notes: [(v) => v === null || (typeof v === "string" && v.length <= 2000), "Use 2,000 characters or fewer."] }));
  if (problems !== null) return problems;
  try {
    return success(await recordPayFromOperations(policyPool(), { sessionId: ctx.sessionId, locationId, employeeLocationId: input.employee_location_id as string,
      periodDate: input.period_date as string, amountMinor: input.amount_minor as string, method: input.method as "Cash" | "Check", checkNumber: input.check_number as string | null,
      evidenceIds: input.evidence_ids as string[], occurredAt: input.occurred_at as string, notes: input.notes as string | null, key }), 201);
  } catch (e) { return refused(e); }
}
