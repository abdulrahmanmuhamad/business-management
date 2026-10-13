import { randomUUID } from "node:crypto";
import { databaseErrorCode, discoverOwnFuel } from "@bm/database";
import { requireSameOriginRead, uuidString } from "./api-security";
import { authenticatedContext, policyPool } from "./server-context";
import { boundedCursorSecret } from "./bounded-cursor";
import { encodePersonalFuelCursor, parsePersonalFuelCursor } from "./personal-fuel-cursor";

const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const response = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number) => response({ code, request_id: randomUUID(),
  message: "The requested personal Fuel contribution is unavailable." }, status);

export function personalFuelGET(collection: "contributions" | "detail" | "revisions") {
  return async (request: Request, context: { params: Promise<{ contributionId?: string }> }) => {
    if (!requireSameOriginRead(request)) return error("FORBIDDEN", 403);
    const value = await authenticatedContext();
    if (value === null) return error("UNAUTHENTICATED", 401);
    if (value.policy.tenantId === undefined || value.policy.membership === undefined ||
        value.policy.supportGrantId !== undefined) return error("NOT_FOUND", 404);
    const { contributionId } = (await context.params) ?? {};
    if (collection !== "contributions" && uuidString(contributionId ?? null) === null) return error("NOT_FOUND", 404);
    const query = new URL(request.url).searchParams;
    const allowed = collection === "detail" ? [] : ["limit", "cursor"];
    if ([...query.keys()].some(k => !allowed.includes(k) || query.getAll(k).length !== 1)) return error("INVALID_REQUEST", 400);
    const rawLimit = query.get("limit") ?? "25";
    if (!/^(?:[1-9][0-9]?|100)$/u.test(rawLimit)) return error("INVALID_REQUEST", 400);
    const scope = { actorUserId: value.session.user.id, tenantId: value.policy.tenantId,
      locationId: "me", supportGrantId: null, collection: `personal.fuel.${collection}`,
      filter: JSON.stringify([value.session.session.id, contributionId ?? null, rawLimit]) };
    try {
      const token = query.get("cursor");
      const state = token === null ? null : parsePersonalFuelCursor(token, boundedCursorSecret(), scope);
      if (token !== null && state === null) return error("INVALID_REQUEST", 400);
      const snapshot = state?.snapshot == null ? null : JSON.parse(state.snapshot) as {
        at: string; f: string; v: number | null; h: number | null;
      };
      const page = await discoverOwnFuel(policyPool(), { sessionId: value.session.session.id, collection, limit: Number(rawLimit),
        ...(contributionId === undefined ? {} : { contributionId }),
        ...(state === null ? {} : { afterId: state.lastId }),
        ...(snapshot === null ? {} : { asOf: snapshot.at, authority: snapshot.f,
          ...(snapshot.v === null ? {} : { afterVersion: snapshot.v }),
          ...(snapshot.h === null ? {} : { headVersion: snapshot.h }) }) });
      if (collection === "detail") return response(page);
      const next = page.next === null ? null : encodePersonalFuelCursor(boundedCursorSecret(), scope, {
        lastId: page.next, snapshot: JSON.stringify({ at: page.as_of, f: page.authority, v: page.last_version, h: page.head_version })
      });
      return response({ items: page.items, next_cursor: next });
    } catch (e) {
      const code = databaseErrorCode(e);
      if (["BM404", "42501"].includes(code)) return error("NOT_FOUND", 404);
      if (code === "BM409") return error("STATE_CONFLICT", 409);
      if (["BM422", "22P02"].includes(code)) return error("INVALID_REQUEST", 400);
      return error("UNAVAILABLE", 503);
    }
  };
}
