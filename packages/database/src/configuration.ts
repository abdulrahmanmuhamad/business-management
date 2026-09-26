import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";

export interface SalesCategoryProjection {
  readonly id:string; readonly label:string; readonly version:number; readonly active:boolean;
  readonly available:boolean; readonly location_version:number;
}
export interface SalesCategoryPage { readonly items:readonly SalesCategoryProjection[] }
export interface ConfigurationSession { readonly sessionId:string }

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
