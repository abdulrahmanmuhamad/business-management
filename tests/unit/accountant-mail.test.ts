import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createEmailNotificationTransport } from "@bm/integrations";
import { accountantMailMessage } from "../../apps/worker/src/notifications.js";
import { parseWorkerConfig } from "../../apps/worker/src/config.js";

// Owner, 22 Nov 2026 (audit SEC-09): the email says which month and station changed and asks him to sign in.
// No record, amount, name or reason leaves the app by email.
const content = { month: "October 2026", location: "Liberty", total: 1 };

it("says only which month and station changed, with a sign-in button", () => {
  const message = accountantMailMessage(content, "https://staging.laila26.com");
  expect(message.subject).toBe("October 2026 changed at Liberty (closed month)");
  expect(message.text).toContain("1 record changed in October 2026 at Liberty after the month closed.");
  expect(message.text).toContain("Sign in to see the changes: https://staging.laila26.com/accountant/changes");
  expect(message.html).toContain("<strong>October 2026</strong> at <strong>Liberty</strong>");
  expect(message.html).toContain('href="https://staging.laila26.com/accountant/changes"');
  expect(message.html).toContain("You get this email because you are the accountant for Liberty.");
});

it("carries no details even when the claim had them, and escapes the station name", () => {
  const claimed = { ...content, location: "Park <b>", total: 12, reason: "Wrong amount $1,420", items: [{ label: "Vendor payout · Coastal Repair Co.", day: "22 Oct", before: "$1,240.00", after: "$1,420.00", who: "Owner", when: "6 Nov 2026" }] };
  const message = accountantMailMessage(claimed, "https://staging.laila26.com");
  expect(message.text).toContain("12 records changed in October 2026 at Park <b> after the month closed.");
  for (const leak of ["$1,240.00", "$1,420", "Coastal", "Wrong amount", "Owner", "Vendor payout"]) {
    expect(message.text).not.toContain(leak);
    expect(message.html).not.toContain(leak);
  }
  expect(message.html).not.toContain("Park <b>");
  expect(message.html).toContain("Park &lt;b&gt;");
});

it("sends the accountant's own text through the email provider; other notices stay constant", async () => {
  const requests: RequestInit[] = [];
  const adapter = createEmailNotificationTransport({ from: "synthetic@example.invalid", apiKey: "synthetic" }, async (_url, init) => { requests.push(init); return new Response(null, { status: 202 }); });
  const message = accountantMailMessage(content, "https://staging.laila26.com");
  expect(await adapter.send({ id: randomUUID(), channel: "email", email: "acct@example.invalid", subscription: null, message })).toBe("accepted");
  expect(JSON.parse(String(requests[0]?.body))).toEqual({ from: "synthetic@example.invalid", to: ["acct@example.invalid"], subject: message.subject, text: message.text, html: message.html });
});

it("turns on the accountant email by its own switch, only with a sender, key and https origin", () => {
  const base = { WORKER_ENABLED: "true", WORKER_DATABASE_URL: "postgresql://w:w@127.0.0.1/db", PRIVATE_OBJECT_STORAGE_ROOT: "/var/lib/x", BM_ENV: "staging",
    PNC_OCR_PYTHON: "/usr/local/bin/python3.12", PNC_OCR_PACKAGES: "/opt/pnc-ocr/packages" };
  const on = { ...base, ACCOUNTANT_MAIL_ENABLED: "true", ACCOUNTANT_MAIL_FROM: "BM <no-reply@auth.example.com>", RESEND_API_KEY: "re_synthetic", APP_ORIGIN: "https://staging.laila26.com" };
  const config = parseWorkerConfig(on);
  expect(config.enabled && config.accountantMail).toEqual({ from: "BM <no-reply@auth.example.com>", apiKey: "re_synthetic", origin: "https://staging.laila26.com" });
  expect(config.enabled && config.notificationEmail).toBeUndefined();
  expect(() => parseWorkerConfig({ ...on, APP_ORIGIN: "http://staging.laila26.com" })).toThrow();
  expect(() => parseWorkerConfig({ ...on, BM_ENV: "development" })).toThrow();
  const off = parseWorkerConfig(base);
  expect(off.enabled && off.accountantMail).toBeUndefined();
});
