import { createHash } from "node:crypto";
import { createProblemReport, databaseErrorCode, lookupRequestTraces, readPlatformHealth, recentProblemReports } from "@bm/database";
import { headers as requestHeaders } from "next/headers";
import { auth } from "./auth";
import { authenticatedContext, policyPool } from "./server-context";
import { isSessionValidAt } from "./session-validity";
import { objectBody, requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { backupLine, configurationLines, jobLines, recoveryAdvice, releaseLine } from "./platform-health";
import { routeTemplate } from "./request-trace";

/**
 * OP-04: the operator's technical view and the person's "Report a problem". Platform reads need an active platform
 * administrator (checked in the database); they return technical metadata only. Business data still needs an
 * owner-approved support grant, which these routes never use.
 */
const headers = { "cache-control": "no-store, private" };
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
const refuse = (code: string, status: number, message: string) => reply({ code, message }, status);

async function operatorSession(): Promise<string | null | undefined> {
  const session = await auth.api.getSession({ headers: await requestHeaders() }).catch(() => undefined);
  if (session === undefined) return undefined;
  if (session === null || !isSessionValidAt(new Date(session.session.expiresAt), new Date())) return null;
  return session.session.id;
}
function failure(error: unknown) {
  const code = databaseErrorCode(error);
  if (code === "BM404") return refuse("NOT_FOUND", 404, "Technical status is not available to you.");
  if (code === "22023") return refuse("INVALID_REQUEST", 400, "Enter a reference or a key.");
  if (code === "BM401") return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  if (code === "BM429") return refuse("RATE_LIMITED", 429, "Too many reports for now. Try again later.");
  if (code === "23514" || code === "BM422") return refuse("INVALID_FIELDS", 422, "Check the description (3 to 500 characters).");
  return refuse("UNAVAILABLE", 503, "Technical status is unavailable right now.");
}

/** GET /api/v1/platform/status */
export async function platformStatusGET(request: Request) {
  if (!requireSameOriginRead(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await operatorSession();
  if (sid === undefined) return refuse("UNAVAILABLE", 503, "Technical status is unavailable right now.");
  if (sid === null) return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  try {
    const health = await readPlatformHealth(policyPool(), sid);
    const lines = [{ id: "database", label: "Database", state: "healthy" as const, detail: "Answered just now." }, ...jobLines(health),
      ...configurationLines(process.env), await backupLine(process.env.BM_BACKUP_RECEIPTS_DIR), releaseLine(process.env.BM_RELEASE_SHA)];
    const overall = lines.some(line => line.state === "degraded") ? "degraded" : lines.some(line => line.state === "unknown") ? "unknown" : "healthy";
    return reply({ overall, evaluated_at: health.evaluated_at, lines });
  } catch (error) { return failure(error); }
}

/** GET /api/v1/platform/request-traces?reference=<uuid or 8-char prefix>|key=<idempotency key> */
export async function requestTracesGET(request: Request) {
  if (!requireSameOriginRead(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await operatorSession();
  if (sid === undefined) return refuse("UNAVAILABLE", 503, "Technical status is unavailable right now.");
  if (sid === null) return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  const url = new URL(request.url), reference = uuidString(url.searchParams.get("reference")?.toLowerCase()), key = url.searchParams.get("key") ?? "";
  if (reference === null && (key.length === 0 || key.length > 200)) return refuse("INVALID_REQUEST", 400, "Enter the full reference or the entry's key.");
  try {
    const found = await lookupRequestTraces(policyPool(), { sessionId: sid, requestId: reference, idempotencyKeySha256: key === "" ? null : createHash("sha256").update(key).digest("hex") });
    // The other attempts of the same command (same key hash), so the operator sees the whole history of one save.
    const keyHash = found.items.find(item => item.idempotency_key_sha256 !== null)?.idempotency_key_sha256 ?? null;
    const all = reference !== null && keyHash !== null ? await lookupRequestTraces(policyPool(), { sessionId: sid, requestId: null, idempotencyKeySha256: keyHash }) : found;
    return reply({ items: all.items, advice: recoveryAdvice(all.items) });
  } catch (error) { return failure(error); }
}

/** GET /api/v1/platform/problem-reports */
export async function problemReportsGET(request: Request) {
  if (!requireSameOriginRead(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const sid = await operatorSession();
  if (sid === undefined) return refuse("UNAVAILABLE", 503, "Technical status is unavailable right now.");
  if (sid === null) return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  try { return reply(await recentProblemReports(policyPool(), { sessionId: sid, limit: 30 })); } catch (error) { return failure(error); }
}

/** POST /api/v1/me/problem-reports {description, references?, idempotency_key?, page?, observed_status?, location_id?} */
export async function problemReportPOST(request: Request) {
  if (!requireSameOrigin(request)) return refuse("FORBIDDEN", 403, "Not allowed.");
  const current = await authenticatedContext();
  if (current === null) return refuse("UNAUTHENTICATED", 401, "Sign in again.");
  const body = objectBody(await request.json().catch(() => null));
  const description = typeof body?.description === "string" ? body.description.trim() : "";
  const references = Array.isArray(body?.references) ? body.references.map(value => uuidString(typeof value === "string" ? value.toLowerCase() : value)).filter((value): value is string => value !== null).slice(0, 5) : [];
  const key = typeof body?.idempotency_key === "string" && body.idempotency_key.length > 0 && body.idempotency_key.length <= 200 ? body.idempotency_key : null;
  const page = typeof body?.page === "string" && body.page.startsWith("/") ? routeTemplate(body.page.split("?")[0] ?? "/").slice(0, 300) : null;
  const status = typeof body?.observed_status === "number" && Number.isInteger(body.observed_status) && body.observed_status >= 0 && body.observed_status <= 599 ? body.observed_status : null;
  const locationId = uuidString(body?.location_id);
  if (description.length < 3 || description.length > 500) return refuse("INVALID_FIELDS", 422, "Describe the problem in 3 to 500 characters.");
  const release = process.env.BM_RELEASE_SHA ?? "";
  try {
    const created = await createProblemReport(policyPool(), { sessionId: current.session.session.id, locationId, requestIds: references,
      idempotencyKeySha256: key === null ? null : createHash("sha256").update(key).digest("hex"), route: page, observedStatus: status,
      appVersion: /^[0-9a-f]{40}$/u.test(release) ? release.slice(0, 12) : "unknown", description });
    return reply({ id: created.id, reference: created.id.slice(0, 8).toUpperCase() }, 201);
  } catch (error) { return failure(error); }
}
