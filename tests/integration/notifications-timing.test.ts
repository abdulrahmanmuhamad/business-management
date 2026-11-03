import {required} from '../support/required-value.js';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {expect,it} from 'vitest';
import * as db from '@bm/database';
import {createPosMigrationTenant,createPosMigrationEvidence} from '../support/pos-migration-fixture.js';
import {migrationFixture} from '../support/settings-migration-fixture.js';
if(existsSync('.env'))process.loadEnvFile('.env');
async function timingFixture(){
 const f=await migrationFixture('082_bm026_canonical_notice_dedup.sql');expect(f.run().status).toBe(0);f.add();expect(f.run().status).toBe(0);
 const url=new URL(process.env.TEST_WORKER_DATABASE_URL??'');url.pathname='/'+String(required((await f.owner.query('SELECT current_database() name')).rows[0]).name);
 return {runtime:f.runtime,owner:f.owner,worker:db.createDatabasePool(url.toString())};
}
async function scheduleUntil(owner:db.DatabasePool,worker:db.DatabasePool,tenant:string,day:string,expected:number){
 for(let i=0;i<1000;i++){
  const rows=(await owner.query('SELECT version FROM bm.notification_void_summaries WHERE tenant_id=$1 AND business_day_id=$2 ORDER BY version',[tenant,day])).rows;
  if(rows.length===expected)return;
  await db.scheduleOneVoidSummary(worker);
 }throw Error('Void scheduler did not converge within bound');
}
it('end-day summary separates missing report, missing Void and genuine zero; source replacements append immutable revisions',async()=>{
 const {runtime,owner,worker}=await timingFixture();try{
 const t=await createPosMigrationTenant(runtime,'Synthetic Void'),loc=t.locations[0],scope={sessionId:t.owner.sessionId,locationId:loc};
 const yesterday=new Date(Date.now()-86400000).toISOString().slice(0,10);
 await owner.query('UPDATE bm.notification_calendars SET next_date=$3 WHERE tenant_id=$1 AND location_id=$2',[t.tenantId,loc,yesterday]);
 await Promise.all(Array.from({length:4},()=>db.scheduleOneVoidSummary(worker)));
 const day=required((await owner.query('SELECT * FROM bm.business_days WHERE tenant_id=$1 AND location_id=$2 AND business_date=$3',[t.tenantId,loc,yesterday])).rows[0]);
 await scheduleUntil(owner,worker,t.tenantId,day.id as string,1);
 const details=async()=>{
  const list=await db.listPersonalNotifications(runtime,{sessionId:t.owner.sessionId});
  return Promise.all(list.items.filter(n=>n.kind==='void_summary').map(n=>db.personalNotification(runtime,{sessionId:t.owner.sessionId,id:n.id})));
 };
 expect((await details())[0]?.summary).toMatchObject({state:'missing_report',void_total:null,version:1});
 const evidence=await createPosMigrationEvidence(owner,t,loc);
 const report=await db.submitPosReport(runtime,{...scope,business_date:yesterday,shift_assignment_id:null,evidence_id:evidence,evidence_version:1,override_note:'Synthetic summary source',idempotencyKey:randomUUID()});
 await scheduleUntil(owner,worker,t.tenantId,day.id as string,2);
 expect((await details())[0]?.summary).toMatchObject({state:'not_recorded',void_total:null,version:2});
 await db.recordEvidencedSales(runtime,{...scope,business_date:yesterday,report_id:report.id,report_version:report.version,gross_sales:{currency:'USD',minor_units:'1000'},void_total:{currency:'USD',minor_units:'0'},categories:[],evidence_id:evidence,idempotencyKey:randomUUID()});
 await scheduleUntil(owner,worker,t.tenantId,day.id as string,3);
 expect((await details())[0]?.summary).toMatchObject({state:'recorded',void_total:{currency:'USD',minor_units:'0'},version:3});
 const otherEvidence=await createPosMigrationEvidence(owner,t,loc);
 const replacement=await db.submitPosReport(runtime,{...scope,business_date:yesterday,shift_assignment_id:null,evidence_id:otherEvidence,evidence_version:1,replaces_report_id:report.id,expected_replaced_version:report.version,override_note:'Synthetic late correction',idempotencyKey:randomUUID()});
 await db.recordEvidencedSales(runtime,{...scope,business_date:yesterday,report_id:replacement.id,report_version:replacement.version,gross_sales:{currency:'USD',minor_units:'1000'},void_total:{currency:'USD',minor_units:'123'},categories:[],evidence_id:otherEvidence,idempotencyKey:randomUUID()});
 await scheduleUntil(owner,worker,t.tenantId,day.id as string,4);
 const all=await details();expect(all.map(n=>n.summary?.version)).toEqual([4,3,2,1]);expect(all[0]?.summary?.void_total?.minor_units).toBe('123');expect(all[1]?.summary?.void_total?.minor_units).toBe('0');
 for(let i=0;i<4;i++)await db.scheduleOneVoidSummary(worker);
 expect((await details()).map(n=>n.summary?.version)).toEqual([4,3,2,1]);
 await expect(owner.query('UPDATE bm.notification_void_summaries SET version=99 WHERE tenant_id=$1',[t.tenantId])).rejects.toMatchObject({code:'55000'});
 const actor=(await owner.query("SELECT actor FROM bm.notification_inbox WHERE tenant_id=$1 AND kind='void_summary' LIMIT 1",[t.tenantId])).rows[0]?.actor;
 expect(actor).toEqual({kind:'service',service:'notifications-v1'});
 }finally{await worker.end();}
});
it('calendar snapshots use local cutoff, retain versioned context, cover DST 23/25 hours and never publish before cutoff',async()=>{
 const {runtime,owner,worker}=await timingFixture();try{
 const t=await createPosMigrationTenant(runtime,'Synthetic DST'),loc=t.locations[0];
 const settings=await db.getLocationSettings(runtime,{sessionId:t.owner.sessionId,locationId:loc});
 const changed=await db.updateLocationSettings(runtime,{sessionId:t.owner.sessionId,locationId:loc,command:{expected_version:settings.version,timezone:'America/New_York',business_day_cutoff:'00:00'},idempotencyKey:randomUUID()});
 for(const [date,hours] of [['2026-03-08',23],['2027-11-07',25]] as const){
  const c=await owner.connect();try{
   await c.query('BEGIN');await c.query("SELECT set_config('app.tenant_id',$1,true)",[t.tenantId]);
   const d=required((await c.query('SELECT *,extract(epoch FROM ends_at-starts_at)/3600 hours FROM bm.operations_business_day_for_date($1,$2,$3,true)',[t.tenantId,loc,date])).rows[0]);
   expect(Number(d.hours)).toBe(hours);expect(d.timezone_snapshot).toBe('America/New_York');expect(d.location_configuration_version).toBe(changed.version);expect(d.business_day_cutoff_snapshot).toBe('00:00:00');
   await c.query('INSERT INTO bm.notification_void_dirty VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[t.tenantId,d.id,d.ends_at]);await c.query('COMMIT');
   if(date==='2027-11-07'){
    await db.scheduleOneVoidSummary(worker);
    expect((await owner.query('SELECT count(*)::integer n FROM bm.notification_void_summaries WHERE tenant_id=$1 AND business_day_id=$2',[t.tenantId,d.id])).rows[0]?.n).toBe(0);
   }else await scheduleUntil(owner,worker,t.tenantId,d.id as string,1);
  }finally{await c.query('ROLLBACK');c.release();}
 }
 // Existing day snapshots win; later configuration cannot reinterpret the interval.
 const saved=(await owner.query('SELECT starts_at,ends_at,timezone_snapshot,location_configuration_version FROM bm.business_days WHERE tenant_id=$1 ORDER BY business_date',[t.tenantId])).rows;
 expect(saved).toHaveLength(2);
 expect(saved.every(d=>d.timezone_snapshot==='America/New_York'&&d.location_configuration_version===changed.version)).toBe(true);
 }finally{await worker.end();}
});
