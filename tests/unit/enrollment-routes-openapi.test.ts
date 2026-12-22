import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routeState = vi.hoisted(() => ({ current: null as null | {
  session: { session: { id: string } };
  policy: { userId: string; tenantId: string; allowed: boolean };
} }));
const database = vi.hoisted(() => ({
  create: vi.fn(), list: vi.fn(), rotate: vi.fn(), revoke: vi.fn(), status: vi.fn(), redeem: vi.fn()
}));
const authHandler = vi.hoisted(() => vi.fn());

vi.mock("@bm/database", () => ({
  createEnrollmentInvitation: database.create,
  listEnrollmentInvitations: database.list,
  rotateEnrollmentInvitation: database.rotate,
  revokeEnrollmentInvitation: database.revoke,
  enrollmentInvitationStatus: database.status,
  redeemEnrollmentInvitation: database.redeem,
  databaseErrorCode: (error: unknown) => error !== null && typeof error === "object" && "code" in error ? error.code : "UNKNOWN",
  databaseErrorConstraint: (error: unknown) => error !== null && typeof error === "object" && "constraint" in error ? error.constraint : undefined,
  // Review H1 (migration 279): the passkey step-up refusal.
  isPasskeyStepUp: (error: unknown) => error !== null && typeof error === "object" && "constraint" in error && error.constraint === "passkey_step_up",
  PASSKEY_STEP_UP_MESSAGE: "Confirm with your passkey to make this change."
}));
vi.mock("../../apps/web/lib/server-context.js", () => ({
  authenticatedContext: vi.fn(async () => routeState.current),
  policyPool: vi.fn(() => ({ mocked: true }))
}));
vi.mock("../../apps/web/lib/enrollment-authority.js", () => ({
  canManageEnrollment: (policy: { allowed?: boolean }) => policy.allowed === true
}));
vi.mock("../../apps/web/lib/auth.js", () => ({
  businessAuthHandler: authHandler,
  createDefaultOtpRequestDeadline: () => ({
    timing: { now: () => 0, wait: async () => undefined, durationMilliseconds: 4_500, cleanupMarginMilliseconds: 300 },
    startedAt: 0, publicDeadline: 4_500, workDeadline: 4_200
  })
}));

import { GET as listInvitations, POST as createInvitation } from "../../apps/web/app/api/v1/enrollment-invitations/route.js";
import { POST as rotateInvitation } from "../../apps/web/app/api/v1/enrollment-invitations/[invitationId]/rotate/route.js";
import { POST as revokeInvitation } from "../../apps/web/app/api/v1/enrollment-invitations/[invitationId]/revoke/route.js";
import { POST as invitationStatus } from "../../apps/web/app/api/v1/enrollment/status/route.js";
import { POST as sendOtp } from "../../apps/web/app/api/v1/enrollment/otp/route.js";
import { POST as redeemInvitation } from "../../apps/web/app/api/v1/enrollment/redeem/route.js";

type JsonObject = Record<string, unknown>;
const contract = JSON.parse(readFileSync("docs/m0/contracts/openapi.json", "utf8")) as {
  paths: Record<string, Record<string, { responses: Record<string, { $ref?: string; content?: { "application/json"?: { schema: unknown } } }> }>>;
  components: JsonObject;
};

function pointer(ref: string): unknown {
  let value: unknown = contract;
  for (const part of ref.slice(2).split("/")) {
    value = (value as JsonObject)[part.replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  return value;
}

function dereference(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dereference);
  if (value === null || typeof value !== "object") return value;
  const object = value as JsonObject;
  if (typeof object.$ref === "string" && object.$ref.startsWith("#/")) return dereference(pointer(object.$ref));
  return Object.fromEntries(Object.entries(object).map(([key, child]) => [key, dereference(child)]));
}

function validates(schema: unknown, value: unknown): boolean {
  const resolved = dereference(schema) as JsonObject;
  if (Array.isArray(resolved.oneOf)) return resolved.oneOf.filter((branch) => validates(branch, value)).length === 1;
  if ("const" in resolved && value !== resolved.const) return false;
  if (Array.isArray(resolved.enum) && !resolved.enum.includes(value)) return false;
  if (resolved.type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as JsonObject; const properties = resolved.properties as JsonObject | undefined;
    if (Array.isArray(resolved.required) && resolved.required.some((key) => typeof key === "string" && !(key in record))) return false;
    if (resolved.additionalProperties === false && Object.keys(record).some((key) => properties?.[key] === undefined)) return false;
    return Object.entries(record).every(([key, child]) => properties?.[key] === undefined || validates(properties[key], child));
  }
  if (resolved.type === "array") return Array.isArray(value) && value.every((child) => validates(resolved.items, child));
  if (resolved.type === "string") {
    if (typeof value !== "string") return false;
    if (typeof resolved.minLength === "number" && value.length < resolved.minLength) return false;
    if (typeof resolved.maxLength === "number" && value.length > resolved.maxLength) return false;
    if (typeof resolved.pattern === "string" && !(new RegExp(resolved.pattern, "u")).test(value)) return false;
    if (resolved.format === "uuid" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) return false;
    if (resolved.format === "email" && !/^[^@\s]+@[^@\s]+$/u.test(value)) return false;
    if (resolved.format === "date-time" && Number.isNaN(Date.parse(value))) return false;
  }
  if (resolved.type === "integer" && !Number.isInteger(value)) return false;
  if (resolved.type === "boolean" && typeof value !== "boolean") return false;
  return true;
}

const origin = "http://localhost:3100";
const invitationId = "11111111-1111-4111-8111-111111111111";
const token = "x".repeat(43);
const headers = (key = randomUUID()) => ({ origin, "sec-fetch-site": "same-origin", "content-type": "application/json", "idempotency-key": key });
function post(path: string, body: unknown, key?: string): Request {
  return new Request(`${origin}/api/v1${path}`, { method: "POST", headers: headers(key), body: JSON.stringify(body) });
}
function get(path: string): Request { return new Request(`${origin}/api/v1${path}`, { headers: headers() }); }
function context() { return { params: Promise.resolve({ invitationId }) }; }
function authenticated(allowed = true): void {
  routeState.current = { session: { session: { id: randomUUID() } }, policy: { userId: randomUUID(), tenantId: randomUUID(), allowed } };
}

async function assertContract(path: string, method: string, response: Response): Promise<JsonObject> {
  const body = await response.json() as JsonObject;
  const responseContract = contract.paths[path][method].responses[String(response.status)];
  const resolved = responseContract.$ref === undefined ? responseContract : pointer(responseContract.$ref) as typeof responseContract;
  const schema = resolved.content?.["application/json"]?.schema;
  expect(schema, `${method} ${path} ${response.status} documented schema`).toBeDefined();
  expect(validates(schema, body), `${method} ${path} ${response.status} actual body`).toBe(true);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("pragma")).toBe("no-cache");
  if (response.status === 429) expect(response.headers.get("retry-after")).toMatch(/^[1-9][0-9]*$/u);
  if (response.status >= 400) expect(JSON.stringify(body)).not.toMatch(/token|secret|email|recipient|database|constraint/iu);
  return body;
}

beforeEach(() => {
  process.env.BM_ENV = "test";
  process.env.BETTER_AUTH_URL = origin;
  process.env.BETTER_AUTH_SECRET = "synthetic-unit-test-secret-00000000000000000000";
  process.env.AUTH_RP_ID = "localhost";
  process.env.AUTH_RP_ORIGIN = origin;
  process.env.AUTH_MAIL_MODE = "capture";
  vi.clearAllMocks(); authenticated();
  database.list.mockResolvedValue([]);
  database.create.mockResolvedValue({ id: invitationId, version: 1, expires_at: "2026-09-29T00:00:00.000Z", secret: token });
  database.rotate.mockResolvedValue({ id: invitationId, version: 2, expires_at: "2026-09-29T00:00:00.000Z" });
  database.revoke.mockResolvedValue({ id: invitationId, version: 2, state: "revoked" });
  database.status.mockResolvedValue({ available: false, state: "unavailable" });
  database.redeem.mockResolvedValue({ state: "unavailable" });
  authHandler.mockResolvedValue(Response.json({ success: true }, { headers: { "cache-control": "private, no-store", pragma: "no-cache" } }));
});

describe("actual controlled-enrollment routes match OpenAPI", () => {
  it("executes normal success responses for all seven operations", async () => {
    await assertContract("/enrollment-invitations", "get", await listInvitations(get("/enrollment-invitations")));
    await assertContract("/enrollment-invitations", "post", await createInvitation(post("/enrollment-invitations", { email: "new@example.invalid", role: "employee", expiresInHours: 24 })));
    await assertContract("/enrollment-invitations/{invitationId}/rotate", "post", await rotateInvitation(post(`/enrollment-invitations/${invitationId}/rotate`, { expectedVersion: 1, expiresInHours: 24, replacementSecret: token }), context()));
    await assertContract("/enrollment-invitations/{invitationId}/revoke", "post", await revokeInvitation(post(`/enrollment-invitations/${invitationId}/revoke`, { expectedVersion: 1 }), context()));
    await assertContract("/enrollment/status", "post", await invitationStatus(post("/enrollment/status", { token })));
    await assertContract("/enrollment/otp", "post", await sendOtp(post("/enrollment/otp", { token, email: "new@example.invalid" })));
    await assertContract("/enrollment/redeem", "post", await redeemInvitation(post("/enrollment/redeem", { token })));
  });

  it("rejects malformed and over-limit OTP bodies before eligibility or delivery", async () => {
    const malformed = await sendOtp(new Request(`${origin}/api/v1/enrollment/otp`, {
      method: "POST", headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: "{"
    }));
    expect(malformed.status).toBe(200);
    expect(await malformed.json()).toEqual({ success: true });
    const oversized = await sendOtp(new Request(`${origin}/api/v1/enrollment/otp`, {
      method: "POST", headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify({ token, email: `${"a".repeat(1_024)}@example.invalid` })
    }));
    expect(oversized.status).toBe(200);
    expect(await oversized.json()).toEqual({ success: true });
    expect(authHandler).not.toHaveBeenCalled();
  });

  it("executes every documented validation, authentication, authorization, and conflict family", async () => {
    await assertContract("/enrollment-invitations", "post", await createInvitation(post("/enrollment-invitations", {})));
    await assertContract("/enrollment-invitations/{invitationId}/rotate", "post", await rotateInvitation(post(`/enrollment-invitations/${invitationId}/rotate`, {}), context()));
    await assertContract("/enrollment-invitations/{invitationId}/revoke", "post", await revokeInvitation(post(`/enrollment-invitations/${invitationId}/revoke`, {}), context()));
    await assertContract("/enrollment/redeem", "post", await redeemInvitation(post("/enrollment/redeem", {})));

    routeState.current = null;
    await assertContract("/enrollment-invitations", "get", await listInvitations(get("/enrollment-invitations")));
    await assertContract("/enrollment-invitations", "post", await createInvitation(post("/enrollment-invitations", {})));
    await assertContract("/enrollment-invitations/{invitationId}/rotate", "post", await rotateInvitation(post(`/enrollment-invitations/${invitationId}/rotate`, {}), context()));
    await assertContract("/enrollment-invitations/{invitationId}/revoke", "post", await revokeInvitation(post(`/enrollment-invitations/${invitationId}/revoke`, {}), context()));
    await assertContract("/enrollment/redeem", "post", await redeemInvitation(post("/enrollment/redeem", {})));

    authenticated(false);
    await assertContract("/enrollment-invitations", "get", await listInvitations(get("/enrollment-invitations")));
    await assertContract("/enrollment-invitations", "post", await createInvitation(post("/enrollment-invitations", { email: "new@example.invalid", role: "employee", expiresInHours: 24 })));
    await assertContract("/enrollment-invitations/{invitationId}/rotate", "post", await rotateInvitation(post(`/enrollment-invitations/${invitationId}/rotate`, { expectedVersion: 1, expiresInHours: 24, replacementSecret: token }), context()));
    await assertContract("/enrollment-invitations/{invitationId}/revoke", "post", await revokeInvitation(post(`/enrollment-invitations/${invitationId}/revoke`, { expectedVersion: 1 }), context()));

    authenticated();
    for (const constraint of ["user_enrollment_idempotency_conflict", "user_enrollment_state_conflict"]) {
      const failure = { code: "BM409", constraint };
      database.create.mockRejectedValueOnce(failure);
      await assertContract("/enrollment-invitations", "post", await createInvitation(post("/enrollment-invitations", { email: "new@example.invalid", role: "employee", expiresInHours: 24 })));
      database.rotate.mockRejectedValueOnce(failure);
      await assertContract("/enrollment-invitations/{invitationId}/rotate", "post", await rotateInvitation(post(`/enrollment-invitations/${invitationId}/rotate`, { expectedVersion: 1, expiresInHours: 24, replacementSecret: token }), context()));
      database.revoke.mockRejectedValueOnce(failure);
      await assertContract("/enrollment-invitations/{invitationId}/revoke", "post", await revokeInvitation(post(`/enrollment-invitations/${invitationId}/revoke`, { expectedVersion: 1 }), context()));
      database.redeem.mockRejectedValueOnce(failure);
      await assertContract("/enrollment/redeem", "post", await redeemInvitation(post("/enrollment/redeem", { token })));
    }
  });

  it("executes a real operation-scoped 429 for every route without spilling buckets", async () => {
    const cases = [
      ["/enrollment-invitations", "get", () => listInvitations(get("/enrollment-invitations"))],
      ["/enrollment-invitations", "post", () => createInvitation(post("/enrollment-invitations", { email: "new@example.invalid", role: "employee", expiresInHours: 24 }))],
      ["/enrollment-invitations/{invitationId}/rotate", "post", () => rotateInvitation(post(`/enrollment-invitations/${invitationId}/rotate`, { expectedVersion: 1, expiresInHours: 24, replacementSecret: token }), context())],
      ["/enrollment-invitations/{invitationId}/revoke", "post", () => revokeInvitation(post(`/enrollment-invitations/${invitationId}/revoke`, { expectedVersion: 1 }), context())],
      ["/enrollment/status", "post", () => invitationStatus(post("/enrollment/status", { token }))],
      ["/enrollment/otp", "post", () => sendOtp(post("/enrollment/otp", { token, email: "new@example.invalid" }))],
      ["/enrollment/redeem", "post", () => redeemInvitation(post("/enrollment/redeem", { token }))]
    ] as const;
    for (const [path, method, invoke] of cases) {
      authenticated();
      let limited: Response | undefined;
      for (let attempt = 0; attempt <= 30; attempt += 1) {
        const response = await invoke();
        if (response.status === 429) { limited = response; break; }
      }
      expect(limited, `${method} ${path} reached its own fixed-window limit`).toBeDefined();
      await assertContract(path, method, limited as Response);
    }
  });
});
