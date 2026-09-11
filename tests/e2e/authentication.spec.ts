import { expect, test } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";

const email = "e2e-user@example.invalid";

async function signInWithOtp(page: Page, request: APIRequestContext) {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send one-time code" }).click();
  await expect(page.getByText("A one-time code was sent")).toBeVisible();
  const captured = await request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` }
  });
  expect(captured.status()).toBe(200);
  const payload = await captured.json() as { otp: string };
  await page.getByLabel("One-time code").fill(payload.otp);
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await expect(page).toHaveURL(/\/pending$/u);
}

test("unauthenticated API fails closed and an unassigned OTP user sees only pending state", async ({ page, request }) => {
  expect((await request.get("/api/v1/me")).status()).toBe(401);
  await signInWithOtp(page, request);
  await expect(page.getByRole("heading", { name: "Pending assignment" })).toBeVisible();
  await expect(page.getByText("No customer, tenant, employee, transaction, or financial information")).toBeVisible();
  const me = await page.request.get("/api/v1/me");
  expect(me.status()).toBe(200);
  expect(await me.json()).toMatchObject({ pendingAssignment: true, locations: [], tenantId: null });
  expect(await (await page.request.get("/api/v1/me/tenants")).json()).toEqual({ tenants: [] });
  expect(await (await page.request.get("/api/v1/me/locations")).json()).toEqual({ locations: [] });
  await page.goto("/account/security");
  await page.getByRole("button", { name: "Sign out and revoke this session" }).click();
  await expect(page).toHaveURL(/\/sign-in$/u);
  expect((await page.request.get("/api/v1/me")).status()).toBe(401);
});

test("registers and signs in with a virtual WebAuthn authenticator", async ({ page, request }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const created = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true
    }
  }) as { authenticatorId: string };
  try {
    await signInWithOtp(page, request);
    await page.goto("/account/security");
    await page.getByRole("button", { name: "Register a passkey" }).click();
    await expect(page.getByText("Passkey registered.")).toBeVisible();
    await expect(page.locator("li").filter({ hasText: "Business Management passkey" }).first()).toBeVisible();
    await page.getByRole("button", { name: "Sign out and revoke this session" }).click();
    await page.getByRole("button", { name: "Continue with a passkey" }).click();
    await expect(page).toHaveURL(/\/pending$/u);
  } finally {
    await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: created.authenticatorId });
    await cdp.send("WebAuthn.disable");
  }
});
