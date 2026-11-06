import {writeTestEvidence} from '../support/test-evidence.js';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {afterAll,expect,it} from 'vitest';
import * as db from '@bm/database';
import {moneyMinorUnits,displayMoney} from '../../apps/web/app/module-client-utils.js';
import {parseLocationSettings} from '../../apps/web/lib/dashboard-settings.js';
import {createPosMigrationTenant} from '../support/pos-migration-fixture.js';
import {migrationFixture} from '../support/settings-migration-fixture.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??''),inspect=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??'');
afterAll(async()=>{await Promise.all([runtime.end(),inspect.end()]);});
const head='079_bm025_supported_currency_precision.sql';

it('R2-01 actual parent USD/0 save interprets parsed 12.34 as 1234 USD while displaying USD 12.34; upgrade rejects unchanged',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);
 const target=await createPosMigrationTenant(f.runtime,'Synthetic R2 parent precision');
 const scope={sessionId:target.owner.sessionId,locationId:target.locations[0]};
 const initial=await db.getLocationSettings(f.runtime,scope);
 const command={expected_version:initial.version,currency:'USD',currency_precision:0};
 const settings=await db.updateLocationSettings(f.runtime,{...scope,command,idempotencyKey:randomUUID()});
 expect(settings.currency_precision).toBe(0);
 const parsed=moneyMinorUnits('12.34');expect(parsed).toBe('1234');
 const saved=await db.createSafeDrop(f.runtime,{...scope,occurredAt:'2026-01-10T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:parsed??''},idempotencyKey:randomUUID()});
 const read=await db.getSafeDrop(f.runtime,{...scope,recordId:saved.id});
 const day=(await db.listSafeDrops(f.runtime,{...scope,businessDate:saved.businessDate})).businessDay;
 const frozen=(await f.owner.query('SELECT currency_snapshot,currency_precision_snapshot FROM bm.business_days WHERE tenant_id=$1 AND location_id=$2',[target.tenantId,scope.locationId])).rows[0];expect(frozen).toEqual({currency_snapshot:'USD',currency_precision_snapshot:0});expect(read.amount).toEqual({currency:'USD',minorUnits:'1234'});
 const interpreted=await f.owner.query("SELECT $1::numeric / power(10::numeric,$2::integer) major",[parsed,0]);
 expect(interpreted.rows[0]?.major).toMatch(/^1234(?:\.0+)?$/);
 const displayed=displayMoney({currency:'USD',minor_units:parsed});expect(displayed).toBe('USD 12.34');
 const before=await f.fingerprint();f.add();const rejected=f.run();expect(rejected.status).not.toBe(0);expect(rejected.stderr).toContain('upgrade blocked');expect(rejected.stderr).toContain('do not relabel');expect(await f.fingerprint()).toEqual(before);
 writeTestEvidence("parent-defect.json",{kind:'parent defect reproduction, not candidate result',typed:'12.34',parsed,settings,read,day,databaseMajor:interpreted.rows[0]?.major,displayed,upgradeExit:rejected.status});
});

it('R2-03 unsafe empty state and reverted current state with unsafe frozen history block atomically',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);
 const t=await createPosMigrationTenant(f.runtime,'Synthetic R2 unsafe empty');
 const scope={sessionId:t.owner.sessionId,locationId:t.locations[0]};
 const update=async(patch:Omit<db.LocationSettingsCommand,'expected_version'>)=>db.updateLocationSettings(f.runtime,{...scope,command:{expected_version:(await db.getLocationSettings(f.runtime,scope)).version,...patch},idempotencyKey:randomUUID()});
 await update({currency:'EUR',currency_precision:2});f.add();
 let before=await f.fingerprint(),result=f.run();expect(result.status).not.toBe(0);expect(result.stderr).toContain('upgrade blocked');expect(await f.fingerprint()).toEqual(before);
 await update({currency:'USD',currency_precision:2});
 before=await f.fingerprint();result=f.run();expect(result.status).not.toBe(0);expect(result.stderr).toContain('historical');expect(await f.fingerprint()).toEqual(before);
});

it('R2-04 populated supported upgrade, injected fault rollback, replay and authoritative catalog/ACL enforcement',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);
 const t=await createPosMigrationTenant(f.runtime,'Synthetic R2 safe upgrade'),scope={sessionId:t.owner.sessionId,locationId:t.locations[0]};
 await db.createSafeDrop(f.runtime,{...scope,occurredAt:'2026-01-10T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'1234'},idempotencyKey:randomUUID()});
 const catalog=async()=> (await f.owner.query(`SELECT
 (SELECT jsonb_agg(to_jsonb(p) ORDER BY oid) FROM pg_proc p WHERE pronamespace='bm'::regnamespace) functions,
 (SELECT jsonb_agg(to_jsonb(c) ORDER BY oid) FROM pg_constraint c WHERE connamespace='bm'::regnamespace) constraints,
 (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='bm'::regnamespace) triggers,
 (SELECT nspacl::text FROM pg_namespace WHERE nspname='bm') schema_acl`)).rows;
 const beforeCatalog=await catalog();
 const before=await f.fingerprint();f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);expect(await catalog()).toEqual(beforeCatalog);
 expect((await f.owner.query("SELECT to_regprocedure('bm.enforce_location_money_configuration()') p")).rows[0]?.p).toBeNull();
 f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();
 for(const [table,rows] of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);
 expect(after['"bm_migrations"."applied"']).toHaveLength(79);expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
 const acl=await f.owner.query(`SELECT pg_get_userbyid(p.proowner) owner,p.prosecdef,p.proconfig,
 has_function_privilege('bm_app',p.oid,'EXECUTE') app,has_function_privilege('bm_worker',p.oid,'EXECUTE') worker,
 NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') public_denied
 FROM pg_proc p WHERE p.oid='bm.enforce_location_money_configuration()'::regprocedure`);
 expect(acl.rows[0]).toEqual({owner:'bm_queue_executor',prosecdef:false,proconfig:['search_path=pg_catalog'],app:false,worker:false,public_denied:true});
 expect((await f.owner.query("SELECT convalidated FROM pg_constraint WHERE conrelid='bm.locations'::regclass AND conname='locations_supported_currency_precision'")).rows[0]?.convalidated).toBe(true);
 const c=await f.runtime.connect();try{await c.query('BEGIN');await c.query('SET LOCAL ROLE bm_app');expect((await c.query("UPDATE bm.locations SET currency_precision=0")).rowCount).toBe(0);}finally{await c.query('ROLLBACK');c.release();}
});

it('R2-02/05 all partial settings and creation paths reject unsupported pairs without effects; supported money saves/read/displays exactly',async()=>{
 const t=await createPosMigrationTenant(runtime,'Synthetic R2 candidate'),scope={sessionId:t.owner.sessionId,locationId:t.locations[0]};
 const snapshot=async()=> (await inspect.query(`SELECT
 (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.locations t WHERE tenant_id=$1) settings,
 (SELECT jsonb_agg(to_jsonb(t) ORDER BY location_id,version) FROM bm.location_settings_revisions t WHERE tenant_id=$1) history,
 (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.audit_events t WHERE tenant_id=$1) audit,
 (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.outbox_events t WHERE tenant_id=$1) outbox,
 (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) FROM bm.idempotency_records t WHERE tenant_id=$1) keys`,[t.tenantId])).rows;
 const patches=[{currency_precision:0},{currency:'EUR'},{currency:'JPY',currency_precision:0},{currency:'XTS',currency_precision:2},{currency:'USD',currency_precision:9},{currency:'USD',currency_precision:0}];
 for(const populated of [false,true]){
  if(populated)await db.createSafeDrop(runtime,{...scope,occurredAt:'2026-01-10T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'1'},idempotencyKey:randomUUID()});
  for(const patch of patches){
   expect(parseLocationSettings({expected_version:1,...patch})).toBeNull();
   const before=await snapshot();await expect(db.updateLocationSettings(runtime,{...scope,command:{expected_version:(await db.getLocationSettings(runtime,scope)).version,...patch},idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM422'});expect(await snapshot()).toEqual(before);
  }
 }
 for(const patch of [{name:'Supported omitted money'},{currency:'USD'},{currency_precision:2},{currency:'USD',currency_precision:2}]){
  const command={expected_version:(await db.getLocationSettings(runtime,scope)).version,...patch},key=randomUUID();
  const result=await db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key}),before=await snapshot();
  expect(await db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key})).toEqual(result);
  await expect(db.updateLocationSettings(runtime,{...scope,command:{...command,name:'Changed replay'},idempotencyKey:key})).rejects.toMatchObject({code:'BM409'});expect(await snapshot()).toEqual(before);
 }
 const entity=(await db.getLocationSettings(runtime,scope)).legal_entity_id;
 for(const currency of ['EUR','JPY','XTS']){
  const before=await snapshot(),c=await runtime.connect();try{await c.query('BEGIN');await c.query('SET LOCAL ROLE bm_app');await expect(c.query("SELECT bm.create_location_v1($1,$2,'Unsupported','gas_station','UTC','00:00',$3,'22:00','0','2026-01-01',$4)",[scope.sessionId,entity,currency,randomUUID()])).rejects.toMatchObject({code:'BM422'});}finally{await c.query('ROLLBACK');c.release();}expect(await snapshot()).toEqual(before);
 }
 const creation={sessionId:scope.sessionId,legalEntityId:entity,name:'Synthetic R2 default precision',type:'gas_station' as const,timezone:'UTC',businessDayCutoff:'00:00',currency:'USD',pncReportingPolicy:{cutoffLocalTime:'22:00',toleranceMinorUnits:'0' as const,effectiveFrom:'2026-01-01'},idempotencyKey:randomUUID()};
 const created=await db.createLocation(runtime,creation),creationState=await snapshot();
 expect((await db.getLocationSettings(runtime,{sessionId:scope.sessionId,locationId:created.id})).currency_precision).toBe(2);
 expect(await db.createLocation(runtime,creation)).toEqual(created);
 await expect(db.createLocation(runtime,{...creation,name:'Changed payload'})).rejects.toMatchObject({code:'BM409'});expect(await snapshot()).toEqual(creationState);
 // Direct SQL is constrained even for the privileged migration fixture operator.
 const before=await snapshot();await expect(inspect.query('UPDATE bm.locations SET currency_precision=0 WHERE tenant_id=$1 AND id=$2',[t.tenantId,scope.locationId])).rejects.toMatchObject({code:'BM422'});expect(await snapshot()).toEqual(before);
 const empty=await db.listSafeDrops(runtime,{...scope,businessDate:'2026-02-01'});expect(empty.totals.total).toEqual({currency:'USD',minorUnits:'0'});expect(displayMoney({currency:'USD',minor_units:'0'})).toBe('USD 0.00');expect(moneyMinorUnits('0.00')).toBeNull();
 for(const [typed,units] of [['12.34','1234'],['0.01','1'],['9999999999999999.99','999999999999999999']] as const){
  expect(moneyMinorUnits(typed)).toBe(units);const saved=await db.createSafeDrop(runtime,{...scope,occurredAt:'2026-02-01T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:units},idempotencyKey:randomUUID()});
  expect((await db.getSafeDrop(runtime,{...scope,recordId:saved.id})).amount).toEqual({currency:'USD',minorUnits:units});expect(displayMoney({currency:'USD',minor_units:units})).toBe('USD '+typed.replace(/\B(?=(\d{3})+(?!\d)(?=\.))/gu,','));
 }
 expect((await inspect.query('SELECT currency_snapshot,currency_precision_snapshot FROM bm.business_days WHERE tenant_id=$1 AND location_id=$2 AND business_date=$3',[t.tenantId,scope.locationId,'2026-02-01'])).rows[0]).toEqual({currency_snapshot:'USD',currency_precision_snapshot:2});
});

it('R2-03 retained unsupported creation replay blocks upgrade even after a raw current-settings correction',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);
 const t=await createPosMigrationTenant(f.runtime,'Synthetic R2 old creation replay');
 const entity=(await db.getLocationSettings(f.runtime,{sessionId:t.owner.sessionId,locationId:t.locations[0]})).legal_entity_id;
 const c=await f.runtime.connect();let loc:string;
 try{await c.query('BEGIN');await c.query('SET LOCAL ROLE bm_app');const created=await c.query("SELECT bm.create_location_v1($1,$2,'Old replay','gas_station','UTC','00:00','EUR','22:00','0','2026-01-01',$3) result",[t.owner.sessionId,entity,randomUUID()]);loc=String(created.rows[0]?.result.id);await c.query('COMMIT');}finally{await c.query('ROLLBACK');c.release();}
 await f.owner.query("UPDATE bm.locations SET currency='USD',currency_precision=2 WHERE tenant_id=$1 AND id=$2",[t.tenantId,loc]);
 const before=await f.fingerprint();f.add();const rejected=f.run();expect(rejected.status).not.toBe(0);expect(rejected.stderr).toContain('upgrade blocked');expect(await f.fingerprint()).toEqual(before);
});

it('R2-03 retained unsupported bootstrap input blocks upgrade even after a raw current-settings correction',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);
 const database=(await f.owner.query('SELECT current_database() name')).rows[0]?.name;
 const derivedBootstrapUrl=new URL(process.env.TEST_DATABASE_URL??'');
 derivedBootstrapUrl.username='bm_test_bootstrap_runtime';derivedBootstrapUrl.password='bm_test_bootstrap_runtime';
 const url=new URL(process.env.TEST_BOOTSTRAP_DATABASE_URL??derivedBootstrapUrl.toString());url.pathname='/'+String(database);const bootstrap=db.createDatabasePool(url.toString());
 try{
  const email=`r2-bootstrap-${randomUUID()}@example.invalid`;
  await db.enrollFirstOwner(bootstrap,email);await f.owner.query('UPDATE bm_auth.users SET email_verified=true WHERE email=$1',[email]);
  const result=await db.bootstrapFirstBusiness(bootstrap,{ownerEmail:email,legalName:'Synthetic R2 legacy legal',displayName:'Synthetic legacy',locationName:'Synthetic legacy location',addressText:'Synthetic test address',timezone:'UTC',currency:'EUR',locationType:'gas_station',businessDayCutoff:'00:00',pncWindowCutoff:'22:00'});
  await f.owner.query("UPDATE bm.locations SET currency='USD',currency_precision=2 WHERE tenant_id=$1 AND id=$2",[result.tenant_id,result.location_id]);
  const before=await f.fingerprint();f.add();const rejected=f.run();expect(rejected.status).not.toBe(0);expect(rejected.stderr).toContain('historical bootstrap');expect(await f.fingerprint()).toEqual(before);
 }finally{await bootstrap.end();}
});
