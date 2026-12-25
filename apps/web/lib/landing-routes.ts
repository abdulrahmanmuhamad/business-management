import { databaseErrorCode, databaseErrorConstraint, listSalesHistoryUploads, undoSalesHistoryUpload, uploadSalesHistory } from "@bm/database";
import { randomUUID } from "node:crypto";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { landingAdvances, landingLocation, type LandingTimings } from "./landing";
import { salesChart, type Grain } from "./landing-sales";
import { posJsonRequest, readPosJson } from "./pos-api";
import { checkSalesHistory, SALES_HISTORY_TEMPLATE } from "./sales-history-csv";
import { authenticatedContext, policyPool } from "./server-context";

/** Landing page for owners and managers, its sales chart and past-sales uploads (owner, 15 Nov 2026). */
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "This is unavailable right now.") => success({ code, request_id: randomUUID(), message }, status);
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const isDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const invalid = () => error("INVALID_REQUEST", 400, "Check the values and try again.");
const only = (query: URLSearchParams, allowed: readonly string[]) => [...query.keys()].every((key) => allowed.includes(key) && query.getAll(key).length === 1);
const MANAGING = new Set(["primary_owner", "partner", "manager"]);

async function context(request: Request, operation: "dashboard.read" | "dashboard.sales_history.write") {
  if (!(request.method === "GET" ? requireSameOriginRead(request) : requireSameOrigin(request))) return error("FORBIDDEN", 403);
  const value = await authenticatedContext().catch(() => undefined);
  if (value === undefined) return error("UNAVAILABLE", 503);
  if (value === null) return error("UNAUTHENTICATED", 401);
  const role = value.policy.membership?.role;
  if (value.policy.tenantId === undefined || value.policy.supportGrantId !== undefined || role === undefined || !MANAGING.has(role)) return error("NOT_FOUND", 404);
  const limited = operation === "dashboard.read"
    ? consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, sessionId: value.session.session.id,
        supportGrantId: null, locationId: new URL(request.url).pathname, operation })
    : consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation });
  if (!limited.allowed) return error("RATE_LIMITED", 429);
  const locations = value.policy.locations.map((location) => ({ id: location.locationId, name: location.name }));
  return { sessionId: value.session.session.id, owner: role === "primary_owner" || role === "partner", advances: role !== "manager" || value.policy.membership?.storePartner === true, role, locations };
}
/** "name;dur=12.3, …" for the browser's timing panel (no data, only how long each read took). */
const serverTiming = (timings: LandingTimings) => [...timings].map(([name, took]) => `${name};dur=${took.toFixed(1)}`).join(", ");
function chosen(raw: string | null, locations: readonly { id: string }[]): string[] | null {
  if (raw === null || raw === "all") return locations.map((location) => location.id);
  const id = uuidString(raw);
  return id === null || !locations.some((location) => location.id === id) ? null : [id];
}
/**
 * Post-#227 audit F10: a well-formed location that is not (or no longer) the person's is a 404, not a bad request,
 * so an open Home page sees that access was lost and clears its figures.
 */
function notTheirs(raw: string | null, locations: readonly { id: string }[]): Response | null {
  const id = raw === null || raw === "all" ? null : uuidString(raw);
  return id !== null && !locations.some((location) => location.id === id) ? error("NOT_FOUND", 404, "That location is not available to you.") : null;
}

/** GET /api/v1/landing?location=all|uuid&date=YYYY-MM-DD */
export async function landingGET(request: Request) {
  const ctx = await context(request, "dashboard.read"); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, date = query.get("date"), ids = chosen(query.get("location"), ctx.locations);
  const gone = notTheirs(query.get("location"), ctx.locations); if (gone !== null) return gone;
  if (!isDate(date) || ids === null || !only(query, ["location", "date"])) return invalid();
  // PR 8: advances are read alongside the stores instead of before them.
  const started = performance.now(), timings: LandingTimings = new Map();
  const advances = landingAdvances(policyPool(), ctx.sessionId, ctx.advances);
  let closed = 0;
  const results = await Promise.all(ids.map((locationId) => landingLocation(policyPool(), { sessionId: ctx.sessionId, locationId, date, owner: ctx.advances, advances, timings })
    .catch((e: unknown) => { if (databaseErrorConstraint(e) === "landing_location") closed += 1; return null; })));
  const locations = results.filter((item) => item !== null);
  // Migration 285: a manager with none of the areas this page shows, at any of these stores.
  if (ids.length > 0 && closed === ids.length) return error("NOTHING_OPEN", 403, "Nothing on this page is open to you at this store. The owner can change that in People & access.");
  if (locations.length === 0 && ids.length > 0) return error("UNAVAILABLE", 503);
  timings.set("total", performance.now() - started);
  return Response.json({ owner: ctx.owner, role: ctx.role, date, locations, unavailable: results.length - locations.length - closed },
    { status: 200, headers: { ...headers, "server-timing": serverTiming(timings) } });
}

/** GET /api/v1/landing/sales?location=all|uuid&grain=day|month|year&anchor=YYYY-MM-DD&compare=0|1 */
export async function landingSalesGET(request: Request) {
  const ctx = await context(request, "dashboard.read"); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, grain = query.get("grain"), anchor = query.get("anchor"), compare = query.get("compare") ?? "0";
  const gone = notTheirs(query.get("location"), ctx.locations); if (gone !== null) return gone;
  const ids = chosen(query.get("location"), ctx.locations);
  if (!["day", "month", "year"].includes(grain ?? "") || !isDate(anchor) || !["0", "1"].includes(compare) || ids === null ||
      !only(query, ["location", "grain", "anchor", "compare"])) return invalid();
  const started = performance.now();
  try {
    const value = await salesChart(policyPool(), { sessionId: ctx.sessionId, locationIds: ids, grain: grain as Grain, anchor, compare: compare === "1" });
    return Response.json(value, { status: 200, headers: { ...headers, "server-timing": serverTiming(new Map([["total", performance.now() - started]])) } });
  } catch { return error("UNAVAILABLE", 503); }
}

function refused(value: unknown): Response {
  if (databaseErrorConstraint(value) === "sales_history_rows") return error("INVALID_FIELDS", 422, "Some rows could not be saved. Check the file and try again.");
  const code = databaseErrorCode(value);
  if (["BM404", "42501", "23503"].includes(code)) return error("NOT_FOUND", 404, "Only the owner can upload past sales.");
  return error("UNAVAILABLE", 503);
}
const today = () => new Date().toISOString().slice(0, 10);
async function file(request: Request): Promise<{ filename: string; text: string } | null> {
  if (new URL(request.url).searchParams.size !== 0 || !posJsonRequest(request)) return null;
  const value = await readPosJson(request, 3_000_000).catch(() => null) as Record<string, unknown> | null;
  if (value === null || typeof value !== "object" || Object.keys(value).sort().join(",") !== "filename,text") return null;
  const { filename, text } = value;
  return typeof filename === "string" && filename.trim().length > 0 && filename.length <= 200 && typeof text === "string" && text.length <= 3_000_000 ? { filename: filename.trim(), text } : null;
}
function owned(ctx: { owner: boolean; locations: readonly { id: string }[] }) { return ctx.owner ? ctx.locations[0]?.id ?? null : null; }

/** GET /api/v1/sales-history: the active uploads (owner and partners). */
export async function salesHistoryGET(request: Request) {
  const ctx = await context(request, "dashboard.read"); if (ctx instanceof Response) return ctx;
  const loc = owned(ctx);
  if (loc === null || new URL(request.url).searchParams.size !== 0) return error("NOT_FOUND", 404, "Only the owner can upload past sales.");
  try { return success(await listSalesHistoryUploads(policyPool(), { sessionId: ctx.sessionId, locationId: loc })); } catch (e) { return refused(e); }
}
/** POST /api/v1/sales-history/check {filename, text}: read the file and say what would be added, without saving. */
export async function salesHistoryCheckPOST(request: Request) {
  const ctx = await context(request, "dashboard.sales_history.write"); if (ctx instanceof Response) return ctx;
  if (!ctx.owner) return error("NOT_FOUND", 404, "Only the owner can upload past sales.");
  const input = await file(request); if (input === null) return invalid();
  const result = checkSalesHistory(input.text, ctx.locations, today());
  return success({ ...result, rows: result.rows.length, problems: result.problems.slice(0, 200), problem_count: result.problems.length });
}
/** POST /api/v1/sales-history {filename, text}: save the rows that are ready (rows with a problem are skipped). */
export async function salesHistoryPOST(request: Request) {
  const ctx = await context(request, "dashboard.sales_history.write"); if (ctx instanceof Response) return ctx;
  if (!ctx.owner) return error("NOT_FOUND", 404, "Only the owner can upload past sales.");
  const input = await file(request); if (input === null) return invalid();
  const result = checkSalesHistory(input.text, ctx.locations, today());
  if (result.rows.length === 0) return error("INVALID_FIELDS", 422, "No rows are ready to add.");
  if (result.rows.length > 20_000) return error("INVALID_FIELDS", 422, "Up to 20,000 rows per file. Split the file and upload each part.");
  try { return success({ ...(await uploadSalesHistory(policyPool(), { sessionId: ctx.sessionId, filename: input.filename, rows: result.rows })), skipped: result.problems.length }, 201); }
  catch (e) { return refused(e); }
}
/** DELETE /api/v1/sales-history/{uploadId}: undo a whole upload. */
export async function salesHistoryDELETE(request: Request, params: Promise<{ uploadId: string }>) {
  const ctx = await context(request, "dashboard.sales_history.write"); if (ctx instanceof Response) return ctx;
  const { uploadId } = await params, id = uuidString(uploadId), loc = owned(ctx);
  if (id === null || loc === null || new URL(request.url).searchParams.size !== 0) return error("NOT_FOUND", 404);
  try { return success(await undoSalesHistoryUpload(policyPool(), { sessionId: ctx.sessionId, locationId: loc, uploadId: id })); } catch (e) { return refused(e); }
}
/** GET /api/v1/sales-history/template: the CSV template. */
export async function salesHistoryTemplateGET(request: Request) {
  const ctx = await context(request, "dashboard.read"); if (ctx instanceof Response) return ctx;
  return new Response(SALES_HISTORY_TEMPLATE, { headers: { ...headers, "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="past-sales-template.csv"' } });
}
