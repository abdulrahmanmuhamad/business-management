import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { actorContext, inspectionPool, runtimePool } from "./bm013-http-helpers.js";

const ownerId = "00000000-0000-4000-8000-000000000778";
const tenantId = "00000000-0000-4000-8000-000000000801";

test("an owner invitation requires recipient OTP before the membership is redeemed", async ({ browser, request }) => {
  const pool=runtimePool(),sessionId=randomUUID(),sessionToken=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");
  await pool.query(`INSERT INTO bm_auth.sessions
    (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,transaction_timestamp()+interval '4 hours','passkey',transaction_timestamp(),$4)`,
  [sessionId,ownerId,sessionToken,tenantId]);
  const owner=await actorContext(browser,{userId:ownerId,sessionId,sessionToken,employeeLocationIds:[]});
  const page=await owner.newPage();
  const recipientEmail=`e2e-enrolled-${randomUUID()}@example.invalid`;
  try {
    await page.goto("/administration?location=00000000-0000-4000-8000-000000000803");
    await expect(page.getByRole("heading", { name: "Invite New User" })).toBeVisible();
    await page.getByLabel("Exact recipient email").fill(recipientEmail.toUpperCase());
    await page.getByLabel("Intended tenant role").selectOption("manager");
    await page.getByRole("button", { name: "Create Invitation" }).click();
    await expect(page.getByText("Invitation created. This private link is shown once.")).toBeVisible();
    const invitationUrl = await page.getByLabel("Private invitation link — copy now").inputValue();
    expect(invitationUrl).toContain("/enroll#token=");

    await page.goto("/account/security");
    await page.getByRole("button", { name: "Sign out and revoke this session" }).click();
    await page.goto(invitationUrl);
    await expect(page).not.toHaveURL(/#token=/u);
    await expect(page.getByText(/manager · expires/u)).toBeVisible();
    await page.getByLabel("Invited email address").fill(recipientEmail);
    await page.getByRole("button", { name: "Send one-time code" }).click();
    await expect(page.getByText("if this invitation and email are eligible")).toBeVisible();
    const captured = await request.get(`/api/test/otp?email=${encodeURIComponent(recipientEmail)}`, {
      headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` }
    });
    expect(captured.status()).toBe(200);
    const payload = await captured.json() as { otp: string };
    await page.getByLabel("One-time code").fill(payload.otp);
    await page.getByRole("button", { name: "Verify and accept invitation" }).click();
    await expect(page.getByText("Enrollment completed.")).toBeVisible();
    await page.getByRole("link", { name: "Continue" }).click();
    await expect(page).not.toHaveURL(/pending/u);
  } finally { await Promise.all([owner.close(),pool.end()]); }
});

test("the unavailable invitation state does not overflow supported mobile widths", async ({ page }) => {
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/enroll#token=invalid-token");
    await expect(page.getByText("This invitation is invalid or unavailable.")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
});

test("redeem requires authentication and unrelated membership fields hide and deny controls", async ({ browser, request }) => {
  const unauthenticated = await request.post("/api/v1/enrollment/redeem", {
    headers: { origin: "http://localhost:3100", "sec-fetch-site": "same-origin", "content-type": "application/json", "idempotency-key": "unauthenticated-redeem" },
    data: { token: "x".repeat(43) }
  });
  expect(unauthenticated.status()).toBe(401);
  expect(await unauthenticated.json()).toEqual({ error: "unauthenticated" });

  const inspector=inspectionPool(),runtime=runtimePool();
  const userId=randomUUID(),membershipId=randomUUID(),sessionId=randomUUID();
  const sessionToken=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");
  const ownerMembership=(await inspector.query<{id:string}>(
    "SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND protected_primary",[tenantId])).rows[0]?.id;
  await inspector.query(`INSERT INTO bm_auth.users(id,name,email,email_verified,status,created_at,updated_at)
    VALUES($1,'Wrong field manager',$2,true,'active',transaction_timestamp(),transaction_timestamp())`,
  [userId,`wrong-field-${randomUUID()}@example.invalid`]);
  await inspector.query(`INSERT INTO bm.tenant_memberships(tenant_id,id,user_id,role,status,protected_primary,activated_at)
    VALUES($1,$2,$3,'manager','active',false,transaction_timestamp())`,[tenantId,membershipId,userId]);
  await inspector.query(`INSERT INTO bm.permission_grants(tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,
    granted_by_membership_id,grant_source) VALUES($1,$2,$3,NULL,'memberships',ARRAY['manage_assignments'],ARRAY['unrelated_field'],false,$4,'owner_delegation')`,
  [tenantId,randomUUID(),membershipId,ownerMembership]);
  await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,transaction_timestamp()+interval '4 hours','passkey',transaction_timestamp(),$4)`,
  [sessionId,userId,sessionToken,tenantId]);
  const context=await actorContext(browser,{userId,membershipId,sessionId,sessionToken,employeeLocationIds:[]});
  try {
    const page=await context.newPage();
    await page.goto("/administration?location=00000000-0000-4000-8000-000000000803");
    await expect(page.getByRole("heading",{name:"Invite New User"})).toHaveCount(0);
    const denied=await page.evaluate(async()=>{ const response=await fetch("/api/v1/enrollment-invitations",{
      method:"POST",headers:{"content-type":"application/json","idempotency-key":"wrong-field-denied"},
      body:JSON.stringify({email:"denied@example.invalid",role:"employee",expiresInHours:1})});
      return {status:response.status,body:await response.json()}; });
    expect(denied).toEqual({status:403,body:{error:"forbidden"}});
  } finally { await Promise.all([context.close(),inspector.end(),runtime.end()]); }
});
