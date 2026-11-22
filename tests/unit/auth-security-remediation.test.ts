import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import {
  idempotencyKey, requireSameOrigin, requireSameOriginRead, strictObjectBody, uuidString
} from "../../apps/web/lib/api-security";
import { authenticationIpOptions, resolveAuthEnvironment } from "../../apps/web/lib/auth-environment";
import { projectPasskeyResponse } from "../../apps/web/lib/passkey-response";
import { isSessionValidAt } from "../../apps/web/lib/session-validity";

describe("BM-007 authentication security remediation", () => {
  it("pins server-side user verification for registration and authentication", () => {
    // Since 1.7.27 the library enforces user verification itself whenever the passkey options ask for "required",
    // so the old local patch is gone; this pins both halves: the app asks for it and the installed library honours it.
    const installed = readFileSync("apps/web/node_modules/@better-auth/passkey/dist/index.mjs", "utf8");
    const auth = readFileSync("apps/web/lib/auth.ts", "utf8");
    expect(auth).toMatch(/authenticatorSelection:\s*\{[^}]*userVerification: "required"/u);
    expect(installed.match(/requireUserVerification: options\.authenticatorSelection\?\.userVerification === "required"/gu)).toHaveLength(2);
    expect(installed).not.toMatch(/requireUserVerification: false/u);
  });

  it("patches Better Auth's session boundary to reject exact expiry", () => {
    const patch = readFileSync("patches/better-auth@1.7.27.patch", "utf8");
    const installed = readFileSync("apps/web/node_modules/better-auth/dist/api/routes/session.mjs", "utf8");
    expect(patch).toContain("expiresAt <= /* @__PURE__ */ new Date()");
    expect(installed).toContain("expiresAt <= /* @__PURE__ */ new Date()");
  });

  it("fails closed for missing deployed auth values and rejects low-entropy secrets", () => {
    const secure = {
      BM_ENV: "production",
      BETTER_AUTH_SECRET: "s9IF3nlCyZ4G7vUdq2OPxLm0keTjW5aH8bNr6Qp1KcM",
      BETTER_AUTH_URL: "https://auth.example.invalid",
      AUTH_RP_ID: "auth.example.invalid",
      AUTH_RP_ORIGIN: "https://auth.example.invalid",
      AUTH_MAIL_MODE: "external",
      AUTH_MAIL_FROM: "Laila 26 - Business Management <login@auth.laila26.com>",
      RESEND_API_KEY: "re_test_key_000000000000"
    } as NodeJS.ProcessEnv;
    expect(resolveAuthEnvironment(secure)).toMatchObject({ deployed: true, rpID: "auth.example.invalid" });
    expect(() => resolveAuthEnvironment({ ...secure, BETTER_AUTH_URL: undefined })).toThrow("BETTER_AUTH_URL");
    expect(() => resolveAuthEnvironment({ ...secure, AUTH_RP_ID: undefined })).toThrow("AUTH_RP_ID");
    expect(() => resolveAuthEnvironment({ ...secure,
      BETTER_AUTH_SECRET: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    })).toThrow("high-entropy");
    expect(() => resolveAuthEnvironment({ ...secure, AUTH_TEST_CAPTURE_TOKEN: "forbidden-test-token" }))
      .toThrow("must not contain");
  });

  it("fails during authentication module load when deployed origins are absent", async () => {
    const names = [
      "BM_ENV", "BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "AUTH_RP_ID", "AUTH_RP_ORIGIN",
      "AUTH_MAIL_MODE", "AUTH_MAIL_FROM", "RESEND_API_KEY", "AUTH_TEST_CAPTURE_TOKEN",
      "AUTH_TRUSTED_PROXY_CIDRS", "DATABASE_URL"
    ] as const;
    const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    // These factories are downstream of environment validation. Loading their
    // complete dependency graphs obscures this module-load security regression.
    // Resolve from the web workspace, which owns these package dependencies.
    const webRequire = createRequire(new URL("../../apps/web/package.json", import.meta.url));
    const dependencyIds = ["better-auth", "better-auth/plugins", "@better-auth/passkey"]
      .map((name) => webRequire.resolve(name).replaceAll("\\", "/"));
    const initializeAuth = vi.fn(() => ({ handler: vi.fn() }));
    const createPool = vi.fn(() => ({ query: vi.fn() }));
    const emailOTP = vi.fn(() => ({}));
    const passkey = vi.fn(() => ({}));
    const consumeOtpPrincipalRateLimit = vi.fn();
    const authGlobal = globalThis as typeof globalThis & { bmAuthPool?: unknown };
    const previousPool = authGlobal.bmAuthPool;
    try {
      vi.doMock(dependencyIds[0], () => ({ betterAuth: initializeAuth }));
      vi.doMock(dependencyIds[1], () => ({ emailOTP }));
      vi.doMock(dependencyIds[2], () => ({ passkey }));
      vi.doMock("@bm/database", () => ({ createAuthDatabasePool: createPool, consumeOtpPrincipalRateLimit }));
      process.env.BM_ENV = "production";
      process.env.BETTER_AUTH_SECRET = "s9IF3nlCyZ4G7vUdq2OPxLm0keTjW5aH8bNr6Qp1KcM";
      process.env.AUTH_MAIL_MODE = "external";
      process.env.DATABASE_URL = "postgresql://unused:unused@example.invalid/unused";
      delete process.env.BETTER_AUTH_URL;
      delete process.env.AUTH_RP_ID;
      delete process.env.AUTH_RP_ORIGIN;
      delete process.env.AUTH_TEST_CAPTURE_TOKEN;
      delete process.env.AUTH_TRUSTED_PROXY_CIDRS;
      vi.resetModules();
      await expect(import("../../apps/web/lib/auth?missing-deployed-origin")).rejects.toThrow("BETTER_AUTH_URL");
      for (const factory of [initializeAuth, createPool, emailOTP, passkey, consumeOtpPrincipalRateLimit]) {
        expect(factory).not.toHaveBeenCalled();
      }
      expect(authGlobal.bmAuthPool).toBe(previousPool);
    } finally {
      for (const id of dependencyIds) vi.doUnmock(id);
      vi.doUnmock("@bm/database");
      if (previousPool === undefined) delete authGlobal.bmAuthPool;
      else authGlobal.bmAuthPool = previousPool;
      for (const name of names) {
        const value = previous[name];
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
      vi.resetModules();
    }
  }, 20_000);

  it("allows localhost defaults only for an explicit local mode", () => {
    const local = {
      BM_ENV: "test", BETTER_AUTH_SECRET: "bm-local-synthetic-secret-change-me-0000000000000000",
      AUTH_MAIL_MODE: "capture"
    } as NodeJS.ProcessEnv;
    expect(resolveAuthEnvironment(local)).toMatchObject({ baseURL: "http://localhost:3000", rpID: "localhost" });
    expect(() => resolveAuthEnvironment({ ...local, BM_ENV: undefined })).toThrow("BM_ENV");
  });

  it("ignores forwarding headers until a valid trusted-proxy chain is explicitly configured", () => {
    const base = {
      BM_ENV: "test", BETTER_AUTH_SECRET: "bm-local-synthetic-secret-change-me-0000000000000000",
      AUTH_MAIL_MODE: "capture"
    } as NodeJS.ProcessEnv;
    const untrusted = resolveAuthEnvironment(base);
    expect(authenticationIpOptions(untrusted)).toEqual({ disableIpTracking: false, ipAddressHeaders: [] });
    const trusted = resolveAuthEnvironment({
      ...base, AUTH_TRUSTED_PROXY_CIDRS: "10.0.0.0/8, 2001:db8::/32"
    });
    expect(authenticationIpOptions(trusted)).toEqual({
      disableIpTracking: false,
      ipAddressHeaders: ["x-forwarded-for"],
      trustedProxies: ["10.0.0.0/8", "2001:db8::/32"]
    });
    expect(() => resolveAuthEnvironment({ ...base, AUTH_TRUSTED_PROXY_CIDRS: "10.0.0.0/99" }))
      .toThrow("AUTH_TRUSTED_PROXY_CIDRS");
  });

  it("rejects unknown command properties and malformed idempotency headers", () => {
    expect(strictObjectBody({ userId: "value", role: "employee" }, ["userId", "role"]))
      .toEqual({ userId: "value", role: "employee" });
    expect(strictObjectBody({ userId: "value", role: "employee", admin: true }, ["userId", "role"]))
      .toBeNull();
    expect(idempotencyKey(new Request("https://example.invalid", {
      headers: { "Idempotency-Key": "command-123" }
    }))).toBe("command-123");
    expect(idempotencyKey(new Request("https://example.invalid", {
      headers: { "Idempotency-Key": "short" }
    }))).toBeNull();
    expect(idempotencyKey(new Request("https://example.invalid", {
      headers: { "Idempotency-Key": "commande-éé" }
    }))).toBe("commande-éé");
    expect(idempotencyKey(new Request("https://example.invalid", {
      headers: { "Idempotency-Key": "command\u007fkey" }
    }))).toBeNull();
    expect(uuidString("00000000-0000-4000-8000-000000000001")).not.toBeNull();
    expect(uuidString("00000000000040008000000000000001")).toBeNull();
    expect(strictObjectBody({ expectedVersion: 1, unexpected: true }, ["expectedVersion"])).toBeNull();
  });

  it("enforces the exact half-open session expiry boundary", () => {
    const deadline = new Date("2026-09-12T12:00:00.000Z");
    expect(isSessionValidAt(deadline, new Date(deadline.getTime() - 1))).toBe(true);
    expect(isSessionValidAt(deadline, new Date(deadline.getTime()))).toBe(false);
    expect(isSessionValidAt(deadline, new Date(deadline.getTime() + 1))).toBe(false);
  });

  it("projects every stored passkey response while preserving protocol and delete payloads", async () => {
    const stored = {
      id: "passkey-id", name: "Security key", createdAt: "2026-09-12T12:00:00.000Z",
      publicKey: "sensitive-public-key", credentialID: "sensitive-credential", counter: 4,
      userId: "sensitive-user", deviceType: "singleDevice", backedUp: false,
      transports: "internal", aaguid: "sensitive-authenticator"
    };
    const list = await projectPasskeyResponse(
      new Request("https://example.invalid/api/auth/passkey/list-user-passkeys"), Response.json([stored])
    );
    const registration = await projectPasskeyResponse(
      new Request("https://example.invalid/api/auth/passkey/verify-registration", { method: "POST" }),
      Response.json({ ...stored, session: { token: "sensitive" }, user: { id: "sensitive-user" } })
    );
    const update = await projectPasskeyResponse(
      new Request("https://example.invalid/api/auth/passkey/update-passkey", { method: "POST" }),
      Response.json({ passkey: stored })
    );
    const deletion = await projectPasskeyResponse(
      new Request("https://example.invalid/api/auth/passkey/delete-passkey", { method: "POST" }),
      Response.json({ status: true })
    );
    const summary = { id: "passkey-id", name: "Security key", createdAt: "2026-09-12T12:00:00.000Z" };
    expect(await list.json()).toEqual([summary]);
    expect(await registration.json()).toEqual(summary);
    expect(await update.json()).toEqual({ passkey: summary });
    expect(await deletion.json()).toEqual({ status: true });
    expect(JSON.stringify([summary])).not.toMatch(/publicKey|credential|counter|userId|deviceType|backedUp|transports|aaguid/u);
  });

  it("requires the configured same origin for mutation requests", () => {
    const previous = process.env.BETTER_AUTH_URL;
    process.env.BETTER_AUTH_URL = "https://app.example.invalid";
    try {
      expect(requireSameOrigin(new Request("https://app.example.invalid/api", {
        headers: { origin: "https://app.example.invalid", "sec-fetch-site": "same-origin" }
      }))).toBe(true);
      expect(requireSameOrigin(new Request("https://app.example.invalid/api", {
        headers: { origin: "https://evil.example.invalid", "sec-fetch-site": "cross-site" }
      }))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = previous;
    }
  });

  it("accepts canonical same-origin browser reads without weakening mutation checks", () => {
    const previous = process.env.BETTER_AUTH_URL;
    process.env.BETTER_AUTH_URL = "https://app.example.invalid";
    try {
      const request = (headers?: HeadersInit, method = "GET", url = "https://app.example.invalid/api") =>
        new Request(url, { method, headers });

      expect(requireSameOriginRead(request({ "sec-fetch-site": "same-origin" }))).toBe(true);
      expect(requireSameOriginRead(request({ "sec-fetch-site": "same-origin" }, "HEAD"))).toBe(true);
      expect(requireSameOriginRead(request({ origin: "https://app.example.invalid" }))).toBe(true);
      expect(requireSameOriginRead(request({
        origin: "https://app.example.invalid", "sec-fetch-site": "same-origin"
      }))).toBe(true);

      expect(requireSameOriginRead(request())).toBe(false);
      expect(requireSameOriginRead(request({ "sec-fetch-site": "same-origin" }, "POST"))).toBe(false);
      expect(requireSameOrigin(request({ "sec-fetch-site": "same-origin" }, "POST"))).toBe(false);
      expect(requireSameOriginRead(request({ origin: "null", "sec-fetch-site": "same-origin" }))).toBe(false);
      expect(requireSameOriginRead(request({
        origin: "https://evil.example.invalid", "sec-fetch-site": "same-origin"
      }))).toBe(false);
      expect(requireSameOriginRead(request({
        origin: "https://app.example.invalid", "sec-fetch-site": "cross-site"
      }))).toBe(false);
      expect(requireSameOriginRead(request({ "sec-fetch-site": "cross-site" }))).toBe(false);
      expect(requireSameOriginRead(request(
        { origin: "https://app.example.invalid" }, "GET", "https://other.example.invalid/api"
      ))).toBe(false);
      // Caddy terminates public HTTPS and forwards to the internal HTTP service.
      const trustedCaddyHeaders = {
        host: "app.example.invalid",
        "x-forwarded-proto": "https",
        "sec-fetch-site": "same-origin"
      };

      expect(requireSameOriginRead(request(
        trustedCaddyHeaders, "GET", "http://web:3000/api"
      ))).toBe(true);

      expect(requireSameOriginRead(request(
        trustedCaddyHeaders, "HEAD", "http://web:3000/api"
      ))).toBe(true);

      expect(requireSameOriginRead(request({
        ...trustedCaddyHeaders,
        origin: "https://app.example.invalid"
      }, "GET", "http://web:3000/api"))).toBe(true);

      expect(requireSameOriginRead(request({
        ...trustedCaddyHeaders,
        host: "evil.example.invalid"
      }, "GET", "http://web:3000/api"))).toBe(false);

      expect(requireSameOriginRead(request({
        ...trustedCaddyHeaders,
        "x-forwarded-proto": "http"
      }, "GET", "http://web:3000/api"))).toBe(false);

      expect(requireSameOriginRead(request({
        host: "app.example.invalid",
        "sec-fetch-site": "same-origin"
      }, "GET", "http://web:3000/api"))).toBe(false);

      expect(requireSameOriginRead(request({
        "x-forwarded-host": "app.example.invalid",
        "x-forwarded-proto": "https",
        "sec-fetch-site": "same-origin"
      }, "GET", "http://web:3000/api"))).toBe(false);

      expect(requireSameOriginRead(request({
        ...trustedCaddyHeaders,
        origin: "https://evil.example.invalid"
      }, "GET", "http://web:3000/api"))).toBe(false);

      expect(requireSameOriginRead(request({
        ...trustedCaddyHeaders,
        "sec-fetch-site": "cross-site"
      }, "GET", "http://web:3000/api"))).toBe(false);

      expect(requireSameOriginRead(request(
        trustedCaddyHeaders, "POST", "http://web:3000/api"
      ))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = previous;
    }
  });
});
