import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";

export interface SalesCategoryProjection {
  readonly id:string; readonly label:string; readonly version:number; readonly active:boolean;
  readonly available:boolean; readonly location_version:number;
}
export interface SalesCategoryPage { readonly items:readonly SalesCategoryProjection[] }
export interface ConfigurationSession { readonly sessionId:string }
export interface LegalEntityProjection { readonly id:string; readonly name:string; readonly version:number }
export interface LegalEntityPage { readonly items:readonly LegalEntityProjection[]; readonly next_cursor:null }
export interface LocationProjection {
  readonly id:string; readonly legal_entity_id:string; readonly name:string;
  readonly type:"gas_station"|"restaurant"; readonly timezone:string;
  readonly business_day_cutoff:string; readonly currency:string; readonly version:number;
  readonly pnc_reporting_policy:{readonly cutoff_local_time:string;readonly tolerance_minor_units:"0";readonly effective_from:string};
}

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
function id(value:string,name:string){if(!uuid.test(value))throw new TypeError(`${name} must be a UUID.`)}
function key(value:string){if(value.trim().length<1||value.length>200)throw new TypeError("Invalid idempotency key.")}
async function json<T>(client:TenantClient,statement:string,values:readonly unknown[]):Promise<T>{
  const result=await client.query<{result:T}>(statement,[...values]);
  if(result.rows[0]?.result===undefined)throw new Error("Configuration capability returned no result.");
  return result.rows[0].result;
}

export function listSalesCategories(pool:DatabasePool,input:ConfigurationSession&{locationId:string;includeInactive?:boolean}){
  id(input.sessionId,"sessionId");id(input.locationId,"locationId");
  return withApplicationTransaction(pool,client=>json<SalesCategoryPage>(client,
    "SELECT bm.list_sales_categories($1,$2,$3) AS result",[input.sessionId,input.locationId,input.includeInactive??true]));
}
export function mutateSalesCategory(pool:DatabasePool,input:ConfigurationSession&{
  locationId:string;categoryId?:string;action:"create"|"rename"|"activate"|"deactivate"|"availability";
  label?:string;available?:boolean;expectedVersion?:number;idempotencyKey:string;
}){
  id(input.sessionId,"sessionId");id(input.locationId,"locationId");if(input.categoryId)id(input.categoryId,"categoryId");key(input.idempotencyKey);
  return withApplicationTransaction(pool,client=>json<SalesCategoryProjection>(client,
    "SELECT bm.mutate_sales_category($1,$2,$3,$4,$5,$6,$7,$8) AS result",
    [input.sessionId,input.locationId,input.categoryId??null,input.action,input.label??null,input.available??null,input.expectedVersion??null,input.idempotencyKey]));
}
export function getSalesCategoryHistory(pool:DatabasePool,input:ConfigurationSession&{locationId:string;categoryId:string}){
  id(input.sessionId,"sessionId");id(input.locationId,"locationId");id(input.categoryId,"categoryId");
  return withApplicationTransaction(pool,client=>json<{definitions:readonly unknown[];availability:readonly unknown[]}>(client,
    "SELECT bm.sales_category_history($1,$2,$3) AS result",[input.sessionId,input.locationId,input.categoryId]));
}

export function listLegalEntities(pool:DatabasePool,input:ConfigurationSession):Promise<LegalEntityPage>{
  id(input.sessionId,"sessionId");
  return withApplicationTransaction(pool,client=>json<LegalEntityPage>(client,
    "SELECT bm.list_legal_entities_v1($1) AS result",[input.sessionId]));
}

export function createLegalEntity(pool:DatabasePool,input:ConfigurationSession&{
  name:string;idempotencyKey:string;
}):Promise<LegalEntityProjection>{
  id(input.sessionId,"sessionId");key(input.idempotencyKey);
  const name=input.name.trim();if(name.length<1||name.length>200)throw new TypeError("Invalid legal entity name.");
  return withApplicationTransaction(pool,client=>json<LegalEntityProjection>(client,
    "SELECT bm.create_legal_entity_v1($1,$2,$3) AS result",[input.sessionId,name,input.idempotencyKey]));
}

export function createLocation(pool:DatabasePool,input:ConfigurationSession&{
  legalEntityId:string;name:string;type:"gas_station"|"restaurant";timezone:string;
  businessDayCutoff:string;currency:string;pncReportingPolicy:{readonly cutoffLocalTime:string;readonly toleranceMinorUnits:"0";readonly effectiveFrom:string};
  idempotencyKey:string;
}):Promise<LocationProjection>{
  id(input.sessionId,"sessionId");id(input.legalEntityId,"legalEntityId");key(input.idempotencyKey);
  if(input.name.trim().length<1||input.name.trim().length>200||!['gas_station','restaurant'].includes(input.type)||
    input.timezone.trim().length<1||input.timezone.length>100||!/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u.test(input.businessDayCutoff)||
    !/^[A-Z]{3}$/u.test(input.currency)||!/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u.test(input.pncReportingPolicy.cutoffLocalTime)||
    input.pncReportingPolicy.toleranceMinorUnits!=="0"||!/^\d{4}-\d{2}-\d{2}$/u.test(input.pncReportingPolicy.effectiveFrom)){
    throw new TypeError("Invalid location input.");
  }
  return withApplicationTransaction(pool,client=>json<LocationProjection>(client,
    "SELECT bm.create_location_v1($1,$2,$3,$4,$5,$6::time,$7,$8::time,$9,$10::date,$11) AS result",
    [input.sessionId,input.legalEntityId,input.name.trim(),input.type,input.timezone.trim(),input.businessDayCutoff,
      input.currency,input.pncReportingPolicy.cutoffLocalTime,input.pncReportingPolicy.toleranceMinorUnits,
      input.pncReportingPolicy.effectiveFrom,input.idempotencyKey]));
}
