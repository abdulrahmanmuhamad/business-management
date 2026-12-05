import { createHash, randomUUID } from "node:crypto";
import diagnostics from "node:diagnostics_channel";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * FX-02 / UX-07: one request context per API attempt, created at ingress.
 *
 * Every `/api/` attempt gets an attempt reference: the client's `x-bm-request-id` when it is a well-formed UUID (so a
 * lost response still has a reference the person can quote), otherwise one minted here. The reference is returned in
 * the `x-bm-request-id` response header and forwarded to the route as a request header.
 *
 * This reference identifies one network attempt. It is NOT the financial command identity: a retried financial command
 * keeps its stable idempotency key / body request_id across attempts, and each attempt gets its own reference. The
 * trace stores only a SHA-256 of the idempotency key, so an operator can match a reported key without the trace
 * holding it.
 *
 * Recorded (redacted): reference, method, route template (identifiers replaced), status, duration, release, key hash.
 * Never recorded: query strings, bodies, cookies, OTPs, file URLs/paths, rates or amounts.
 *
 * It is installed through Node's documented HTTP diagnostics channels from `instrumentation.ts`, instead of a Next.js
 * proxy, because a proxy buffers request bodies (10 MB default) and would truncate large evidence uploads.
 */

export const requestIdHeader = "x-bm-request-id";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function validRequestId(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value);
}

/** The path with every identifier-like segment replaced, and no query string. Only for `/api/` paths. */
export function routeTemplate(rawUrl: string): string {
  const path = (rawUrl.split("?")[0] ?? "").split("#")[0] ?? "";
  return path.split("/").map((segment) => {
    if (segment === "") return segment;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(segment)) return ":id";
    if (/^\d{4}-\d{2}-\d{2}$/u.test(segment)) return ":date";
    if (/^\d+$/u.test(segment)) return ":n";
    if (/^[A-Za-z0-9_.~%-]{24,}$/u.test(segment)) return ":token";
    if (!/^[a-z][a-z0-9-]{0,63}$/u.test(segment)) return ":value";
    return segment;
  }).join("/");
}

export interface TraceRecord {
  readonly requestId: string;
  readonly method: string;
  readonly route: string;
  readonly status: number;
  readonly durationMs: number;
  readonly outcome: "completed" | "aborted";
  readonly release: string | null;
  readonly idempotencyKeySha256: string | null;
}

const mutating = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Which attempts are kept: every mutation (so a lost response can be resolved), and failed, refused-busy or slow reads. */
export function shouldKeep(record: Pick<TraceRecord, "method" | "status" | "durationMs" | "outcome">): boolean {
  return mutating.has(record.method) || record.outcome === "aborted" || record.status >= 500 || record.status === 409 || record.status === 429 || record.durationMs >= 10_000;
}

export function hashKey(value: string | string[] | undefined): string | null {
  const key = Array.isArray(value) ? value[0] : value;
  if (typeof key !== "string" || key.length === 0 || key.length > 200) return null;
  return createHash("sha256").update(key, "utf8").digest("hex");
}

type Sink = (record: TraceRecord) => void;
const started = new WeakMap<IncomingMessage, { readonly id: string; readonly at: number }>();
let installed = false;

export function installRequestTracing(sink: Sink): void {
  if (installed) return;
  installed = true;
  diagnostics.subscribe("http.server.request.start", (message) => {
    const { request, response } = message as { request: IncomingMessage; response: ServerResponse };
    if (!(request.url ?? "").startsWith("/api/")) return;
    const offered = request.headers[requestIdHeader];
    const id = validRequestId(offered) ? offered : randomUUID();
    request.headers[requestIdHeader] = id;
    try { response.setHeader(requestIdHeader, id); } catch { /* headers already sent: the trace still records it */ }
    started.set(request, { id, at: performance.now() });
    response.once("close", () => {
      const start = started.get(request);
      if (start === undefined) return;
      started.delete(request);
      const record: TraceRecord = {
        requestId: start.id,
        method: (request.method ?? "GET").toUpperCase().slice(0, 10),
        route: routeTemplate(request.url ?? "").slice(0, 300),
        status: response.writableFinished ? response.statusCode : 0,
        durationMs: Math.max(0, Math.round(performance.now() - start.at)),
        outcome: response.writableFinished ? "completed" : "aborted",
        release: /^[0-9a-f]{40}$/u.test(process.env.BM_RELEASE_SHA ?? "") ? (process.env.BM_RELEASE_SHA ?? null) : null,
        idempotencyKeySha256: hashKey(request.headers["idempotency-key"])
      };
      if (!shouldKeep(record)) return;
      try { sink(record); } catch { /* tracing never affects the request */ }
    });
  });
}

/** One redacted line per kept attempt on standard output (collected by the existing bounded `logs.sh`). */
export function logLine(record: TraceRecord): string {
  return JSON.stringify({ kind: "bm.request", request_id: record.requestId, method: record.method, route: record.route, status: record.status,
    duration_ms: record.durationMs, outcome: record.outcome, release: record.release, idempotency_key_sha256: record.idempotencyKeySha256 });
}
