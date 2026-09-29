import { randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { assignLocation } from "../../packages/database/dist/index.js";
import { actorContext, inspectionPool, runtimePool } from "./bm013-http-helpers.js";

const ownerId = "00000000-0000-4000-8000-000000000778";
const tenantId = "00000000-0000-4000-8000-000000000801";

const releaseViewports = [[320, 568], [390, 844], [1366, 820]] as const;

for (const [width, height] of releaseViewports) {
  test(`complete controlled enrollment remains recoverable and private at ${width}x${height}`, async ({ browser, request }) => {
    const pool=runtimePool(),inspection=inspectionPool(),sessionId=randomUUID(),sessionToken=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");
    await pool.query(`INSERT INTO bm_auth.sessions
      (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
      VALUES($1,$2,$3,transaction_timestamp()+interval '4 hours','passkey',transaction_timestamp(),$4)`,
    [sessionId,ownerId,sessionToken,tenantId]);
    const owner=await actorContext(browser,{userId:ownerId,sessionId,sessionToken,employeeLocationIds:[]});
    const page=await owner.newPage({ viewport: { width, height } });
    const recipientEmail=`e2e-${width}-${randomUUID()}@example.invalid`;
    const requestUrls:string[]=[]; const consoleMessages:string[]=[];
    page.on("request", value=>requestUrls.push(value.url()));
    page.on("console", value=>consoleMessages.push(value.text()));
    try {
      await page.goto("/administration?location=00000000-0000-4000-8000-000000000803");
      await expect(page.getByRole("heading", { name: "Invite New User" })).toBeVisible();
      await page.getByLabel("Exact recipient email").fill(recipientEmail.toUpperCase());
      await page.getByLabel("Intended tenant role").selectOption("manager");
      await page.getByRole("button", { name: "Create Invitation" }).click();
      await expect(page.getByText("Invitation created. This private link is shown once.")).toBeVisible();
      const invitationUrl = await page.getByLabel("Private invitation link — copy now").inputValue();
      const secret = new URL(invitationUrl).hash.slice("#token=".length);
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      await expect(page.getByText(secret, { exact: false })).toHaveCount(0);

      await page.goto("/account/security");
      await page.getByRole("button", { name: "Sign out and revoke this session" }).click();
      await page.goto(invitationUrl);
      await expect(page).not.toHaveURL(/#token=/u);
      await expect(page.getByText(/manager · expires/u)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      expect(await page.content()).not.toContain(secret);
      expect(requestUrls.filter(url=>url.includes("/enroll")).every(url=>!url.includes(secret)&&!url.includes("token="))).toBe(true);

      const otpRequestsBeforeValidation = requestUrls.filter(url=>url.includes("/api/v1/enrollment/otp")).length;
      await page.getByLabel("Invited email address").fill("not-an-email");
      await page.getByRole("button", { name: "Send one-time code" }).click();
      expect(await page.getByLabel("Invited email address").evaluate((input: HTMLInputElement) => input.validationMessage.length > 0)).toBe(true);
      await expect(page.getByLabel("Invited email address")).toHaveValue("not-an-email");
      await expect(page.getByLabel("Invited email address")).toBeFocused();
      await expect(page.getByRole("button", { name: "Send one-time code" })).toBeEnabled();
      expect(requestUrls.filter(url=>url.includes("/api/v1/enrollment/otp")).length).toBe(otpRequestsBeforeValidation);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      await page.getByLabel("Invited email address").fill(recipientEmail);
      await page.route("**/api/v1/enrollment/otp", route=>route.abort("failed"), { times: 1 });
      await page.getByRole("button", { name: "Send one-time code" }).click();
      await expect(page.getByText("The request could not be completed. Try again.")).toBeVisible();
      await expect(page.getByRole("button", { name: "Send one-time code" })).toBeEnabled();
      await expect(page.getByLabel("Invited email address")).toBeFocused();
      await page.route("**/api/v1/enrollment/otp", route=>route.fulfill({ status: 200, contentType: "application/json",
        headers: { "cache-control": "private, no-store", pragma: "no-cache" }, body: JSON.stringify({success:true}) }), { times: 1 });
      await page.getByRole("button", { name: "Send one-time code" }).click();
      await expect(page.getByText("if this invitation and email are eligible")).toBeVisible();
      await expect(page.getByRole("button", { name: "Use another email" })).toBeEnabled();
      await page.getByRole("button", { name: "Use another email" }).click();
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
      const membership = await inspection.query<{active:boolean}>(`SELECT membership.status='active' AS active
        FROM bm.tenant_memberships membership JOIN bm_auth.users users ON users.id=membership.user_id
        WHERE membership.tenant_id=$1 AND users.email=lower($2)`,[tenantId,recipientEmail]);
      expect(membership.rows).toEqual([{active:true}]);
      await page.reload();
      await expect(page.getByText("This invitation has already been redeemed.")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      expect(consoleMessages.join("\n")).not.toContain(secret);
      await page.getByRole("link", { name: "Continue" }).click();
      await expect(page).not.toHaveURL(/pending/u);
    } finally { await Promise.all([owner.close(),pool.end(),inspection.end()]); }
  });
}

test("the unavailable invitation state does not overflow supported mobile widths", async ({ page }) => {
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/enroll#token=invalid-token");
    await expect(page.getByText("This invitation is invalid or unavailable.")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
});

test("enrollment OTP browser rate limit is isolated, recoverable, and provider-safe", async ({ browser, request }) => {
  const reset = () => request.post("/api/test/enrollment-rate-limit", {
    headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` }
  });
  const exhaustOtp = () => request.post("/api/test/enrollment-rate-limit?exhaust=otp", {
    headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` }
  });
  expect((await reset()).status()).toBe(200);
  const pool=runtimePool(),sessionId=randomUUID(),sessionToken=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");
  await pool.query(`INSERT INTO bm_auth.sessions
    (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,transaction_timestamp()+interval '4 hours','passkey',transaction_timestamp(),$4)`,
  [sessionId,ownerId,sessionToken,tenantId]);
  const owner=await actorContext(browser,{userId:ownerId,sessionId,sessionToken,employeeLocationIds:[]});
  const recipientEmail=`rate-limit-${randomUUID()}@example.invalid`;
  let context:Awaited<ReturnType<typeof browser.newContext>>|undefined;
  try {
    const created=await owner.request.post("/api/v1/enrollment-invitations",{headers:{origin:"http://localhost:3100","sec-fetch-site":"same-origin","idempotency-key":randomUUID()},data:{email:recipientEmail,role:"employee",expiresInHours:24}});
    const createdText=await created.text(); expect(created.status(),createdText).toBe(201);
    const invitation=JSON.parse(createdText) as {redeem_url:string};
    context=await browser.newContext({viewport:{width:390,height:844}});
    const page=await context.newPage();
    await page.goto(invitation.redeem_url);
    await page.getByLabel("Invited email address").fill(recipientEmail);
    const exhausted=await exhaustOtp();
    expect(exhausted.status()).toBe(200);
    expect(await exhausted.json()).toEqual({exhausted:"enrollment.otp",attempts:30});
    const otpResponse=page.waitForResponse(response=>response.url().includes("/api/v1/enrollment/otp"));
    await page.getByRole("button",{name:"Send one-time code"}).click();
    const limited=await otpResponse;
    expect(limited.status()).toBe(429);
    expect(limited.headers()["retry-after"]).toMatch(/^[1-9][0-9]*$/u);
    await expect(page.getByText("Too many requests. Please try again later.")).toBeVisible();
    await expect(page.getByLabel("Invited email address")).toHaveValue(recipientEmail);
    await expect(page.getByLabel("Invited email address")).toBeFocused();
    await expect(page.getByRole("button",{name:"Send one-time code"})).toBeEnabled();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBe(true);
    const absent=await request.get(`/api/test/otp?email=${encodeURIComponent(recipientEmail)}`,{headers:{authorization:`Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}`}});
    expect(absent.status()).toBe(404);
    const independent=await request.post("/api/v1/enrollment/status",{headers:{origin:"http://localhost:3100","sec-fetch-site":"same-origin"},data:{token:new URL(invitation.redeem_url,"http://localhost:3100").hash.slice("#token=".length)}});
    expect(independent.status()).toBe(200);
    expect((await reset()).status()).toBe(200);
    await page.getByRole("button",{name:"Send one-time code"}).click();
    await expect(page.getByText("if this invitation and email are eligible")).toBeVisible();
    const captured=await request.get(`/api/test/otp?email=${encodeURIComponent(recipientEmail)}`,{headers:{authorization:`Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}`}});
    expect(captured.status()).toBe(200);
  } finally {
    await reset();
    await Promise.all([context?.close(),owner.close(),pool.end()]);
  }
});

test("cold and warm enrollment OTP HTTP envelopes stay indistinguishable below the ceiling", async ({ browser, request }) => {
  const reset=()=>request.post("/api/test/enrollment-rate-limit",{headers:{authorization:`Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}`}});
  expect((await reset()).status()).toBe(200);
  const pool=runtimePool(),sessionId=randomUUID(),sessionToken=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");
  await pool.query(`INSERT INTO bm_auth.sessions
    (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,transaction_timestamp()+interval '4 hours','passkey',transaction_timestamp(),$4)`,
  [sessionId,ownerId,sessionToken,tenantId]);
  const owner=await actorContext(browser,{userId:ownerId,sessionId,sessionToken,employeeLocationIds:[]});
  const eligibleEmail=`timing-eligible-${randomUUID()}@example.invalid`;
  const ineligibleEmail=`timing-ineligible-${randomUUID()}@example.invalid`;
  try {
    const created=await owner.request.post("/api/v1/enrollment-invitations",{headers:{origin:"http://localhost:3100","sec-fetch-site":"same-origin","idempotency-key":randomUUID()},data:{email:eligibleEmail,role:"employee",expiresInHours:24}});
    const createdText=await created.text(); expect(created.status(),createdText).toBe(201);
    const secret=new URL((JSON.parse(createdText) as {redeem_url:string}).redeem_url,"http://localhost:3100").hash.slice("#token=".length);
    const measurements:{label:string;milliseconds:number;status:number;body:string;headers:Record<string,string>}[]=[];
    for(const [label,email] of [["cold-eligible",eligibleEmail],["cold-ineligible",ineligibleEmail],["warm-eligible",eligibleEmail],["warm-ineligible",ineligibleEmail]] as const){
      const started=performance.now();
      const response=await request.post("/api/v1/enrollment/otp",{headers:{origin:"http://localhost:3100","sec-fetch-site":"same-origin"},data:{token:secret,email}});
      const milliseconds=performance.now()-started;
      const allHeaders=response.headers();
      measurements.push({label,milliseconds,status:response.status(),body:await response.text(),headers:{
        "cache-control":allHeaders["cache-control"]??"",pragma:allHeaders.pragma??"","content-type":allHeaders["content-type"]??""
      }});
    }
    for(const measurement of measurements){
      expect(measurement.milliseconds,measurement.label).toBeLessThan(5_275);
      expect(measurement.status).toBe(200);
      expect(JSON.parse(measurement.body)).toEqual({success:true});
    }
    expect(new Set(measurements.map(value=>JSON.stringify({status:value.status,body:value.body,headers:value.headers}))).size).toBe(1);
    const eligibleCapture=await request.get(`/api/test/otp?email=${encodeURIComponent(eligibleEmail)}`,{headers:{authorization:`Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}`}});
    const ineligibleCapture=await request.get(`/api/test/otp?email=${encodeURIComponent(ineligibleEmail)}`,{headers:{authorization:`Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}`}});
    expect(eligibleCapture.status()).toBe(200); expect(ineligibleCapture.status()).toBe(404);
    console.log("R3 OTP HTTP timing",JSON.stringify(measurements.map(({label,milliseconds})=>({label,milliseconds:Number(milliseconds.toFixed(1))}))));
  } finally {
    await reset(); await Promise.all([owner.close(),pool.end()]);
  }
});

test("rotation, revocation, and redemption replay converge without exposing secrets", async ({ browser, request }) => {
  const pool=runtimePool(),sessionId=randomUUID(),sessionToken=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");
  await pool.query(`INSERT INTO bm_auth.sessions
    (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,transaction_timestamp()+interval '4 hours','passkey',transaction_timestamp(),$4)`,
  [sessionId,ownerId,sessionToken,tenantId]);
  const owner=await actorContext(browser,{userId:ownerId,sessionId,sessionToken,employeeLocationIds:[]});
  const page=await owner.newPage();
  const rotatedEmail=`rotated-${randomUUID()}@example.invalid`,revokedEmail=`revoked-${randomUUID()}@example.invalid`;
  const replacementSecret=randomBytes(32).toString("base64url");
  try {
    await page.goto("/administration?location=00000000-0000-4000-8000-000000000803");
    async function create(email:string,key:string){const response=await owner.request.post("/api/v1/enrollment-invitations",{headers:{origin:"http://localhost:3100","sec-fetch-site":"same-origin","idempotency-key":key},data:{email,role:"employee",expiresInHours:24}});const text=await response.text();expect(response.status(),text).toBe(201);return JSON.parse(text) as {id:string;version:number;redeem_url:string};}
    const created={rotated:await create(rotatedEmail,`browser-rotate-${randomUUID()}`),revoked:await create(revokedEmail,`browser-revoke-${randomUUID()}`)};
    const oldSecret=new URL(created.rotated.redeem_url,"http://localhost:3100").hash.slice("#token=".length);
    const revokedSecret=new URL(created.revoked.redeem_url,"http://localhost:3100").hash.slice("#token=".length);
    const rotate=await owner.request.post(`/api/v1/enrollment-invitations/${created.rotated.id}/rotate`,{headers:{origin:"http://localhost:3100","sec-fetch-site":"same-origin","idempotency-key":`browser-rotate-${randomUUID()}`},data:{expectedVersion:created.rotated.version,expiresInHours:24,replacementSecret}});
    const revoke=await owner.request.post(`/api/v1/enrollment-invitations/${created.revoked.id}/revoke`,{headers:{origin:"http://localhost:3100","sec-fetch-site":"same-origin","idempotency-key":`browser-revoke-${randomUUID()}`},data:{expectedVersion:created.revoked.version}});
    expect(rotate.status(),await rotate.text()).toBe(200); expect(revoke.status(),await revoke.text()).toBe(200);
    const list=await owner.request.get("/api/v1/enrollment-invitations",{headers:{origin:"http://localhost:3100","sec-fetch-site":"same-origin"}});const listText=await list.text();
    expect(listText).not.toContain(oldSecret); expect(listText).not.toContain(replacementSecret); expect(listText).not.toContain(revokedSecret);
    for(const [secret,state] of [[oldSecret,"unavailable"],[replacementSecret,"pending"],[revokedSecret,"unavailable"]] as const){
      const response=await request.post("/api/v1/enrollment/status",{headers:{origin:"http://localhost:3100","sec-fetch-site":"same-origin"},data:{token:secret}});
      expect(response.status()).toBe(200); expect((await response.json()).state).toBe(state);
      expect(response.headers()["cache-control"]).toBe("private, no-store"); expect(response.headers().pragma).toBe("no-cache");
    }
    await page.goto("/account/security"); await page.getByRole("button",{name:"Sign out and revoke this session"}).click();
    await page.goto(`/enroll#token=${replacementSecret}`); await page.getByLabel("Invited email address").fill(rotatedEmail);
    await page.getByRole("button",{name:"Send one-time code"}).click();
    await expect(page.getByText("if this invitation and email are eligible")).toBeVisible();
    const captured=await request.get(`/api/test/otp?email=${encodeURIComponent(rotatedEmail)}`,{headers:{authorization:`Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}`}});
    const {otp}=await captured.json() as {otp:string}; await page.getByLabel("One-time code").fill(otp);
    let committed:unknown;
    await page.route("**/api/v1/enrollment/redeem",async route=>{const response=await route.fetch();committed={status:response.status(),body:await response.json(),cache:response.headers()["cache-control"],pragma:response.headers().pragma};await route.abort("failed");},{times:1});
    await page.getByRole("button",{name:"Verify and accept invitation"}).click();
    await expect(page.getByText("The request could not be completed. Try again.")).toBeVisible();
    await expect(page.getByRole("button",{name:"Verify and accept invitation"})).toBeEnabled();
    await page.getByRole("button",{name:"Verify and accept invitation"}).click();
    await expect(page.getByText("Enrollment completed.")).toBeVisible();
    expect(committed).toMatchObject({status:200,body:{state:"redeemed"},cache:"private, no-store",pragma:"no-cache"});
  } finally { await Promise.all([owner.close(),pool.end()]); }
});

test("a wrong signed-in account is denied and can recover through exact-recipient sign-in", async ({ browser, request }) => {
  const runtime=runtimePool(),inspection=inspectionPool();
  const ownerSession=randomUUID(),ownerToken=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");
  await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,transaction_timestamp()+interval '4 hours','passkey',transaction_timestamp(),$4)`,[ownerSession,ownerId,ownerToken,tenantId]);
  const owner=await actorContext(browser,{userId:ownerId,sessionId:ownerSession,sessionToken:ownerToken,employeeLocationIds:[]});
  const ownerPage=await owner.newPage(); const recipientEmail=`recover-${randomUUID()}@example.invalid`;
  let wrongContext:Awaited<ReturnType<typeof actorContext>>|undefined;
  try{
    await ownerPage.goto("/administration?location=00000000-0000-4000-8000-000000000803");
    const invitationResponse=await owner.request.post("/api/v1/enrollment-invitations",{headers:{origin:"http://localhost:3100","sec-fetch-site":"same-origin","idempotency-key":`wrong-account-${randomUUID()}`},data:{email:recipientEmail,role:"employee",expiresInHours:24}});
    const invitationText=await invitationResponse.text();expect(invitationResponse.status(),invitationText).toBe(201); const invitation=JSON.parse(invitationText) as {redeem_url:string};
    const wrongUser=randomUUID(),wrongSession=randomUUID(),wrongToken=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");
    await inspection.query(`INSERT INTO bm_auth.users(id,name,email,email_verified,status,created_at,updated_at)
      VALUES($1,'Wrong recipient',$2,true,'active',transaction_timestamp(),transaction_timestamp())`,[wrongUser,`wrong-${randomUUID()}@example.invalid`]);
    await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at)
      VALUES($1,$2,$3,transaction_timestamp()+interval '4 hours','passkey',transaction_timestamp())`,[wrongSession,wrongUser,wrongToken]);
    wrongContext=await actorContext(browser,{userId:wrongUser,sessionId:wrongSession,sessionToken:wrongToken,employeeLocationIds:[]});
    const page=await wrongContext.newPage(); await page.goto(invitation.redeem_url);
    const denied=await page.evaluate(async (token)=>{const response=await fetch("/api/v1/enrollment/redeem",{method:"POST",headers:{"content-type":"application/json","idempotency-key":"wrong-account-redeem"},body:JSON.stringify({token})});return {status:response.status,body:await response.json()};},new URL(invitation.redeem_url,"http://localhost:3100").hash.slice("#token=".length));
    expect(denied).toEqual({status:200,body:{state:"unavailable"}});
    await page.goto("/account/security"); await page.getByRole("button",{name:"Sign out and revoke this session"}).click();
    await page.goto(invitation.redeem_url); await page.getByLabel("Invited email address").fill(recipientEmail);
    await page.getByRole("button",{name:"Send one-time code"}).click();
    await expect(page.getByText("if this invitation and email are eligible")).toBeVisible();
    const captured=await request.get(`/api/test/otp?email=${encodeURIComponent(recipientEmail)}`,{headers:{authorization:`Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}`}});
    const {otp}=await captured.json() as {otp:string}; await page.getByLabel("One-time code").fill(otp);
    await page.getByRole("button",{name:"Verify and accept invitation"}).click();
    await expect(page.getByText("Enrollment completed.")).toBeVisible();
  }finally{await Promise.all([wrongContext?.close(),owner.close(),runtime.end(),inspection.end()]);}
});

test("redeem requires authentication and unrelated membership fields hide and deny controls", async ({ browser, request }) => {
  const unauthenticated = await request.post("/api/v1/enrollment/redeem", {
    headers: { origin: "http://localhost:3100", "sec-fetch-site": "same-origin", "content-type": "application/json", "idempotency-key": "unauthenticated-redeem" },
    data: { token: "x".repeat(43) }
  });
  expect(unauthenticated.status()).toBe(401);
  expect(await unauthenticated.json()).toEqual({ error: "unauthenticated" });

  const inspector=inspectionPool(),runtime=runtimePool();
  const userId=randomUUID(),membershipId=randomUUID(),sessionId=randomUUID(),grantId=randomUUID();
  const sessionToken=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");
  const ownerMembership=(await inspector.query<{id:string}>(
    "SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND protected_primary",[tenantId])).rows[0]?.id;
  await inspector.query(`INSERT INTO bm_auth.users(id,name,email,email_verified,status,created_at,updated_at)
    VALUES($1,'Wrong field manager',$2,true,'active',transaction_timestamp(),transaction_timestamp())`,
  [userId,`wrong-field-${randomUUID()}@example.invalid`]);
  await inspector.query(`INSERT INTO bm.tenant_memberships(tenant_id,id,user_id,role,status,protected_primary,activated_at)
    VALUES($1,$2,$3,'manager','active',false,transaction_timestamp())`,[tenantId,membershipId,userId]);
  const assignmentId=await assignLocation(runtime,{tenantId,actorUserId:ownerId,membershipId,
    locationId:"00000000-0000-4000-8000-000000000803",role:"manager",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
  await inspector.query(`INSERT INTO bm.permission_grants(tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,
    granted_by_membership_id,grant_source) VALUES($1,$2,$3,NULL,'memberships',ARRAY['manage_assignments'],ARRAY['unrelated_field'],false,$4,'owner_delegation')`,
  [tenantId,grantId,membershipId,ownerMembership]);
  await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,transaction_timestamp()+interval '4 hours','passkey',transaction_timestamp(),$4)`,
  [sessionId,userId,sessionToken,tenantId]);
  const context=await actorContext(browser,{userId,membershipId,sessionId,sessionToken,employeeLocationIds:[assignmentId]});
  try {
    const page=await context.newPage();
    await page.goto("/administration?location=00000000-0000-4000-8000-000000000803");
    await expect(page.getByRole("heading",{name:"Invite New User"})).toHaveCount(0);
    const denied=await page.evaluate(async()=>{ const response=await fetch("/api/v1/enrollment-invitations",{
      method:"POST",headers:{"content-type":"application/json","idempotency-key":"wrong-field-denied"},
      body:JSON.stringify({email:"denied@example.invalid",role:"employee",expiresInHours:1})});
      return {status:response.status,body:await response.json()}; });
    expect(denied).toEqual({status:403,body:{error:"forbidden"}});
    await inspector.query("UPDATE bm.permission_grants SET fields=ARRAY['*'] WHERE tenant_id=$1 AND id=$2",[tenantId,grantId]);
    await page.goto(`/administration?location=00000000-0000-4000-8000-000000000803&refresh=${randomUUID()}`);
    await expect(page.getByRole("heading",{name:"Invite New User"})).toBeVisible();
    await inspector.query("UPDATE bm.permission_grants SET revoked_at=transaction_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2",[tenantId,grantId]);
    await page.goto(`/administration?location=00000000-0000-4000-8000-000000000803&refresh=${randomUUID()}`);
    await expect(page.getByRole("heading",{name:"Invite New User"})).toHaveCount(0);
  } finally { await Promise.all([context.close(),inspector.end(),runtime.end()]); }
});
