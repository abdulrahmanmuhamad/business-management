import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDatabasePool, withApplicationTransaction, type DatabasePool } from "@bm/database";
import {
  createEnrollmentOtpExecutionHandler,
  createEnrollmentOtpRouteHandler
} from "../../apps/web/lib/enrollment-otp-handler";
import {
  createOtpRequestDeadline,
  OTP_ABSOLUTE_TEST_CEILING_MILLISECONDS,
  OTP_OPERATIONAL_CLEANUP_MARGIN_MILLISECONDS,
  OTP_PUBLIC_COMPLETION_TARGET_MILLISECONDS,
  remainingOtpWorkMilliseconds,
  type OtpResponseTiming
} from "../../apps/web/lib/otp-envelope";
import { sendResendAuthenticationOtp } from "../../apps/web/lib/otp-transport";

if (existsSync(".env")) process.loadEnvFile(".env");
if (process.env.TEST_DATABASE_URL === undefined || process.env.TEST_MIGRATION_DATABASE_URL === undefined) {
  throw new Error("TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL are required.");
}

type ProviderScenario = "success" | "hang" | "rate-429" | "error-500" | "reset";

interface Measurement {
  readonly label: string;
  readonly email: string;
  readonly milliseconds: number;
  readonly status: number;
  readonly body: string;
  readonly headers: Record<string, string>;
}

const productionTiming: OtpResponseTiming = {
  now: () => performance.now(),
  wait: (milliseconds) => delay(milliseconds),
  durationMilliseconds: OTP_PUBLIC_COMPLETION_TARGET_MILLISECONDS,
  cleanupMarginMilliseconds: OTP_OPERATIONAL_CLEANUP_MARGIN_MILLISECONDS
};

const servers: Server[] = [];
let inspector: DatabasePool;

beforeAll(() => { inspector = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL as string); });
afterAll(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error === undefined) resolve(); else reject(error); });
  })));
  await inspector.end();
});

function headersFromIncoming(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}

async function requestBody(request: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function writeWebResponse(response: Response, target: ServerResponse): Promise<void> {
  target.statusCode = response.status;
  response.headers.forEach((value, name) => target.setHeader(name, value));
  target.end(Buffer.from(await response.arrayBuffer()));
}

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected an IPv4 test listener.");
  return `http://127.0.0.1:${address.port}`;
}

function scenarioForEmail(email: string): ProviderScenario {
  if (email.includes("provider-hang")) return "hang";
  if (email.includes("provider-429")) return "rate-429";
  if (email.includes("provider-500")) return "error-500";
  if (email.includes("provider-reset")) return "reset";
  return "success";
}

async function measure(baseUrl: string, label: string, email: string): Promise<Measurement> {
  const startedAt = performance.now();
  const response = await fetch(`${baseUrl}/api/v1/enrollment/otp`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl, "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ token: "x".repeat(43), email })
  });
  const milliseconds = performance.now() - startedAt;
  return {
    label,
    email,
    milliseconds,
    status: response.status,
    body: await response.text(),
    headers: {
      "cache-control": response.headers.get("cache-control") ?? "",
      pragma: response.headers.get("pragma") ?? "",
      "content-type": response.headers.get("content-type") ?? ""
    }
  };
}

async function expectNoDatabaseSession(label: string): Promise<void> {
  await vi.waitFor(async () => {
    const result = await inspector.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name=$1 AND pid<>pg_backend_pid()",
      [label]
    );
    expect(result.rows[0]?.count).toBe(0);
  }, { timeout: 2_000, interval: 20 });
}

describe("non-deployed production-envelope enrollment OTP HTTP harness", () => {
  it("keeps the production 4500/4200/300 ms envelope invariant across synthetic local outcomes", async () => {
    const providerCounts = new Map<string, number>();
    const deliveredEmails: string[] = [];
    let hangingSocketClosed = false;
    let lateProviderCompletions = 0;
    const providerBaseUrl = await listen(createServer((request, response) => {
      const scenario = (request.url?.slice(1) ?? "success") as ProviderScenario;
      providerCounts.set(scenario, (providerCounts.get(scenario) ?? 0) + 1);
      request.resume();
      if (scenario === "reset") { request.socket.destroy(); return; }
      if (scenario === "hang") {
        const completion = setTimeout(() => {
          if (!request.socket.destroyed) {
            lateProviderCompletions += 1;
            response.writeHead(200, { "content-type": "application/json" });
            response.end('{"id":"late"}');
          }
        }, 4_350);
        request.socket.once("close", () => { hangingSocketClosed = true; clearTimeout(completion); });
        return;
      }
      const status = scenario === "rate-429" ? 429 : scenario === "error-500" ? 500 : 200;
      response.writeHead(status, { "content-type": "application/json", connection: "close" });
      response.end(status === 200 ? '{"id":"local-provider-receipt"}' : '{"error":"synthetic"}');
    }));

    const databaseLabel = `r4-envelope-eligibility-${Date.now()}`;
    const databaseUrl = new URL(process.env.TEST_DATABASE_URL as string);
    databaseUrl.searchParams.set("application_name", databaseLabel);
    const eligibilityPool = createDatabasePool(databaseUrl.toString());
    eligibilityPool.options.max = 1;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);

    const execute = createEnrollmentOtpExecutionHandler({
      consumePrincipalRateLimit: async () => ({ allowed: true, retryAfterSeconds: 0 }),
      eligible: async ({ email, deadline }) => {
        if (email.includes("ineligible")) return false;
        if (email.includes("slow-eligibility")) await delay(1_000);
        if (email.includes("eligibility-timeout")) await delay(4_300);
        if (email.includes("database-timeout")) {
          return withApplicationTransaction(eligibilityPool, async (client) => {
            await client.query("SELECT pg_sleep(10)");
            return true;
          }, { absoluteMilliseconds: deadline.workDeadline, now: deadline.timing.now });
        }
        return true;
      },
      deliver: async ({ email, deadline }) => {
        deliveredEmails.push(email);
        await sendResendAuthenticationOtp({
          email,
          otp: "123456",
          type: "sign-in",
          from: "qa@example.invalid",
          apiKey: "local-only",
          endpoint: `${providerBaseUrl}/${scenarioForEmail(email)}`,
          timeoutMs: remainingOtpWorkMilliseconds(deadline)
        });
      }
    });
    const handler = createEnrollmentOtpRouteHandler({
      createDeadline: () => createOtpRequestDeadline(productionTiming),
      rateLimit: () => null,
      sameOrigin: () => true,
      execute,
      genericHeaders: { "Cache-Control": "private, no-store", Pragma: "no-cache" }
    });
    const createHarness = async () => listen(createServer(async (request, response) => {
      try {
        const origin = `http://${request.headers.host ?? "127.0.0.1"}`;
        const body = await requestBody(request);
        const webRequest = new Request(new URL(request.url ?? "/", origin), {
          method: request.method,
          headers: headersFromIncoming(request),
          ...(body.byteLength === 0 ? {} : { body })
        });
        await writeWebResponse(await handler(webRequest), response);
      } catch (error) {
        response.statusCode = 500;
        response.end(error instanceof Error ? error.message : "harness error");
      }
    }));

    try {
      const [eligibleHarness, ineligibleHarness] = await Promise.all([createHarness(), createHarness()]);
      const cold = await Promise.all([
        measure(eligibleHarness, "cold-eligible/provider-success", "cold-eligible@example.invalid"),
        measure(ineligibleHarness, "cold-ineligible", "cold-ineligible@example.invalid")
      ]);
      const warm = await Promise.all([
        measure(eligibleHarness, "warm-eligible-1", "warm-eligible-1@example.invalid"),
        measure(eligibleHarness, "warm-eligible-2", "warm-eligible-2@example.invalid"),
        measure(eligibleHarness, "warm-ineligible-1", "warm-ineligible-1@example.invalid"),
        measure(eligibleHarness, "warm-ineligible-2", "warm-ineligible-2@example.invalid"),
        measure(eligibleHarness, "provider-hang", "provider-hang@example.invalid"),
        measure(eligibleHarness, "provider-429", "provider-429@example.invalid"),
        measure(eligibleHarness, "provider-500", "provider-500@example.invalid"),
        measure(eligibleHarness, "provider-reset", "provider-reset@example.invalid"),
        measure(eligibleHarness, "slow-eligibility", "slow-eligibility@example.invalid"),
        measure(eligibleHarness, "eligibility-timeout", "eligibility-timeout@example.invalid"),
        measure(eligibleHarness, "database-eligibility-timeout", "database-timeout@example.invalid")
      ]);
      const measurements = [...cold, ...warm];
      for (const measurement of measurements) {
        expect(measurement.milliseconds, measurement.label).toBeLessThan(OTP_ABSOLUTE_TEST_CEILING_MILLISECONDS);
        expect(measurement.milliseconds, measurement.label).toBeGreaterThanOrEqual(4_300);
        expect(measurement.status, measurement.label).toBe(200);
        expect(JSON.parse(measurement.body), measurement.label).toEqual({ success: true });
      }
      expect(new Set(measurements.map((value) => JSON.stringify({
        status: value.status,
        body: value.body,
        headers: value.headers
      }))).size).toBe(1);
      expect(deliveredEmails.filter((email) => email.includes("ineligible"))).toEqual([]);
      expect(providerCounts.get("success")).toBe(4);
      expect(providerCounts.get("hang")).toBe(1);
      expect(providerCounts.get("rate-429")).toBe(1);
      expect(providerCounts.get("error-500")).toBe(1);
      expect(providerCounts.get("reset")).toBe(1);
      expect(hangingSocketClosed).toBe(true);
      expect(lateProviderCompletions).toBe(0);
      await expectNoDatabaseSession(databaseLabel);
      await delay(0);
      expect(unhandled).toEqual([]);
      console.log("R4 production OTP HTTP timing", JSON.stringify(measurements.map(({ label, milliseconds }) => ({
        label,
        milliseconds: Number(milliseconds.toFixed(1))
      }))));
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await eligibilityPool.end();
    }
  });
});
