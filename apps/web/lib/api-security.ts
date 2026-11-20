export function requireSameOrigin(request: Request): boolean {
  const configured = process.env.BETTER_AUTH_URL;
  if (configured === undefined) return false;
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  return origin === new URL(configured).origin && (fetchSite === null || fetchSite === "same-origin");
}

export function requireSameOriginRead(request: Request): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;

  const configured = process.env.BETTER_AUTH_URL;
  if (configured === undefined) return false;

  let configuredUrl: URL;
  let requestUrl: URL;

  try {
    configuredUrl = new URL(configured);
    requestUrl = new URL(request.url);
  } catch {
    return false;
  }

  const directOriginMatches = requestUrl.origin === configuredUrl.origin;

  const host = request.headers.get("host");
  const forwardedProtocol = request.headers.get("x-forwarded-proto");

  const trustedProxyOriginMatches =
    host === configuredUrl.host &&
    forwardedProtocol === configuredUrl.protocol.slice(0, -1);

  if (!directOriginMatches && !trustedProxyOriginMatches) return false;

  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;

  const origin = request.headers.get("origin");
  if (origin !== null && origin !== configuredUrl.origin) return false;

  return origin !== null || fetchSite === "same-origin";
}

export function objectBody(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function strictObjectBody(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> | null {
  const body = objectBody(value);
  if (body === null || Object.keys(body).some((key) => !allowedKeys.includes(key))) return null;
  return body;
}

export function idempotencyKey(request: Request): string | null {
  const key = request.headers.get("idempotency-key");
  return key !== null && key.length >= 8 && key.length <= 200 &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(key) ? key : null;
}

export function stringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;
}

export function uuidString(value: unknown): string | null {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
    ? value : null;
}

export function commandErrorResponse(error: unknown, defaultError: "forbidden" | "invalid_request" = "forbidden") {
  const monthClosed = monthClosedResponse(error); if (monthClosed) return monthClosed;
  if (error instanceof OptimisticConflictError) {
    return Response.json({
      error: "optimistic_conflict", expectedVersion: error.expectedVersion, actualVersion: error.actualVersion
    }, { status: 409 });
  }
  if (error instanceof IdempotencyConflictError) {
    return Response.json({ error: "idempotency_conflict" }, { status: 409 });
  }
  if (error instanceof TypeError) return Response.json({ error: "invalid_request" }, { status: 400 });
  return Response.json({ error: defaultError }, { status: defaultError === "forbidden" ? 403 : 400 });
}
import { monthClosedResponse } from "./month-closed";
import { IdempotencyConflictError, OptimisticConflictError } from "@bm/domain";
