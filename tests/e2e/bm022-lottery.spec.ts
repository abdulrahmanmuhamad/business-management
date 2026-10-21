import { randomUUID } from "node:crypto";
import { expect,test } from "@playwright/test";
import { actorContext,createHttpTenant,createTenantActor,grantPermission,inspectionPool,mutationHeaders,runtimePool } from "./bm013-http-helpers.js";
import { screenshotEvidencePath } from "../support/test-evidence";
import { required } from "../support/required-value";
const readHeaders={origin:"http://localhost:3100","sec-fetch-site":"same-origin"};
const writes=()=>({...mutationHeaders(randomUUID()),"sec-fetch-site":"same-origin"});
for(const viewport of [{width:1280,height:900},{width:390,height:844}])test(`BM-022 three comparisons and own correction ${viewport.width}x${viewport.height}`,async({browser},testInfo)=>{
  const pool=runtimePool(),inspect=inspectionPool(),target=await createHttpTenant(pool,"Synthetic BM022"),loc=required(target.locations[0]),root=`/api/v1/locations/${loc}/lottery`;
  const employee=await createTenantActor(pool,target,"employee",[loc],"Lottery employee"),other=await createTenantActor(pool,target,"employee",[loc],"Lottery second"),manager=await createTenantActor(pool,target,"manager",[loc],"Lottery manager");
  await grantPermission(pool,target,manager,loc,"operations",["view","create","edit","cancel","manage_settings"],["operations.*"]);
  const owner=await actorContext(browser,target.owner),worker=await actorContext(browser,employee),coworker=await actorContext(browser,other),management=await actorContext(browser,manager);
  try {
    const page=await owner.newPage();await page.setViewportSize(viewport);await page.goto(`/operations?module=lottery&location=${loc}`);
    const card=page.getByRole("region",{name:"Lottery",exact:true});await expect(card.getByText("Lottery is disabled for this location.")).toBeVisible();
    const date=new Date().toISOString().slice(0,10),data={business_date:date,component:"Lottery Sales",field:"Actual",amount:{currency:"USD",minor_units:"142000"}};
    expect((await worker.request.post(`${root}/contributions`,{headers:writes(),data})).status()).toBe(404);
    await card.getByRole("button",{name:"Enable Lottery",exact:true}).click();await expect(card.getByRole("heading",{name:"Lottery Sales",exact:true})).toBeVisible();
    const previousDate=new Date(Date.parse(date+"T00:00:00Z")-86400000).toISOString().slice(0,10);
    await page.getByLabel("Business date",{exact:true}).fill(previousDate);await expect(card.getByRole("heading",{name:"Lottery Sales",exact:true})).toBeVisible();
    await page.getByLabel("Business date",{exact:true}).fill(date);await expect(card.getByRole("heading",{name:"Lottery Sales",exact:true})).toBeVisible();
    const a=await worker.newPage();await a.setViewportSize(viewport);await a.goto(`/operations?module=lottery&location=${loc}`);
    await a.getByLabel("Lottery Sales Actual amount",{exact:true}).fill("1420.00");await a.getByRole("button",{name:"Save Lottery Sales Actual",exact:true}).click();await expect(a.getByText("Lottery cell saved.",{exact:true})).toBeVisible();
    for(const [component,actual,registered] of [["Lottery Sales","142000","140000"],["Lottery Payouts","57000","58000"],["Scratch-Off Sales","88000","90000"]]){
      if(component!=="Lottery Sales")expect((await worker.request.post(`${root}/contributions`,{headers:writes(),data:{...data,component,amount:{currency:"USD",minor_units:actual}}})).status()).toBe(201);
      expect((await coworker.request.post(`${root}/contributions`,{headers:writes(),data:{...data,component,field:"Registered",amount:{currency:"USD",minor_units:registered}}})).status()).toBe(201);
    }
    await page.reload();await expect(card.getByText("Difference: USD +20.00",{exact:true})).toBeVisible();await expect(card.getByText("Difference: USD -10.00",{exact:true})).toBeVisible();await expect(card.getByText("Difference: USD -20.00",{exact:true})).toBeVisible();
    const day=await (await owner.request.get(`${root}?business_date=${date}`,{headers:readHeaders})).json() as {lottery_sales:{actual:{id:string;version:number};registered:{id:string}}};
    expect((await worker.request.post(`${root}/contributions/${day.lottery_sales.registered.id}/corrections`,{headers:writes(),data:{expected_version:1,amount:{currency:"USD",minor_units:"1"},reason:"forged overwrite"}})).status()).toBe(404);
    await a.reload();await a.getByRole("button",{name:"View Lottery Sales Actual history",exact:true}).click();await expect(a.getByRole("heading",{name:"Lottery cell history",exact:true})).toBeVisible();
    await a.getByLabel("Correct Lottery amount",{exact:true}).fill("1421.00");await a.getByLabel("Lottery correction reason",{exact:true}).fill("Retained conflict draft");
    expect((await management.request.post(`${root}/contributions/${day.lottery_sales.actual.id}/corrections`,{headers:writes(),data:{expected_version:1,amount:{currency:"USD",minor_units:"142000"},reason:"Concurrent manager revision"}})).status()).toBe(200);
    await a.getByRole("button",{name:"Save Lottery correction",exact:true}).click();await expect(a.getByText("This cell changed. Your values are retained; review the current version before saving again.",{exact:true})).toBeVisible();
    await expect(a.getByLabel("Correct Lottery amount",{exact:true})).toHaveValue("1421.00");await expect(a.getByLabel("Lottery correction reason",{exact:true})).toHaveValue("Retained conflict draft");
    await a.getByRole("button",{name:"Save Lottery correction",exact:true}).click();await expect(a.getByText("Lottery cell saved.",{exact:true})).toBeVisible();
    await a.getByRole("button",{name:"View Lottery Sales Actual history",exact:true}).click();await a.getByLabel("Lottery cancellation reason",{exact:true}).fill("Cancel synthetic cell");
    await a.getByRole("button",{name:"Cancel Lottery cell",exact:true}).click();await expect(a.getByText("Lottery cell cancelled; its row is incomplete.",{exact:true})).toBeVisible();
    await expect(a.getByText("Difference: USD -10.00",{exact:true})).toBeVisible();await expect(a.getByText("Difference: USD -20.00",{exact:true})).toBeVisible();
    let release:()=>void=()=>{},hit:()=>void=()=>{},finished:()=>void=()=>{};
    const held=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{hit=resolve;}),done=new Promise<void>(resolve=>{finished=resolve;});
    await a.route(`**/lottery?business_date=${previousDate}`,async route=>{const response=await route.fetch();hit();await held;await route.fulfill({response});finished();});
    await a.getByLabel("Business date",{exact:true}).fill(previousDate);await started;
    await a.getByLabel("Business date",{exact:true}).fill(date);await expect(a.getByText("Difference: USD -20.00",{exact:true})).toBeVisible();release();await done;
    await expect(a.getByLabel("Business date",{exact:true})).toHaveValue(date);await expect(a.getByText("Difference: USD -20.00",{exact:true})).toBeVisible();
    await a.unroute(`**/lottery?business_date=${previousDate}`);
    expect(await a.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
    await a.screenshot({path:screenshotEvidencePath(testInfo,`lottery-${viewport.width}.png`),fullPage:true});
    // Signed cursor tampering fails at HTTP boundary; exact actor/session/limit binding.
    const listing=await (await worker.request.get("/api/v1/me/lottery/contributions?limit=1",{headers:readHeaders})).json() as {next_cursor:string};expect(listing.next_cursor).toBeTruthy();
    expect((await worker.request.get(`/api/v1/me/lottery/contributions?limit=1&cursor=${encodeURIComponent(listing.next_cursor.slice(0,-1)+"!")}`,{headers:readHeaders})).status()).toBe(400);
    expect((await coworker.request.get(`/api/v1/me/lottery/contributions?limit=1&cursor=${encodeURIComponent(listing.next_cursor)}`,{headers:readHeaders})).status()).toBe(400);
    expect((await worker.request.get(`${root}/contributions/${day.lottery_sales.actual.id}/revisions`,{headers:{origin:"https://hostile.invalid","sec-fetch-site":"cross-site"}})).status()).toBe(403);
    await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive',version=version+1 WHERE tenant_id=$1 AND id=$2",[target.tenantId,required(employee.employeeLocationIds[0])]);
    expect((await worker.request.get(`${root}?business_date=${date}`,{headers:readHeaders})).status()).toBe(404);
    await a.goto("/my-entries");await expect(a.getByRole("heading",{name:"My Lottery contributions",exact:true})).toBeVisible();await a.getByRole("button",{name:"View my Lottery history",exact:true}).first().click();
    await expect(a.getByText(/Lottery revision 1/).first()).toBeVisible();
    await card.getByRole("button",{name:"Disable Lottery",exact:true}).click();await expect(card.getByText("Lottery is disabled for this location.",{exact:true})).toBeVisible();
    await page.getByLabel("Business date",{exact:true}).fill(previousDate);await expect(card.getByText("Lottery is disabled for this location.",{exact:true})).toBeVisible();
    await page.getByLabel("Business date",{exact:true}).fill(date);await expect(card.getByText("Lottery is disabled for this location.",{exact:true})).toBeVisible();
    await page.goto(`/operations?module=lottery&location=${required(target.locations[1])}`);await expect(page.getByText("Lottery is disabled for this location.",{exact:true})).toBeVisible();
  }finally{await Promise.all([owner.close(),worker.close(),coworker.close(),management.close()]);await Promise.all([pool.end(),inspect.end()]);}
});
