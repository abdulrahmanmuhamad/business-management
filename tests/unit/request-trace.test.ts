import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { hashKey, installRequestTracing, logLine, routeTemplate, shouldKeep, validRequestId, type TraceRecord } from "../../apps/web/lib/request-trace";

// FX-02: one request context per API attempt, created at ingress; redacted.
describe("request trace", () => {
  it("replaces identifiers and drops the query", () => {
    expect(routeTemplate("/api/v1/locations/5f0c2a9e-1b2c-4d3e-8f40-1234567890ab/operations/payouts?cursor=abc&amount=500"))
      .toBe("/api/v1/locations/:id/operations/payouts");
    expect(routeTemplate("/api/v1/pnc-days/2026-12-04/reason")).toBe("/api/v1/pnc-days/:date/reason");
    expect(routeTemplate("/api/v1/evidence/abcdefghijklmnopqrstuvwxyz0123/download")).toBe("/api/v1/evidence/:token/download");
    expect(routeTemplate("/api/v1/people/John%20Smith")).toBe("/api/v1/people/:value");
  });
  it("accepts only a well-formed client reference", () => {
    expect(validRequestId("5f0c2a9e-1b2c-4d3e-8f40-1234567890ab")).toBe(true);
    expect(validRequestId("5F0C2A9E-1B2C-4D3E-8F40-1234567890AB")).toBe(false);
    expect(validRequestId("drop table")).toBe(false);
    expect(validRequestId(["5f0c2a9e-1b2c-4d3e-8f40-1234567890ab"])).toBe(false);
  });
  it("keeps every mutation and only failed, conflicting, limited or slow reads", () => {
    const read = { method: "GET", status: 200, durationMs: 40, outcome: "completed" as const };
    expect(shouldKeep(read)).toBe(false);
    expect(shouldKeep({ ...read, method: "POST" })).toBe(true);
    expect(shouldKeep({ ...read, status: 503 })).toBe(true);
    expect(shouldKeep({ ...read, outcome: "aborted" })).toBe(true);
    expect(shouldKeep({ ...read, durationMs: 12_000 })).toBe(true);
    expect(shouldKeep({ ...read, status: 404 })).toBe(false);
  });
  it("hashes the idempotency key instead of storing it", () => {
    expect(hashKey("cash-1")).toMatch(/^[0-9a-f]{64}$/u);
    expect(hashKey(undefined)).toBeNull();
  });
  it("echoes the client reference, records status, and logs no query, body or header values", async () => {
    const records: TraceRecord[] = [];
    installRequestTracing((record) => { records.push(record); });
    const server = createServer((request, response) => {
      response.statusCode = request.url?.includes("fail") ? 503 : 201;
      response.end(JSON.stringify({ seen: request.headers["x-bm-request-id"] }));
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const call = (path: string, headers: Record<string, string>) => new Promise<{ status: number; header: string | undefined; body: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
        let body = ""; res.on("data", (chunk) => { body += String(chunk); }); res.on("end", () => resolve({ status: res.statusCode ?? 0, header: res.headers["x-bm-request-id"] as string | undefined, body }));
      });
      req.on("error", reject); req.end("{\"amount_minor\":\"98765001\",\"secret\":\"otp-999999\"}");
    });
    const mine = "5f0c2a9e-1b2c-4d3e-8f40-1234567890ab";
    const first = await call("/api/v1/locations/5f0c2a9e-1b2c-4d3e-8f40-1234567890ab/fail?token=abc", { "x-bm-request-id": mine, "idempotency-key": "cash-1", cookie: "session=secret" });
    const second = await call("/api/v1/me/pay", { "x-bm-request-id": "not-a-uuid" });
    const outside = await call("/sign-in", {});
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    server.close();
    expect(first.header).toBe(mine);
    expect(JSON.parse(first.body)).toEqual({ seen: mine });
    expect(validRequestId(second.header)).toBe(true);
    expect(second.header).not.toBe("not-a-uuid");
    expect(outside.header).toBeUndefined();
    expect(records.map((record) => [record.requestId, record.route, record.status, record.outcome])).toEqual([
      [mine, "/api/v1/locations/:id/fail", 503, "completed"], [second.header, "/api/v1/me/pay", 201, "completed"]]);
    const text = records.map(logLine).join("\n");
    expect(text).not.toMatch(/98765001|otp-999999|session=secret|token=abc|cash-1/u);
    expect(records[0]?.idempotencyKeySha256).toBe(hashKey("cash-1"));
  });
});
