import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invitationEmailText, invitationLink, readCapturedInvitation, sendInvitationEmail } from "../../apps/web/lib/invitation-mail";
import { sendResendEmail } from "../../apps/web/lib/otp-transport";

const servers: ReturnType<typeof createServer>[] = [];
async function localProvider(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Local provider did not bind TCP.");
  return `http://127.0.0.1:${address.port}/emails`;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map(async (server) => { server.closeAllConnections(); server.close(); await once(server, "close").catch(() => undefined); }));
});

const path = "/enroll#token=abc123_-XYZ";

describe("invitation email", () => {
  it("builds the link from the configured sign-in origin, and from nothing else", () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://staging.laila26.com");
    expect(invitationLink(path)).toBe("https://staging.laila26.com/enroll#token=abc123_-XYZ");
    vi.stubEnv("BETTER_AUTH_URL", "https://staging.laila26.com/some/path?x=1");
    expect(invitationLink(path)).toBe("https://staging.laila26.com/enroll#token=abc123_-XYZ");
    vi.stubEnv("BETTER_AUTH_URL", "");
    expect(invitationLink(path)).toBeUndefined();
  });

  it("names the inviter and role, carries the link and expiry, and cleans control characters from the name", () => {
    const text = invitationEmailText({ inviterName: "Mohamed\r\nBcc: x", role: "employee", link: "https://example.test/enroll#token=t", expiresInHours: 24 });
    expect(text).toContain("Mohamed  Bcc: x invited you to join Business Management as an employee.");
    expect(text).toContain("https://example.test/enroll#token=t");
    expect(text).toContain("expires in 24 hours");
    expect(invitationEmailText({ inviterName: "  ", role: "manager", link: "https://example.test/", expiresInHours: 1 })).toMatch(/^Your manager invited you .* as a manager\./u);
  });

  it("sends one plain-text message through the same provider request as the sign-in codes", async () => {
    let received: { headers: IncomingMessage["headers"]; body: Record<string, unknown> } | undefined;
    const endpoint = await localProvider((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received = { headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> };
        response.writeHead(200, { "content-type": "application/json", connection: "close" });
        response.end('{"id":"synthetic-invitation"}');
      });
    });
    await sendResendEmail({ to: "new.person@example.test", subject: "Subject", text: "Body", from: "Laila 26 <login@auth.laila26.com>", apiKey: "re_secret_test_key", endpoint });
    expect(received?.headers.authorization).toBe("Bearer re_secret_test_key");
    expect(received?.body).toEqual({ from: "Laila 26 <login@auth.laila26.com>", to: ["new.person@example.test"], subject: "Subject", text: "Body" });
  });

  it("reports false, never throws, when mail is not configured or the provider refuses", async () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://staging.laila26.com");
    const input = { email: "New.Person@Example.test ", role: "employee", redeemPath: path, expiresInHours: 24, inviterName: "Mohamed" };
    vi.stubEnv("AUTH_MAIL_MODE", "");
    await expect(sendInvitationEmail(input)).resolves.toBe(false);
    vi.stubEnv("AUTH_MAIL_MODE", "external");
    vi.stubEnv("AUTH_MAIL_FROM", "Laila 26 <login@auth.laila26.com>");
    vi.stubEnv("RESEND_API_KEY", "");
    await expect(sendInvitationEmail(input)).resolves.toBe(false);
    vi.stubEnv("BETTER_AUTH_URL", "");
    await expect(sendInvitationEmail(input)).resolves.toBe(false);
  });

  it("captures the message for tests only when capture mode is allowed", async () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://staging.laila26.com");
    vi.stubEnv("AUTH_MAIL_MODE", "capture");
    vi.stubEnv("BM_ENV", "production");
    await expect(sendInvitationEmail({ email: "a@example.test", role: "employee", redeemPath: path, expiresInHours: 24, inviterName: "M" })).resolves.toBe(false);
    expect(readCapturedInvitation("a@example.test")).toBeUndefined();
    vi.stubEnv("BM_ENV", "test");
    await expect(sendInvitationEmail({ email: " A@Example.test", role: "employee", redeemPath: path, expiresInHours: 24, inviterName: "M" })).resolves.toBe(true);
    expect(readCapturedInvitation("a@example.test")?.link).toBe("https://staging.laila26.com/enroll#token=abc123_-XYZ");
  });
});
