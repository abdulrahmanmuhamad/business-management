import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { newNonce, pageContentSecurityPolicy } from "../../apps/web/lib/content-security-policy";

// Security review L1 (20 Dec 2026): pages allow only scripts carrying a per-request nonce.
describe("page Content-Security-Policy", () => {
  it("makes a fresh 128-bit nonce each time", () => {
    const nonces = new Set(Array.from({ length: 50 }, () => newNonce()));
    expect(nonces.size).toBe(50);
    for (const nonce of nonces) expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/u);
  });

  it("drops unsafe-inline for scripts and keeps the rest of the edge policy", () => {
    const nonce = newNonce();
    const policy = pageContentSecurityPolicy(nonce);
    const scripts = policy.split("; ").find((part) => part.startsWith("script-src "));
    expect(scripts).toBe(`script-src 'self' 'nonce-${nonce}'`);
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("style-src 'self' 'unsafe-inline'");
    expect(pageContentSecurityPolicy(nonce, true)).toContain(`'nonce-${nonce}' 'unsafe-eval'`);
  });

  it("refuses anything that is not a nonce it made", () => {
    expect(() => pageContentSecurityPolicy("abc' 'unsafe-inline")).toThrow(TypeError);
  });

  it("lets Caddy's policy apply only where the app sets none", () => {
    for (const file of ["infra/staging/Caddyfile", "infra/staging/Caddyfile.qa"]) {
      const caddy = readFileSync(file, "utf8");
      expect(caddy).toContain("?Content-Security-Policy ");
      expect(caddy).not.toMatch(/^\s+Content-Security-Policy /mu);
    }
  });

  it("puts the nonce on the root layout's theme script", () => {
    const layout = readFileSync("apps/web/app/layout.tsx", "utf8");
    expect(layout).toContain("<script nonce={nonce} dangerouslySetInnerHTML");
    expect(readFileSync("apps/web/proxy.ts", "utf8")).toContain("export function proxy(");
  });
});
