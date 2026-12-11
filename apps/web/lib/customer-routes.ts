import {
  acceptCustomerSetup, databaseErrorCode, provisionCustomerSetup, readCustomerLifecycle,
  readCustomerSetup, readOwnCustomerSetups, startCustomerSetup, transitionCustomerLifecycle,
  type CustomerSetupIntent, type CustomerState
} from "@bm/database";
import { auth } from "./auth";
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, strictObjectBody, uuidString } from "./api-security";
import { policyPool } from "./server-context";
import { isSessionValidAt } from "./session-validity";
import { isScheduleJsonRequest, readScheduleJson } from "./scheduling-api";

const headers = { "cache-control": "no-store, private" };
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
const refuse = (code: string, status: number, message: string) => reply({ code, message }, status);
async function authenticatedContext(request: Request): Promise<string | Response> {
  try {
    const session = await auth.api.getSession({ headers: request.headers });
    if (session === null || !isSessionValidAt(new Date(session.session.expiresAt), new Date())) {
      return refuse("UNAUTHENTICATED", 401, "Sign in again.");
    }
    const expected = request.headers.get("x-bm-expected-session");
    if (expected !== null && expected !== session.session.id) {
      return refuse("SESSION_CHANGED", 409, "Sign-in changed. Keep the original setup reference and review its status before continuing.");
    }
    return session.session.id;
  } catch { return refuse("UNAVAILABLE", 503, "Sign-in status is unavailable right now."); }
}
function failure(error: unknown) {
  const code = databaseErrorCode(error);
  if (code === "BM401") return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  if (code === "BM404") return refuse("NOT_FOUND", 404, "Customer setup is not available to you.");
  if (code === "BM429") return refuse("RATE_LIMITED", 429, "Too many new customer setups. Try again later.");
  if (code === "BM409" || code === "23505") return refuse("STATE_CONFLICT", 409, "The setup or customer state changed. Check its current status before trying again.");
  if (code === "BM422" || code === "23514" || code === "22007") return refuse("INVALID_FIELDS", 422, "Check the customer setup fields.");
  return refuse("UNAVAILABLE", 503, "Customer setup is unavailable right now.");
}

/** POST /platform/customer-setups. Start an immutable operator-led customer setup; no financial membership is granted. */
export async function customerSetupsPOST(request: Request) {
  if (!requireSameOrigin(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  if (!isScheduleJsonRequest(request)) return refuse("UNSUPPORTED_MEDIA_TYPE", 415, "Use a JSON request.");
  const sid = await authenticatedContext(request); if (sid instanceof Response) return sid;
  const key = idempotencyKey(request);
  const body = strictObjectBody(await readScheduleJson(request, 8192).catch(() => null), ["owner_email", "business_name", "legal_name", "location_name", "location_type", "timezone", "business_day_cutoff", "pnc_window_cutoff"]);
  if (key === null || body === null || !["owner_email", "business_name", "legal_name", "location_name", "location_type", "timezone"].every(field => typeof body[field] === "string"))
    return refuse("INVALID_FIELDS", 422, "Enter the owner email, business, entity, location and time zone, with a request key.");
  try {
    return reply(await startCustomerSetup(policyPool(), sid, body as unknown as CustomerSetupIntent, key), 201);
  } catch (error) { return failure(error); }
}

/** GET /platform/customer-setups/{setupId}. Read setup metadata with current operator authorization. */
export async function customerSetupGET(request: Request, setupId: string) {
  if (!requireSameOriginRead(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const id = uuidString(setupId); if (id === null) return refuse("NOT_FOUND", 404, "Customer setup is not available to you.");
  try {
    const sid = await authenticatedContext(request); if (sid instanceof Response) return sid;
    return reply(await readCustomerSetup(policyPool(), sid, id));
  } catch (error) { return failure(error); }
}

/** POST /platform/customer-setups/{setupId}/provision. The setup ID is the immutable idempotency identity. */
export async function customerProvisionPOST(request: Request, setupId: string) {
  if (!requireSameOrigin(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  if (!isScheduleJsonRequest(request)) return refuse("UNSUPPORTED_MEDIA_TYPE", 415, "Use a JSON request.");
  const sid = await authenticatedContext(request); if (sid instanceof Response) return sid;
  const id = uuidString(setupId), body = strictObjectBody(await readScheduleJson(request, 8192).catch(() => null), []);
  if (id === null || body === null) return refuse("INVALID_FIELDS", 422, "Use the customer setup's provision action.");
  try {
    return reply(await provisionCustomerSetup(policyPool(), sid, id));
  } catch (error) { return failure(error); }
}

/** GET /me/customer-setups. Lists only setup intents addressed to this verified person. */
export async function ownCustomerSetupsGET(request: Request) {
  if (!requireSameOriginRead(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  try {
    const sid = await authenticatedContext(request); if (sid instanceof Response) return sid;
    return reply(await readOwnCustomerSetups(policyPool(), sid));
  } catch (error) { return failure(error); }
}

/** POST /me/customer-setups/{setupId}/accept. Accept the exact owner setup, without creating business records. */
export async function acceptCustomerSetupPOST(request: Request, setupId: string) {
  if (!requireSameOrigin(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  if (!isScheduleJsonRequest(request)) return refuse("UNSUPPORTED_MEDIA_TYPE", 415, "Use a JSON request.");
  const sid = await authenticatedContext(request); if (sid instanceof Response) return sid;
  const id = uuidString(setupId), body = strictObjectBody(await readScheduleJson(request, 8192).catch(() => null), []);
  if (id === null || body === null) return refuse("INVALID_FIELDS", 422, "Use the customer setup's accept action.");
  try {
    return reply(await acceptCustomerSetup(policyPool(), sid, id));
  } catch (error) { return failure(error); }
}

/** GET /customer/lifecycle?tenant_id={tenantId}. Current member's lifecycle; support grants do not imply membership. */
export async function customerLifecycleGET(request: Request) {
  if (!requireSameOriginRead(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const tenantId = uuidString(new URL(request.url).searchParams.get("tenant_id"));
  if (tenantId === null) return refuse("INVALID_FIELDS", 422, "Choose your business.");
  try {
    const sid = await authenticatedContext(request); if (sid instanceof Response) return sid;
    return reply(await readCustomerLifecycle(policyPool(), sid, tenantId));
  } catch (error) { return failure(error); }
}

/** POST /platform/customers/{tenantId}/lifecycle. Audited, versioned, non-destructive commercial state transition. */
export async function customerLifecyclePOST(request: Request, tenantId: string) {
  if (!requireSameOrigin(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  if (!isScheduleJsonRequest(request)) return refuse("UNSUPPORTED_MEDIA_TYPE", 415, "Use a JSON request.");
  const sid = await authenticatedContext(request); if (sid instanceof Response) return sid;
  const id = uuidString(tenantId), key = idempotencyKey(request);
  const body = strictObjectBody(await readScheduleJson(request, 8192).catch(() => null), ["state", "effective_at", "grace_ends_at", "expected_version", "reason"]);
  if (id === null || key === null || body === null || typeof body.state !== "string" || !["trial", "active", "past_due", "suspended", "canceled"].includes(body.state)
    || typeof body.effective_at !== "string" || !Number.isFinite(Date.parse(body.effective_at)) || typeof body.reason !== "string"
    || typeof body.expected_version !== "number" || !Number.isSafeInteger(body.expected_version) || body.expected_version < 1 || body.expected_version > 2147483647
    || (body.grace_ends_at !== undefined && body.grace_ends_at !== null && (typeof body.grace_ends_at !== "string" || !Number.isFinite(Date.parse(body.grace_ends_at)))))
    return refuse("INVALID_FIELDS", 422, "Enter a state, effective date, reason and the current version.");
  try {
    return reply(await transitionCustomerLifecycle(policyPool(), { sessionId: sid, tenantId: id, state: body.state as CustomerState,
      effectiveAt: body.effective_at, graceEndsAt: typeof body.grace_ends_at === "string" ? body.grace_ends_at : null,
      expectedVersion: body.expected_version, reason: body.reason, idempotencyKey: key }));
  } catch (error) { return failure(error); }
}
