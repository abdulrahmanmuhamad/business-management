import { databaseErrorCode, discardFormDraft, openSubmissionIntents, prepareSubmissionIntent, readFormDraft, resolveSubmissionIntent, saveFormDraft } from "@bm/database";
import { authenticatedContext, policyPool } from "./server-context";
import { objectBody, requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";

/**
 * FX-07: the author's own online drafts and prepared submission intents (migration 237). Every call resolves the
 * session in the database and rechecks the person's current authority at the location; nothing is returned once it
 * is gone. Responses are private and never cached.
 */
const headers = { "cache-control": "no-store, private" };
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
const refuse = (code: string, status: number, message: string) => reply({ code, message }, status);
// Kept in step with bm.form_draft_fields (migrations 237, 241); the database is the authority, this refuses early.
const kinds = new Set(["operations.safe-drop", "operations.payout", "operations.correction", "operations.cancellation", "cash.pickup", "cash.conversion",
  "cash.start", "cash.undo", "cash.transfer", "lottery.day", "fuel.ledger", "ebt.entry", "pnc.receipt", "pos.report", "pay.record", "pay.advance",
  "pay.advance-decision", "hours.unscheduled", "hours.time-log", "hours.clock-out"]);
const scopeText = (value: unknown) => typeof value === "string" && /^[0-9A-Za-z:_-]{0,40}$/u.test(value) ? value : null;

function failure(error: unknown) {
  const code = databaseErrorCode(error);
  const constraint = (error as { constraint?: unknown }).constraint;
  if (code === "BM404") return refuse("NOT_FOUND", 404, "This is not available to you.");
  if (code === "BM409" && constraint === "intent_outstanding") return refuse("INTENT_OUTSTANDING", 409, "An earlier save of this entry has not been confirmed yet. Check it first (shown at the top of the page), then save again if it is still needed.");
  if (code === "BM409" && constraint === "intent_changed") return refuse("IDEMPOTENCY_CONFLICT", 409, "This save was already started with different details. Check the earlier save first.");
  if (code === "BM409") return refuse("VERSION_CONFLICT", 409, "This draft was changed in another tab or on another device. Reload to see the latest draft.");
  if (code === "BM422") return refuse("INVALID_FIELDS", 422, "The draft could not be kept.");
  return refuse("UNAVAILABLE", 503, "Drafts are unavailable right now.");
}

async function session() {
  const current = await authenticatedContext();
  return current === null || current.policy.supportGrantId !== undefined ? null : current.session.session.id;
}

/** GET /api/v1/me/form-drafts?location&kind&scope */
export async function getDraft(request: Request) {
  if (!requireSameOriginRead(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await session(); if (sid === null) return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  const url = new URL(request.url), locationId = uuidString(url.searchParams.get("location")), kind = url.searchParams.get("kind") ?? "", scope = scopeText(url.searchParams.get("scope") ?? "");
  if (locationId === null || !kinds.has(kind) || scope === null) return refuse("INVALID_REQUEST", 400, "Check the request.");
  try { return reply(await readFormDraft(policyPool(), { sessionId: sid, locationId, kind, scope })); } catch (error) { return failure(error); }
}

/** PUT /api/v1/me/form-drafts {location_id, kind, scope, data, expected_revision} */
export async function putDraft(request: Request) {
  if (!requireSameOrigin(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await session(); if (sid === null) return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  const body = objectBody(await request.json().catch(() => null));
  const locationId = uuidString(body?.location_id), kind = typeof body?.kind === "string" ? body.kind : "", scope = scopeText(body?.scope ?? "");
  const data = body?.data, revision = body?.expected_revision;
  if (locationId === null || !kinds.has(kind) || scope === null || data === null || typeof data !== "object" || Array.isArray(data) || typeof revision !== "number" || !Number.isInteger(revision) || revision < 0)
    return refuse("INVALID_REQUEST", 400, "Check the request.");
  try { return reply(await saveFormDraft(policyPool(), { sessionId: sid, locationId, kind, scope, data: data as Record<string, string | boolean>, expectedRevision: revision })); } catch (error) { return failure(error); }
}

/** DELETE /api/v1/me/form-drafts?location&kind&scope&revision */
export async function deleteDraft(request: Request) {
  if (!requireSameOrigin(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await session(); if (sid === null) return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  const url = new URL(request.url), locationId = uuidString(url.searchParams.get("location")), kind = url.searchParams.get("kind") ?? "", scope = scopeText(url.searchParams.get("scope") ?? "");
  const revisionText = url.searchParams.get("revision"), revision = revisionText === null ? null : Number(revisionText);
  if (locationId === null || !kinds.has(kind) || scope === null || (revision !== null && (!Number.isInteger(revision) || revision < 1))) return refuse("INVALID_REQUEST", 400, "Check the request.");
  try { return reply(await discardFormDraft(policyPool(), { sessionId: sid, locationId, kind, scope, expectedRevision: revision })); } catch (error) { return failure(error); }
}

/** GET /api/v1/me/submission-intents: the author's unresolved saves, with the original command to re-send. */
export async function listIntents(request: Request) {
  if (!requireSameOriginRead(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await session(); if (sid === null) return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  try { return reply(await openSubmissionIntents(policyPool(), sid)); } catch (error) { return failure(error); }
}

/** POST /api/v1/me/submission-intents {location_id, kind, method, path, body, idempotency_key}: preparation, not a commit. */
export async function prepareIntent(request: Request) {
  if (!requireSameOrigin(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await session(); if (sid === null) return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  const body = objectBody(await request.json().catch(() => null));
  const locationId = uuidString(body?.location_id), kind = typeof body?.kind === "string" ? body.kind : "";
  const method = typeof body?.method === "string" ? body.method : "", path = typeof body?.path === "string" ? body.path : "", key = typeof body?.idempotency_key === "string" ? body.idempotency_key : "";
  if (locationId === null || !kinds.has(kind) || !["POST", "PUT", "PATCH", "DELETE"].includes(method) || !/^\/api\/v1\/[A-Za-z0-9/_.-]{1,290}$/u.test(path)
      || key.length < 1 || key.length > 200 || body?.body === undefined || (body.confirm_large !== undefined && typeof body.confirm_large !== "boolean")) return refuse("INVALID_REQUEST", 400, "Check the request.");
  try { return reply(await prepareSubmissionIntent(policyPool(), { sessionId: sid, locationId, kind, method, path, body: body.body, idempotencyKey: key, confirmLarge: body.confirm_large === true }), 201); }
  catch (error) {
    // D-UX-29: no recovery record can be kept for this author here (their draft/intent scope is narrower than some writers'
    // own rules, e.g. an own-entry correction after leaving a location). Nothing is recorded; the client sends the write as
    // before and its own route decides. The same answer for every location the author cannot use, so it discloses nothing.
    if (databaseErrorCode(error) === "BM404") return reply({ id: null, recorded: false }, 200);
    return failure(error);
  }
}

/** PATCH /api/v1/me/submission-intents/:id {outcome, status}: record the original command's answer. */
export async function resolveIntent(request: Request, intentId: string) {
  if (!requireSameOrigin(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await session(); if (sid === null) return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  const id = uuidString(intentId), body = objectBody(await request.json().catch(() => null));
  const outcome = body?.outcome, status = body?.status;
  if (id === null || (outcome !== "confirmed" && outcome !== "refused" && outcome !== "dismissed") || !(status === null || (typeof status === "number" && Number.isInteger(status) && status >= 0 && status <= 599)))
    return refuse("INVALID_REQUEST", 400, "Check the request.");
  try { return reply(await resolveSubmissionIntent(policyPool(), { sessionId: sid, id, outcome, status })); } catch (error) { return failure(error); }
}
