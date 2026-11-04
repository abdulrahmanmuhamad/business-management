import { getPosReport, listPosReportVersions, recordEvidencedSales, submitPosReport } from "@bm/database";
import { authorize } from "@bm/domain";
import { requireSameOrigin, requireSameOriginRead } from "./api-security";
import {
  consumeBusinessMutationRateLimit,
  consumeBusinessReadRateLimit,
  type BusinessMutationOperation,
  type BusinessReadOperation
} from "./business-rate-limit";
import { authenticatedContext, policyPool } from "./server-context";
import {
  parsePosReportCreate,
  parseSalesCreate,
  posDatabaseError,
  posError,
  posIdempotencyKey,
  posJsonRequest,
  posPathId,
  posRateLimitError,
  posSession,
  posSuccess,
  projectPosReport,
  projectSalesReceipt,
  readPosJson,
  validNoQuery
} from "./pos-api";

type Current = NonNullable<Awaited<ReturnType<typeof authenticatedContext>>>;
type Params<T> = { params: Promise<T> };

async function current(request: Request): Promise<Current | Response> {
  const originAllowed = request.method === "GET" || request.method === "HEAD"
    ? requireSameOriginRead(request)
    : requireSameOrigin(request);
  if (!originAllowed) return posError("FORBIDDEN", 403, "Request origin is not authorized.");
  if (!validNoQuery(new URL(request.url))) {
    return posError("INVALID_REQUEST", 400, "Query parameters are not accepted for this operation.");
  }
  const value = await authenticatedContext();
  if (value === null) return posError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (value.policy.tenantId === undefined) return posError("NOT_FOUND", 404, "The requested POS ingestion scope was not found.");
  return value;
}
function isResponse(value: Current | Response): value is Response { return value instanceof Response; }
function tenantId(value: Current): string {
  if (value.policy.tenantId === undefined) throw new TypeError("Authenticated tenant context is missing.");
  return value.policy.tenantId;
}
function mutationLimit(value: Current, operation: BusinessMutationOperation): Response | null {
  const result = consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id,
    tenantId: tenantId(value), operation });
  return result.allowed ? null : posRateLimitError(result.retryAfterSeconds);
}
function readLimit(value: Current, operation: BusinessReadOperation, locationId: string): Response | null {
  const result = consumeBusinessReadRateLimit({ actorUserId: value.session.user.id,
    tenantId: tenantId(value), sessionId: value.session.session.id,
    supportGrantId: value.policy.supportGrantId ?? null, locationId, operation });
  return result.allowed ? null : posRateLimitError(result.retryAfterSeconds);
}
async function body<T>(request: Request, parser: (value: unknown) => T | null): Promise<T | null> {
  if (!posJsonRequest(request)) return null;
  return parser(await readPosJson(request).catch(() => null));
}

export async function posReportsPOST(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId } = await context.params;
  const limited = mutationLimit(value, "ingestion.pos_report.submit"); if (limited) return limited;
  const idempotencyKey = posIdempotencyKey(request), parsed = await body(request, parsePosReportCreate);
  if (posPathId(locationId) === null) return posError("NOT_FOUND", 404, "The requested POS ingestion scope was not found.");
  if (idempotencyKey === null || parsed === null) {
    return posError("INVALID_REQUEST", 400, "A valid idempotency key and POS report body are required.");
  }
  try {
    return posSuccess(projectPosReport(await submitPosReport(policyPool(), {
      ...posSession(value),
      locationId,
      ...parsed,
      idempotencyKey
    })), 201);
  } catch (error) { return posDatabaseError(error); }
}

export async function posReportGET(request: Request, context: Params<{ locationId: string; reportId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId, reportId } = await context.params;
  if (posPathId(locationId) === null || posPathId(reportId) === null) {
    return posError("NOT_FOUND", 404, "The requested POS report was not found.");
  }
  const limited = readLimit(value, "ingestion.pos_report.read", locationId); if (limited) return limited;
  try {
    const result = await getPosReport(policyPool(), { ...posSession(value), locationId, reportId });
    return result === null ? posError("NOT_FOUND", 404, "The requested POS report was not found.")
      : posSuccess(projectPosReport(result));
  } catch (error) { return posDatabaseError(error, true); }
}

/** Every version of the POS report for one business date, with who submitted each and when. */
export async function posReportVersionsGET(request: Request, context: Params<{ locationId: string; businessDate: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId, businessDate } = await context.params;
  if (posPathId(locationId) === null || !/^\d{4}-\d{2}-\d{2}$/u.test(businessDate)) {
    return posError("NOT_FOUND", 404, "The requested POS report was not found.");
  }
  const limited = readLimit(value, "ingestion.pos_report.read", locationId); if (limited) return limited;
  try {
    const result = await listPosReportVersions(policyPool(), { sessionId: value.session.session.id, locationId, businessDate });
    return result === null ? posError("NOT_FOUND", 404, "The requested POS report was not found.") : posSuccess({ items: result });
  } catch (error) { return posDatabaseError(error, true); }
}

export async function salesPOST(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId } = await context.params;
  const limited = mutationLimit(value, "ingestion.sales.record"); if (limited) return limited;
  const idempotencyKey = posIdempotencyKey(request), parsed = await body(request, parseSalesCreate);
  if (posPathId(locationId) === null) return posError("NOT_FOUND", 404, "The requested POS ingestion scope was not found.");
  const salesAuthority = authorize({ grants: value.policy.grants,
    ...(value.policy.support === undefined ? {} : { support: value.policy.support }) }, {
    locationId, feature: "sales_categories", action: "create", fields: ["operations.*"], mutation: true
  });
  if (!salesAuthority.allowed) {
    return posError("FORBIDDEN", 403, "Sales-management access is not authorized.");
  }
  if (idempotencyKey === null || parsed === null) {
    return posError("INVALID_REQUEST", 400, "A valid idempotency key and sales body are required.");
  }
  try {
    return posSuccess(projectSalesReceipt(await recordEvidencedSales(policyPool(), {
      ...posSession(value),
      locationId,
      ...parsed,
      idempotencyKey
    })), 201);
  } catch (error) { return posDatabaseError(error); }
}
