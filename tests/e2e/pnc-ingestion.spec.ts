import * as database from '../../packages/database/dist/index.js';
import{test,expect}from'@playwright/test';
import{createDatabasePool}from'../../packages/database/dist/index.js';
import{pncFixture,pncSyntheticFields,pncSyntheticRefs}from'../support/pnc-ingestion-fixture.js';
import{actorContext,mutationHeaders}from'./bm013-http-helpers.js';
import{validPdfBytes}from'../fixtures/evidence-formats.js';
const readHeaders={origin:'http://localhost:3100','sec-fetch-site':'same-origin'};
for(const width of [1280,390])test(`BM-018 persisted synthetic PNC review and HTTP isolation at ${width}px`,async({browser},info)=>{
 const runtime=createDatabasePool(process.env.TEST_DATABASE_URL??''),inspector=createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??'');
 const f=await pncFixture(runtime,inspector,database),foreign=await pncFixture(runtime,inspector,database);
 const context=await actorContext(browser,{userId:f.actor,sessionId:f.sessionId,sessionToken:f.sessionToken,employeeLocationIds:[]});
 try{
 const page=await context.newPage();await page.setViewportSize({width,height:900});
 const endpoint='/api/v1/locations/'+f.location;
 const headers={...mutationHeaders(),...readHeaders};
 const body={evidence_id:await f.evidence(),evidence_version:1,shift_assignment_id:null,override_note:'Synthetic HTTP capture'};
 const response=await context.request.post(endpoint+'/pnc-reports',{headers,data:body});expect(response.status()).toBe(202);const receipt=await response.json();expect(receipt.state).toBe('accepted');
 const replay=await context.request.post(endpoint+'/pnc-reports',{headers,data:body});expect(replay.status()).toBe(202);expect((await replay.json()).operation_id).toBe(receipt.operation_id);
 expect((await context.request.post(endpoint+'/pnc-reports',{headers,data:{...body,override_note:'changed'}})).status()).toBe(409);
 const candidates=await context.request.get(endpoint+'/candidates?limit=1',{headers:readHeaders});expect(candidates.status()).toBe(200);const c=(await candidates.json()).items[0];
 expect((await context.request.get('/api/v1/locations/'+foreign.location+'/candidates/'+c.id,{headers:readHeaders})).status()).toBe(404);
 expect((await context.request.get('/api/v1/operations/'+receipt.operation_id+'?location_id='+foreign.location,{headers:readHeaders})).status()).toBe(404);
 expect((await context.request.post(endpoint+'/candidates/'+c.id+'/resolution',{headers:mutationHeaders(),data:{expected_version:c.version,fields:{...pncSyntheticFields,tenant_id:foreign.tenant},field_evidence:pncSyntheticRefs}})).status()).toBe(400);
 await page.goto('/operations?location='+f.location);const panel=page.getByRole('region',{name:'PNC reports'});await expect(panel).toBeVisible();await panel.getByRole('button',{name:'Refresh PNC candidates'}).click();await panel.getByRole('button',{name:new RegExp('Candidate '+c.id)}).click();await expect(panel.getByRole('heading',{name:'Candidate provenance'})).toBeVisible();
 await panel.getByLabel('Printed report identifier').fill('SYNTHETIC-REPORT');await panel.getByLabel('Printed safe identifier').fill('SYNTHETIC-SAFE');await panel.getByLabel('Source interval start (UTC)').fill(pncSyntheticFields.starts_at);await panel.getByLabel('Source interval end (UTC)').fill(pncSyntheticFields.ends_at);await panel.getByLabel('Currency',{exact:true}).fill('USD');await panel.getByLabel('Exact total in minor units').fill('9223372036854775807');await panel.getByRole('combobox',{name:'Source coverage',exact:true}).selectOption('ONE_MACHINE');await panel.getByLabel('Source page for entered fields').fill('1');await panel.getByRole('button',{name:'Validate source and post if valid'}).click();await expect(panel.getByText('Report posted; history retained. Reconciliation is separate.')).toBeVisible();
 await page.reload();await panel.getByRole('button',{name:'Refresh PNC candidates'}).click();await panel.getByRole('button',{name:new RegExp('Candidate '+c.id)}).click();await expect(panel.getByText(/Status: posted/)).toBeVisible();
 const posted=await(await context.request.get(endpoint+'/candidates/'+c.id,{headers:readHeaders})).json();const report=await context.request.get(endpoint+'/pnc-reports/'+posted.matched_report_id,{headers:readHeaders});expect(report.status()).toBe(200);expect((await report.json()).machine_total.minor_units).toBe('9223372036854775807');
 // Real private upload through the desktop/mobile flow; bytes are explicitly synthetic.
 await panel.getByLabel('PNC original',{exact:true}).setInputFiles({name:'synthetic-bm018.pdf',mimeType:'application/pdf',buffer:Buffer.from(validPdfBytes)});await panel.getByRole('button',{name:'Upload private PNC original'}).click();await expect(panel.getByText('Original uploaded privately. Check verification before submitting for processing.')).toBeVisible();
 await page.screenshot({path:info.outputPath('pnc-review.png'),fullPage:true});
 // UI-only denial/race proof: a delayed candidate status must not restore a selection after upload denial.
 let releaseStatus:()=>void=()=>{};let statusStarted:()=>void=()=>{};
 const statusEntered=new Promise<void>(resolve=>{statusStarted=resolve;});const release=new Promise<void>(resolve=>{releaseStatus=resolve;});
 const statusPath=endpoint+'/candidates/'+c.id+'/status';
 await page.route('**'+statusPath,async route=>{statusStarted();await release;await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({operation_id:receipt.operation_id,state:'succeeded',result:{resource_type:'candidate',resource_id:c.id},error_code:null,updated_at:new Date().toISOString()})});});
 await panel.getByRole('button',{name:new RegExp('Candidate '+c.id)}).click();await statusEntered;
 await page.route('**/api/v1/evidence/*/content',route=>route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({message:'Access revoked during upload'})}));
 await panel.getByRole('button',{name:'Upload private PNC original'}).click();await expect(panel.getByText('Access is unavailable. Reload the page to establish current authority.')).toBeVisible();
 const delayed=page.waitForResponse(response=>new URL(response.url()).pathname===statusPath);releaseStatus();await(await delayed).finished();
 await expect(panel.getByRole('button',{name:'Upload private PNC original'})).toHaveCount(0);await expect(panel.getByRole('heading',{name:'Candidate provenance'})).toHaveCount(0);

 }finally{await context.close();await Promise.all([runtime.end(),inspector.end()]);}
});
