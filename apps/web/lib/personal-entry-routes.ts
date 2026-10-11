import {
  databaseErrorCode,
  getOwnEntry,
  listOwnEntries,
  listOwnEntryRevisions,
  personalEntryEvidenceChangeAllowed,
  type OwnEntryProjection,
  type OwnEntryStatus,
  type OwnEntryType
} from "@bm/database";
import {
  parsePayoutCancellation,
  parsePayoutCorrection,
  parseSafeDropCancellation,
  parseSafeDropCorrection,
  projectPayout,
  projectSafeDrop
} from "@bm/domain";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit } from "./business-rate-limit";
import {
  cancelPayoutApplication,
  cancelSafeDropApplication,
  correctPayoutApplication,
  correctSafeDropApplication,
  operationsSession
} from "./operations";
import {
  isOperationsJsonRequest,
  operationsDatabaseError,
  operationsError,
  operationsIdempotencyKey,
  operationsRateLimitError,
  payoutDatabaseError,
  readOperationsJson
} from "./operations-api";
import {
  encodePersonalEntryCursor,
  parsePersonalEntryCursor,
  personalEntryCursorSecret,
  type PersonalEntryCursorScope
} from "./personal-entry-cursor";
import { authenticatedContext, policyPool } from "./server-context";

const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;
type Current = NonNullable<Awaited<ReturnType<typeof authenticatedContext>>>;
type Params<T> = { params: Promise<T> };

function response(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: PRIVATE_HEADERS });
}
function publicMoney(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const amount = value as Record<string, unknown>;
  return { currency: amount.currency, minor_units: amount.minorUnits ?? amount.minor_units };
}
function publicEntry(entry: OwnEntryProjection): Record<string, unknown> {
  const projected = entry.entry_type === "safe_drop"
    ? projectSafeDrop(entry.record as never)
    : projectPayout(entry.record as never);
  return { ...entry, amount: publicMoney(entry.amount), record: projected };
}
function personalError(error: unknown, operation: "list" | "get" | "history"): Response {
  if (error instanceof TypeError) return operationsError("INVALID_REQUEST", 400, "Personal entry request is invalid.");
  switch (databaseErrorCode(error)) {
    case "42501": return operationsError("FORBIDDEN", 403, "Personal entry access is not authorized.");
    case "BM409": return operationsError("STATE_CONFLICT", 409, "Personal entry access changed. Refresh and start again.");
    case "BM422": return operationsError("INVALID_REQUEST", 400, "Personal entry request is invalid.");
    default: return operationsError("UNAVAILABLE", 503, `Personal entry ${operation} is temporarily unavailable.`);
  }
}
async function current(request: Request, write = false): Promise<Current | Response> {
  if (!(write ? requireSameOrigin(request) : requireSameOriginRead(request))) {
    return operationsError("FORBIDDEN", 403, "Request origin is not authorized.");
  }
  const value = await authenticatedContext();
  if (value === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (value.policy.tenantId === undefined || value.policy.membership === undefined ||
      value.policy.supportGrantId !== undefined) {
    return operationsError("NOT_FOUND", 404, "Personal entries were not found.");
  }
  return value;
}
function isResponse(value: Current | Response): value is Response { return value instanceof Response; }
function scope(value: Current, input: {
  collection: PersonalEntryCursorScope["collection"]; status: OwnEntryStatus;
  type: OwnEntryType; limit: number; recordId: string | null;
}): PersonalEntryCursorScope {
  if (value.policy.tenantId === undefined) throw new TypeError("Tenant context is missing.");
  return { actorUserId: value.session.user.id, sessionId: value.session.session.id,
    tenantId: value.policy.tenantId, ...input };
}
function only(values: URLSearchParams, allowed: readonly string[]): boolean {
  return [...values.keys()].every((key) => allowed.includes(key)) &&
    allowed.every((key) => values.getAll(key).length <= 1);
}
function limit(value: string | null): number | null {
  if (value === null) return 25;
  return /^\d{1,3}$/u.test(value) && Number(value) >= 1 && Number(value) <= 100 ? Number(value) : null;
}

export async function ownEntriesGET(request: Request) {
  const value = await current(request); if (isResponse(value)) return value;
  const query = new URL(request.url).searchParams;
  if (!only(query, ["status", "type", "limit", "cursor"])) {
    return operationsError("INVALID_REQUEST", 400, "Personal entry filters are invalid.");
  }
  const status = (query.get("status") ?? "all") as OwnEntryStatus;
  const type = (query.get("type") ?? "all") as OwnEntryType;
  const requestedLimit = limit(query.get("limit"));
  if (!["active", "cancelled", "all"].includes(status) ||
      !["safe_drop", "payout", "all"].includes(type) || requestedLimit === null) {
    return operationsError("INVALID_REQUEST", 400, "Personal entry filters are invalid.");
  }
  const cursorScope = scope(value, { collection: "own-entries", status, type,
    limit: requestedLimit, recordId: null });
  const cursorValue = query.get("cursor");
  const cursor = cursorValue === null ? undefined :
    parsePersonalEntryCursor(cursorValue, personalEntryCursorSecret(), cursorScope);
  if (cursorValue !== null && cursor?.kind !== "entries") {
    return operationsError("INVALID_REQUEST", 400, "Personal entry cursor is invalid or belongs to another session.");
  }
  try {
    const page = await listOwnEntries(policyPool(), { sessionId: value.session.session.id,
      status, type, limit: requestedLimit,
      ...(cursor?.kind === "entries" ? { continuation: { asOf: cursor.asOf,
        authorityFence: cursor.authorityFence, after: cursor.after } } : {}) });
    const nextCursor = page.hasMore && page.nextKey !== null
      ? encodePersonalEntryCursor(personalEntryCursorSecret(), cursorScope, {
        kind: "entries", asOf: page.asOf, authorityFence: page.authorityFence, after: page.nextKey
      }) : null;
    return response({ items: page.items.map(publicEntry), as_of: page.asOf, next_cursor: nextCursor });
  } catch (error) { return personalError(error, "list"); }
}

export async function ownEntryGET(request: Request, context: Params<{ entryId: string }>) {
  const value = await current(request); if (isResponse(value)) return value;
  if (new URL(request.url).search !== "") return operationsError("INVALID_REQUEST", 400, "Query parameters are not accepted.");
  const { entryId } = await context.params;
  if (uuidString(entryId) === null) return operationsError("NOT_FOUND", 404, "Personal entry was not found.");
  try {
    const entry = await getOwnEntry(policyPool(), { sessionId: value.session.session.id, recordId: entryId });
    return entry === null ? operationsError("NOT_FOUND", 404, "Personal entry was not found.") : response(publicEntry(entry));
  } catch (error) { return personalError(error, "get"); }
}

export async function ownEntryRevisionsGET(request: Request, context: Params<{ entryId: string }>) {
  const value = await current(request); if (isResponse(value)) return value;
  const { entryId } = await context.params;
  if (uuidString(entryId) === null) return operationsError("NOT_FOUND", 404, "Personal entry was not found.");
  const query = new URL(request.url).searchParams;
  if (!only(query, ["limit", "cursor"])) return operationsError("INVALID_REQUEST", 400, "History filters are invalid.");
  const requestedLimit = limit(query.get("limit"));
  if (requestedLimit === null) return operationsError("INVALID_REQUEST", 400, "History limit is invalid.");
  const cursorScope = scope(value, { collection: "own-entry-revisions", status: "all", type: "all",
    limit: requestedLimit, recordId: entryId });
  const cursorValue = query.get("cursor");
  const cursor = cursorValue === null ? undefined :
    parsePersonalEntryCursor(cursorValue, personalEntryCursorSecret(), cursorScope);
  if (cursorValue !== null && cursor?.kind !== "revisions") {
    return operationsError("INVALID_REQUEST", 400, "History cursor is invalid or belongs to another session.");
  }
  try {
    const page = await listOwnEntryRevisions(policyPool(), { sessionId: value.session.session.id,
      recordId: entryId, limit: requestedLimit,
      ...(cursor?.kind === "revisions" ? { afterRevisionNumber: cursor.afterRevisionNumber } : {}) });
    if (page === null) return operationsError("NOT_FOUND", 404, "Personal entry was not found.");
    const nextCursor = page.nextRevisionNumber === null ? null : encodePersonalEntryCursor(
      personalEntryCursorSecret(), cursorScope,
      { kind: "revisions", afterRevisionNumber: page.nextRevisionNumber }
    );
    return response({ items: page.items.map((revision) => ({ ...revision, entry: publicEntry(revision.entry) })), next_cursor: nextCursor });
  } catch (error) { return personalError(error, "history"); }
}

function retainedEvidence(input: readonly string[] | undefined, entry: OwnEntryProjection): readonly string[] {
  const current = Array.isArray(entry.record.evidenceIds) ? entry.record.evidenceIds as string[] : [];
  return input ?? current;
}
async function mutationPrelude(request: Request, entryId: string): Promise<{
  value: Current; entry: OwnEntryProjection; key: string; json: unknown;
} | Response> {
  const value = await current(request, true); if (isResponse(value)) return value;
  if (uuidString(entryId) === null) return operationsError("NOT_FOUND", 404, "Personal entry was not found.");
  const key = operationsIdempotencyKey(request);
  if (key === null || !isOperationsJsonRequest(request)) {
    return operationsError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  let json: unknown;
  try { json = await readOperationsJson(request); }
  catch { return operationsError("INVALID_REQUEST", 400, "Personal entry JSON is malformed or too large."); }
  try {
    const entry = await getOwnEntry(policyPool(), { sessionId: value.session.session.id, recordId: entryId });
    if (entry === null) return operationsError("NOT_FOUND", 404, "Personal entry was not found.");
    return { value, entry, key, json };
  } catch (error) { return personalError(error, "get"); }
}

export async function ownEntryCorrectionPOST(request: Request, context: Params<{ entryId: string }>) {
  const { entryId } = await context.params;
  const prepared = await mutationPrelude(request, entryId); if (prepared instanceof Response) return prepared;
  if (!prepared.entry.capabilities.can_correct) {
    return operationsError("FORBIDDEN", 403, "This personal entry is read-only or its correction window has expired.");
  }
  const rate = consumeBusinessMutationRateLimit({ actorUserId: prepared.value.session.user.id,
    tenantId: prepared.value.policy.tenantId as string,
    operation: prepared.entry.entry_type === "safe_drop" ? "operations.safe_drop.correct" : "operations.payout.correct" });
  if (!rate.allowed) return operationsRateLimitError(rate.retryAfterSeconds);
  const locationId = prepared.entry.location.id;
  try {
    if (prepared.entry.entry_type === "safe_drop") {
      const body = parseSafeDropCorrection(prepared.json);
      if (body === null) return operationsError("INVALID_FIELDS", 422, "Safe Drop fields are invalid.");
      const evidenceIds = retainedEvidence(body.evidenceIds, prepared.entry);
      if (!await personalEntryEvidenceChangeAllowed(policyPool(), {
        sessionId: prepared.value.session.session.id, recordId: entryId, evidenceIds
      })) return operationsError("INVALID_FIELDS", 422,
        "Attachments must retain existing links and use clean uploads bound to this personal entry.");
      await correctSafeDropApplication(policyPool(), { ...operationsSession(prepared.value), locationId, recordId: entryId,
        body: { ...body, evidenceIds }, idempotencyKey: prepared.key });
    } else {
      const body = parsePayoutCorrection(prepared.json);
      if (body === null) return operationsError("INVALID_FIELDS", 422, "Payout fields are invalid.");
      const evidenceIds = retainedEvidence(body.evidenceIds, prepared.entry);
      if (!await personalEntryEvidenceChangeAllowed(policyPool(), {
        sessionId: prepared.value.session.session.id, recordId: entryId, evidenceIds
      })) return operationsError("INVALID_FIELDS", 422,
        "Attachments must retain existing links and use clean uploads bound to this personal entry.");
      await correctPayoutApplication(policyPool(), { ...operationsSession(prepared.value), locationId, recordId: entryId,
        personalEvidenceRecordId: entryId, body: { ...body, evidenceIds }, idempotencyKey: prepared.key });
    }
    const refreshed = await getOwnEntry(policyPool(), { sessionId: prepared.value.session.session.id, recordId: entryId });
    return refreshed === null
      ? operationsError("STATE_CONFLICT", 409, "Personal entry access changed. Refresh and review your access.")
      : response({ entry: publicEntry(refreshed) });
  } catch (error) {
    return prepared.entry.entry_type === "safe_drop"
      ? operationsDatabaseError(error, "correct") : payoutDatabaseError(error, "correct");
  }
}

export async function ownEntryCancellationPOST(request: Request, context: Params<{ entryId: string }>) {
  const { entryId } = await context.params;
  const prepared = await mutationPrelude(request, entryId); if (prepared instanceof Response) return prepared;
  if (!prepared.entry.capabilities.can_cancel) {
    return operationsError("FORBIDDEN", 403, "This personal entry cannot be cancelled or its window has expired.");
  }
  const rate = consumeBusinessMutationRateLimit({ actorUserId: prepared.value.session.user.id,
    tenantId: prepared.value.policy.tenantId as string,
    operation: prepared.entry.entry_type === "safe_drop" ? "operations.safe_drop.cancel" : "operations.payout.cancel" });
  if (!rate.allowed) return operationsRateLimitError(rate.retryAfterSeconds);
  try {
    if (prepared.entry.entry_type === "safe_drop") {
      const body = parseSafeDropCancellation(prepared.json);
      if (body === null) return operationsError("INVALID_FIELDS", 422, "Cancellation fields are invalid.");
      await cancelSafeDropApplication(policyPool(), { ...operationsSession(prepared.value),
        locationId: prepared.entry.location.id, recordId: entryId, body, idempotencyKey: prepared.key });
    } else {
      const body = parsePayoutCancellation(prepared.json);
      if (body === null) return operationsError("INVALID_FIELDS", 422, "Cancellation fields are invalid.");
      await cancelPayoutApplication(policyPool(), { ...operationsSession(prepared.value),
        locationId: prepared.entry.location.id, recordId: entryId, body, idempotencyKey: prepared.key });
    }
    const refreshed = await getOwnEntry(policyPool(), { sessionId: prepared.value.session.session.id, recordId: entryId });
    return refreshed === null
      ? operationsError("STATE_CONFLICT", 409, "Personal entry access changed. Refresh and review your access.")
      : response({ entry: publicEntry(refreshed) });
  } catch (error) {
    return prepared.entry.entry_type === "safe_drop"
      ? operationsDatabaseError(error, "cancel") : payoutDatabaseError(error, "cancel");
  }
}
