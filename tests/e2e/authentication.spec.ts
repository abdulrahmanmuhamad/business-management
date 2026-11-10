import { expect, test } from "@playwright/test";
import { decodeCBOR, encodeCBOR } from "@levischuck/tiny-cbor";
import type { APIRequestContext, Page, Route } from "@playwright/test";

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
  await expect(page.getByRole("heading", { name: "You’re almost ready" })).toBeVisible();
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

async function addClaimedUser(route: Route) {
  const body = route.request().postDataJSON() as Record<string, unknown>;
  await route.continue({
    postData: JSON.stringify({ ...body, userId: "00000000-0000-4000-8000-000000000778" })
  });
}

function registrationWithoutUserVerification(body: Record<string, unknown>): Record<string, unknown> {
  const credential = body.response as Record<string, unknown>;
  const response = credential.response as Record<string, unknown>;
  const encoded = String(response.attestationObject);
  const bytes = Buffer.from(encoded, "base64url");
  const attestation = decodeCBOR(new Uint8Array(bytes)) as Map<string, unknown>;
  const authData = attestation.get("authData");
  if (!(authData instanceof Uint8Array)) throw new Error("Registration attestation did not contain authData.");
  const flags = authData[32];
  if (flags === undefined) throw new Error("Registration authData was truncated.");
  authData[32] = flags & ~0x04;
  return {
    ...body,
    response: {
      ...credential,
      response: { ...response, attestationObject: Buffer.from(encodeCBOR(attestation)).toString("base64url") }
    }
  };
}

test("requires WebAuthn user verification and cannot rebind a credential request", async ({ page, request }) => {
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
  const authenticatorId = created.authenticatorId;
  try {
    await signInWithOtp(page, request);
    await page.goto("/account/security");
    let unverifiedRegistrationRequests = 0;
    await page.route("**/api/auth/passkey/verify-registration", async (route) => {
      unverifiedRegistrationRequests += 1;
      const body = route.request().postDataJSON() as Record<string, unknown>;
      await route.continue({ postData: JSON.stringify(registrationWithoutUserVerification(body)) });
    });
    await page.getByRole("button", { name: "Register a passkey" }).click();
    await expect(page.getByRole("status")).not.toHaveText("");
    await expect(page.getByText("Passkey registered.")).not.toBeVisible();
    expect(unverifiedRegistrationRequests).toBe(1);
    await page.unroute("**/api/auth/passkey/verify-registration");
    const rejectedCredentials = await cdp.send("WebAuthn.getCredentials", { authenticatorId }) as {
      credentials: { credentialId: string }[];
    };
    expect(rejectedCredentials.credentials).toHaveLength(1);
    await cdp.send("WebAuthn.removeCredential", {
      authenticatorId, credentialId: rejectedCredentials.credentials[0]?.credentialId
    });
    await page.route("**/api/auth/passkey/verify-registration", addClaimedUser);
    await page.getByRole("button", { name: "Register a passkey" }).click();
    await expect(page.getByText("Passkey registered.")).toBeVisible();
    await expect(page.locator("li").filter({ hasText: "Business Management passkey" }).first()).toBeVisible();
    await page.unroute("**/api/auth/passkey/verify-registration");
    await page.getByRole("button", { name: "Sign out and revoke this session" }).click();

    await cdp.send("WebAuthn.setUserVerified", {
      authenticatorId, isUserVerified: false
    });
    await page.route("**/api/auth/passkey/generate-authenticate-options", async (route) => {
      const response = await route.fetch();
      const body = await response.json() as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, userVerification: "discouraged" } });
    });
    await page.getByRole("button", { name: "Continue with a passkey" }).click();
    await expect(page.getByRole("status")).not.toHaveText("");
    await expect(page).toHaveURL(/\/sign-in$/u);

    await page.unroute("**/api/auth/passkey/generate-authenticate-options");
    await cdp.send("WebAuthn.setUserVerified", {
      authenticatorId, isUserVerified: true
    });
    await page.route("**/api/auth/passkey/verify-authentication", addClaimedUser);
    await page.getByRole("button", { name: "Continue with a passkey" }).click();
    await expect(page).toHaveURL(/\/pending$/u);
    const session = await (await page.request.get("/api/auth/get-session")).json() as {
      user: { email: string };
    };
    expect(session.user.email).toBe(email);
    expect(session.user.email).not.toBe("e2e-user-b@example.invalid");
  } finally {
    await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
    await cdp.send("WebAuthn.disable");
  }
});
