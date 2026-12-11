import { clientOperations, type ClientOperation } from "@bm/contracts";
import { saveOutcome, retryAfterSeconds, type SaveOutcome } from "./errors.js";

export type ClientMethod = "GET" | "POST" | "PATCH";
export interface PortableRequest {
  readonly method: ClientMethod;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
}
export type ApiTransport = (request: PortableRequest) => Promise<Response>;
export type ReplyDecoder<T> = (reply: unknown) => T | Promise<T>;

/** Raw payloads, credentials, URLs and provider exceptions are not retained. */
export class ApiClientError extends Error {
  readonly outcome: SaveOutcome;
  constructor(readonly status: number, readonly method: ClientMethod, readonly code: string,
    readonly retryAfter: number | undefined = undefined) {
    super(status === 0 ? "The request could not be confirmed." : "The server refused the request.");
    this.name = "ApiClientError";
    this.outcome = saveOutcome({ status, method, code });
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
export function clientId(value: string): string {
  if (!uuid.test(value)) throw new TypeError("A valid record identifier is required.");
  return value;
}
export function commandKey(value: string): string {
  if (value.length < 1 || value.length > 128 || /[\u0000-\u0020\u007f]/u.test(value)) throw new TypeError("A valid original command key is required.");
  return value;
}
function responseCode(value: unknown): string {
  if (value === null || typeof value !== "object") return "REFUSED";
  const row = value as Record<string, unknown>;
  const nested = row.error !== null && typeof row.error === "object" ? row.error as Record<string, unknown> : {};
  const code = row.code ?? nested.code ?? row.error;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,80}$/u.test(code) ? code : "REFUSED";
}

/** Stateless, presentation-neutral HTTP boundary. Decoders must validate an
 * unknown response; a TypeScript generic alone never asserts server data. */
export class BusinessApiClient {
  constructor(private readonly transport: ApiTransport) {}
  async call<T>(operation: ClientOperation, options: {
    readonly parameters?: Readonly<Record<string, string>>;
    readonly query?: Readonly<Record<string, string>>;
    readonly body?: unknown;
    readonly key?: string;
    readonly signal?: AbortSignal;
    readonly confirmLarge?: boolean;
  }, decode: ReplyDecoder<T>): Promise<T> {
    const definition = clientOperations[operation];
    const used = new Set<string>();
    const path = definition.path.replace(/\{([A-Za-z]+)\}/gu, (_match, name: string) => {
      used.add(name); return clientId(options.parameters?.[name] ?? "");
    });
    if (Object.keys(options.parameters ?? {}).some(name => !used.has(name))) throw new TypeError("Unknown path parameter.");
    const query = new URLSearchParams(options.query);
    const method = definition.method;
    if (method === "GET" && (options.body !== undefined || options.key !== undefined)) throw new TypeError("A read cannot send a command.");
    // Snapshot before the first await: a caller's newer typing cannot change an
    // in-flight command, including its key, location or original body.
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const headers = Object.freeze({ accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json; charset=utf-8" }),
      ...(options.key === undefined ? {} : { "idempotency-key": commandKey(options.key) }),
      ...(operation === "createSafeDrop" && options.confirmLarge === true ? { "x-bm-confirm-large-amount": "yes" } : {}) });
    let response: Response;
    try {
      response = await this.transport(Object.freeze({ method, path: `/api/v1${path}${query.size === 0 ? "" : `?${query}`}`,
        headers, ...(body === undefined ? {} : { body }), ...(options.signal === undefined ? {} : { signal: options.signal }) }));
    } catch { throw new ApiClientError(0, method, "TRANSPORT_UNCERTAIN"); }
    if (response.ok && response.status !== definition.success) throw new ApiClientError(0, method, "UNEXPECTED_REPLY_STATUS");
    if (response.ok && !/^application\/json(?:;|$)/iu.test(response.headers.get("content-type") ?? "")) throw new ApiClientError(0, method, "UNEXPECTED_REPLY_TYPE");
    let reply: unknown;
    try { reply = await response.json(); }
    catch { throw new ApiClientError(response.ok ? 0 : response.status, method, "UNREADABLE_REPLY"); }
    if (!response.ok) throw new ApiClientError(response.status, method, responseCode(reply), retryAfterSeconds(response.headers.get("retry-after")));
    try { return await decode(reply); }
    catch { throw new ApiClientError(0, method, "UNVERIFIED_REPLY"); }
  }
}

/** Browser/fetch adapter. Native authentication is a separate explicit adapter;
 * this never invents Origin, cookies, X-Mobile or a privileged request header. */
export function createFetchTransport(input: { readonly baseUrl: string; readonly fetch: typeof fetch; readonly allowLoopbackHttp?: boolean }): ApiTransport {
  const base = new URL(input.baseUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (base.username !== "" || base.password !== "" || base.search !== "" || base.hash !== "" || base.pathname !== "/"
    || (base.protocol !== "https:" && !(input.allowLoopbackHttp === true && local && base.protocol === "http:"))) throw new TypeError("Use an HTTPS API origin.");
  return request => {
    const url = new URL(request.path, base);
    if (!request.path.startsWith("/api/v1/") || request.path.includes("\\") || url.origin !== base.origin || !url.pathname.startsWith("/api/v1/") || url.hash !== "") throw new TypeError("Invalid API destination.");
    return input.fetch(url.href, { method: request.method, headers: { ...request.headers },
      credentials: "same-origin", redirect: "error", cache: "no-store",
      ...(request.body === undefined ? {} : { body: request.body }), ...(request.signal === undefined ? {} : { signal: request.signal }) });
  };
}
