import {
  databaseErrorCode, readOperatorCustomerSetupRecovery, readOwnCustomerSetupReview,
  startRecoverableCustomerSetup, type CustomerSetupIntent
} from "@bm/database";
import { auth } from "./auth";
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, strictObjectBody, uuidString } from "./api-security";
import { customerOnboardingUiAllowed } from "./customer-onboarding-ui";
import { policyPool } from "./server-context";
import { isSessionValidAt } from "./session-validity";
import { isScheduleJsonRequest, readScheduleJson } from "./scheduling-api";

const headers = { "cache-control": "no-store, private" };
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
const refuse = (code: string, status: number, message: string) => reply({ code, message }, status);
const unavailable = () => refuse("NOT_FOUND", 404, "Customer setup is not available to you.");

async function authenticatedContext(request: Request): Promise<string | Response> {
  try {
    const session = await auth.api.getSession({ headers: request.headers });
    if (session === null || !isSessionValidAt(new Date(session.session.expiresAt), new Date())) {
      return refuse("UNAUTHENTICATED", 401, "Sign in again.");
    }
    if (!customerOnboardingUiAllowed(session.user.id)) return unavailable();
    // A precondition, never authorization: an old form cannot ride a newly selected login cookie.
    if (request.headers.get("x-bm-expected-session") !== session.session.id) {
      return refuse("SESSION_CHANGED", 409, "Review this setup in its original signed-in session before continuing. Keep the original request for recovery.");
    }
    // The DB separately checks the current principal, role and persisted feature gate under locks.
    return session.session.id;
  } catch {
    return refuse("UNAVAILABLE", 503, "Sign-in status is unavailable right now.");
  }
}

function failure(error: unknown) {
  const code = databaseErrorCode(error);
  if (code === "BM401") return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  if (code === "BM404") return unavailable();
  if (code === "BM409" || code === "23505") return refuse("STATE_CONFLICT", 409,
    "Review the existing setup and its original intent before trying again.");
  if (code === "BM422" || code === "23514" || code === "22007") return refuse("INVALID_FIELDS", 422, "Check the customer setup fields.");
  if (code === "BM429") return refuse("RATE_LIMITED", 429, "Too many new customer setups. Try again later.");
  // An unavailable response does not establish whether the original write committed.
  return refuse("UNAVAILABLE", 503, "Customer setup status is unavailable. Keep the original request for recovery.");
}

function cursorTime(value: string): boolean {
  if (value.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) ||
      value.startsWith("0000-") || !Number.isFinite(Date.parse(value))) return false;
  // Date.parse normalizes February 30; PostgreSQL correctly refuses it. Reject it as input, not an outage.
  const day = value.slice(0, 10), midnight = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(midnight) && new Date(midnight).toISOString().slice(0, 10) === day;
}

/** POST /platform/customer-onboarding. Atomically recover or create the same operator's immutable intent. */
export async function customerOnboardingPOST(request: Request) {
  if (!requireSameOrigin(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await authenticatedContext(request); if (sid instanceof Response) return sid;
  if (!isScheduleJsonRequest(request)) return refuse("UNSUPPORTED_MEDIA_TYPE", 415, "Use a JSON request.");
  const key = idempotencyKey(request);
  const body = strictObjectBody(await readScheduleJson(request, 8192).catch(() => null),
    ["owner_email", "business_name", "legal_name", "location_name", "location_type", "timezone", "business_day_cutoff", "pnc_window_cutoff"]);
  if (key === null || body === null || !["owner_email", "business_name", "legal_name", "location_name", "location_type", "timezone"].every(field => typeof body[field] === "string") ||
      !Object.values(body).every(value => typeof value === "string")) {
    return refuse("INVALID_FIELDS", 422, "Enter the owner, business, entity, location, time zone and original request key.");
  }
  try {
    return reply(await startRecoverableCustomerSetup(policyPool(), sid, body as unknown as CustomerSetupIntent, key));
  } catch (error) { return failure(error); }
}

/** GET /platform/customer-onboarding. Read a bounded page of this actual operator's recoverable setup intents. */
export async function customerOnboardingGET(request: Request) {
  if (!requireSameOriginRead(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await authenticatedContext(request); if (sid instanceof Response) return sid;
  const query = new URL(request.url).searchParams;
  const created = query.get("cursor_created_at"), id = query.get("cursor_id");
  if ([...query.keys()].some(key => !["cursor_created_at", "cursor_id"].includes(key) || query.getAll(key).length !== 1) ||
      (created === null) !== (id === null) ||
      (created !== null && (!cursorTime(created) || uuidString(id) === null))) {
    return refuse("INVALID_FIELDS", 422, "Use the next-page cursor returned with the setup list.");
  }
  try {
    return reply(await readOperatorCustomerSetupRecovery(policyPool(), sid,
      created === null || id === null ? undefined : { created_at: created, id }));
  } catch (error) { return failure(error); }
}

/** GET /me/customer-onboarding/{setupId}. The verified addressed owner reviews the exact stored intent, including calendars. */
export async function ownCustomerOnboardingGET(request: Request, setupId: string) {
  if (!requireSameOriginRead(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await authenticatedContext(request); if (sid instanceof Response) return sid;
  const id = uuidString(setupId); if (id === null) return unavailable();
  if (new URL(request.url).search !== "") return refuse("INVALID_FIELDS", 422, "Choose the original setup to review.");
  try {
    return reply(await readOwnCustomerSetupReview(policyPool(), sid, id));
  } catch (error) { return failure(error); }
}
