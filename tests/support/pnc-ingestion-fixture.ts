import { randomUUID } from 'node:crypto';
import type * as DatabaseApi from '../../packages/database/src/index.js';
import type { DatabasePool } from '../../packages/database/src/index.js';
type Api=Pick<typeof DatabaseApi,'createTenantFoundation'|'provisionIdentity'|'provisionTenantPrimaryOwner'|'configurePncSource'>;
// Synthetic persistence fixture shared by Vitest and Playwright; no test-runner imports.
export async function pncFixture(runtime:DatabasePool,inspector:DatabasePool,api:Api,options:{readonly timezone?:string}={}) {
 const {createTenantFoundation,provisionIdentity,provisionTenantPrimaryOwner,configurePncSource}=api;
 const tenant=randomUUID(),location=randomUUID(),machine=randomUUID(),sessionId=randomUUID(),sessionToken=randomUUID();
 await createTenantFoundation(runtime,{tenantId:tenant,legalEntityId:randomUUID(),locationId:location,tenantName:'BM-018 Synthetic',legalEntityName:'Synthetic entity',locationName:'Synthetic PNC station',locationType:'gas_station',timezone:options.timezone??'UTC',currency:'USD',currencyPrecision:2,pncWindowCutoff:'22:00',businessDayCutoff:'00:00'});
 const actor=await provisionIdentity(runtime,{email:`bm018-${randomUUID()}@example.invalid`,name:'Synthetic BM-018 owner',emailVerified:true});
 await provisionTenantPrimaryOwner(runtime,tenant,actor);
 await runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)",[sessionId,actor,sessionToken,tenant]);
 const client=await inspector.connect();try{await client.query('BEGIN');await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);
 await client.query("INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,external_reference,active_from)VALUES($1,$2,$3,'Synthetic safe','SYNTHETIC-SAFE','2020-01-01')",[tenant,machine,location]);
 await client.query("INSERT INTO bm.location_pnc_reporting_policies(tenant_id,location_id,effective_from,cutoff_local_time)VALUES($1,$2,'2020-01-01','22:00')",[tenant,location]);await client.query('COMMIT');}catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
 const evidence=async()=>{const id=randomUUID(),client=await inspector.connect();try{await client.query('BEGIN');await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);await client.query("INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)VALUES($1,$2,$3,'pnc_report','manual_upload','operational','clean',1,$4)",[tenant,id,location,actor]);await client.query("INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)VALUES($1,$2,1,'synthetic.pdf','application/pdf',8,$3,'local-test',$4,$5)",[tenant,id,'a'.repeat(64),`tenants/${tenant}/evidence/${id}/versions/1/original`,actor]);await client.query('COMMIT');return id;}catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}};
 await configurePncSource(runtime,{sessionId,locationId:location,expectedVersion:0,machineId:machine,printedIdentifier:'SYNTHETIC-SAFE',allowMissingIdentifier:true,mappingEvidenceId:await evidence(),mappingEvidenceVersion:1,approvalNote:'SYNTHETIC mapping, not genuine acceptance',idempotencyKey:randomUUID()});
 return{tenant,location,machine,actor,sessionId,sessionToken,evidence,base:{sessionId,locationId:location}};
}
export const pncSyntheticFields={report_identifier:'SYNTHETIC-REPORT',machine_identifier:'SYNTHETIC-SAFE',starts_at:'2026-10-12T22:00:00Z',ends_at:'2026-10-13T22:00:00Z',total:{currency:'USD',minor_units:'9223372036854775807'},coverage_evidence:{claim:'ONE_MACHINE' as const,source_machine_identifiers:['SYNTHETIC-SAFE'],source_statement:'Synthetic complete single-safe interval'}};
export const pncSyntheticRefs=Object.keys(pncSyntheticFields).map(field=>({field,page:1}));
