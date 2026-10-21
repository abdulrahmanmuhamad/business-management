import {test,expect,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {actorContext,createHttpTenant,createTenantActor,runtimePool,inspectionPool,mutationHeaders} from './bm013-http-helpers.js';
const writes=()=>({...mutationHeaders(randomUUID()),'sec-fetch-site':'same-origin'});
const reads={origin:'http://localhost:3100','sec-fetch-site':'same-origin'};
function signal(){let resolve:()=>void=()=>{};const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};}
async function fixture(browser:Parameters<typeof actorContext>[0],width:number){
 const pool=runtimePool(),inspect=inspectionPool(),target=await createHttpTenant(pool,'R1 synthetic authority'),loc=target.locations[0],root=`/api/v1/locations/${loc}/lottery`;
 const actor=await createTenantActor(pool,target,'employee',[loc],'R1 employee'),owner=await actorContext(browser,target.owner),worker=await actorContext(browser,actor);
 expect((await owner.request.post(`${root}/settings`,{headers:writes(),data:{enabled:true,expected_version:0}})).status()).toBe(200);
 const date=new Date().toISOString().slice(0,10);
 const response=await worker.request.post(`${root}/contributions`,{headers:writes(),data:{business_date:date,component:'Lottery Sales',field:'Actual',amount:{currency:'USD',minor_units:'10000'}}});
 expect(response.status()).toBe(201);const row=await response.json() as {id:string};
 const page=await worker.newPage();await page.setViewportSize({width,height:900});await page.goto(`/operations?module=lottery&location=${loc}`);
 await page.getByRole('button',{name:'View Lottery Sales Actual history',exact:true}).click();
 await page.getByLabel('Correct Lottery amount',{exact:true}).fill('101.00');await page.getByLabel('Lottery correction reason',{exact:true}).fill('Retain my draft');
 const permissions=async(actions:string[])=>{await inspect.query("UPDATE bm.permission_grants SET actions=CASE WHEN cardinality($3::text[])>0 THEN $3::text[] ELSE actions END,revoked_at=CASE WHEN cardinality($3::text[])=0 THEN statement_timestamp() ELSE NULL END,version=version+1 WHERE tenant_id=$1 AND membership_id=$2 AND feature='operations'",[target.tenantId,actor.membershipId,actions]);};
 const concurrent=async()=>expect((await owner.request.post(`${root}/contributions/${row.id}/corrections`,{headers:writes(),data:{expected_version:1,reason:'Concurrent owner change',amount:{currency:'USD',minor_units:'10001'}}})).status()).toBe(200);
 const effects=async()=>(await inspect.query(`SELECT
 (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM bm.lottery_contributions c WHERE tenant_id=$1) records,
 (SELECT count(*) FROM bm.lottery_revisions WHERE tenant_id=$1) revisions,
 (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1) audit,
 (SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1) outbox,
 (SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1) commands`,[target.tenantId])).rows;
 const submit=async(action='corrections')=>{const response=page.waitForResponse(r=>r.url().endsWith(`/contributions/${row.id}/${action}`)&&r.request().method()==='POST');await page.getByRole('button',{name:action==='corrections'?'Save Lottery correction':'Cancel Lottery cell',exact:true}).click();return response;};
 return {page,worker,owner,root,row,date,otherLocation:target.locations[1],permissions,concurrent,effects,submit,close:async()=>{await Promise.all([owner.close(),worker.close()]);await Promise.all([pool.end(),inspect.end()]);}};
}
async function noActions(page:Page){await expect(page.getByRole('button',{name:'Save Lottery correction',exact:true})).toBeHidden();await expect(page.getByRole('button',{name:'Cancel Lottery cell',exact:true})).toBeHidden();}
for(const width of [1280,390]){
 test(`R1 exact correction and authority loss ${width}px`,async({browser},testInfo)=>{
 const f=await fixture(browser,width);
 try{
  await f.concurrent();await f.permissions(['view']);const before=await f.effects();
  expect((await f.submit()).status()).toBe(404);
  const response=await f.worker.request.get(`${f.root}/contributions/${f.row.id}`,{headers:reads});expect(response.status()).toBe(200);
  const fresh=await response.json();expect(fresh.version).toBe(2);expect(fresh.capabilities.can_correct).toBe(false);
  expect(await f.effects()).toEqual(before);
  await expect(f.page.getByText('Lottery access changed. Review the available actions before trying again.',{exact:true})).toBeVisible();await noActions(f.page);
  await expect(f.page.getByText('Current revision 2',{exact:false})).toBeVisible();
  expect(await f.page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await f.page.screenshot({path:testInfo.outputPath('authority-loss.png'),fullPage:true});
  // Reopening after a new grant reads v2, without resurrecting the old proposal.
  await f.permissions(['view','create','edit','cancel']);await f.page.getByRole('button',{name:'View Lottery Sales Actual history',exact:true}).click();
  await expect(f.page.getByLabel('Correct Lottery amount',{exact:true})).toHaveValue('');
  await f.page.getByLabel('Correct Lottery amount',{exact:true}).fill('102.00');await f.page.getByLabel('Lottery correction reason',{exact:true}).fill('Explicit newly authorized correction');
  expect((await f.submit()).status()).toBe(200);
  const latest=await (await f.worker.request.get(`${f.root}/contributions/${f.row.id}`,{headers:reads})).json();expect(latest.version).toBe(3);expect(latest.amount.minor_units).toBe('10200');
 }finally{await f.close();}
 });
 test(`R1 cancellation authority loss ${width}px`,async({browser})=>{
  const f=await fixture(browser,width);try{
   await f.permissions(['view','edit']);await f.page.getByLabel('Lottery cancellation reason',{exact:true}).fill('Cancellation denied');const before=await f.effects();expect((await f.submit('cancellation')).status()).toBe(404);
   await expect(f.page.getByText('Lottery access changed. Review the available actions before trying again.',{exact:true})).toBeVisible();
   await expect(f.page.getByRole('button',{name:'Cancel Lottery cell',exact:true})).toBeHidden();await expect(f.page.getByRole('button',{name:'Save Lottery correction',exact:true})).toBeEnabled();expect(await f.effects()).toEqual(before);
  }finally{await f.close();}
 });
 test(`R1 complete read loss ${width}px`,async({browser})=>{
  const f=await fixture(browser,width);try{
   await f.concurrent();await f.permissions([]);const before=await f.effects();expect((await f.submit()).status()).toBe(404);
   expect((await f.worker.request.get(`${f.root}/contributions/${f.row.id}`,{headers:reads})).status()).toBe(404);
   await expect(f.page.getByText('Lottery is unavailable under your current access.',{exact:true})).toBeVisible();await noActions(f.page);
   await expect(f.page.getByRole('heading',{name:'Lottery cell history',exact:true})).toBeHidden();await expect(f.page.getByText(/Current revision/)).toBeHidden();await expect(f.page.getByText(/Actor /)).toBeHidden();await expect(f.page.getByText('USD 100.00',{exact:true})).toBeHidden();expect(await f.effects()).toEqual(before);
  }finally{await f.close();}
 });
 test(`R1 transient revalidation and explicit retry ${width}px`,async({browser})=>{
  const f=await fixture(browser,width);const held=signal(),started=signal();try{
   await f.concurrent();await f.permissions(['view']);const before=await f.effects();
   await f.page.route(`**/contributions/${f.row.id}`,async route=>{started.resolve();await held.promise;await route.fulfill({status:503,contentType:'application/json',body:'{}'});});
   expect((await f.submit()).status()).toBe(404);await started.promise;await noActions(f.page);await expect(f.page.getByText('Checking current Lottery access…',{exact:true})).toBeVisible();held.resolve();
   await expect(f.page.getByRole('button',{name:'Refresh Lottery access',exact:true})).toBeEnabled();await noActions(f.page);
   await f.page.unroute(`**/contributions/${f.row.id}`);await f.permissions(['view','create','edit','cancel']);
   await f.page.getByRole('button',{name:'Refresh Lottery access',exact:true}).click();await expect(f.page.getByText(/Current revision 2/)).toBeVisible();
   await expect(f.page.getByLabel('Correct Lottery amount',{exact:true})).toHaveValue('101.00');expect(await f.effects()).toEqual(before);
   expect((await f.submit()).status()).toBe(200);
  }finally{held.resolve();await f.close();}
 });
 test(`R1 legitimate 409 retains proposal ${width}px`,async({browser})=>{
  const f=await fixture(browser,width);try{
   await f.concurrent();expect((await f.submit()).status()).toBe(409);
   await expect(f.page.getByText('This cell changed. Your values are retained; review the current version before saving again.',{exact:true})).toBeVisible();
   await expect(f.page.getByLabel('Correct Lottery amount',{exact:true})).toHaveValue('101.00');await expect(f.page.getByLabel('Lottery correction reason',{exact:true})).toHaveValue('Retain my draft');
   await expect(f.page.getByText(/Current revision 2/)).toBeVisible();expect((await f.submit()).status()).toBe(200);
  }finally{await f.close();}
 });
 test(`R1 create denial discards create capability ${width}px`,async({browser})=>{
  const f=await fixture(browser,width);try{
   await f.page.getByRole('button',{name:'Close Lottery history',exact:true}).click();await f.page.getByLabel('Lottery Sales Registered amount',{exact:true}).fill('99.00');await f.permissions(['view']);const before=await f.effects();
   const response=f.page.waitForResponse(r=>r.url().endsWith('/lottery/contributions')&&r.request().method()==='POST');await f.page.getByRole('button',{name:'Save Lottery Sales Registered',exact:true}).click();expect((await response).status()).toBe(404);
   await expect(f.page.getByText('Lottery access changed. Review the available actions before trying again.',{exact:true})).toBeVisible();await expect(f.page.getByRole('button',{name:'Save Lottery Sales Registered',exact:true})).toBeHidden();expect(await f.effects()).toEqual(before);
  }finally{await f.close();}
 });
 for(const switchTo of ['close','date','location'])test(`R1 delayed revalidation discarded after ${switchTo} ${width}px`,async({browser})=>{
  const f=await fixture(browser,width);const held=signal(),started=signal(),done=signal();try{
   await f.concurrent();
   // Legitimate 409 recovery captures fresh v2 with edit authority; closing or
   // switching must invalidate that result even though it remains authorized.
   await f.page.route(`**/contributions/${f.row.id}`,async route=>{const response=await route.fetch();started.resolve();await held.promise;await route.fulfill({response});done.resolve();});
   expect((await f.submit()).status()).toBe(409);await started.promise;await noActions(f.page);
   if(switchTo==='close')await f.page.getByRole('button',{name:'Close Lottery history',exact:true}).click();
   else if(switchTo==='date')await f.page.getByLabel('Business date',{exact:true}).fill(new Date(Date.parse(f.date+'T00:00:00Z')-86400000).toISOString().slice(0,10));
   else await f.page.goto(`/operations?module=lottery&location=${f.otherLocation}`);
   held.resolve();await done.promise;
   await f.page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
   await noActions(f.page);await expect(f.page.getByRole('heading',{name:'Lottery cell history',exact:true})).toBeHidden();
  }finally{held.resolve();await f.close();}
 });
 for(const switchTo of ['close','date','location','record','denial'])test(`R1 delayed detail discarded after ${switchTo} ${width}px`,async({browser})=>{
  const f=await fixture(browser,width);const held=signal(),started=signal(),done=signal();try{
   // Capture an authorized v1 response, then deliver it after a newer state.
   const registered=await f.owner.request.post(`${f.root}/contributions`,{headers:writes(),data:{business_date:f.date,component:'Lottery Sales',field:'Registered',amount:{currency:'USD',minor_units:'9900'}}});expect(registered.status()).toBe(201);
   await f.page.reload();await f.page.getByRole('button',{name:'View Lottery Sales Actual history',exact:true}).click();await expect(f.page.getByLabel('Correct Lottery amount',{exact:true})).toBeVisible();
   let first=true;await f.page.route(`**/contributions/${f.row.id}`,async route=>{if(!first){await route.continue();return;}first=false;const response=await route.fetch();started.resolve();await held.promise;await route.fulfill({response});done.resolve();});
   // A pending history read can overlap another card action; its result has no authority to supersede it.
   await f.page.getByRole('button',{name:'View Lottery Sales Actual history',exact:true}).click();await started.promise;
   if(switchTo==='close'){
    await f.page.getByRole('button',{name:'Close Lottery history',exact:true}).click();
   }else if(switchTo==='date')await f.page.getByLabel('Business date',{exact:true}).fill(new Date(Date.parse(f.date+'T00:00:00Z')-86400000).toISOString().slice(0,10));
   else if(switchTo==='location')await f.page.goto(`/operations?module=lottery&location=${f.otherLocation}`);
   else if(switchTo==='record'){await f.page.getByRole('button',{name:'View Lottery Sales Registered history',exact:true}).click();await expect(f.page.getByText(/Lottery Sales · Registered/)).toBeVisible();}
   else{
    await f.page.getByRole('button',{name:'View Lottery Sales Actual history',exact:true}).click();await f.page.getByLabel('Correct Lottery amount',{exact:true}).fill('101.00');await f.page.getByLabel('Lottery correction reason',{exact:true}).fill('Denied after held read');await f.concurrent();await f.permissions(['view']);expect((await f.submit()).status()).toBe(404);await expect(f.page.getByText(/Current revision 2/)).toBeVisible();
   }
   held.resolve();await done.promise;
   // A subsequent read traverses the same browser event loop after the held response.
   await f.page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
   if(switchTo==='denial'){await noActions(f.page);await expect(f.page.getByText(/Current revision 2/)).toBeVisible();}
   else if(switchTo==='record')await expect(f.page.getByText(/Lottery Sales · Registered/)).toBeVisible();
   else{await noActions(f.page);await expect(f.page.getByRole('heading',{name:'Lottery cell history',exact:true})).toBeHidden();}
  }finally{held.resolve();await f.close();}
 });
}
