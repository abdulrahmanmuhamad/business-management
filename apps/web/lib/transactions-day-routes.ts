import { databaseErrorCode, readTransactionsDay } from "@bm/database";
import { randomUUID } from "node:crypto";
import { requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessReadRateLimit } from "./business-rate-limit";
import { authenticatedContext, policyPool } from "./server-context";

const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const error = (code: string, status: number, message: string) => Response.json({ code, request_id: randomUUID(), message }, { status, headers });
const isDate = (value: string | null): value is string => value !== null && /^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

/** GET ?business_date=YYYY-MM-DD&part=safe_drops|payouts|pnc: one part of a business day, whole, for Daily transactions (owner, 19 Dec 2026). */
export async function transactionsDayGET(request: Request, { params }: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOriginRead(request)) return error("FORBIDDEN", 403, "Request origin is not authorized.");
  const value = await authenticatedContext();
  if (value === null) return error("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId } = await params;
  if (value.policy.tenantId === undefined || uuidString(locationId) === null) return error("NOT_FOUND", 404, "Daily transactions are not available for you here.");
  const query = new URL(request.url).searchParams, businessDate = query.get("business_date"), part = query.get("part");
  if (query.size !== 2 || !isDate(businessDate) || (part !== "safe_drops" && part !== "payouts" && part !== "pnc")) return error("INVALID_REQUEST", 400, "Choose a day and try again.");
  const support = value.policy.supportGrantId ?? null;
  const limited = consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, sessionId: value.session.session.id,
    supportGrantId: support, locationId, operation: `operations.transactions.${part}.read` });
  if (!limited.allowed) return error("RATE_LIMITED", 429, "Too many refreshes in a minute. Wait a moment and try again.");
  try {
    return Response.json(await readTransactionsDay(policyPool(), { sessionId: value.session.session.id, supportGrantId: support, locationId, businessDate, part }), { headers });
  } catch (failure) {
    const code = databaseErrorCode(failure);
    if (["BM404", "42501"].includes(code)) return error("NOT_FOUND", 404, "Daily transactions are not available for you here.");
    if (["BM422", "22007", "22008"].includes(code)) return error("INVALID_REQUEST", 400, "Choose a day and try again.");
    return error("UNAVAILABLE", 503, "This part of the day could not be loaded. Try again.");
  }
}
