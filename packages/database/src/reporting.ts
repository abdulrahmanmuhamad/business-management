import { withApplicationTransaction, type DatabasePool } from "./pool.js";

export interface DashboardSession { readonly sessionId:string; readonly supportGrantId?:string }
export type ComponentState="complete"|"incomplete"|"missing"|"disabled"|"unavailable"|"stale"|"not_applicable";
export interface DashboardComponent { readonly state:ComponentState }
export interface LocationDashboard {
  readonly location_id:string; readonly name:string; readonly type:"gas_station"|"restaurant";
  readonly business_date:string; readonly pnc_local_start_date:string; readonly as_of:string;
  readonly completeness:"complete"|"incomplete"|"unavailable";
  readonly pos:DashboardComponent; readonly pnc:DashboardComponent; readonly fuel:DashboardComponent;
  readonly ebt:DashboardComponent; readonly lottery:DashboardComponent;
}
export interface LocationSettings {
  readonly id:string; readonly version:number; readonly name:string; readonly legal_entity_id:string;
  readonly type:"gas_station"|"restaurant"; readonly timezone:string; readonly currency:string;
  readonly transitions?: { readonly can_manage:boolean; readonly timezone:readonly string[]; readonly currency:readonly string[];
    readonly currency_precision:readonly string[]; readonly business_day_cutoff:readonly string[]; readonly pnc_cutoff:readonly string[];
    readonly legal_entity_id:readonly string[]; readonly operation_conflicts:readonly string[] };
  readonly currency_precision:number; readonly business_day_cutoff:string; readonly pnc_cutoff:string;
}
export interface LocationSettingsCommand {
  readonly currency_precision?:number; readonly expected_version:number; readonly name?:string; readonly timezone?:string; readonly currency?:string;
  readonly business_day_cutoff?:string; readonly pnc_cutoff?:string; readonly legal_entity_id?:string;
}
async function capability<T>(pool:DatabasePool,statement:string,values:readonly unknown[]):Promise<T> {
  return withApplicationTransaction(pool,async client=>{
    const result=await client.query<{result:T}>(statement,[...values]);
    if(result.rows[0]?.result==null)throw new Error("Reporting capability returned no result.");
    return result.rows[0].result;
  });
}
export function getLocationDashboard(pool:DatabasePool,input:DashboardSession&{locationId:string;businessDate:string}) {
  return capability<LocationDashboard>(pool,"SELECT bm.dashboard_location($1,$2,$3,$4::date) AS result",
    [input.sessionId,input.supportGrantId??null,input.locationId,input.businessDate]);
}
export function getManagedDashboard(pool:DatabasePool,input:DashboardSession&{businessDate:string;afterId?:string;limit?:number}) {
  return capability<{items:readonly LocationDashboard[];next_id:string|null}>(pool,"SELECT bm.dashboard_managed($1,$2,$3::date,$4,$5) AS result",
    [input.sessionId,input.supportGrantId??null,input.businessDate,input.afterId??null,input.limit??5]);
}
export function getLocationSettings(pool:DatabasePool,input:DashboardSession&{locationId:string}) {
  return capability<LocationSettings>(pool,"SELECT bm.location_settings_read($1,$2,$3) AS result",[input.sessionId,input.supportGrantId??null,input.locationId]);
}
export function updateLocationSettings(pool:DatabasePool,input:DashboardSession&{locationId:string;command:LocationSettingsCommand;idempotencyKey:string}) {
  return capability<LocationSettings>(pool,"SELECT bm.location_settings_update($1,$2,$3,$4::jsonb,$5) AS result",
    [input.sessionId,input.supportGrantId??null,input.locationId,JSON.stringify(input.command),input.idempotencyKey]);
}
export function getTechnicalDashboard(pool:DatabasePool,sessionId:string) {
  return capability<{status:"ready";database:"available"}>(pool,"SELECT bm.dashboard_technical($1) AS result",[sessionId]);
}
