import { openOwnerPerson, saveOwnerReview } from './owner-access-helpers';
import { randomUUID } from "node:crypto";
import { required } from '../support/required-value';
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  addTenantMembership,
  createLocationShiftTemplate,
  createScheduleDraftIntent,
  provisionIdentity,
  publishScheduleDraftIntent,
  mutateSalesCategory,
  requestSupportGrant,
  submitOwnUnscheduledWork,
  withTenantTransaction
} from "@bm/database";
import {
  actorContext,
  createHttpTenant,
  createTenantActor,
  expectErrorEnvelope,
  grantOperations,
  grantPermission,
  inspectionPool,
  withInspectionTenant,
  mutationHeaders,
  runtimePool
} from "./bm013-http-helpers.js";

function watchBrowser(page: Page, issues: string[]): void {
  page.on("console", (message) => {
    if (message.type() === "error") {
      const source = message.location().url;
      if (source.endsWith("/favicon.ico")) return;
      issues.push(`console: ${message.text()}${source ? ` (${source})` : ""}`);
    }
  });
  page.on("pageerror", (error) => issues.push(`page: ${error.message}`));
  page.on("requestfailed", (request) => issues.push(
    `network: ${request.method()} ${request.url()} ${request.failure()?.errorText ?? "failed"}`
  ));
  page.on("response", (response) => {
    if (response.url().includes("/api/") && response.status() >= 400) {
      issues.push(`api: ${response.status()} ${response.request().method()} ${response.url()}`);
    }
  });
}

function formWithHeading(page: Page, heading: string) {
  return page.locator("form").filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
}

async function selectFormOption(page:Page,heading:string,name:string,label:string):Promise<void>{
  const target={heading,name,label};
  await page.waitForFunction(({heading:formHeading,name:selectName,label:optionLabel})=>{
    const form=[...document.querySelectorAll("form")].find((candidate)=>
      [...candidate.querySelectorAll("h2,h3")].some((title)=>title.textContent?.trim()===formHeading));
    const select=form?.querySelector<HTMLSelectElement>(`select[name="${selectName}"]`);
    return select!==undefined&&select!==null&&[...select.options].some((option)=>option.text===optionLabel);
  },target);
  await page.evaluate(({heading:formHeading,name:selectName,label:optionLabel})=>{
    const form=[...document.querySelectorAll("form")].find((candidate)=>
      [...candidate.querySelectorAll("h2,h3")].some((title)=>title.textContent?.trim()===formHeading));
    const select=form?.querySelector<HTMLSelectElement>(`select[name="${selectName}"]`);
    const option=select===undefined||select===null?undefined:[...select.options].find((candidate)=>candidate.text===optionLabel);
    if(select===undefined||select===null||option===undefined)throw new Error(`Option ${optionLabel} is unavailable in ${formHeading}.`);
    select.value=option.value;select.dispatchEvent(new Event("input",{bubbles:true}));select.dispatchEvent(new Event("change",{bubbles:true}));
  },target);
}

async function searchDiscovery(
  page:Page,
  scope:Locator,
  inputLabel:string,
  query:string,
  pathname:string,
  kind:string
):Promise<void>{
  const responsePromise=page.waitForResponse((response)=>{
    const url=new URL(response.url());
    return response.request().method()==="GET"&&url.pathname===pathname&&
      url.searchParams.get("kind")===kind&&url.searchParams.get("q")===query;
  });
  const input=scope.getByLabel(inputLabel);
  await input.fill(query);
  await input.locator("xpath=..").getByRole("button",{name:"Search"}).click();
  const response=await responsePromise;
  expect(response.status(),await response.text()).toBe(200);
}

test("V1 modules hydrate persisted records and complete supported browser workflows", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const pool = runtimePool();
  const inspector = inspectionPool();
  const target = await createHttpTenant(pool, "v1-browser-read-workflows");
  const locationId = target.locations[0];
  const employee = await createTenantActor(pool, target, "employee", [locationId], "v1-browser-worker");
  const restrictedEmployee = await createTenantActor(
    pool, target, "employee", [locationId], "v1-browser-restricted-worker"
  );
  const manager = await createTenantActor(pool, target, "manager", [locationId], "v1-browser-manager");
  const employeeLocationId = employee.employeeLocationIds[0];
  if (employeeLocationId === undefined) throw new Error("V1 browser employee-location fixture is missing.");
  const managerEmployeeLocationId = manager.employeeLocationIds[0];
  if (employee.membershipId === undefined || restrictedEmployee.membershipId === undefined ||
      manager.membershipId === undefined || managerEmployeeLocationId === undefined) {
    throw new Error("V1 browser manager schedule fixture is incomplete.");
  }
  const employeeBusinessDate=new Date().toISOString().slice(0,10);
  const nextEmployeeBusinessDate=new Date(`${employeeBusinessDate}T00:00:00Z`);
  nextEmployeeBusinessDate.setUTCDate(nextEmployeeBusinessDate.getUTCDate()+1);
  const employeeNextDate=nextEmployeeBusinessDate.toISOString().slice(0,10);
  // Noon when it has already passed; otherwise the start of the day, so the entry is never in the future.
  const employeeOccurredAt=`${employeeBusinessDate}T${new Date().getUTCHours()>=13?"12:00":"00:00"}`;
  const employeeWeekday=new Date(`${employeeOccurredAt}:00Z`).getUTCDay()||7;
  await inspector.query(
    `UPDATE bm.tenant_memberships
        SET activated_at='2020-01-01T00:00:00Z',updated_at=statement_timestamp()
      WHERE tenant_id=$1 AND id=$2`,
    [target.tenantId, employee.membershipId]
  );
  await grantPermission(pool, target, manager, locationId, "schedules", ["view"], ["schedule"]);
  await grantOperations(pool, target, manager, locationId, ["view"]);
  await grantOperations(pool, target, restrictedEmployee, locationId, ["view", "create", "edit"]);
  const restrictedOperations = await inspector.query<{
    actions: string[]; assignment_default: boolean; revoked: boolean;
  }>(`SELECT actions,assignment_default,revoked_at IS NOT NULL AS revoked
        FROM bm.permission_grants
       WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 AND feature='operations'
       ORDER BY assignment_default DESC`, [target.tenantId, restrictedEmployee.membershipId, locationId]);
  expect(restrictedOperations.rows).toEqual([
    { actions: ["view", "create", "edit", "cancel"], assignment_default: true, revoked: true },
    { actions: ["view", "create", "edit"], assignment_default: false, revoked: false }
  ]);
  const calculationPolicyId=randomUUID(),workweekPolicyId=randomUUID();
  const machineIds=Array.from({length:27},()=>randomUUID()).sort();
  const laterPageMachineId=machineIds.at(-1);
  if(laterPageMachineId===undefined)throw new Error("Later-page machine fixture is missing.");
  await withTenantTransaction(pool,target.tenantId,async(client)=>{
    for(const [index,id] of machineIds.entries())await client.query(`INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,active_from)
      VALUES($1,$2,$3,$4,'2026-09-01T00:00:00Z'::timestamptz)`,[target.tenantId,id,locationId,id===laterPageMachineId?"Later-page PNC":`PNC machine ${String(index+1).padStart(2,"0")}`]);
    await client.query(`INSERT INTO bm.tenant_settings(tenant_id,key,value) VALUES
      ($1,'sales_categories',$2::jsonb),($1,'calculation_policies',$3::jsonb),($1,'workweek_policies',$4::jsonb)`,[
      target.tenantId,JSON.stringify([]),
      JSON.stringify([{id:calculationPolicyId,label:"Standard hourly",active:true}]),
      JSON.stringify([{id:workweekPolicyId,label:"Monday workweek",active:true}])]);
  });
  await mutateSalesCategory(pool,{sessionId:target.owner.sessionId,locationId,action:"create",label:"Fuel",idempotencyKey:randomUUID()});
  const relationshipUserId=await provisionIdentity(pool,{email:`relationship-${randomUUID()}@example.invalid`,name:"Later-page relationship member",emailVerified:true});
  const relationshipMembershipId=await addTenantMembership(pool,{tenantId:target.tenantId,actorUserId:target.owner.userId,subjectUserId:relationshipUserId,role:"employee",idempotencyKey:randomUUID()});
  const invitedEmail=`browser-invite-${randomUUID()}@example.invalid`;
  const invitedUserId=await provisionIdentity(pool,{email:invitedEmail,name:"Browser invited member",emailVerified:true});
  const administratorUserId=await provisionIdentity(pool,{email:`support-${randomUUID()}@example.invalid`,name:"Addressed browser administrator",emailVerified:true});
  await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)",[administratorUserId]);
  const administratorSessionId=randomUUID(),administratorToken=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");
  await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at)
    VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp())`,
    [administratorSessionId,administratorUserId,administratorToken]);
  const supportRequest=await requestSupportGrant(pool,{
    sessionId:administratorSessionId,administratorId:administratorUserId,locationIds:[locationId],
    actions:["view"],fields:["*"],startsAt:new Date(Date.now()-60_000).toISOString(),
    endsAt:new Date(Date.now()+2*60*60_000).toISOString(),mode:"READ_ONLY",recordTypes:["operations"],
    notes:"Seeded addressed request for browser approval",idempotencyKey:randomUUID()
  });
  const supportGrantId=supportRequest.id;
  const publishBrowserSchedule = async () => {
    const template = await createLocationShiftTemplate(pool, {
      sessionId: target.owner.sessionId,
      locationId,
      name: "Browser acceptance shift",
      localStartTime: "00:00",
      localEndTime: "00:00",
      endDayOffset: 1,
      graceBeforeMinutes: 15,
      graceAfterMinutes: 15,
      idempotencyKey: randomUUID()
    });
    const draft = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId,
      locationId,
      fromDate: employeeBusinessDate,
      throughDate: employeeBusinessDate,
      timezone: "UTC",
      assignments: [{
        subjectMembershipId: required(manager.membershipId),
        locationShiftTemplateId: template.locationShiftTemplateId,
        weekdays: [employeeWeekday]
      },{
        subjectMembershipId: required(employee.membershipId),
        locationShiftTemplateId: template.locationShiftTemplateId,
        weekdays: [employeeWeekday]
      }],
      idempotencyKey: randomUUID()
    });
    await publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId,
      scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [{
        subjectMembershipId: required(manager.membershipId),
        employeeLocationId: managerEmployeeLocationId,
        locationShiftTemplateId: template.locationShiftTemplateId,
        localDate: employeeBusinessDate,
        localStartAt: `${employeeBusinessDate}T00:00:00`,
        localEndAt: `${employeeNextDate}T00:00:00`,
        resolvedStartAt: `${employeeBusinessDate}T00:00:00Z`,
        resolvedEndAt: `${employeeNextDate}T00:00:00Z`,
        startUtcOffsetSeconds: 0,
        endUtcOffsetSeconds: 0,
        overlapApproved: false
      },{
        subjectMembershipId: required(employee.membershipId),
        employeeLocationId,
        locationShiftTemplateId: template.locationShiftTemplateId,
        localDate: employeeBusinessDate,
        localStartAt: `${employeeBusinessDate}T00:00:00`,
        localEndAt: `${employeeNextDate}T00:00:00`,
        resolvedStartAt: `${employeeBusinessDate}T00:00:00Z`,
        resolvedEndAt: `${employeeNextDate}T00:00:00Z`,
        startUtcOffsetSeconds: 0,
        endUtcOffsetSeconds: 0,
        overlapApproved: false
      }],
      idempotencyKey: randomUUID()
    });
  };
  await submitOwnUnscheduledWork(pool, {
    sessionId: employee.sessionId,
    employeeLocationId,
    startsAt: "2026-09-24T18:00:00Z",
    endsAt: "2026-09-24T19:00:00Z",
    breaks: [],
    reason: "Persisted browser review fixture",
    idempotencyKey: randomUUID()
  });

  // This synthetic tenant is configured in UTC, so keep datetime-local inputs
  // aligned with the location rather than the host machine's timezone.
  const owner = await actorContext(browser, target.owner, "UTC");
  const worker = await actorContext(browser, employee, "UTC");
  const restrictedWorker = await actorContext(browser, restrictedEmployee, "UTC");
  const managerContext = await actorContext(browser, manager, "UTC");
  const browserIssues: string[] = [];
  const ownerPage = await owner.newPage();
  const workerPage = await worker.newPage();
  const restrictedWorkerPage = await restrictedWorker.newPage();
  const managerPage = await managerContext.newPage();
  watchBrowser(ownerPage, browserIssues);
  watchBrowser(workerPage, browserIssues);
  watchBrowser(restrictedWorkerPage, browserIssues);
  watchBrowser(managerPage, browserIssues);

  try {
    await ownerPage.setViewportSize({ width: 1366, height: 820 });
    const emptyPayoutsPromise = ownerPage.waitForResponse((response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === `/api/v1/locations/${locationId}/payouts`
    );
    const emptySafeDropsPromise = ownerPage.waitForResponse((response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === `/api/v1/locations/${locationId}/safe-drops`
    );
    await ownerPage.goto(`/operations?location=${locationId}`);
    const [emptyPayouts, emptySafeDrops] = await Promise.all([emptyPayoutsPromise, emptySafeDropsPromise]);
    expect(emptyPayouts.status()).toBe(200);
    await expect(emptyPayouts.json()).resolves.toMatchObject({ items: [], next_cursor: null });
    expect(emptySafeDrops.status()).toBe(200);
    await expect(emptySafeDrops.json()).resolves.toMatchObject({
      items: [],
      safe_drop_totals: {
        pnc_safe: { currency: "USD", minor_units: "0" },
        reg_safe: { currency: "USD", minor_units: "0" },
        liquid_cash: { currency: "USD", minor_units: "0" },
        total: { currency: "USD", minor_units: "0" }
      }
    });
    await expect(ownerPage.getByRole("heading", { name: /^(Daily Operations|Transactions)$/u })).toBeVisible();
    const discoveryHttp=await ownerPage.evaluate(async({location,other})=>{const first=await fetch(`/api/v1/locations/${location}/discovery?kind=pnc_machine&limit=1`),body=await first.json() as {next_cursor:string};const [payload,tag]=body.next_cursor.split(".");if(payload===undefined||tag===undefined)throw new Error("Discovery cursor is malformed.");const changedTag=`${tag.startsWith("A")?"B":"A"}${tag.slice(1)}`;const tampered=await fetch(`/api/v1/locations/${location}/discovery?kind=pnc_machine&limit=1&cursor=${encodeURIComponent(`${payload}.${changedTag}`)}`);const substituted=await fetch(`/api/v1/locations/${other}/discovery?kind=pnc_machine&limit=1&cursor=${encodeURIComponent(body.next_cursor)}`);return{status:first.status,cache:first.headers.get("cache-control"),body,tampered:tampered.status,substituted:substituted.status};},{location:locationId,other:target.locations[1]});
    expect(discoveryHttp).toMatchObject({status:200,cache:"no-store, private",tampered:400,substituted:400,body:{items:[expect.objectContaining({label:expect.any(String)})]}});expect(discoveryHttp.body.next_cursor).toEqual(expect.any(String));
    for(let index=browserIssues.length-1;index>=0;index-=1){const issue=browserIssues[index];if(issue?.includes("400")&&issue.includes("/discovery?"))browserIssues.splice(index,1);}
    await expect(ownerPage.locator(".metric-list")).toBeVisible();
    await ownerPage.getByLabel("Business date").fill("2026-09-25");
    await ownerPage.getByRole("button",{name:"Refresh", exact: true}).click();
    const safeDropForm=formWithHeading(ownerPage,"New Safe Drop");
    await safeDropForm.getByLabel("Category").selectOption({label:"PNC Safe"});
    await expect(safeDropForm.locator('select[name="pnc_machine_id"]')).toHaveCount(0);
    // Internal multi-machine discovery remains available; employees do not choose.
    const laterPage=await ownerPage.evaluate(async location=>{
      const first=await fetch(`/api/v1/locations/${location}/discovery?kind=pnc_machine&limit=25`);
      const page=await first.json() as {next_cursor:string};
      const later=await fetch(`/api/v1/locations/${location}/discovery?kind=pnc_machine&limit=25&cursor=${encodeURIComponent(page.next_cursor)}`);
      if(later.status!==200)throw new Error("Internal discovery failed.");
      return later.json() as Promise<{items:Array<{id:string;label:string}>}>;
    },locationId);
    expect(laterPage.items.find(item=>item.label==="Later-page PNC")).toMatchObject({id:laterPageMachineId,label:"Later-page PNC"});
    await withInspectionTenant(inspector,target.tenantId,client=>client.query("UPDATE bm.pnc_machines SET active_from='2030-01-01',version=version+1 WHERE tenant_id=$1 AND location_id=$2 AND id<>$3",[target.tenantId,locationId,laterPageMachineId]));
    await safeDropForm.getByLabel("Amount").fill("12.34");await safeDropForm.getByLabel("Occurred at").fill("2026-09-25T08:30");
    const safeDropResponsePromise=ownerPage.waitForResponse(response=>response.request().method()==="POST"&&new URL(response.url()).pathname===`/api/v1/locations/${locationId}/safe-drops`);
    await safeDropForm.getByRole("button",{name:"Save Safe Drop"}).click();
    const safeDropResponse=await safeDropResponsePromise;
    expect(safeDropResponse.status(),JSON.stringify(await safeDropResponse.json())).toBe(201);
    const safeDropPanel=ownerPage.locator("section.record-panel").filter({has:ownerPage.getByRole("heading",{name:"Safe Drops",exact:true})});
    await expect(safeDropPanel.getByText("USD 12.34",{exact:true})).toBeVisible();
    const payoutForm = formWithHeading(ownerPage, "New Payout");
    await payoutForm.getByLabel("Purpose").selectOption({ label: "Owner Expense" });
    await payoutForm.getByLabel("Method").selectOption({ label: "Cash" });
    await payoutForm.getByLabel("Amount").fill("27.45");
    await payoutForm.getByLabel("Occurred at").fill("2026-09-25T09:15");
    await payoutForm.getByLabel("Notes").fill("Persisted browser payout");
    await payoutForm.getByRole("button", { name: "Save Payout" }).click();
    const payoutPanel = ownerPage.locator("section.record-panel").filter({
      has: ownerPage.getByRole("heading", { name: "Payouts", exact: true })
    });
    await expect(payoutPanel.getByText("USD 27.45", { exact: true })).toBeVisible();
    await payoutPanel.getByRole("button").filter({ hasText: "USD 27.45" }).click();
    await expect(ownerPage.getByRole("heading", { name: "Payout", exact: true })).toBeVisible();
    await expect(ownerPage.getByRole("definition").filter({ hasText: "Persisted browser payout" })).toBeVisible();
    await expect(ownerPage.getByRole("heading", { name: "Revision History", exact: true })).toBeVisible();
    await ownerPage.getByRole("button",{name:"Close"}).click();
    await payoutForm.getByLabel("Purpose").selectOption({label:"Employee payment"});
    await selectFormOption(ownerPage,"New Payout","pay_subject_id","v1-browser-worker employee");
    await payoutForm.getByLabel("Method").selectOption({label:"Cash"});await payoutForm.getByLabel("Amount").fill("50.00");await payoutForm.getByLabel("Occurred at").fill("2026-09-25T09:30");
    const payrollPayoutResponsePromise=ownerPage.waitForResponse(response=>response.request().method()==="POST"&&new URL(response.url()).pathname===`/api/v1/locations/${locationId}/payouts`);
    await payoutForm.getByRole("button",{name:"Save Payout"}).click();
    const payrollPayoutResponse=await payrollPayoutResponsePromise;
    expect(payrollPayoutResponse.status(),JSON.stringify(await payrollPayoutResponse.json())).toBe(201);
    await expect(payoutPanel.getByText("USD 50.00",{exact:true})).toBeVisible();
    const payrollPayoutStored=await inspector.query<{purpose:string;amount_minor_units:string;pay_subject_id:string;economic_event_id:string|null}>(
      `SELECT revision.purpose,revision.amount_minor_units::text,revision.pay_subject_id::text,record.economic_event_id::text
         FROM bm.operation_records record
         JOIN bm.payout_revisions revision
           ON revision.tenant_id=record.tenant_id AND revision.operation_record_id=record.id
        WHERE record.tenant_id=$1 AND record.location_id=$2 AND record.kind='payout'
          AND revision.purpose='Payroll' AND revision.amount_minor_units=5000`,
      [target.tenantId,locationId]
    );
    expect(payrollPayoutStored.rows).toEqual([{purpose:"Payroll",amount_minor_units:"5000",pay_subject_id:employeeLocationId,economic_event_id:expect.any(String)}]);
    await ownerPage.screenshot({ path: testInfo.outputPath("v1-operations-persisted-desktop.png"), fullPage: true });

    await publishBrowserSchedule();
    await workerPage.setViewportSize({width:390,height:844});
    await workerPage.goto(`/operations?location=${locationId}`);
    await workerPage.getByLabel("Business date").fill(employeeBusinessDate);await workerPage.getByRole("button",{name:"Refresh", exact: true}).click();
    const employeeSafeDrop=formWithHeading(workerPage,"New Safe Drop");
    await employeeSafeDrop.getByLabel("Category").selectOption({label:"PNC Safe"});await employeeSafeDrop.getByLabel("Amount").fill("3.21");await employeeSafeDrop.getByLabel("Occurred at").fill(employeeOccurredAt);await employeeSafeDrop.getByLabel("Notes").fill("Employee default-authority safe drop");const employeeSafeDropResponsePromise=workerPage.waitForResponse(response=>response.request().method()==="POST"&&new URL(response.url()).pathname===`/api/v1/locations/${locationId}/safe-drops`);await employeeSafeDrop.getByRole("button",{name:"Save Safe Drop"}).click();
    const employeeSafeDropResponse=await employeeSafeDropResponsePromise,employeeSafeDropBody=await employeeSafeDropResponse.json() as {id:string};expect(employeeSafeDropResponse.status(),JSON.stringify(employeeSafeDropBody)).toBe(201);const employeeSafeDropId=employeeSafeDropBody.id;await expect(workerPage.getByText("Safe Drop saved.",{exact:true})).toBeVisible();const employeeSafeDropPanel=workerPage.locator("section.record-panel").filter({has:workerPage.getByRole("heading",{name:"Safe Drops",exact:true})});await employeeSafeDropPanel.getByRole("row").filter({hasText:"USD 3.21"}).getByRole("button").click();
    const safeDropCorrection=formWithHeading(workerPage,"Correct Safe Drop");await safeDropCorrection.getByLabel("Category").selectOption({label:"PNC Safe"});await safeDropCorrection.getByLabel("Amount").fill("3.22");await safeDropCorrection.getByLabel("Occurred at").fill(employeeOccurredAt);await safeDropCorrection.getByLabel("Notes").fill("Employee corrected own Safe Drop");await safeDropCorrection.getByRole("button",{name:"Save Correction"}).click();await expect(workerPage.getByText("Safe Drop correction saved and prior revisions retained.",{exact:true})).toBeVisible();await expect(workerPage.locator(".revision-item")).toHaveCount(2);await workerPage.getByRole("button",{name:"Close"}).click();await expect(employeeSafeDropPanel.getByRole("row").filter({hasText:"USD 3.22"}).getByRole("button")).toBeVisible();await employeeSafeDropPanel.getByRole("row").filter({hasText:"USD 3.22"}).getByRole("button").click();await expect(formWithHeading(workerPage,"Cancel Safe Drop")).toBeVisible();await workerPage.getByRole("button",{name:"Close"}).click();
    const employeePayout=formWithHeading(workerPage,"New Payout");
    await employeePayout.getByLabel("Purpose").selectOption({label:"Owner Expense"});await employeePayout.getByLabel("Method").selectOption({label:"Cash"});await employeePayout.getByLabel("Amount").fill("6.54");await employeePayout.getByLabel("Occurred at").fill(employeeOccurredAt);await employeePayout.getByLabel("Notes").fill("Employee default-authority payout");const employeePayoutResponsePromise=workerPage.waitForResponse(response=>response.request().method()==="POST"&&new URL(response.url()).pathname===`/api/v1/locations/${locationId}/payouts`);await employeePayout.getByRole("button",{name:"Save Payout"}).click();
    const employeePayoutResponse=await employeePayoutResponsePromise,employeePayoutBody=await employeePayoutResponse.json() as {id:string};expect(employeePayoutResponse.status(),JSON.stringify(employeePayoutBody)).toBe(201);const employeePayoutId=employeePayoutBody.id;expect(employeePayoutId).toMatch(/^[0-9a-f-]{36}$/u);await expect(workerPage.getByText("Payout saved.",{exact:true})).toBeVisible();
    const wrongLocation=await worker.request.post(`/api/v1/locations/${target.locations[1]}/payouts`,{headers:{origin:"http://localhost:3100","sec-fetch-site":"same-origin","idempotency-key":randomUUID()},data:{occurred_at:`${employeeOccurredAt}:00Z`,shift_assignment_id:null,method:"Cash",purpose:"Owner Expense",amount:{currency:"USD",minor_units:"654"},notes:"Wrong location must fail",evidence_ids:[]}});expect(wrongLocation.status()).toBe(403);
    const employeePayoutPanel=workerPage.locator("section.record-panel").filter({has:workerPage.getByRole("heading",{name:"Payouts",exact:true})});
    await employeePayoutPanel.getByRole("row").filter({hasText:"USD 6.54"}).getByRole("button").click();
    const correction=formWithHeading(workerPage,"Correct Payout");await correction.getByLabel("Purpose").selectOption({label:"Owner Expense"});await correction.getByLabel("Method").selectOption({label:"Cash"});await correction.getByLabel("Amount").fill("6.55");await correction.getByLabel("Occurred at").fill(employeeOccurredAt);await correction.getByLabel("Notes").fill("Employee corrected own payout");await correction.getByRole("button",{name:"Save Correction"}).click();
    await expect(workerPage.getByText("Payout correction saved and prior revisions retained.",{exact:true})).toBeVisible();await expect(workerPage.locator(".revision-item")).toHaveCount(2);await workerPage.getByRole("button",{name:"Close"}).click();await employeePayoutPanel.getByRole("row").filter({hasText:"USD 6.55"}).getByRole("button").click();await expect(formWithHeading(workerPage,"Cancel Payout")).toBeVisible();await workerPage.getByRole("button",{name:"Close"}).click();
    await ownerPage.goto(`/operations?location=${locationId}`);await ownerPage.getByLabel("Business date").fill(employeeBusinessDate);await ownerPage.getByRole("button",{name:"Refresh", exact: true}).click();const ownerSafeDrops=ownerPage.locator("section.record-panel").filter({has:ownerPage.getByRole("heading",{name:"Safe Drops",exact:true})});await ownerSafeDrops.getByRole("button").filter({hasText:"USD 3.22"}).click();await expect(ownerPage.getByRole("definition").filter({hasText:"v1-browser-worker employee"})).toBeVisible();await expect(ownerPage.locator(".revision-item")).toHaveCount(2);await ownerPage.getByRole("button",{name:"Close"}).click();const ownerPayouts=ownerPage.locator("section.record-panel").filter({has:ownerPage.getByRole("heading",{name:"Payouts",exact:true})});await ownerPayouts.getByRole("button").filter({hasText:"USD 6.55"}).click();await expect(ownerPage.getByRole("definition").filter({hasText:"v1-browser-worker employee"})).toBeVisible();await expect(ownerPage.getByRole("definition").filter({hasText:"active"})).toBeVisible();await expect(ownerPage.locator(".revision-item")).toHaveCount(2);await ownerPage.getByRole("button",{name:"Close"}).click();
    await employeeSafeDropPanel.getByRole("row").filter({hasText:"USD 3.22"}).getByRole("button").click();
    const enabledSafeDropCancellation=formWithHeading(workerPage,"Cancel Safe Drop");await enabledSafeDropCancellation.getByLabel("Reason").fill("Duplicate Safe Drop retained for audit");const safeDropCancellationResponsePromise=workerPage.waitForResponse(response=>response.request().method()==="POST"&&new URL(response.url()).pathname===`/api/v1/locations/${locationId}/safe-drops/${employeeSafeDropId}/cancellation`);await enabledSafeDropCancellation.getByRole("button",{name:"Cancel Safe Drop"}).click();await workerPage.getByRole("dialog").getByRole("button",{name:"Cancel Safe Drop",exact:true}).click();const safeDropCancellationResponse=await safeDropCancellationResponsePromise;expect(safeDropCancellationResponse.status(),JSON.stringify(await safeDropCancellationResponse.json())).toBe(200);await expect(workerPage.getByText("Safe Drop cancelled and retained in history. Use the Cancelled or All filter to reopen it later.",{exact:true})).toBeVisible();await expect(workerPage.locator(".revision-item")).toHaveCount(3);await workerPage.getByRole("button",{name:"Close"}).click();await employeeSafeDropPanel.getByLabel("Safe Drops status").selectOption("cancelled");await expect(employeeSafeDropPanel.getByRole("row").filter({hasText:"USD 3.22"}).getByRole("button")).toBeVisible();await employeeSafeDropPanel.getByRole("row").filter({hasText:"USD 3.22"}).getByRole("button").click();await expect(workerPage.locator(".revision-item")).toHaveCount(3);await workerPage.getByRole("button",{name:"Close"}).click();await employeeSafeDropPanel.getByLabel("Safe Drops status").selectOption("all");await expect(employeeSafeDropPanel.getByRole("row").filter({hasText:"USD 3.22"}).getByRole("button")).toBeVisible();await employeePayoutPanel.getByRole("row").filter({hasText:"USD 6.55"}).getByRole("button").click();
    const enabledCancellation=formWithHeading(workerPage,"Cancel Payout");await enabledCancellation.getByLabel("Reason").fill("Duplicate employee entry retained for audit");const cancellationResponsePromise=workerPage.waitForResponse(response=>response.request().method()==="POST"&&new URL(response.url()).pathname===`/api/v1/locations/${locationId}/payouts/${employeePayoutId}/cancellation`);await enabledCancellation.getByRole("button",{name:"Cancel Payout"}).click();await workerPage.getByRole("dialog").getByRole("button",{name:"Cancel Payout",exact:true}).click();const cancellationResponse=await cancellationResponsePromise;expect(cancellationResponse.status(),JSON.stringify(await cancellationResponse.json())).toBe(200);await expect(workerPage.getByText("Payout cancelled and retained in history. Use the Cancelled or All filter to reopen it later.",{exact:true})).toBeVisible();await expect(workerPage.getByRole("definition").filter({hasText:"cancelled"})).toBeVisible();await expect(workerPage.locator(".revision-item")).toHaveCount(3);await workerPage.getByRole("button",{name:"Close"}).click();await employeePayoutPanel.getByLabel("Payouts status").selectOption("cancelled");await expect(employeePayoutPanel.getByRole("row").filter({hasText:"USD 6.55"}).getByRole("button")).toBeVisible();await employeePayoutPanel.getByRole("row").filter({hasText:"USD 6.55"}).getByRole("button").click();await expect(workerPage.locator(".revision-item")).toHaveCount(3);await workerPage.getByRole("button",{name:"Close"}).click();await employeePayoutPanel.getByLabel("Payouts status").selectOption("all");await expect(employeePayoutPanel.getByRole("row").filter({hasText:"USD 6.55"}).getByRole("button")).toBeVisible();

    await restrictedWorkerPage.goto(`/operations?location=${locationId}`);
    await restrictedWorkerPage.getByLabel("Business date").fill(employeeBusinessDate);
    await restrictedWorkerPage.getByRole("button",{name:"Refresh", exact: true}).click();
    const restrictedSafeDropForm=formWithHeading(restrictedWorkerPage,"New Safe Drop");
    await restrictedSafeDropForm.getByLabel("Category").selectOption({label:"Reg Safe"});
    await restrictedSafeDropForm.getByLabel("Amount").fill("4.31");
    await restrictedSafeDropForm.getByLabel("Occurred at").fill(employeeOccurredAt);
    await restrictedSafeDropForm.getByLabel("Notes").fill("Restricted employee safe drop");
    const restrictedSafeDropResponsePromise=restrictedWorkerPage.waitForResponse(response=>response.request().method()==="POST"&&new URL(response.url()).pathname===`/api/v1/locations/${locationId}/safe-drops`);
    await restrictedSafeDropForm.getByRole("button",{name:"Save Safe Drop"}).click();
    const restrictedSafeDropResponse=await restrictedSafeDropResponsePromise;
    const restrictedSafeDrop=await restrictedSafeDropResponse.json() as {id:string;version:number};
    expect(restrictedSafeDropResponse.status(),JSON.stringify(restrictedSafeDrop)).toBe(201);
    const restrictedSafeDrops=restrictedWorkerPage.locator("section.record-panel").filter({has:restrictedWorkerPage.getByRole("heading",{name:"Safe Drops",exact:true})});
    await restrictedSafeDrops.getByRole("row").filter({hasText:"USD 4.31"}).getByRole("button").click();
    await expect(formWithHeading(restrictedWorkerPage,"Cancel Safe Drop")).toHaveCount(0);
    await expect(restrictedWorkerPage.getByText("Cancellation requires separate current permission and an active record.",{exact:true})).toBeVisible();
    await restrictedWorkerPage.getByRole("button",{name:"Close"}).click();

    const restrictedPayoutForm=formWithHeading(restrictedWorkerPage,"New Payout");
    await restrictedPayoutForm.getByLabel("Purpose").selectOption({label:"Owner Expense"});
    await restrictedPayoutForm.getByLabel("Method").selectOption({label:"Cash"});
    await restrictedPayoutForm.getByLabel("Amount").fill("7.65");
    await restrictedPayoutForm.getByLabel("Occurred at").fill(employeeOccurredAt);
    await restrictedPayoutForm.getByLabel("Notes").fill("Restricted employee payout");
    const restrictedPayoutResponsePromise=restrictedWorkerPage.waitForResponse(response=>response.request().method()==="POST"&&new URL(response.url()).pathname===`/api/v1/locations/${locationId}/payouts`);
    await restrictedPayoutForm.getByRole("button",{name:"Save Payout"}).click();
    const restrictedPayoutResponse=await restrictedPayoutResponsePromise;
    const restrictedPayout=await restrictedPayoutResponse.json() as {id:string;version:number};
    expect(restrictedPayoutResponse.status(),JSON.stringify(restrictedPayout)).toBe(201);
    const restrictedPayouts=restrictedWorkerPage.locator("section.record-panel").filter({has:restrictedWorkerPage.getByRole("heading",{name:"Payouts",exact:true})});
    await restrictedPayouts.getByRole("row").filter({hasText:"USD 7.65"}).getByRole("button").click();
    await expect(formWithHeading(restrictedWorkerPage,"Cancel Payout")).toHaveCount(0);
    await expect(restrictedWorkerPage.getByText("Cancellation requires separate current permission and an active record.",{exact:true})).toBeVisible();
    await restrictedWorkerPage.getByRole("button",{name:"Close"}).click();

    const restrictedSafeDropCancellation=await restrictedWorker.request.post(
      `/api/v1/locations/${locationId}/safe-drops/${restrictedSafeDrop.id}/cancellation`,{
        headers:mutationHeaders(),data:{expected_version:restrictedSafeDrop.version,cancellation_reason:"Restriction must reject Safe Drop cancellation"}
      });
    await expectErrorEnvelope(restrictedSafeDropCancellation,403,"FORBIDDEN");
    const restrictedPayoutCancellation=await restrictedWorker.request.post(
      `/api/v1/locations/${locationId}/payouts/${restrictedPayout.id}/cancellation`,{
        headers:mutationHeaders(),data:{expected_version:restrictedPayout.version,cancellation_reason:"Restriction must reject payout cancellation"}
      });
    await expectErrorEnvelope(restrictedPayoutCancellation,403,"FORBIDDEN");

    expect(await workerPage.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBe(true);
    const ownerCancelled=await ownerPage.evaluate(async({location,record})=>{const [detailResponse,historyResponse]=await Promise.all([fetch(`/api/v1/locations/${location}/payouts/${record}`),fetch(`/api/v1/locations/${location}/payouts/${record}/revisions?limit=50`)]);return{detailStatus:detailResponse.status,historyStatus:historyResponse.status,detail:await detailResponse.json() as {status:string},history:await historyResponse.json() as {items:unknown[]}};},{location:locationId,record:employeePayoutId});expect(ownerCancelled).toMatchObject({detailStatus:200,historyStatus:200,detail:{status:"cancelled"},history:{items:[{},{},{}]}});
    await managerPage.goto(`/schedule?location=${locationId}`);
    const assignments = managerPage.locator("section.record-panel").filter({
      has: managerPage.getByRole("heading", { name: "Location Assignments", exact: true })
    });
    await expect(assignments.locator(".record-row--static")).toHaveCount(2);
    await expect(assignments.getByText("published", { exact: true })).toHaveCount(2);

    await ownerPage.goto(`/workforce?location=${locationId}`);
    const reviewQueue = ownerPage.locator("section.record-panel").filter({
      has: ownerPage.getByRole("heading", { name: "Review Queue", exact: true })
    });
    await expect(reviewQueue.locator(".record-row")).toHaveCount(1);
    await reviewQueue.getByRole("button").click();
    await expect(ownerPage.getByRole("definition").filter({ hasText: "Persisted browser review fixture" })).toBeVisible();
    const decisionForm = formWithHeading(ownerPage, "Review Decision");
    await decisionForm.getByLabel("Decision").selectOption("approve");
    await decisionForm.getByLabel("Notes").fill("Approved in browser acceptance");
    await decisionForm.getByRole("button", { name: "Save Decision" }).click();
    await expect(reviewQueue.getByText("approved", { exact: true })).toBeVisible();
    const locationLogs = ownerPage.locator("section.record-panel").filter({
      has: ownerPage.getByRole("heading", { name: "Location Time Logs", exact: true })
    });
    await expect(locationLogs.locator(".record-row")).toHaveCount(1);
    const relationshipForm=formWithHeading(ownerPage,"Add Employee To Location");
    await searchDiscovery(ownerPage,relationshipForm,"Search tenant members","Later-page relationship member","/api/v1/administration/discovery","membership");
    await selectFormOption(ownerPage,"Add Employee To Location","membership_id","Later-page relationship member · employee");
    await relationshipForm.getByLabel("Effective from").fill("2026-09-25");
    await relationshipForm.getByRole("button",{name:"Create Relationship"}).click();
    await expect(ownerPage.getByText("Employee work-location relationship created.",{exact:true})).toBeVisible();
    const relationshipSettings=formWithHeading(ownerPage,"Employee Work-Location");
    await searchDiscovery(ownerPage,relationshipSettings,"Search employees","Later-page relationship member",`/api/v1/locations/${locationId}/discovery`,"person");
    await selectFormOption(ownerPage,"Employee Work-Location","employee_location_id","Later-page relationship member");
    await relationshipSettings.getByLabel("Payroll setup").selectOption("configured");
    await relationshipSettings.getByRole("button",{name:"Update Assignment"}).click();
    await expect(ownerPage.getByText("Employee work-location settings updated.",{exact:true})).toBeVisible();
    const relationshipStored=await inspector.query<{version:number;status:string;payroll_state:string}>(
      `SELECT version,status,payroll_state FROM bm.employee_location_assignments
        WHERE tenant_id=$1 AND location_id=$2 AND employee_membership_id=$3`,
      [target.tenantId,locationId,relationshipMembershipId]
    );
    expect(relationshipStored.rows).toEqual([{version:2,status:"active",payroll_state:"configured"}]);
    const paydayForm=formWithHeading(ownerPage,"Payday Configuration");
    await searchDiscovery(ownerPage,paydayForm,"Search employees","v1-browser-worker",`/api/v1/locations/${locationId}/discovery`,"person");
    await selectFormOption(ownerPage,"Payday Configuration","employee_location_id","v1-browser-worker employee");
    await paydayForm.getByLabel("Period start").fill("2026-09-22");await paydayForm.getByLabel("Period end").fill("2026-09-28");await paydayForm.getByLabel("Pay date").fill("2026-09-30");await paydayForm.getByLabel("Schedule label").fill("Weekly payroll");
    await paydayForm.getByRole("button",{name:"Save Payday"}).click();await expect(ownerPage.getByText("Payday configuration accepted.",{exact:true})).toBeVisible();
    const rateForm=formWithHeading(ownerPage,"Effective Hourly Rate");await searchDiscovery(ownerPage,rateForm,"Search employees","v1-browser-worker",`/api/v1/locations/${locationId}/discovery`,"person");await selectFormOption(ownerPage,"Effective Hourly Rate","employee_location_id","v1-browser-worker employee");await expect(rateForm.getByText("V1 hourly earnings",{exact:true})).toBeVisible();await rateForm.getByLabel("Hourly rate").fill("18.500000");await rateForm.getByLabel("Effective at").fill("2026-09-25T00:00");await rateForm.getByRole("button",{name:"Save Rate"}).click();await expect(ownerPage.getByText("Effective rate configuration saved.",{exact:true})).toBeVisible();

    await ownerPage.goto(`/pay?location=${locationId}`);const allocationForm=formWithHeading(ownerPage,"Allocate Recorded Payroll Payment");await selectFormOption(ownerPage,"Allocate Recorded Payroll Payment","payout_id","v1-browser-worker employee · USD 50.00 · USD 50.00 remaining");await selectFormOption(ownerPage,"Allocate Recorded Payroll Payment","target","v1-browser-worker employee · Weekly payroll · 2026-09-22 to 2026-09-28");await allocationForm.getByLabel("Amount to allocate").fill("50.00");const allocationResponsePromise=ownerPage.waitForResponse(response=>response.request().method()==="POST"&&new URL(response.url()).pathname===`/api/v1/locations/${locationId}/pay-allocations`);await allocationForm.getByRole("button",{name:"Save Allocation"}).click();const allocationResponse=await allocationResponsePromise;expect(allocationResponse.status(),JSON.stringify(await allocationResponse.json())).toBe(201);

    await workerPage.setViewportSize({ width: 390, height: 844 });
    await workerPage.goto(`/pay?location=${locationId}`);
    await expect(workerPage.getByRole("heading", { name: "Own Pay", exact: true })).toBeVisible();
    const advanceForm = formWithHeading(workerPage, "Own Advance Request");
    await expect(advanceForm.getByLabel("Work location").locator("option")).toHaveCount(1);
    await advanceForm.getByLabel("Amount").fill("45.67");
    await advanceForm.getByLabel("Notes").fill("Persisted employee advance");
    await advanceForm.getByRole("button", { name: "Request Advance" }).click();
    const ownAdvances = workerPage.locator("section.record-panel").filter({
      has: workerPage.getByRole("heading", { name: "Own Advances", exact: true })
    });
    await expect(ownAdvances.getByText("USD 45.67", { exact: true })).toBeVisible();
    await expect(ownAdvances.getByText(/requested/u)).toBeVisible();
    await expect(workerPage.getByRole("heading", { name: "Manager-Recorded Advance", exact: true })).toHaveCount(0);
    await expect(workerPage.getByRole("heading", { name: "Authorized Advance Queue", exact: true })).toHaveCount(0);
    await workerPage.screenshot({ path: testInfo.outputPath("v1-pay-persisted-phone.png"), fullPage: true });

    await ownerPage.goto(`/pos?location=${locationId}`);
    const evidenceForm = formWithHeading(ownerPage, "Evidence Upload");
    await evidenceForm.getByLabel("POS report file").setInputFiles({
      name: "pos-browser-acceptance.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("category,amount\ngross,100.00\nvoid,1.00\n")
    });
    await evidenceForm.getByRole("button", { name: "Upload Evidence" }).click();
    await expect(ownerPage.getByText("Evidence content uploaded and queued for verification.", { exact: false })).toBeVisible();
    await expect.poll(async () => {
      await evidenceForm.getByRole("button", { name: "Refresh Evidence Status" }).click();
      return ownerPage.locator("p.module-message[role=status]").textContent();
    }, { timeout: 20_000 }).toContain("Evidence status is clean.");
    const reportForm = formWithHeading(ownerPage, "Submit POS Report");
    await reportForm.getByLabel("Business date").fill("2026-09-25");
    await reportForm.getByLabel("Override note").fill("Owner browser acceptance override");
    const reportResponsePromise = ownerPage.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === `/api/v1/locations/${locationId}/pos-reports`
    );
    await reportForm.getByRole("button", { name: "Submit Receipt" }).click();
    const reportResponse = await reportResponsePromise;
    const reportPayload = await reportResponse.json() as { id: string };
    await expect(ownerPage.getByRole("heading", { name: "POS report detail", exact: true })).toBeVisible();
    await expect(ownerPage.getByText("clean", { exact: true })).toBeVisible();
    const reportRead = await ownerPage.evaluate(async (path) => {
      const response = await fetch(path);
      return { status: response.status, body: await response.json() as unknown };
    }, `/api/v1/locations/${locationId}/pos-reports/${reportPayload.id}`);
    expect(reportRead.status).toBe(200);
    expect(reportRead.body).toMatchObject({ id: reportPayload.id });
    const salesForm = formWithHeading(ownerPage, "Evidenced Sales");
    await salesForm.getByLabel("Business date").fill("2026-09-25");
    await salesForm.getByLabel("Gross sales").fill("100.00");
    await salesForm.getByLabel("Void total").fill("1.00");
    await salesForm.getByLabel("Fuel").fill("99.00");
    await salesForm.getByRole("button", { name: "Record Sales" }).click();
    await expect(ownerPage.getByText("Evidenced sales accepted.", { exact: false })).toBeVisible();
    await ownerPage.reload();await expect(ownerPage.getByRole("heading",{name:"Uploaded POS reports",exact:true})).toBeVisible();await ownerPage.getByRole("button",{name:/View uploaded report/u}).first().click();await expect(ownerPage.getByText("reopened.",{exact:false})).toBeVisible();
    const freshSessionId=randomUUID(),freshToken=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,[freshSessionId,target.owner.userId,freshToken,target.tenantId]);const freshOwner=await actorContext(browser,{...target.owner,sessionId:freshSessionId,sessionToken:freshToken});const freshPage=await freshOwner.newPage();watchBrowser(freshPage,browserIssues);await freshPage.goto(`/pos?location=${locationId}`);await freshPage.getByRole("button",{name:/View uploaded report/u}).first().click();await expect(freshPage.getByRole("heading",{name:"POS report detail",exact:true})).toBeVisible();await freshOwner.close();
    await evidenceForm.getByLabel("POS report file").setInputFiles({
      name:"pos-browser-replacement.csv",mimeType:"text/csv",
      buffer:Buffer.from("category,amount\ngross,102.00\nvoid,1.00\n")
    });
    await evidenceForm.getByRole("button",{name:"Upload Evidence"}).click();
    await expect.poll(async()=>{await evidenceForm.getByRole("button",{name:"Refresh Evidence Status"}).click();return ownerPage.locator("p.module-message[role=status]").textContent();},{timeout:20_000}).toContain("Evidence status is clean.");
    await reportForm.getByLabel("Business date").fill("2026-09-25");
    await reportForm.getByLabel("Replace the currently open report").check();
    await reportForm.getByLabel("Override note").fill("Corrected source uploaded in browser acceptance");
    const replacementResponsePromise=ownerPage.waitForResponse((response)=>response.request().method()==="POST"&&new URL(response.url()).pathname===`/api/v1/locations/${locationId}/pos-reports`);
    await reportForm.getByRole("button",{name:"Submit Receipt"}).click();
    const replacementResponse=await replacementResponsePromise;
    const replacementPayload=await replacementResponse.json() as {id:string;version:number;supersedes_id:string};
    expect(replacementResponse.status(),JSON.stringify(replacementPayload)).toBe(201);
    expect(replacementPayload).toMatchObject({version:2,supersedes_id:reportPayload.id});
    const replacementStored=await inspector.query<{id:string;version:number;supersedes_id:string|null;is_current:boolean;receipt:string}>(
      `SELECT id,version,supersedes_id,is_current,receipt FROM bm.pos_reports
        WHERE tenant_id=$1 AND location_id=$2 AND business_date='2026-09-25' ORDER BY version`,
      [target.tenantId,locationId]
    );
    expect(replacementStored.rows).toEqual([
      {id:reportPayload.id,version:1,supersedes_id:null,is_current:false,receipt:"replaced"},
      {id:replacementPayload.id,version:2,supersedes_id:reportPayload.id,is_current:true,receipt:"received"}
    ]);
    const reportRecovery=ownerPage.locator("section.module-card").filter({has:ownerPage.getByRole("heading",{name:"Uploaded POS reports",exact:true})});
    await expect(reportRecovery.getByText("Version 1 · Replaced",{exact:true})).toBeVisible();
    await expect(reportRecovery.getByText("Version 2 · Current",{exact:true})).toBeVisible();
    await ownerPage.screenshot({ path: testInfo.outputPath("v1-pos-persisted-desktop.png"), fullPage: true });

    await ownerPage.goto(`/administration?location=${locationId}`);
    await expect(ownerPage.getByRole('heading', { name: 'Administration', exact: true })).toBeVisible();
    const categoryPanel=ownerPage.locator("section.module-card").filter({has:ownerPage.getByRole("heading",{name:"Sales Categories",exact:true})});
    const categoryForm=categoryPanel.locator("form").first();
    await categoryForm.getByLabel("New category label").fill("Prepared food");
    await categoryForm.getByRole("button",{name:"Create Category"}).click();
    await expect(ownerPage.getByText("Sales category created.",{exact:true})).toBeVisible();
    await expect(categoryPanel.getByText("Prepared food",{exact:true})).toBeVisible();
    const preparedRow=categoryPanel.locator(".record-row").filter({hasText:"Prepared food"});
    await preparedRow.getByRole("button",{name:"Hide Here"}).click();await expect(preparedRow).toContainText("Unavailable here");
    await preparedRow.getByRole("button",{name:"History"}).click();await expect(categoryPanel.getByRole("heading",{name:"Category History",exact:true})).toBeVisible();
    await ownerPage.goto(`/administration?location=${locationId}&view=support`);
    const invitePanel=ownerPage.locator("section.module-card").filter({has:ownerPage.getByRole("heading",{name:"Invite Support Administrator",exact:true})});
    const administratorEmail=String((await inspector.query<{email:string}>("SELECT email FROM bm_auth.users WHERE id=$1",[administratorUserId])).rows[0]?.email);
    await invitePanel.getByLabel("Exact verified administrator email").fill(administratorEmail);await invitePanel.getByRole("button",{name:"Find Administrator"}).click();
    await expect(ownerPage.getByText("Verified administrator found.",{exact:true})).toBeVisible();
    await invitePanel.getByLabel("Starts at").fill("2026-09-25T10:00");await invitePanel.getByLabel("Ends at").fill("2026-09-25T11:00");
    await invitePanel.getByRole("button",{name:"Create 24-Hour Invitation"}).click();await expect(ownerPage.getByText("Support invitation created. Copy the link below.",{exact:true})).toBeVisible();
    await expect(invitePanel.getByLabel("Private invitation link")).toHaveValue(/#token=/u);
    await invitePanel.getByRole("button",{name:"Revoke"}).first().click();await expect(ownerPage.getByText("Invitation revoked.",{exact:true})).toBeVisible();
    await ownerPage.goto(`/administration?location=${locationId}&view=people`);
    await ownerPage.getByText('Add an existing verified account', { exact: true }).click();
    await ownerPage.getByLabel('Exact account email', { exact: true }).fill(invitedEmail);
    await ownerPage.getByRole('button', { name: 'Find account', exact: true }).click();
    await expect(ownerPage.getByText('Verified account found. Review the business role before adding.', { exact: true })).toBeVisible();
    await ownerPage.getByRole('combobox', { name: 'Account', exact: true }).selectOption({ label: `Browser invited member · ${invitedEmail}` });
    await ownerPage.getByRole('button', { name: 'Add reviewed account', exact: true }).click();
    await expect(ownerPage.getByText('Membership saved. Configure location assignments in Manage access.', { exact: true })).toBeVisible();
    const accessPanel = await openOwnerPerson(ownerPage, locationId, 'Browser invited member');
    await accessPanel.getByRole('combobox', { name: 'Business role', exact: true }).selectOption('manager');
    await saveOwnerReview(ownerPage, 'Review membership change');
    await accessPanel.getByText('Advanced delegation', { exact: true }).click();
    await accessPanel.getByRole('combobox', { name: 'Module', exact: true }).selectOption('operations');
    await accessPanel.getByRole('group', { name: 'Exact actions to grant' }).getByLabel('Cancel', { exact: true }).check();
    await accessPanel.getByRole('combobox', { name: 'Field scope', exact: true }).selectOption('*');
    const delegatedRequestPromise=ownerPage.waitForRequest(request=>request.method()==="POST"&&
      new URL(request.url()).pathname==="/api/v1/permission-grants");
    await saveOwnerReview(ownerPage, 'Review grant');
    const delegatedRequest=await delegatedRequestPromise;
    expect(delegatedRequest.postDataJSON()).toEqual({subjectMembershipId:expect.any(String),grant:{
      locationId,feature:"operations",actions:["cancel"],fields:["*"],canDelegate:false
    }});
    const delegatedActions=await inspector.query<{actions:string[]}>(`SELECT grant_row.actions
      FROM bm.permission_grants grant_row JOIN bm.tenant_memberships membership
        ON membership.tenant_id=grant_row.tenant_id AND membership.id=grant_row.membership_id
      WHERE membership.tenant_id=$1 AND membership.user_id=$2 AND grant_row.location_id=$3
        AND grant_row.feature='operations' AND grant_row.grant_source='owner_delegation'
        AND grant_row.revoked_at IS NULL ORDER BY grant_row.created_at DESC LIMIT 1`,
      [target.tenantId,invitedUserId,locationId]);
    expect(delegatedActions.rows).toEqual([{actions:["cancel"]}]);
    await accessPanel.locator('details').filter({ has: ownerPage.locator('summary').filter({ hasText: /^Operations$/u }) }).locator('summary').click();
    const delegatedCard = accessPanel.locator('.owner-grant').filter({ hasText: 'Cancel' });
    await expect(accessPanel).toContainText('Browser invited member');
    await delegatedCard.getByRole('button', { name: 'Review revocation' }).click();
    await expect(accessPanel.getByRole('region', { name: 'Review changes' })).toContainText('Revoke');
    await accessPanel.getByRole('button', { name: 'Save reviewed change' }).click();
    await expect(delegatedCard).toContainText('Revoked');
    await ownerPage.goto(`/administration?location=${locationId}&view=support`);
    const support=ownerPage.locator("section.module-card").filter({has:ownerPage.getByRole("heading",{name:"Support Grants",exact:true})});
    await searchDiscovery(ownerPage,support,"Search support grants","Addressed browser administrator","/api/v1/administration/discovery","support_grant");
    await support.getByRole("button",{name:"Approve"}).click();
    await expect(ownerPage.getByText("Support grant approved.",{exact:true})).toBeVisible();
    await searchDiscovery(ownerPage,support,"Search support grants","Addressed browser administrator","/api/v1/administration/discovery","support_grant");
    await support.getByRole("button",{name:"Revoke"}).click();
    await expect(ownerPage.getByText("Support grant revoked.",{exact:true})).toBeVisible();
    const administrationStored=await inspector.query<{role:string;membership_version:number;permission_revoked:boolean;support_status:string;support_version:number}>(
      `SELECT membership.role,membership.version AS membership_version,
        EXISTS(SELECT 1 FROM bm.permission_grants grant_row WHERE grant_row.tenant_id=membership.tenant_id
          AND grant_row.membership_id=membership.id AND grant_row.feature='operations' AND grant_row.revoked_at IS NOT NULL) AS permission_revoked,
        support.status AS support_status,support.version AS support_version
       FROM bm.tenant_memberships membership
       CROSS JOIN bm.support_grants support
       WHERE membership.tenant_id=$1 AND membership.user_id=$2 AND support.tenant_id=$1 AND support.id=$3`,
      [target.tenantId,invitedUserId,supportGrantId]
    );
    expect(administrationStored.rows).toEqual([{role:"manager",membership_version:2,permission_revoked:true,support_status:"revoked",support_version:3}]);
    await ownerPage.setViewportSize({width:320,height:568});expect(await ownerPage.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBe(true);await ownerPage.screenshot({path:testInfo.outputPath("v1-administration-320.png"),fullPage:true});
    await expect(ownerPage.getByText("Request origin is not authorized.", { exact: true })).toHaveCount(0);
    expect(browserIssues).toEqual([]);
  } finally {
    const cleanup = await Promise.allSettled([
      owner.close(), worker.close(), restrictedWorker.close(), managerContext.close(), pool.end(), inspector.end()
    ]);
    const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failures.length > 0) throw new AggregateError(failures.map(result => result.reason), "V1 browser workflow cleanup failed.");
  }
});
