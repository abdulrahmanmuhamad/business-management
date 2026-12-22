import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';
import * as db from '@bm/database';
import {outageDatabase} from '../support/outage-database.mjs';
import {createOwnedDatabasePool,endOwnedDatabasePool} from '../support/owned-database-pool';
import {createPosMigrationTenant} from '../support/pos-migration-fixture';
import { restrictPartner } from "../support/restricted-partner.js";

const isolated=outageDatabase(process.env,db.createDatabasePool);
let runtime:db.DatabasePool,inspect:db.DatabasePool;
beforeAll(async()=>{await isolated.setup();runtime=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_DATABASE_URL??'');inspect=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_MIGRATION_DATABASE_URL??'');});
afterAll(async()=>{await Promise.all([runtime,inspect].filter(Boolean).map(endOwnedDatabasePool));await isolated.close();});

it('keeps every delegating ancestor, excludes unrelated branches and loses descendant authority on parent revocation',async()=>{
 const f=await createPosMigrationTenant(runtime,'Ancestry chain');
 async function partner(label:string){const user=await db.provisionIdentity(runtime,{email:label+'-'+randomUUID()+'@example.invalid',name:label,emailVerified:true});const member=await db.addTenantMembership(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectUserId:user,role:'partner',idempotencyKey:randomUUID()});await restrictPartner(runtime,{tenantId:f.tenantId,ownerUserId:f.owner.userId,membershipId:member,inspector:inspect});const sid=randomUUID();await runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)",[sid,user,randomUUID(),f.tenantId]);return{user,member,sid};}
 const parent=await partner('parent'),child=await partner('child'),unrelated=await partner('unrelated');
 const grant={locationId:f.locations[0],feature:'operations' as const,actions:['view'] as const,fields:['operations.*'],canDelegate:true};
 const root=await db.delegatePermission(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:parent.member,grant,idempotencyKey:randomUUID()});
 await db.delegatePermission(runtime,{tenantId:f.tenantId,actorUserId:parent.user,subjectMembershipId:child.member,grant:{...grant,canDelegate:false},idempotencyKey:randomUUID()});
 const scope={sessionId:child.sid,locationId:f.locations[0],fromDate:'2026-08-01',throughDate:'2026-08-31'};
 const before=await db.getLocationDashboardPeriod(runtime,scope);
 await db.delegatePermission(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:unrelated.member,grant:{...grant,locationId:f.locations[1]},idempotencyKey:randomUUID()});
 const after=await db.getLocationDashboardPeriod(runtime,scope);
 const stable=(items:readonly db.LocationDashboard[])=>items.map(({as_of,...x})=>{expect(Date.parse(as_of)).not.toBeNaN();return x;});
 expect(stable(after.items)).toEqual(stable(before.items));
 await expect(db.getLocationDashboardPeriod(runtime,{...scope,locationId:f.locations[1]})).rejects.toMatchObject({code:'BM404'});
 const policy=await db.resolvePolicyContext(runtime,child.user,{selectedTenantId:f.tenantId});
 expect(policy.grants.some(g=>g.locationId===f.locations[0]&&g.feature==='operations')).toBe(true);
 await db.revokePermission(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,grantId:root,expectedVersion:1,idempotencyKey:randomUUID()});
 const revoked=await db.resolvePolicyContext(runtime,child.user,{selectedTenantId:f.tenantId});
 expect(revoked.grants.some(g=>g.locationId===f.locations[0]&&g.feature==='operations')).toBe(false);
 await expect(db.getLocationDashboardPeriod(runtime,scope)).rejects.toMatchObject({code:'BM404'});
});

it('keeps modified graph helpers private and preserves security-definer ownership and search paths',async()=>{
 const rows=(await inspect.query("SELECT p.proname,pg_get_userbyid(p.proowner) owner,p.prosecdef,p.proconfig,has_function_privilege('bm_app',p.oid,'EXECUTE') app,has_function_privilege('bm_worker',p.oid,'EXECUTE') worker FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='bm' AND p.proname=ANY($1::text[]) ORDER BY p.proname",[['resolve_operations_authority','reporting_feature_allowed','notification_feature_allowed','payout_payroll_private_authorized']])).rows;
 expect(rows).toHaveLength(4);for(const r of rows){expect(r.owner).toBe('bm_queue_executor');expect(r.prosecdef).toBe(true);expect(r.proconfig).toContain('search_path=pg_catalog');expect(r.app).toBe(false);expect(r.worker).toBe(false);}
});
