import * as db from '@bm/database';
import {readFile} from 'node:fs/promises';
import {test,expect} from '@playwright/test';
import {pncFixture} from '../support/pnc-ingestion-fixture.js';
import {syntheticPncImage} from '../support/pnc-image-fixture.js';
import {actorContext} from './bm013-http-helpers.js';
const headers={origin:'http://localhost:3100','sec-fetch-site':'same-origin'};
for(const width of [1280,390])test(`PNC photo settings, extraction and persisted review at ${width}px`,async({browser},info)=>{
 const runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??''),inspector=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??'');
 const f=await pncFixture(runtime,inspector,db);
 const context=await actorContext(browser,{userId:f.actor,sessionId:f.sessionId,sessionToken:f.sessionToken,employeeLocationIds:[]});
 try{
  const genuine=process.env.BM018_GENUINE_BROWSER_MANIFEST?JSON.parse(await readFile(process.env.BM018_GENUINE_BROWSER_MANIFEST,'utf8')) as {path:string;site:string;report:string;minor:string}:null;
  const expected=genuine??{site:'TEST_SITE',report:'D000012',minor:'123456'};
  const client=await inspector.connect();try{await client.query('BEGIN');await client.query("SELECT set_config('app.tenant_id',$1,true)",[f.tenant]);await client.query("UPDATE bm.locations SET timezone='America/New_York' WHERE tenant_id=$1 AND id=$2",[f.tenant,f.location]);await client.query('COMMIT');}finally{client.release();}
  const page=await context.newPage();await page.setViewportSize({width,height:900});
  await page.goto('/administration?location='+f.location);const settings=page.locator('section').filter({has:page.getByRole('heading',{name:'PNC location settings',exact:true})});
  await page.getByText('PNC Site Name & source mapping', { exact: true }).click();
  await settings.getByLabel('PNC Site Name',{exact:true}).fill(expected.site.toLowerCase());
  await settings.getByText('Use an existing verified mapping original',{exact:true}).click();
  await settings.getByLabel('Mapping evidence ID',{exact:true}).fill(await f.evidence());
  await settings.getByLabel('Mapping approval note',{exact:true}).fill('Isolated synthetic location; owner-authorized source review');
  await settings.getByRole('button',{name:'Save PNC Site Name'}).click();await expect(settings.getByText('Configuration saved. Existing history is retained.')).toBeVisible();
  const endpoint='/api/v1/locations/'+f.location;
  expect((await(await context.request.get(endpoint+'/pnc-settings',{headers})).json()).site_name).toBe(expected.site);
  await page.goto('/operations?module=pnc&location='+f.location);const panel=page.getByRole('region',{name:'PNC reports'});
  await panel.getByLabel('PNC original',{exact:true}).setInputFiles({name:'authorized-source.jpeg',mimeType:'image/jpeg',buffer:genuine?await readFile(genuine.path):await syntheticPncImage('TEST_SITE','D000012','1234.56','jpeg')});
  const intake=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===endpoint+'/evidence');
  await panel.getByRole('button',{name:'Upload private PNC original'}).click();const evidence=await(await intake).json();
  await expect(panel.getByText('Original uploaded privately. Check verification before submitting for processing.')).toBeVisible();
  await expect.poll(async()=>{const r=await context.request.get('/api/v1/evidence/'+evidence.id,{headers});return(await r.json()).status;}).toBe('clean');
  await panel.getByLabel('Approval override reason (approvers only)').fill('Owner source review in synthetic location');
  await panel.getByRole('button',{name:'Submit original for processing'}).click();
  await expect(panel.getByText('Accepted for processing. A report has not been posted.')).toBeVisible();
  const candidateResponse=await context.request.get(endpoint+'/candidates',{headers});const candidate=(await candidateResponse.json()).items[0];
  // Image dispatch permits 20s after claim; allow the 250ms worker poll and
  // status/commit overhead here, rather than treating expect's 5s default as an
  // OCR SLA. Poll one authoritative state within the 30-reads/minute limit.
  await expect.poll(async()=>{
   const response=await context.request.get(endpoint+'/candidates/'+candidate.id+'/status',{headers});
   expect(response.ok()).toBe(true);
   return(await response.json()).state;
  },{timeout:25000,intervals:[1000,2000],message:'PNC image processing must reach source review within the bounded dispatch window.'}).toBe('needs_attention');
  await expect.poll(async()=>{const r=await context.request.get(endpoint+'/candidates/'+candidate.id,{headers});return(await r.json()).parser_version;}).toBe('pnc-day-report-rapidocr-v1');
  await panel.getByRole('button',{name:'Refresh PNC candidates'}).click();await panel.getByRole('button',{name:/^Candidate 1 /}).click();
  await expect(panel.getByText(/Parser: pnc-day-report-rapidocr-v1/)).toBeVisible();
  expect((await context.request.get('/api/v1/evidence/'+evidence.id+'/download',{headers})).status()).toBe(200);
  await panel.getByLabel('Printed report identifier').fill(expected.report);await panel.getByLabel('Printed safe identifier').fill(expected.site);
  await panel.getByLabel('Source interval start (UTC)').fill('2026-10-14T02:00:00.000Z');await panel.getByLabel('Source interval end (UTC)').fill('2026-10-15T02:00:00.000Z');
  await panel.getByLabel('Currency',{exact:true}).fill('USD');await panel.getByLabel('Report total ($)').fill(`${expected.minor.slice(0,-2)||'0'}.${expected.minor.slice(-2).padStart(2,'0')}`);
  await panel.getByRole('combobox',{name:'Source coverage',exact:true}).selectOption('ONE_MACHINE');await panel.getByLabel('Source coverage statement').fill('Verified closing report for one configured safe and complete printed interval');await panel.getByLabel('Source page for entered fields').fill('1');
  await panel.getByRole('button',{name:'Validate source and post if valid'}).click();await expect(panel.getByText('Report posted; history retained. Reconciliation is separate.')).toBeVisible();
  await page.reload();await panel.getByRole('button',{name:'Refresh PNC candidates'}).click();await panel.getByRole('button',{name:/^Candidate 1 /}).click();await expect(panel.getByText(/Status: posted/)).toBeVisible();
  const persisted=await(await context.request.get(endpoint+'/candidates/'+candidate.id,{headers})).json();
  const report=await(await context.request.get(endpoint+'/pnc-reports/'+persisted.matched_report_id,{headers})).json();expect(report).toMatchObject({report_identifier:expected.report,machine_identifier:expected.site,machine_total:{currency:'USD',minor_units:expected.minor}});
  const history=await(await context.request.get(endpoint+'/candidates/'+candidate.id+'/history',{headers})).json();expect(history.items.some((r:{parser_version:string})=>r.parser_version==='pnc-day-report-rapidocr-v1')).toBe(true);
  await page.screenshot({path:info.outputPath(genuine?'genuine-review.png':'synthetic-image-review.png'),fullPage:true});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
 }finally{await context.close();await Promise.all([runtime.end(),inspector.end()]);}
});
