import {required} from '../support/required-value.js';
import {randomUUID} from 'node:crypto';
import {screenshotEvidencePath} from '../support/test-evidence.js';
import {expect,test,type BrowserContext} from '@playwright/test';
import * as db from '../../packages/database/dist/index.js';
import {actorContext,createHttpTenant,createTenantActor,createSupportActor,grantPermission,inspectionPool,mutationHeaders,runtimePool} from './bm013-http-helpers.js';
const headers={origin:'http://localhost:3100','sec-fetch-site':'same-origin'};
async function setup(label:string,count=3){
 const pool=runtimePool(),inspect=inspectionPool(),worker=db.createDatabasePool(required(process.env.TEST_WORKER_DATABASE_URL)),f=await createHttpTenant(pool,label),loc=f.locations[0];
 const employee=await createTenantActor(pool,f,'employee',[loc],`${label} employee`),manager=await createTenantActor(pool,f,'manager',[loc],`${label} manager`);
 await grantPermission(pool,f,manager,loc,'operations',['view'],['operations.*']);
 const command={sessionId:f.owner.sessionId,locationId:loc,occurredAt:new Date().toISOString(),category:'Reg Safe' as const,pncMachineId:null,amount:{currency:'USD',minorUnits:'100'},idempotencyKey:randomUUID()};
 const entry=await db.createSafeDrop(pool,command);
 for(let i=1;i<=count;i++)await db.correctSafeDrop(pool,{...command,recordId:entry.id,expectedVersion:i,amount:{currency:'USD',minorUnits:String(100+i)},idempotencyKey:randomUUID()});
 await db.requestOwnAdvance(pool,{sessionId:employee.sessionId,employeeLocationId:required(employee.employeeLocationIds[0]),amount:{currency:'USD',minorUnits:'77777'},requestedDate:new Date().toISOString().slice(0,10),idempotencyKey:randomUUID()});
 for(let i=0;i<1000;i++){
  const rows=(await inspect.query("SELECT count(*)::integer n FROM bm.notification_inbox WHERE tenant_id=$1 AND kind='advance'",[f.tenantId])).rows[0]?.n;
  if(rows===2)break;
  await Promise.all(Array.from({length:4},()=>db.processOneNotificationEvent(worker)));
  if(i===999)throw Error('Synthetic notification outbox did not converge');
 }
 return {pool,inspect,worker,f,loc,employee,manager,close:()=>Promise.all([pool.end(),inspect.end(),worker.end()])};
}
test('BM-026 personal correction and advance destinations survive assignment loss without dashboard authority',async({browser})=>{
 const f=await setup('Synthetic BM026 personal destinations',1),context=await actorContext(browser,f.employee);
 try{
  const command={sessionId:f.employee.sessionId,locationId:f.loc,occurredAt:new Date().toISOString(),category:'Reg Safe' as const,pncMachineId:null,amount:{currency:'USD',minorUnits:'456'},idempotencyKey:randomUUID()};
  const entry=await db.createSafeDrop(f.pool,command);
  await db.correctSafeDrop(f.pool,{...command,sessionId:f.f.owner.sessionId,recordId:entry.id,expectedVersion:1,amount:{currency:'USD',minorUnits:'457'},idempotencyKey:randomUUID()});
  for(let i=0;i<1000;i++){
   const inbox=await db.listPersonalNotifications(f.pool,{sessionId:f.employee.sessionId});
   if(inbox.items.some(n=>n.target_id===entry.id))break;
   await db.processOneNotificationEvent(f.worker);
   if(i===999)throw Error('Personal correction notification did not converge');
  }
  await db.changeLocationAssignment(f.pool,{tenantId:f.f.tenantId,actorUserId:f.f.owner.userId,assignmentId:required(f.employee.employeeLocationIds[0]),role:'employee',status:'inactive',activeFrom:'2020-01-01',expectedVersion:1,idempotencyKey:randomUUID()});
  expect((await context.request.get(`/api/v1/locations/${f.loc}/dashboard?business_date=${new Date().toISOString().slice(0,10)}`,{headers})).status()).toBe(404);
  const page=await context.newPage();await page.setViewportSize({width:390,height:844});await page.goto('/notifications');
  await page.getByRole('button',{name:'An entry was corrected — Unread',exact:true}).click();
  await expect(page.getByRole('link',{name:'Open authorized destination'})).toHaveAttribute('href','/my-entries');
  await page.getByRole('link',{name:'Open authorized destination'}).click();
  await expect(page.getByRole('heading',{name:'My Entries',exact:true})).toBeVisible();
  expect((await context.request.get(`/api/v1/me/entries/${entry.id}`,{headers})).status()).toBe(200);
  await page.goto('/notifications');await page.getByRole('button',{name:'Private advance update — Unread',exact:true}).click();
  await expect(page.getByRole('link',{name:'Open authorized destination'})).toHaveAttribute('href','/pay');
  await page.getByRole('link',{name:'Open authorized destination'}).click();
  await expect(page.getByRole('heading',{name:'My Pay & Advances',exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Own Advances',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:/USD 777\.77/u})).toBeVisible();
 }finally{await context.close();await f.close();}
});

test('BM-026 manager own advance survives assignment loss through personal APIs without management controls',async({browser})=>{
 const f=await setup('Synthetic BM026 manager personal pay',1),context=await actorContext(browser,f.manager);
 try{
  await db.requestOwnAdvance(f.pool,{sessionId:f.manager.sessionId,employeeLocationId:required(f.manager.employeeLocationIds[0]),amount:{currency:'USD',minorUnits:'88888'},requestedDate:new Date().toISOString().slice(0,10),idempotencyKey:randomUUID()});
  for(let i=0;i<1000;i++){
   if((await db.listPersonalNotifications(f.pool,{sessionId:f.manager.sessionId})).items.some(n=>n.kind==='advance'))break;
   await db.processOneNotificationEvent(f.worker);
   if(i===999)throw Error('Manager own advance notification did not converge');
  }
  const page=await context.newPage();await page.setViewportSize({width:390,height:844});await page.goto('/notifications');
  await expect(page.getByText('2 unread',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'An entry was corrected — Unread',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Private advance update — Unread',exact:true}).click();
  await expect(page.getByRole('link',{name:'Open authorized destination'})).toHaveAttribute('href','/workspace?view=pay');
  await page.getByRole('link',{name:'Open authorized destination'}).click();
  await expect(page.getByRole('button',{name:/USD 888\.88/u})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Authorized Advance Queue',exact:true})).toHaveCount(0);
  await db.changeLocationAssignment(f.pool,{tenantId:f.f.tenantId,actorUserId:f.f.owner.userId,assignmentId:required(f.manager.employeeLocationIds[0]),role:'manager',status:'inactive',activeFrom:'2020-01-01',expectedVersion:1,idempotencyKey:randomUUID()});
  expect((await context.request.get(`/api/v1/locations/${f.loc}/dashboard?business_date=${new Date().toISOString().slice(0,10)}`,{headers})).status()).toBe(404);
  await page.goto('/notifications');
  await expect(page.getByText('1 unread',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'An entry was corrected — Unread',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Private advance update — Unread',exact:true}).click();
  await expect(page.getByRole('link',{name:'Open authorized destination'})).toHaveAttribute('href','/workspace?view=pay');
  await page.getByRole('link',{name:'Open authorized destination'}).click();
  await expect(page.getByRole('button',{name:/USD 888\.88/u})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Authorized Advance Queue',exact:true})).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'Advance Decision',exact:true})).toHaveCount(0);
 }finally{await context.close();await f.close();}
});

test('BM-026 authenticated HTTP inbox privacy, current-authority detail, read/unread, bounded tokens, preferences and subscription ownership',async({browser,request})=>{
 const f=await setup('Synthetic BM026 HTTP'),contexts:BrowserContext[]=[];
 try{
  for(const actor of [f.f.owner,f.employee,f.manager])contexts.push(await actorContext(browser,actor));
  const [owner,employee,manager]=contexts as [BrowserContext,BrowserContext,BrowserContext];
  expect((await request.get('/api/v1/me/notifications',{headers})).status()).toBe(401);
  const page=await owner.request.get('/api/v1/me/notifications?limit=2',{headers});expect(page.status(),await page.text()).toBe(200);expect(page.headers()['cache-control']).toContain('no-store');
  const first=await page.json();expect(first.items).toHaveLength(2);expect(first.next_cursor).toBeTruthy();
  expect((await owner.request.get(`/api/v1/me/notifications?limit=2&cursor=${encodeURIComponent(first.next_cursor+'tamper')}`,{headers})).status()).toBe(400);
  expect((await employee.request.get(`/api/v1/me/notifications?limit=2&cursor=${encodeURIComponent(first.next_cursor)}`,{headers})).status()).toBe(400);
  const other=await (await manager.request.get('/api/v1/me/notifications',{headers})).json();expect(other.items.every((n:{kind:string})=>n.kind==='correction')).toBe(true);
  const privatePage=await (await employee.request.get('/api/v1/me/notifications',{headers})).json();expect(privatePage.items).toHaveLength(1);expect(privatePage.unread_count).toBe(1);expect(JSON.stringify(privatePage)).not.toMatch(/77777|amount|reason/);
  const id=privatePage.items[0].id;
  expect((await manager.request.get(`/api/v1/me/notifications/${id}`,{headers})).status()).toBe(404);
  const writes={...headers,...mutationHeaders(randomUUID())};
  expect((await employee.request.patch(`/api/v1/me/notifications/${id}`,{headers:writes,data:{read:true}})).status()).toBe(200);
  expect((await (await employee.request.patch(`/api/v1/me/notifications/${id}`,{headers:writes,data:{read:true}})).json()).read).toBe(true);
  const p=await (await employee.request.get('/api/v1/me/notification-preferences',{headers})).json(),body={expected_version:p.version,push_opt_in:false,email_fallback:false};
  const saved=await employee.request.patch('/api/v1/me/notification-preferences',{headers:writes,data:body});expect(saved.status(),await saved.text()).toBe(200);
  expect(await (await employee.request.patch('/api/v1/me/notification-preferences',{headers:writes,data:body})).json()).toEqual(await saved.json());
  expect((await employee.request.patch('/api/v1/me/notification-preferences',{headers:{...headers,...mutationHeaders(randomUUID())},data:{...body,recipient_id:f.manager.membershipId}})).status()).toBe(400);
  expect((await employee.request.get('/api/v1/me/notifications',{headers:{origin:'https://foreign.invalid','sec-fetch-site':'cross-site'}})).status()).toBe(403);
  const admin=await createSupportActor(f.pool,f.inspect,f.f,{label:'Synthetic BM026 support',mode:'READ_ONLY'}),adminContext=await actorContext(browser,admin);contexts.push(adminContext);
  expect((await adminContext.request.get('/api/v1/me/notifications',{headers})).status()).toBe(404);
  await f.inspect.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[f.f.tenantId,f.employee.membershipId]);
  expect((await employee.request.get(`/api/v1/me/notifications/${id}`,{headers})).status()).toBe(401);
 }finally{await Promise.all(contexts.map(c=>c.close()));await f.close();}
});
for(const width of [1280,390])test(`BM-026 inbox/preferences keyboard, push opt-in/denial, recovery and privacy at ${width}px`,async({browser},testInfo)=>{
 const f=await setup(`Synthetic BM026 ${width}`,21),context=await actorContext(browser,f.f.owner);
 try{
  await context.addInitScript(()=>{
   Object.defineProperty(window,'bmPermissionCalls',{value:0,writable:true});
   Object.defineProperty(Notification,'permission',{configurable:true,get:()=> 'default'});
   Notification.requestPermission=async()=>{(window as unknown as {bmPermissionCalls:number}).bmPermissionCalls++;return 'denied';};
  });
  const page=await context.newPage();await page.setViewportSize({width,height:900});await page.goto('/notifications');
  await expect(page.getByRole('heading',{name:'Notifications',exact:true})).toBeVisible();await expect(page.getByText('22 unread',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>(window as unknown as {bmPermissionCalls:number}).bmPermissionCalls)).toBe(0);
  await page.getByRole('button',{name:'Enable push',exact:true}).focus();await page.keyboard.press('Enter');
  await expect(page.getByText('Browser permission was denied. You can change it in browser settings.')).toBeVisible();expect(await page.evaluate(()=>(window as unknown as {bmPermissionCalls:number}).bmPermissionCalls)).toBe(1);
  await page.getByRole('button',{name:'Private advance update — Unread',exact:true}).click();await expect(page.getByRole('region',{name:'Notification detail'})).toBeVisible();
  await expect(page.getByRole('region',{name:'Notification detail'})).toBeFocused();
  await expect(page.getByRole('link',{name:'Open authorized destination'})).toHaveAttribute('href',`/pay?location=${f.loc}`);expect(await page.locator('body').innerText()).not.toContain('77777');
  await page.getByRole('button',{name:'Close detail'}).click();
  await page.getByRole('button',{name:'Mark read',exact:true}).first().click();await expect(page.getByText('21 unread',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Mark unread',exact:true}).first().click();await expect(page.getByText('22 unread',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Older notifications',exact:true}).click();await expect(page.getByRole('button',{name:'Mark read',exact:true})).toHaveCount(2);
  await page.getByRole('button',{name:'Newest notifications',exact:true}).click();await expect(page.getByRole('button',{name:'Mark read',exact:true})).toHaveCount(20);
  await page.getByRole('button',{name:'Turn off optional email fallback',exact:true}).click();await expect(page.getByText('Email fallback: Off. Required owner notices remain enabled.')).toBeVisible();
  await page.route('**/api/v1/me/notifications?*',r=>r.fulfill({status:503,contentType:'application/json',body:'{"code":"UNAVAILABLE"}'}));
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await expect(page.getByRole('button',{name:'Retry inbox'})).toBeVisible();await expect(page.getByText('22 unread',{exact:true})).toBeVisible();
  await page.unroute('**/api/v1/me/notifications?*');await page.getByRole('button',{name:'Retry inbox'}).click();await expect(page.getByRole('button',{name:'Retry inbox'})).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:screenshotEvidencePath(testInfo,`inbox-${width}.png`),fullPage:true});
  await f.inspect.query('DELETE FROM bm_auth.sessions WHERE id=$1',[f.f.owner.sessionId]);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await expect(page.getByText('Access denied or revoked. Protected information has been cleared.').first()).toBeVisible();await expect(page.getByRole('button',{name:'Mark read',exact:true})).toHaveCount(0);
 }finally{await context.close();await f.close();}
});
test('BM-026 explicit push enrollment/removal and revoked/unsupported browser feedback use synthetic endpoints only',async({browser})=>{
 const f=await setup('Synthetic BM026 push'),context=await actorContext(browser,f.f.owner),endpoint=`https://push.example.invalid/${randomUUID()}`;
 try{
  await context.addInitScript(({endpoint})=>{
   let permission:NotificationPermission='default',subscription:object|null=null,sequence=0;
   Object.defineProperty(Notification,'permission',{configurable:true,get:()=>permission});
   Notification.requestPermission=async()=>{permission='granted';return permission;};
   Object.defineProperty(window,'bmRevokePush',{value:()=>{permission='denied';}});
   const registration={pushManager:{getSubscription:async()=>subscription,subscribe:async(options:{applicationServerKey:Uint8Array})=>{
    if(options.applicationServerKey.length!==65)throw Error('Invalid test key');sequence++;
    const nextEndpoint=sequence===1?endpoint:`${endpoint}/${sequence}`;
    const current={endpoint:nextEndpoint,unsubscribe:async()=>{subscription=null;return true;},toJSON:()=>({endpoint:nextEndpoint,keys:{p256dh:'B'.repeat(87),auth:'a'.repeat(22)}})};
    subscription=current;return current;
   }}};
   Object.defineProperty(navigator,'serviceWorker',{configurable:true,value:{register:async()=>registration,ready:Promise.resolve(registration),getRegistration:async()=>registration}});
  },{endpoint});
  const page=await context.newPage();await page.setViewportSize({width:390,height:844});await page.goto('/notifications');
  await expect(page.getByText('Push preference: Off')).toBeVisible();
  await page.getByRole('button',{name:'Enable push',exact:true}).click();await expect(page.getByText('This browser is registered. Delivery depends on browser and device availability.')).toBeVisible();await expect(page.getByText('Push preference: On')).toBeVisible();
  expect((await f.inspect.query('SELECT session_id,active FROM bm.notification_subscriptions WHERE endpoint=$1',[endpoint])).rows[0]).toEqual({session_id:f.f.owner.sessionId,active:true});
  await page.getByRole('button',{name:'Enable push',exact:true}).click();await expect(page.getByText('This browser is registered. Delivery depends on browser and device availability.')).toBeVisible();
  expect((await f.inspect.query('SELECT active FROM bm.notification_subscriptions WHERE endpoint=$1',[endpoint])).rows[0]?.active).toBe(false);
  expect((await f.inspect.query('SELECT session_id,active FROM bm.notification_subscriptions WHERE endpoint=$1',[`${endpoint}/2`])).rows[0]).toEqual({session_id:f.f.owner.sessionId,active:true});
  await page.evaluate(()=>(window as unknown as {bmRevokePush:()=>void}).bmRevokePush());await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Browser permission is denied. Change it in browser settings before opting in.')).toBeVisible();
  await page.getByRole('button',{name:'Disable push',exact:true}).click();await expect(page.getByText('Push preference: Off')).toBeVisible();
  expect((await f.inspect.query('SELECT active FROM bm.notification_subscriptions WHERE endpoint=$1',[`${endpoint}/2`])).rows[0]?.active).toBe(false);
  await page.addInitScript(()=>{Reflect.deleteProperty(window,'PushManager');});await page.reload();await expect(page.getByText('Browser push is unsupported here.')).toBeVisible();
 }finally{await context.close();await f.close();}
});
test('BM-026 uncertain preference save replays once; a delayed old read cannot restore protected rows after confirmed denial',async({browser})=>{
 const f=await setup('Synthetic BM026 recovery'),context=await actorContext(browser,f.f.owner);
 try{
  const page=await context.newPage();await page.goto('/notifications');await expect(page.getByText('4 unread',{exact:true})).toBeVisible();
  const before=(await f.inspect.query('SELECT version FROM bm.notification_preferences WHERE tenant_id=$1',[f.f.tenantId])).rows[0]?.version;
  const keys:string[]=[];let interrupted=false;
  await page.route('**/api/v1/me/notification-preferences',async route=>{
   if(route.request().method()==='PATCH'){
    keys.push(route.request().headers()['idempotency-key']??'');
    if(!interrupted){interrupted=true;const committed=await route.fetch({headers:{...route.request().headers(),...headers}});expect(committed.status()).toBe(200);await route.abort('failed');return;}
   }await route.continue();
  });
  await page.getByRole('button',{name:'Turn off optional email fallback',exact:true}).click();await expect(page.getByRole('button',{name:'Retry same change'})).toBeVisible();
  await page.getByRole('button',{name:'Retry same change'}).click();await expect(page.getByText('Email fallback: Off. Required owner notices remain enabled.')).toBeVisible();
  expect(keys).toHaveLength(2);expect(keys[0]).toBe(keys[1]);expect((await f.inspect.query('SELECT version FROM bm.notification_preferences WHERE tenant_id=$1',[f.f.tenantId])).rows[0]?.version).toBe(Number(before)+1);
  let release:()=>void=()=>{},fetched:()=>void=()=>{};const held=new Promise<void>(resolve=>{release=resolve;}),ready=new Promise<void>(resolve=>{fetched=resolve;});let delayed=false;
  await page.route('**/api/v1/me/notifications?*',async route=>{
   if(!delayed){delayed=true;const old=await route.fetch({headers:{...route.request().headers(),...headers}});expect(old.status(),await old.text()).toBe(200);fetched();await held;await route.fulfill({response:old});return;}
   await route.continue();
  });
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await ready;
  await f.inspect.query('DELETE FROM bm_auth.sessions WHERE id=$1',[f.f.owner.sessionId]);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await expect(page.getByRole('button',{name:'Mark read',exact:true})).toHaveCount(0);await expect(page.getByText('Unread count unavailable')).toBeVisible();
  release();await expect(page.getByText('Access denied or revoked. Protected information has been cleared.').first()).toBeVisible();await expect(page.getByRole('button',{name:'Mark read',exact:true})).toHaveCount(0);
 }finally{await context.close();await f.close();}
});

test('BM-026 R1 authenticated HTTP rejects eleventh reactivation atomically, preserves active replay and isolated recipient/tenant authority',async({browser,request})=>{
 const f=await setup('Synthetic BM026 R1 HTTP',1),context=await actorContext(browser,f.employee),other=await actorContext(browser,f.manager);
 const foreign=await createHttpTenant(f.pool,'Synthetic BM026 R1 HTTP foreign'),foreignContext=await actorContext(browser,foreign.owner);
 const path='/api/v1/me/push-subscriptions',bindings=Array.from({length:10},()=>({endpoint:`https://push.example.invalid/${randomUUID()}`,p256dh:'B'.repeat(87),auth:'a'.repeat(22)}));
 const first=required(bindings[0]),replacement={...first,endpoint:`https://push.example.invalid/${randomUUID()}`};
 const rows=async()=> (await f.inspect.query('SELECT * FROM bm.notification_subscriptions WHERE tenant_id=$1 ORDER BY id',[f.f.tenantId])).rows;
 const post=(data:unknown)=>context.request.post(path,{headers,data});
 const disable=(endpoint:string)=>context.request.delete(path,{headers,data:{endpoint}});
 try{
  expect((await request.post(path,{headers,data:first})).status()).toBe(401);
  for(const b of bindings)expect((await post(b)).status()).toBe(200);
  expect((await disable(first.endpoint)).status()).toBe(200);expect((await post(replacement)).status()).toBe(200);
  const before=await rows();expect((await post({...first,auth:'z'.repeat(22)})).status()).toBe(422);expect(await rows()).toEqual(before);
  const update={...replacement,auth:'y'.repeat(22)};expect((await post(update)).status()).toBe(200);const replay=await rows();expect((await post(update)).status()).toBe(200);expect(await rows()).toEqual(replay);
  expect((await other.request.post(path,{headers,data:replacement})).status()).toBe(409);
  expect((await foreignContext.request.post(path,{headers,data:replacement})).status()).toBe(409);
  expect((await other.request.delete(path,{headers,data:{endpoint:replacement.endpoint}})).status()).toBe(200);expect(await rows()).toEqual(replay);
  expect((await disable(replacement.endpoint)).status()).toBe(200);expect((await post(first)).status()).toBe(200);
  expect((await rows()).filter(r=>r.active)).toHaveLength(10);
  await f.inspect.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[f.f.tenantId,f.employee.membershipId]);
  const revokedBefore=await rows();expect((await post(first)).status()).toBe(401);expect((await disable(first.endpoint)).status()).toBe(401);expect(await rows()).toEqual(revokedBefore);
 }finally{await context.close();await other.close();await foreignContext.close();await f.close();}
});

test('BM-026 approved prerequisite deterministically reads a correction through authenticated HTTP using its current revision day',async({browser})=>{
 const f=await setup('Synthetic BM026 deterministic correction detail',1),context=await actorContext(browser,f.f.owner);
 try{
  const input={sessionId:f.f.owner.sessionId,locationId:f.loc,occurredAt:'2026-01-10T12:00:00Z',category:'Reg Safe' as const,pncMachineId:null,amount:{currency:'USD',minorUnits:'1234'},idempotencyKey:randomUUID()};
  const entry=await db.createSafeDrop(f.pool,input);await db.correctSafeDrop(f.pool,{...input,recordId:entry.id,expectedVersion:1,occurredAt:'2026-01-11T12:00:00Z',idempotencyKey:randomUUID()});
  let id:string|undefined;
  for(let i=0;i<1000;i++){id=(await db.listPersonalNotifications(f.pool,{sessionId:f.f.owner.sessionId})).items.find(n=>n.target_id===entry.id)?.id;if(id)break;await db.processOneNotificationEvent(f.worker);if(i===999)throw Error('Correction notice did not converge');}
  const path=`/api/v1/me/notifications/${required(id)}`,href=`/operations?location=${f.loc}&date=2026-01-11&module=cash`;
  const detail=await context.request.get(path,{headers});expect(detail.status()).toBe(200);expect(await detail.json()).toMatchObject({read:false,href});
  for(const read of [true,true,false]){const changed=await context.request.patch(path,{headers:{...headers,...mutationHeaders(randomUUID())},data:{read}});expect(changed.status()).toBe(200);expect(await changed.json()).toMatchObject({read,href});}
 }finally{await context.close();await f.close();}
});
