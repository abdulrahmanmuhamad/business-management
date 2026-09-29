import { describe, expect, it, vi } from "vitest";
import { sendResendAuthenticationOtp } from "../../apps/web/lib/otp-transport";

describe("external authentication mail", () => {
  it("sends OTP mail through the Resend HTTP boundary without logging secrets", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"id":"synthetic-message"}', { status: 200 }));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await sendResendAuthenticationOtp({
      email: "owner@example.invalid",
      otp: "123456",
      type: "sign-in",
      from: "Laila 26 - Business Management <login@auth.laila26.com>",
      apiKey: "re_secret_test_key",
      endpoint: "http://127.0.0.1:9/emails",
      fetchImpl
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:9/emails");
    expect(init).toMatchObject({
      method: "POST",
      headers: {
        authorization: "Bearer re_secret_test_key",
        "content-type": "application/json"
      }
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      from: "Laila 26 - Business Management <login@auth.laila26.com>",
      to: ["owner@example.invalid"],
      subject: "Your Business Management sign-in code",
      text: expect.stringContaining("123456")
    });
    expect([...log.mock.calls, ...error.mock.calls].flat().join(" ")).not.toMatch(/123456|re_secret_test_key/u);
    log.mockRestore();
    error.mockRestore();
  });

  it("returns a bounded failure for provider errors and timeouts", async () => {
    await expect(sendResendAuthenticationOtp({
      email: "owner@example.invalid",
      otp: "123456",
      type: "email-verification",
      from: "Laila 26 - Business Management <login@auth.laila26.com>",
      apiKey: "re_secret_test_key",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response("provider internals", { status: 401 }))
    })).rejects.toThrow("Authentication email could not be sent. Please try again shortly.");

    await expect(sendResendAuthenticationOtp({
      email: "owner@example.invalid",
      otp: "654321",
      type: "sign-in",
      from: "Laila 26 - Business Management <login@auth.laila26.com>",
      apiKey: "re_secret_test_key",
      fetchImpl: vi.fn<typeof fetch>().mockRejectedValue(new Error("authorization failed")),
      timeoutMs: 1
    })).rejects.toThrow("Authentication email could not be sent. Please try again shortly.");

    for (const response of [
      new Response('{"id":"rate-limited-private-body"}', { status: 429 }),
      new Response('{"id":"provider-private-body"}', { status: 500 }),
      new Response("not-json", { status: 200 }),
      new Response('{"unexpected":"shape"}', { status: 200 })
    ]) {
      await expect(sendResendAuthenticationOtp({
        email: "owner@example.invalid", otp: "654321", type: "sign-in",
        from: "Laila 26 - Business Management <login@auth.laila26.com>", apiKey: "re_secret_test_key",
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response)
      })).rejects.toThrow("Authentication email could not be sent. Please try again shortly.");
    }
  });

  it("aborts at the supplied remaining budget and awaits bounded transport settlement", async () => {
    let abortObserved = false;
    let settled = false;
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        abortObserved = true;
        setTimeout(() => { settled = true; reject(new DOMException("aborted", "AbortError")); }, 5);
      }, { once: true });
    }));
    await expect(sendResendAuthenticationOtp({
      email: "bounded@example.invalid", otp: "654321", type: "sign-in",
      from: "Synthetic Sender <synthetic@example.invalid>", apiKey: "synthetic_api_key",
      fetchImpl, timeoutMs: 1
    })).rejects.toThrow("Authentication email could not be sent. Please try again shortly.");
    expect(abortObserved).toBe(true);
    expect(settled).toBe(true);
  });
});
