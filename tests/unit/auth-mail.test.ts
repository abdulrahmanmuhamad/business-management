import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendResendAuthenticationOtp } from "../../apps/web/lib/otp-transport";

const servers: ReturnType<typeof createServer>[] = [];

async function localProvider(
  handler: (request: IncomingMessage, response: ServerResponse) => void
): Promise<{ endpoint: string; server: ReturnType<typeof createServer> }> {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Local provider did not bind TCP.");
  return { endpoint: `http://127.0.0.1:${address.port}/emails`, server };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    server.closeAllConnections();
    server.close();
    await once(server, "close").catch(() => undefined);
  }));
});

describe("external authentication mail", () => {
  it("sends OTP mail through an owned HTTP request without logging secrets", async () => {
    let received: { headers: IncomingMessage["headers"]; body: unknown } | undefined;
    const { endpoint } = await localProvider((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received = { headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
        response.writeHead(200, { "content-type": "application/json", connection: "close" });
        response.end('{"id":"synthetic-message"}');
      });
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await sendResendAuthenticationOtp({
      email: "owner@example.invalid", otp: "123456", type: "sign-in",
      from: "Laila 26 - Business Management <login@auth.laila26.com>",
      apiKey: "re_secret_test_key", endpoint
    });
    expect(received?.headers.authorization).toBe("Bearer re_secret_test_key");
    expect(received?.headers.connection).toBe("close");
    expect(received?.body).toEqual({
      from: "Laila 26 - Business Management <login@auth.laila26.com>",
      to: ["owner@example.invalid"], subject: "Your Business Management sign-in code",
      text: expect.stringContaining("123456")
    });
    expect([...log.mock.calls, ...error.mock.calls].flat().join(" ")).not.toMatch(/123456|re_secret_test_key/u);
    log.mockRestore(); error.mockRestore();
  });

  it.each([
    [401, "provider internals"], [429, '{"id":"rate-limited-private-body"}'],
    [500, '{"id":"provider-private-body"}'], [200, "not-json"], [200, '{"unexpected":"shape"}']
  ])("returns one bounded failure for provider status %s", async (status, body) => {
    const { endpoint } = await localProvider((_request, response) => {
      response.writeHead(status, { connection: "close" }); response.end(body);
    });
    await expect(sendResendAuthenticationOtp({
      email: "owner@example.invalid", otp: "654321", type: "sign-in",
      from: "Synthetic Sender <synthetic@example.invalid>", apiKey: "synthetic_api_key", endpoint
    })).rejects.toThrow("Authentication email could not be sent. Please try again shortly.");
  });

  it("destroys an adversarial hanging provider socket and settles before returning", async () => {
    let accepted = 0; let closed = 0; let lateCompletion = false;
    const { endpoint, server } = await localProvider((request) => {
      accepted += 1;
      request.once("close", () => { closed += 1; });
      setTimeout(() => { lateCompletion = true; }, 150);
    });
    const started = performance.now();
    await expect(sendResendAuthenticationOtp({
      email: "bounded@example.invalid", otp: "654321", type: "sign-in",
      from: "Synthetic Sender <synthetic@example.invalid>", apiKey: "synthetic_api_key",
      endpoint, timeoutMs: 40
    })).rejects.toThrow("Authentication email could not be sent. Please try again shortly.");
    const elapsed = performance.now() - started;
    await vi.waitFor(() => expect(closed).toBe(1));
    expect(accepted).toBe(1);
    expect(elapsed).toBeLessThan(5_275);
    expect(server.listening).toBe(true);
    expect(lateCompletion).toBe(false);
  });
});
