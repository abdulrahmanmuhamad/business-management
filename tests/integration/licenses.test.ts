import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addTenantMembership, assignLocation, authorizeLicenseReading, authorizeLicenseReminderDelivery,
  claimLicenseReading, claimLicenseReminderDelivery, createDatabasePool, createDocumentFolder, getLicense, licenseReminderDeliveryHealthy,
  listLicenses, manageDocument, personalNotification, provisionIdentity, provisionTenantPrimaryOwner, readLicenseDocument,
  reserveDocumentUpload, finishDocumentUpload, saveDocumentUploadPart, startDocumentUpload,
  saveLicense, scheduleDueLicenseReminders, settleLicenseReading, settleLicenseReminderDelivery, withTenantTransaction,
  type LicenseFields, type LicenseRecord
} from '@bm/database';

const env=resolve(process.cwd(),'.env'); if(existsSync(env))process.loadEnvFile(env);
const pool=createDatabasePool(process.env.TEST_DATABASE_URL??''), worker=createDatabasePool(process.env.TEST_WORKER_DATABASE_URL??''), admin=createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??'');
const tenant=randomUUID(),entity=randomUUID(),loc=randomUUID(),foreignLoc=randomUUID();
let ownerUser='',owner='',manager='',managerId='',employee='',employeeId='';
const fields:LicenseFields={name:'Food permit',number:'00123',issuer:'Synthetic issuer',issue_date:'2026-01-01',effective_date:'2026-01-01',expiry_date:'2030-12-31',
  no_expiration:false,licensed_business:'Synthetic LLC',address:'123 Test Road',notes:null,renewal_approach:'Visit the county office with last year\'s permit.',
  renewal_method:'in_person',renewal_url:null,renewal_address:'400 Office Street'};
const reminders=[{days_before:30,time:'09:00'},{days_before:15,time:'09:00'},{days_before:7,time:'09:00'}];
async function fixture<T>(fn:(client:PoolClient)=>Promise<T>):Promise<T>{
 const c=await admin.connect();try{await c.query('BEGIN; SET LOCAL ROLE bm_queue_executor');const r=await fn(c);await c.query('COMMIT');return r;}
 catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
async function session(user:string){const id=randomUUID();await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
 VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','email_otp',clock_timestamp(),$4)`,[id,user,randomUUID().replaceAll('-',''),tenant]);return id;}
async function member(role:'manager'|'employee'){
 const user=await provisionIdentity(pool,{email:`license-${role}-${randomUUID()}@example.invalid`,name:`Synthetic ${role}`,emailVerified:true});
 const id=await addTenantMembership(pool,{tenantId:tenant,actorUserId:ownerUser,subjectUserId:user,role,idempotencyKey:randomUUID()});
 await assignLocation(pool,{tenantId:tenant,actorUserId:ownerUser,membershipId:id,locationId:loc,role,activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
 return {id,session:await session(user)};
}
async function document(name='Permit.pdf'){
 const bytes=Buffer.from('synthetic source');
 const u=await startDocumentUpload(pool,{sessionId:owner,locationId:loc,parentId:null,name,mediaType:'application/pdf',byteSize:bytes.length,visibility:'managers'});
 await saveDocumentUploadPart(pool,{sessionId:owner,uploadId:u.upload_id,part:0,bytes});
 const storageKey=`tenants/${tenant}/evidence/${u.upload_id}/versions/1/original`;
 await reserveDocumentUpload(pool,{sessionId:owner,uploadId:u.upload_id,storageKey});
 return (await finishDocumentUpload(pool,{sessionId:owner,uploadId:u.upload_id,objectId:u.upload_id,storageKey,providerObjectVersion:null,byteSize:bytes.length,sha256:'a'.repeat(64)})).id;
}
function save(record:LicenseRecord|null,extra:Partial<Parameters<typeof saveLicense>[1]>={}){
 return saveLicense(pool,{sessionId:owner,locationId:loc,licenseId:record?.id??null,expectedVersion:record?.version??null,documentId:record?.document_id??null,
 fields:record?.fields??fields,reminders,recipients:[{membership_id:managerId,email:true,app:true}],confirm:false,renewal:false,key:randomUUID(),...extra});
}
beforeAll(async()=>{
 await withTenantTransaction(pool,tenant,async c=>{
  await c.query("INSERT INTO bm.tenants(id,name) VALUES($1,'Synthetic licenses')",[tenant]);
  await c.query("INSERT INTO bm.legal_entities(tenant_id,id,name) VALUES($1,$2,'Synthetic LLC')",[tenant,entity]);
  for(const id of [loc,foreignLoc])await c.query(`INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
   VALUES($1,$2,$3,'Synthetic license station','gas_station','America/New_York','USD',2,'22:00','00:00')`,[tenant,id,entity]);
 });
 ownerUser=await provisionIdentity(pool,{email:`license-owner-${randomUUID()}@example.invalid`,name:'Synthetic owner',emailVerified:true});
 await provisionTenantPrimaryOwner(pool,tenant,ownerUser);owner=await session(ownerUser);
 const m=await member('manager');manager=m.session;managerId=m.id;
 const e=await member('employee');employee=e.session;employeeId=e.id;
});
afterAll(async()=>{await Promise.all([pool.end(),worker.end(),admin.end()]);});

describe('location license records and reviewed reading',()=>{
 let draft:LicenseRecord,doc='';
 it('allows owners and exact-location managers while hiding all records from employees and foreign locations',async()=>{
  doc=await document();draft=await save(null,{documentId:doc});
  expect(draft).toMatchObject({status:'needs_review',confirmed:false,fields:{number:'00123'},extraction:{status:'queued'},document:{name:'Permit.pdf',media_type:'application/pdf'}});
  expect((await listLicenses(pool,{sessionId:manager,locationId:loc})).items.map(x=>x.id)).toContain(draft.id);
  await expect(listLicenses(pool,{sessionId:employee,locationId:loc})).rejects.toMatchObject({code:'BM404'});
  await expect(listLicenses(pool,{sessionId:manager,locationId:foreignLoc})).rejects.toMatchObject({code:'BM404'});
  await expect(getLicense(pool,{sessionId:manager,locationId:foreignLoc,licenseId:draft.id})).rejects.toMatchObject({code:'BM404'});
 });
 it('fills an untouched draft, keeps renewal approach, preserves raw candidate and requires confirmation',async()=>{
  const claim=await claimLicenseReading(worker);expect(claim.status).toBe('claimed');if(claim.status!=='claimed')throw new Error('No reading claim');
  expect(await authorizeLicenseReading(worker,{id:claim.id,token:claim.token})).toMatchObject({status:'claimed'});
  expect(await settleLicenseReading(worker,{id:claim.id,token:claim.token,reading:{ok:true,problem:null,fields:{name:'Food permit extracted',number:'00000001',issuer:null,
    issue_date:'2026-02-01',effective_date:null,expiry_date:'2031-12-31',no_expiration:false,licensed_business:null,address:null,notes:null}}})).toMatchObject({status:'read'});
  draft=await getLicense(pool,{sessionId:owner,locationId:loc,licenseId:draft.id});
  expect(draft).toMatchObject({confirmed:false,fields:{name:'Food permit extracted',number:'00000001',renewal_approach:fields.renewal_approach},extraction:{status:'read'}});
  expect(draft.history).toHaveLength(2);
 });
 it('rejects stale writers and more than three reminder dates',async()=>{
  await expect(save(draft,{expectedVersion:draft.version-1,confirm:true})).rejects.toMatchObject({code:'BM409'});
  await expect(save(draft,{reminders:[...reminders,{days_before:1,time:'09:00'}]})).rejects.toMatchObject({code:'BM422'});
  await expect(save(draft,{reminders:[{days_before:30,time:'09:00'},{days_before:30,time:'09:00'}]})).rejects.toMatchObject({code:'BM422'});
  await expect(save(draft,{recipients:[{membership_id:employeeId,email:true,app:true}]})).rejects.toMatchObject({code:'BM422'});
  await expect(save(draft,{fields:{...draft.fields,renewal_url:'javascript:alert(1)'}})).rejects.toMatchObject({code:'BM422'});
 });
 it('confirms the review and keeps the original private and retained even after archive',async()=>{
  draft=await save(draft,{confirm:true});expect(draft).toMatchObject({confirmed:true,has_draft:false,current:{fields:{number:'00000001'}}});
  await expect(manageDocument(pool,{sessionId:owner,itemId:doc,action:'visibility',visibility:'everyone'})).rejects.toMatchObject({code:'BM409'});
  await expect(manageDocument(pool,{sessionId:owner,itemId:doc,action:'delete'})).rejects.toMatchObject({code:'BM409'});
  await manageDocument(pool,{sessionId:owner,itemId:doc,action:'archive'});
  expect(await readLicenseDocument(pool,{sessionId:manager,locationId:loc,licenseId:draft.id,documentId:doc})).toMatchObject({name:'Permit.pdf',sha256:'a'.repeat(64)});
  await expect(readLicenseDocument(pool,{sessionId:employee,locationId:loc,licenseId:draft.id,documentId:doc})).rejects.toMatchObject({code:'BM404'});
 });
 it('keeps a confirmed license live while its renewal is being reviewed and rejects late extraction after human edits',async()=>{
  const renewedDoc=await document('Renewed.pdf');
  draft=await save(draft,{documentId:renewedDoc,fields:{...draft.fields,expiry_date:'2032-12-31'},renewal:true});
  expect(draft).toMatchObject({has_draft:true,current:{fields:{expiry_date:'2031-12-31'}},fields:{expiry_date:'2032-12-31'}});
  const claim=await claimLicenseReading(worker);expect(claim.status).toBe('claimed');if(claim.status!=='claimed')throw new Error('No renewal claim');
  draft=await save(draft,{fields:{...draft.fields,number:'MANUAL-002',renewal_approach:'Renew online next year'}});
  expect(await authorizeLicenseReading(worker,{id:claim.id,token:claim.token})).toMatchObject({status:'suppressed'});
  expect(await settleLicenseReading(worker,{id:claim.id,token:claim.token,reading:{ok:false,problem:'unreadable',fields:null}})).toMatchObject({status:'stale'});
  expect((await getLicense(pool,{sessionId:owner,locationId:loc,licenseId:draft.id})).fields.number).toBe('MANUAL-002');
  draft=await save(draft,{confirm:true,renewal:true});expect(draft.current?.fields.expiry_date).toBe('2032-12-31');
  expect(draft.history.some(h=>h.document_id===doc)).toBe(true);
 });
 it('keeps original document visibility at all read, extraction, reminder and generic-document boundaries',async()=>{
  const source=await document('Private.pdf');let l=await save(null,{documentId:source});
  await manageDocument(pool,{sessionId:owner,itemId:source,action:'visibility',visibility:'owners'});
  expect((await listLicenses(pool,{sessionId:manager,locationId:loc})).items.map(x=>x.id)).not.toContain(l.id);
  await expect(getLicense(pool,{sessionId:manager,locationId:loc,licenseId:l.id})).rejects.toMatchObject({code:'BM404'});
  await expect(readLicenseDocument(pool,{sessionId:manager,locationId:loc,licenseId:l.id,documentId:source})).rejects.toMatchObject({code:'BM404'});
  // Owner visibility still permits the owner's background reading, while a manager's source loses eligibility.
  expect((await getLicense(pool,{sessionId:owner,locationId:loc,licenseId:l.id})).id).toBe(l.id);
  await manageDocument(pool,{sessionId:owner,itemId:source,action:'visibility',visibility:'managers'});
  const parent=await createDocumentFolder(pool,{sessionId:owner,locationId:loc,parentId:null,name:'Retained parent',visibility:'managers'});
  await fixture(c=>c.query('UPDATE bm.document_items SET parent_id=$1 WHERE tenant_id=$2 AND id=$3',[parent.id,tenant,source]));
  await expect(manageDocument(pool,{sessionId:owner,itemId:parent.id,action:'delete'})).rejects.toMatchObject({code:'BM409'});
  await manageDocument(pool,{sessionId:owner,itemId:parent.id,action:'visibility',visibility:'everyone'});
  await expect(manageDocument(pool,{sessionId:owner,itemId:source,action:'visibility',visibility:'everyone'})).rejects.toMatchObject({code:'BM409'});
  l=await save(l,{confirm:true});expect(l.confirmed).toBe(true);
 });
 it('supports manual licenses with no expiration and validates calendar dates',async()=>{
  const perpetual=await save(null,{fields:{...fields,no_expiration:true,expiry_date:null},confirm:true,reminders:[]});
  expect(perpetual).toMatchObject({status:'no_expiration',document_id:null});
  await expect(save(null,{fields:{...fields,expiry_date:'2030-02-30'},confirm:true})).rejects.toMatchObject({code:'BM422'});
 });
 it('replays an accepted new license after its original is archived without creating a duplicate',async()=>{
  const source=await document('Replay original.pdf'),key=randomUUID();
  const first=await save(null,{key,documentId:source,confirm:true});
  await manageDocument(pool,{sessionId:owner,itemId:source,action:'archive'});
  const retry=await save(null,{key,documentId:source,confirm:true});expect(retry.id).toBe(first.id);
  await expect(save(null,{key,documentId:source,confirm:true,fields:{...fields,name:'Conflicting payload'}})).rejects.toBeDefined();
 });
 it('replays one accepted save without creating a duplicate license and rejects changed payload key reuse',async()=>{
  const key=randomUUID();const a=await save(null,{key,confirm:true});const b=await save(null,{key,confirm:true});expect(b.id).toBe(a.id);
  await expect(save(null,{key,confirm:true,fields:{...fields,name:'Changed'}})).rejects.toBeDefined();
 });
});

describe('license reminders',()=>{
 async function dueLicense(){
  const l=await save(null,{confirm:true});
  // Fixture advances only one authoritative scheduled event to now; no external provider is contacted.
  await fixture(c=>c.query("UPDATE bm.license_reminder_events SET scheduled_at=clock_timestamp()-interval '1 minute' WHERE tenant_id=$1 AND license_id=$2 AND days_before=15",[tenant,l.id]));
  return l;
 }
 it('calculates three independent local reminder dates, deduplicates inbox/email and preserves email choice despite fallback off',async()=>{
  const l=await dueLicense();
  const schedule=await fixture(c=>c.query("SELECT days_before,scheduled_at AT TIME ZONE 'America/New_York' AS local_time FROM bm.license_reminder_events WHERE tenant_id=$1 AND license_id=$2 ORDER BY days_before",[tenant,l.id]));
  expect(schedule.rows).toHaveLength(3);
  await fixture(c=>c.query("INSERT INTO bm.notification_preferences(tenant_id,recipient_id,push_opt_in,email_fallback) VALUES($1,$2,false,false) ON CONFLICT(tenant_id,recipient_id) DO UPDATE SET email_fallback=false",[tenant,managerId]));
  expect(await scheduleDueLicenseReminders(worker)).toMatchObject({status:'processed'});
  expect(await scheduleDueLicenseReminders(worker)).toMatchObject({status:'idle'});
  const notice=await fixture(c=>c.query("SELECT id FROM bm.notification_inbox WHERE tenant_id=$1 AND recipient_id=$2 AND kind='license_expiry' ORDER BY sequence DESC LIMIT 1",[tenant,managerId]));
  const detail=await personalNotification(pool,{sessionId:manager,id:notice.rows[0]?.id});
  expect(detail).toMatchObject({kind:'license_expiry',done:false,href:`/documents/licenses?location=${loc}&license=${l.id}`});
  const delivery=await claimLicenseReminderDelivery(worker);expect(delivery).toMatchObject({status:'claimed',channel:'email',days_before:15,license_id:l.id});
  if(delivery.status!=='claimed')throw new Error('No email claim');
  expect(await authorizeLicenseReminderDelivery(worker,{id:delivery.id,token:delivery.token})).toMatchObject({status:'claimed'});
  expect(await settleLicenseReminderDelivery(worker,{id:delivery.id,token:delivery.token,outcome:'accepted'})).toBe(true);
  expect(await claimLicenseReminderDelivery(worker)).toMatchObject({status:'idle'});
  expect(await licenseReminderDeliveryHealthy(worker)).toBe(true);
 });
 it('cancels pending old-cycle reminders and marks existing notices done only after confirmed renewal',async()=>{
  let l=await dueLicense();await scheduleDueLicenseReminders(worker);
  const notice=await fixture(c=>c.query("SELECT id FROM bm.notification_inbox WHERE tenant_id=$1 AND recipient_id=$2 AND kind='license_expiry' ORDER BY sequence DESC LIMIT 1",[tenant,managerId]));
  l=await save(l,{fields:{...fields,expiry_date:'2033-12-31'},renewal:true});
  expect((await personalNotification(pool,{sessionId:manager,id:notice.rows[0]?.id})).done).toBe(false);
  await save(l,{confirm:true,renewal:true});
  expect((await personalNotification(pool,{sessionId:manager,id:notice.rows[0]?.id})).done).toBe(true);
  expect(await claimLicenseReminderDelivery(worker)).toMatchObject({status:'idle'});
 });
 it('keeps expiry notices actionable when only renewal instructions are edited',async()=>{
  let l=await dueLicense();await scheduleDueLicenseReminders(worker);
  const notice=await fixture(c=>c.query("SELECT id FROM bm.notification_inbox WHERE tenant_id=$1 AND recipient_id=$2 AND kind='license_expiry' ORDER BY sequence DESC LIMIT 1",[tenant,managerId]));
  const oldCycle=l.current?.cycle;
  l=await save(l,{confirm:true,fields:{...l.fields,renewal_approach:'Bring the updated application to the office'}});
  expect(l.current?.cycle).toBe(oldCycle);
  expect((await personalNotification(pool,{sessionId:manager,id:notice.rows[0]?.id})).done).toBe(false);
  // Changing the delivery schedule also must not claim that the license has been renewed.
  l=await save(l,{confirm:true,reminders:[{days_before:10,time:'10:00'}]});
  expect((await personalNotification(pool,{sessionId:manager,id:notice.rows[0]?.id})).done).toBe(false);
  await save(l,{confirm:true,fields:{...l.fields,expiry_date:'2035-12-31'}});
  expect((await personalNotification(pool,{sessionId:manager,id:notice.rows[0]?.id})).done).toBe(true);
 });
 it('stores local calendar dates correctly across daylight saving changes',async()=>{
  const l=await save(null,{confirm:true,fields:{...fields,expiry_date:'2030-03-20'}});
  const dates=await fixture(c=>c.query("SELECT days_before,to_char(scheduled_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI') AS utc FROM bm.license_reminder_events WHERE tenant_id=$1 AND license_id=$2 ORDER BY days_before",[tenant,l.id]));
  expect(dates.rows).toEqual([{days_before:7,utc:'2030-03-13 13:00'},{days_before:15,utc:'2030-03-05 14:00'},{days_before:30,utc:'2030-02-18 14:00'}]);
 });
 it('retries only rejected deliveries with the same id and never blindly retries an uncertain send',async()=>{
  const l=await dueLicense();await scheduleDueLicenseReminders(worker);
  const first=await claimLicenseReminderDelivery(worker);if(first.status!=='claimed')throw new Error('No retry fixture');
  await settleLicenseReminderDelivery(worker,{id:first.id,token:first.token,outcome:'retryable'});
  await fixture(c=>c.query("UPDATE bm.license_deliveries SET available_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2",[tenant,first.id]));
  const retry=await claimLicenseReminderDelivery(worker);expect(retry).toMatchObject({status:'claimed',id:first.id});if(retry.status!=='claimed')throw new Error('No retry');
  await fixture(c=>c.query("UPDATE bm.license_deliveries SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2",[tenant,retry.id]));
  expect(await claimLicenseReminderDelivery(worker)).toMatchObject({status:'unknown'});
  expect(await claimLicenseReminderDelivery(worker)).toMatchObject({status:'idle'});
  expect(await licenseReminderDeliveryHealthy(worker)).toBe(false);
  // Confirmed replacement retires the uncertain old cycle without resending its message.
  await save(l,{confirm:true,renewal:true,fields:{...l.fields,expiry_date:'2034-12-31'}});
  expect(await licenseReminderDeliveryHealthy(worker)).toBe(true);
 });
 it('recovers from long configuration waits without overflowing retry backoff',async()=>{
  await dueLicense();await scheduleDueLicenseReminders(worker);
  const d=await claimLicenseReminderDelivery(worker);if(d.status!=='claimed')throw new Error('No configuration fixture');
  await fixture(async c=>{
    await c.query('UPDATE bm.license_deliveries SET attempts=40 WHERE tenant_id=$1 AND id=$2',[tenant,d.id]);
    await c.query('UPDATE bm.license_delivery_attempts SET attempt=40 WHERE tenant_id=$1 AND delivery_id=$2',[tenant,d.id]);
  });
  expect(await settleLicenseReminderDelivery(worker,{id:d.id,token:d.token,outcome:'retryable'})).toBe(true);
  await fixture(c=>c.query("UPDATE bm.license_deliveries SET available_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2",[tenant,d.id]));
  const next=await claimLicenseReminderDelivery(worker);if(next.status!=='claimed')throw new Error('No recovery claim');
  expect(await settleLicenseReminderDelivery(worker,{id:next.id,token:next.token,outcome:'accepted'})).toBe(true);
 });
 it('suppresses an external send after the recipient loses location management and removes inbox visibility',async()=>{
  await dueLicense();await scheduleDueLicenseReminders(worker);
  const d=await claimLicenseReminderDelivery(worker);expect(d.status).toBe('claimed');if(d.status!=='claimed')throw new Error('No claim');
  await fixture(c=>c.query("UPDATE bm.employee_location_assignments SET status='inactive' WHERE tenant_id=$1 AND employee_membership_id=$2",[tenant,managerId]));
  expect(await authorizeLicenseReminderDelivery(worker,{id:d.id,token:d.token})).toMatchObject({status:'suppressed'});
  const ids=await fixture(c=>c.query("SELECT id FROM bm.notification_inbox WHERE tenant_id=$1 AND recipient_id=$2 AND kind='license_expiry' LIMIT 1",[tenant,managerId]));
  await expect(personalNotification(pool,{sessionId:manager,id:ids.rows[0]?.id})).rejects.toMatchObject({code:'BM404'});
 });
});
