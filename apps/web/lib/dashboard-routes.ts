import { monthClosedResponse } from "./month-closed";
import { randomUUID } from "node:crypto";
import { databaseErrorCode, dashboardPeriodDates, getLocationDashboardPeriod, getLocationDashboard, getManagedDashboard, getLocationSettings, updateLocationSettings, getTechnicalDashboard } from "@bm/database";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { authenticatedContext, policyPool } from "./server-context";
import { fuelDate } from "./fuel-api";
import { withLedgerFuel } from "./dashboard-fuel";
import { posIdempotencyKey, posJsonRequest, posSession, readPosJson } from "./pos-api";
import { boundedCursorSecret } from "./bounded-cursor";
import { encodePersonalFuelCursor, parsePersonalFuelCursor } from "./personal-fuel-cursor";
import { consumeBusinessReadRateLimit, consumeBusinessMutationRateLimit } from "./business-rate-limit";
import { parseLocationSettings } from "./dashboard-settings";
import { headers as requestHeaders } from "next/headers";
import { auth } from "./auth";
import { isSessionValidAt } from "./session-validity";

type Params={params:Promise<{locationId:string}>};
const headers={"cache-control":"no-store, private",pragma:"no-cache"};
const response=(value:unknown,status=200)=>Response.json(value,{status,headers});
const error=(code:string,status:number)=>response({code,request_id:randomUUID(),message:"The requested dashboard or settings are unavailable."},status);
function failure(e:unknown) {
  const monthClosed = monthClosedResponse(e); if (monthClosed) return monthClosed;
  const code=databaseErrorCode(e);
  if(["BM404","42501","23503"].includes(code))return error("NOT_FOUND",404);
  if(["BM409","23505","40001","40P01"].includes(code))return error("STATE_CONFLICT",409);
  if(["BM422","22003","22007","22008","22P02","23514"].includes(code))return error("INVALID_FIELDS",422);
  return error("UNAVAILABLE",503);
}
async function current(request:Request) {
  if(!(request.method==="GET"?requireSameOriginRead(request):requireSameOrigin(request)))return error("FORBIDDEN",403);
  const value=await authenticatedContext().catch(()=>undefined);
  if(value===undefined)return error("UNAVAILABLE",503);
  if(value===null)return error("UNAUTHENTICATED",401);
  const limited=request.method==="GET"?consumeBusinessReadRateLimit({actorUserId:value.session.user.id,tenantId:value.policy.tenantId??"platform",
    sessionId:value.session.session.id,supportGrantId:value.policy.supportGrantId??null,locationId:new URL(request.url).pathname.replace(/\/dashboard-period$/u,"/dashboard"),operation:"dashboard.read"}):
    consumeBusinessMutationRateLimit({actorUserId:value.session.user.id,tenantId:value.policy.tenantId??"platform",operation:"location.settings"});
  return limited.allowed?value:error("RATE_LIMITED",429);
}
export async function locationDashboardGET(request:Request,context:Params) {
  const value=await current(request);if(value instanceof Response)return value;
  const {locationId}=await context.params,query=new URL(request.url).searchParams,date=query.get("business_date");
  if(uuidString(locationId)===null)return error("NOT_FOUND",404);
  if(query.size!==1||!fuelDate(date))return error("INVALID_REQUEST",400);
  try{return response(await withLedgerFuel(policyPool(),value.session.session.id,await getLocationDashboard(policyPool(),{...posSession(value),locationId,businessDate:date}),value.policy.supportGrantId??null));}catch(e){return failure(e);}
}
export async function locationDashboardPeriodGET(request:Request,context:Params) {
  const value=await current(request);if(value instanceof Response)return value;
  const {locationId}=await context.params,query=new URL(request.url).searchParams;
  if(uuidString(locationId)===null)return error("NOT_FOUND",404);
  const fromDate=query.get("from_date"),throughDate=query.get("through_date");
  if(query.size!==2||query.getAll("from_date").length!==1||query.getAll("through_date").length!==1||
    !fromDate||!throughDate)return error("INVALID_REQUEST",400);
  try{dashboardPeriodDates(fromDate,throughDate);}catch{return error("INVALID_REQUEST",400);}
  try{return response(await getLocationDashboardPeriod(policyPool(),{...posSession(value),locationId,fromDate,throughDate}));}
  catch(e){return failure(e);}
}
export async function managedDashboardGET(request:Request) {
  const value=await current(request);if(value instanceof Response)return value;
  const query=new URL(request.url).searchParams,date=query.get("business_date"),limit=query.get("limit")??"5";
  if(!fuelDate(date)||!/^(?:[1-9]|10)$/u.test(limit)||[...query.keys()].some(k=>!["business_date","limit","cursor"].includes(k)||query.getAll(k).length!==1))return error("INVALID_REQUEST",400);
  const scope={actorUserId:value.session.user.id,tenantId:value.policy.tenantId??"none",locationId:"managed",supportGrantId:value.policy.supportGrantId??null,
    collection:"dashboard.managed",filter:JSON.stringify([value.session.session.id,date,limit])};
  try {
    const token=query.get("cursor"),cursor=token===null?null:parsePersonalFuelCursor(token,boundedCursorSecret(),scope);
    if(token!==null&&cursor===null)return error("INVALID_REQUEST",400);
    const page=await getManagedDashboard(policyPool(),{...posSession(value),businessDate:date,limit:Number(limit),...(cursor===null?{}:{afterId:cursor.lastId})});
    const items=await Promise.all(page.items.map(item=>withLedgerFuel(policyPool(),value.session.session.id,item,value.policy.supportGrantId??null)));
    return response({items,next_cursor:page.next_id===null?null:encodePersonalFuelCursor(boundedCursorSecret(),scope,{lastId:page.next_id,snapshot:null})});
  }catch(e){return failure(e);}
}
export async function locationSettings(request:Request,context:Params) {
  const value=await current(request);if(value instanceof Response)return value;
  const {locationId}=await context.params;
  if(uuidString(locationId)===null)return error("NOT_FOUND",404);
  if(new URL(request.url).searchParams.size!==0)return error("INVALID_REQUEST",400);
  try {
    if(request.method==="GET")return response(await getLocationSettings(policyPool(),{...posSession(value),locationId}));
    const key=posIdempotencyKey(request);
    if(key===null||!posJsonRequest(request))return error("INVALID_REQUEST",400);
    const command=parseLocationSettings(await readPosJson(request).catch(()=>null));
    if(command===null)return error("INVALID_REQUEST",400);
    return response(await updateLocationSettings(policyPool(),{...posSession(value),locationId,command,idempotencyKey:key}));
  }catch(e){return failure(e);}
}
export async function technicalDashboardGET(request:Request) {
  if(!requireSameOriginRead(request))return error("FORBIDDEN",403);
  // Technical metadata needs an actual session and current platform role,
  // independently of any expired/revoked selected business support context.
  const session=await auth.api.getSession({headers:await requestHeaders()}).catch(()=>undefined);
  if(session===undefined)return error("UNAVAILABLE",503);
  if(session===null||!isSessionValidAt(new Date(session.session.expiresAt),new Date()))return error("UNAUTHENTICATED",401);
  const limited=consumeBusinessReadRateLimit({actorUserId:session.user.id,tenantId:"platform",sessionId:session.session.id,
    supportGrantId:null,locationId:"platform.health",operation:"dashboard.read"});
  if(!limited.allowed)return error("RATE_LIMITED",429);
  if(new URL(request.url).searchParams.size!==0)return error("INVALID_REQUEST",400);
  try{return response(await getTechnicalDashboard(policyPool(),session.session.id));}catch(e){return failure(e);}
}
