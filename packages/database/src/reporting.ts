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
/** One exact location and at most31 bounded daily projections. No money is
 * recalculated and no business results are cached. Existing SQL row/field
 * authorization and historical calendar/source semantics remain authoritative. */
export interface LocationDashboardPeriod {
  readonly from_date:string; readonly through_date:string;
  readonly items:readonly LocationDashboard[];
}
export function dashboardPeriodDates(from:string,through:string):string[] {
  const valid=(s:string)=>/^\d{4}-\d{2}-\d{2}$/u.test(s)&&s>='0001-01-01'&&
    Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
  if(!valid(from)||!valid(through))throw new RangeError('Invalid dashboard period.');
  const days=(Date.parse(through+'T00:00:00Z')-Date.parse(from+'T00:00:00Z'))/86400000+1;
  if(!Number.isInteger(days)||days<1||days>31)throw new RangeError('Dashboard period must contain1–31 days.');
  return Array.from({length:days},(_,i)=>new Date(Date.parse(from+'T00:00:00Z')+i*86400000).toISOString().slice(0,10));
}
export function getLocationDashboardPeriod(pool:DatabasePool,input:DashboardSession&{locationId:string;fromDate:string;throughDate:string}) {
  const dates=dashboardPeriodDates(input.fromDate,input.throughDate);
  // Database validates the same range before locking/reading. The single public
  // capability owns its tenant, locked authority and private daily projection.
  return withApplicationTransaction(pool,async client=>{
    const args=[input.sessionId,input.supportGrantId??null,input.locationId,input.fromDate,input.throughDate];
    const result=await client.query<{result:LocationDashboardPeriod}>(
      'SELECT bm.dashboard_location_period($1,$2,$3,$4::date,$5::date) result',args);
    const period=result.rows[0]?.result;
    if(!period||period.items.length!==dates.length)throw Error('Incomplete dashboard period.');
    // A fresh statement rechecks canonical authority after the batch snapshot.
    await client.query('SELECT bm.dashboard_location_period($1,$2,$3,$4::date,$4::date)',args.slice(0,4));
    return period;
  },1500);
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
