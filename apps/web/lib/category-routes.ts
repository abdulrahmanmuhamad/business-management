import {
  addCashCategory, databaseErrorCode, databaseErrorConstraint, isPasskeyStepUp, PASSKEY_STEP_UP_MESSAGE, readCashCategories, readCategoryEntries, readCategoryManager, readCategoryTotals,
  removeCashCategory, renameCashCategory, setCategoryManager
} from "@bm/database";
import { isAddedCategory } from "@bm/domain";
import { randomUUID } from "node:crypto";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

/** Categories for payouts and safe drops (owner, 31 Dec 2026, migration 293). */
type Params = { params: Promise<{ locationId?: string; membershipId?: string } | undefined> };
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "This isn’t available right now. Try again.") => success({ code, request_id: randomUUID(), message }, status);
const invalid = () => error("INVALID_REQUEST", 400, "Check the values and try again.");
const keys = (value: object, expected: string) => Object.keys(value).sort().join(",") === expected;
const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const standard: readonly string[] = ["PNC Safe", "Reg Safe", "Liquid Cash", "Vendor", "Payroll", "Owner Expense"];
const isKey = (value: unknown): value is string => typeof value === "string" && (standard.includes(value) || isAddedCategory(value));
const isName = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && value.length <= 200;

function refused(value: unknown): Response {
  if (isPasskeyStepUp(value)) return error("PASSKEY_REQUIRED", 403, PASSKEY_STEP_UP_MESSAGE);
  const plain: Record<string, [number, string]> = {
    category_name: [422, "Enter a name of 1 to 40 characters."],
    category_name_taken: [409, "There is already a category with that name at this store, or at one of the stores you picked."],
    category_limit: [409, "A store can have 30 added categories of each kind. Remove one first."],
    category_changed: [409, "Someone changed this name just now. Reload and try again."],
    category_missing: [404, "This category isn’t here any more. Reload and try again."],
    category_not_allowed: [403, "You can’t change categories at this store. Ask the owner."],
    category_access: [404, "This isn’t available for you here."],
    category_period: [422, "Pick a period of up to one year, with the first day first."],
    virtual_access: [404, "This isn’t available for you here."],
    virtual_owner_only: [403, "Only the owner or a partner can do this."]
  };
  const constraint = databaseErrorConstraint(value), hit = constraint === undefined ? undefined : plain[constraint];
  if (hit) return error(hit[0] === 409 ? "STATE_CONFLICT" : hit[0] === 404 ? "NOT_FOUND" : hit[0] === 403 ? "FORBIDDEN" : "INVALID_FIELDS", hit[0], hit[1]);
  const code = databaseErrorCode(value);
  if (["BM404", "42501", "23503"].includes(code)) return error("NOT_FOUND", 404, "This isn’t available for you here.");
  if (["BM409", "40001", "40P01", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Someone changed this just now. Reload and try again.");
  if (["BM422", "22007", "22008", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the values and try again.");
  return error("UNAVAILABLE", 503);
}
async function context(request: Request, params: Params["params"], write: boolean) {
  if (!(write ? requireSameOrigin(request) : requireSameOriginRead(request))) return error("FORBIDDEN", 403);
  const value = await authenticatedContext().catch(() => undefined);
  if (value === undefined) return error("UNAVAILABLE", 503);
  if (value === null) return error("UNAUTHENTICATED", 401);
  if (value.policy.tenantId === undefined || value.policy.supportGrantId !== undefined) return error("NOT_FOUND", 404);
  const raw = (await params) ?? {}, locationId = uuidString(raw.locationId ?? ""), membershipId = raw.membershipId === undefined ? "" : uuidString(raw.membershipId);
  if (locationId === null || membershipId === null) return error("NOT_FOUND", 404);
  const limited = write
    ? consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation: "cash_categories.write" })
    : consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, sessionId: value.session.session.id, supportGrantId: null, locationId, operation: "cash_categories.read" });
  if (!limited.allowed) return error("RATE_LIMITED", 429, "Too many changes in a minute. Wait a moment and try again.");
  return { sessionId: value.session.session.id, locationId, membershipId };
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (!posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null) as unknown;
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
/** [?from=&through=]: both or neither. */
function period(request: Request): { from: string | null; through: string | null } | null {
  const query = new URL(request.url).searchParams, from = query.get("from"), through = query.get("through");
  if (from === null && through === null) return { from, through };
  return from !== null && through !== null && isDate(from) && isDate(through) ? { from, through } : null;
}

/** GET: this store's categories with who changed them, and the stores where this person may add one. */
export async function categoriesGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false); if (ctx instanceof Response) return ctx;
  try { return success(await readCashCategories(policyPool(), ctx)); } catch (e) { return refused(e); }
}
/** POST { kind, name, location_ids }: add a category at this store and any others picked. Every store needs the right; all or none. */
export async function categoriesPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params, true); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "kind,location_ids,name") || !(input.kind === "payout" || input.kind === "safe_drop") || !isName(input.name) || !Array.isArray(input.location_ids)
    || input.location_ids.length < 1 || input.location_ids.length > 200) return invalid();
  const places = input.location_ids.map((item) => typeof item === "string" ? uuidString(item) : null).filter((item): item is string => item !== null);
  if (places.length !== input.location_ids.length) return invalid();
  try { return success(await addCashCategory(policyPool(), { sessionId: ctx.sessionId, locationIds: places, kind: input.kind, name: input.name }), 201); } catch (e) { return refused(e); }
}
/** PUT { key, was, name }: rename a category at this store. Old entries show the new name too. */
export async function categoriesPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params, true); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "key,name,was") || !isKey(input.key) || !isName(input.name) || !isName(input.was)) return invalid();
  try { return success(await renameCashCategory(policyPool(), { ...ctx, key: input.key, was: input.was, name: input.name })); } catch (e) { return refused(e); }
}
/** PUT { key, removed }: remove a category the store added, or bring it back. Its entries are kept either way. */
export async function categoryRemovedPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params, true); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "key,removed") || !isKey(input.key) || typeof input.removed !== "boolean") return invalid();
  try { return success(await removeCashCategory(policyPool(), { ...ctx, key: input.key, back: !input.removed })); } catch (e) { return refused(e); }
}
/** GET [?from=&through=]: every category's amount and number of entries in a period, today without one. */
export async function categoryTotalsGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false); if (ctx instanceof Response) return ctx;
  const when = period(request); if (when === null) return invalid();
  try { return success(await readCategoryTotals(policyPool(), { ...ctx, ...when })); } catch (e) { return refused(e); }
}
/** GET ?key=[&from=&through=&skip=]: one category's entries in a period, 100 at a time. */
export async function categoryEntriesGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false); if (ctx instanceof Response) return ctx;
  const when = period(request), query = new URL(request.url).searchParams, key = query.get("key"), skip = query.get("skip") ?? "0";
  if (when === null || !isKey(key) || !/^\d{1,6}$/u.test(skip)) return invalid();
  try { return success(await readCategoryEntries(policyPool(), { ...ctx, ...when, key, skip: Number(skip) })); } catch (e) { return refused(e); }
}
/** GET: may this manager change categories at this store? */
export async function categoryManagerGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, false); if (ctx instanceof Response) return ctx;
  try { return success(await readCategoryManager(policyPool(), ctx)); } catch (e) { return refused(e); }
}
/** PUT { allowed }: owner and partners. Needs a recent passkey sign-in. */
export async function categoryManagerPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params, true); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "allowed") || typeof input.allowed !== "boolean") return invalid();
  try { return success(await setCategoryManager(policyPool(), { ...ctx, allowed: input.allowed })); } catch (e) { return refused(e); }
}
