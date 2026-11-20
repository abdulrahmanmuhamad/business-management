import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createEmailNotificationTransport } from "@bm/integrations";
import { accountantMailMessage } from "../../apps/worker/src/notifications.js";
import { parseWorkerConfig } from "../../apps/worker/src/config.js";

// Owner, 19 Nov 2026: the accountant's closed-month email carries the details, like the canvas "Email" board.
const content = { month: "October 2026", location: "Liberty", reason: "Wrong amount typed, invoice says 1,420.", total: 1,
  items: [{ label: "Vendor payout · Coastal Repair Co.", day: "22 Oct", before: "$1,240.00", after: "$1,420.00", who: "Owner", when: "6 Nov 2026, 10:42 AM" }] };

it("lays the email out like the canvas: subject, sentence, record, before, after, who, reason, button, footer", () => {
  const message = accountantMailMessage(content, "https://staging.laila26.com");
  expect(message.subject).toBe("October 2026 changed at Liberty (closed month)");
  expect(message.text).toContain("The owner changed a record in October 2026 at Liberty after the month closed.");
  for (const line of ["Record: Vendor payout · Coastal Repair Co. · 22 Oct", "Before: $1,240.00", "After: $1,420.00",
    "Changed by: Owner · 6 Nov 2026, 10:42 AM", "Reason: Wrong amount typed, invoice says 1,420.", "See the change: https://staging.laila26.com/accountant"])
    expect(message.text).toContain(line);
  expect(message.html).toContain("<strong>October 2026</strong> at <strong>Liberty</strong>");
  expect(message.html).toContain('href="https://staging.laila26.com/accountant"');
  expect(message.html).toContain("You get this email because you are the accountant for Liberty.");
});

it("lists several changes, names each role once, counts what it left out and escapes what people typed", () => {
  const items = [content.items[0], { ...content.items[0], label: "Fuel · Regular (87)", before: "Sold 104 gal", after: "Sold 105 gal", who: "Manager" }];
  const message = accountantMailMessage({ ...content, location: "Park <b>", total: 12, items }, "https://staging.laila26.com");
  expect(message.text).toContain("The owner and a manager changed 12 records in October 2026 at Park <b> after the month closed.");
  expect(message.text).toContain("And 10 more changes.");
  expect(message.html).toContain("See the changes");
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
