import { largeAmountConfirmed } from "./operations-api";
import { randomUUID } from "node:crypto";
import { configureFuel, databaseErrorCode,databaseErrorConstraint, discoverFuel, getFuelWorksheet, mutateFuel, type FuelAction, type FuelCollection } from "@bm/database";
import { requireSameOrigin,requireSameOriginRead,uuidString } from "./api-security";
import { authenticatedContext,policyPool } from "./server-context";
import { posIdempotencyKey,posJsonRequest,readPosJson,posSession } from "./pos-api";
import { boundedCursorSecret,encodeBoundedCursor,parseBoundedCursor } from "./bounded-cursor";
import { fuelDate,parseFuelCommand,parseFuelConfiguration } from "./fuel-api";
import { consumeBusinessMutationRateLimit,consumeBusinessReadRateLimit } from "./business-rate-limit";

type Params={params:Promise<{locationId:string;contributionId?:string}>};
const headers={"cache-control":"no-store, private",pragma:"no-cache"};
const success=(value:unknown,status=200)=>Response.json(value,{status,headers});
const error=(code:string,status:number)=>success({code,request_id:randomUUID(),message:"The requested Fuel operation is unavailable."},status);
function failure(value:unknown){
  const code=databaseErrorCode(value);
  if(databaseErrorConstraint(value)==="fuel_idempotency_conflict")return error("IDEMPOTENCY_CONFLICT",409);
  if(["BM404","42501","23503"].includes(code))return error("NOT_FOUND",404);
  if(["BM409","40001","23505"].includes(code))return error("STATE_CONFLICT",409);
  if(["BM422","22003","22007","22P02","23514"].includes(code))return error("INVALID_FIELDS",422);
  return error("UNAVAILABLE",503);
}
async function current(request:Request){
  if(!(request.method==="GET"?requireSameOriginRead(request):requireSameOrigin(request)))return error("FORBIDDEN",403);
  const value=await authenticatedContext();
  if(value===null)return error("UNAUTHENTICATED",401);
  if(value.policy.tenantId===undefined)return error("NOT_FOUND",404);
  const limited=request.method==="GET"?consumeBusinessReadRateLimit({actorUserId:value.session.user.id,
    tenantId:value.policy.tenantId,sessionId:value.session.session.id,supportGrantId:value.policy.supportGrantId??null,
    locationId:new URL(request.url).pathname.split("/")[4]??"",operation:"operations.fuel.read"}):
    consumeBusinessMutationRateLimit({actorUserId:value.session.user.id,tenantId:value.policy.tenantId,operation:"operations.fuel.mutate"});
  if(!limited.allowed)return error("RATE_LIMITED",429);
  return value;
}

export function fuelMutation(action:FuelAction){return async(request:Request,context:Params)=>{
  const value=await current(request);if(value instanceof Response)return value;
  const {locationId,contributionId}=await context.params;
  if(uuidString(locationId)===null||(contributionId!==undefined&&uuidString(contributionId)===null))return error("NOT_FOUND",404);
  if(new URL(request.url).searchParams.size!==0||!posJsonRequest(request))return error("INVALID_REQUEST",400);
  const key=posIdempotencyKey(request),payload=parseFuelCommand(await readPosJson(request).catch(()=>null),action);
  if(key===null||payload===null)return error("INVALID_REQUEST",400);
  try{return success(await mutateFuel(policyPool(),{...posSession(value),enforceLargeAmountCap:true,...(largeAmountConfirmed(request,value.policy.membership?.role)?{largeAmountConfirmed:true}:{}),locationId,action,payload,idempotencyKey:key,
    ...(contributionId===undefined?{}:{recordId:contributionId})}),action==="create"?201:200);}catch(e){return failure(e);}
};}
export function fuelConfig(kind:"grade"|"tank"){return async(request:Request,context:Params)=>{
  const value=await current(request);if(value instanceof Response)return value;
  const {locationId}=await context.params;if(uuidString(locationId)===null)return error("NOT_FOUND",404);
  if(new URL(request.url).searchParams.size!==0||!posJsonRequest(request))return error("INVALID_REQUEST",400);
  const key=posIdempotencyKey(request),payload=parseFuelConfiguration(await readPosJson(request).catch(()=>null));
  if(key===null||payload===null||kind==="tank"&&payload.recordId===undefined&&payload.gradeId===undefined)return error("INVALID_REQUEST",400);
  try{return success(await configureFuel(policyPool(),{...posSession(value),locationId,kind,...payload,idempotencyKey:key}),201);}catch(e){return failure(e);}
};}
export async function fuelWorksheetGET(request:Request,context:Params){
  const value=await current(request);if(value instanceof Response)return value;
  const {locationId}=await context.params;const query=new URL(request.url).searchParams;
  if([...query.keys()].some(k=>!["business_date","grade_id","tank_id"].includes(k))||[...query.keys()].some(k=>query.getAll(k).length!==1))return error("INVALID_REQUEST",400);
  const businessDate=query.get("business_date"),gradeId=uuidString(query.get("grade_id")),tankId=uuidString(query.get("tank_id"));
  if(uuidString(locationId)===null||!fuelDate(businessDate)||gradeId===null||tankId===null)return error("INVALID_REQUEST",400);
  try{const result=await getFuelWorksheet(policyPool(),{...posSession(value),locationId,businessDate,gradeId,tankId});
    return result===null?error("NOT_FOUND",404):success(result);}catch(e){return failure(e);}
}
export function fuelDiscovery(collection:FuelCollection){return async(request:Request,context:Params)=>{
  const value=await current(request);if(value instanceof Response)return value;
  const {locationId,contributionId}=await context.params;const query=new URL(request.url).searchParams;
  if(uuidString(locationId)===null||(contributionId!==undefined&&uuidString(contributionId)===null))return error("NOT_FOUND",404);
  const allowed=collection==="configuration"||collection==="detail"?[]:collection==="worksheets"?["business_date","limit","cursor"]:
    collection==="contributions"?["worksheet_id","limit","cursor"]:["limit","cursor"];
  if([...query.keys()].some(k=>!allowed.includes(k))||[...query.keys()].some(k=>query.getAll(k).length!==1))return error("INVALID_REQUEST",400);
  const businessDate=query.get("business_date"),worksheetId=query.get("worksheet_id"),rawLimit=query.get("limit")??"50";
  if(!/^(?:[1-9][0-9]?|100)$/u.test(rawLimit)||(businessDate!==null&&!fuelDate(businessDate))||
    (worksheetId!==null&&uuidString(worksheetId)===null)||collection==="worksheets"&&businessDate===null||collection==="contributions"&&worksheetId===null)return error("INVALID_REQUEST",400);
  const scope={actorUserId:value.session.user.id,tenantId:value.policy.tenantId??"",locationId,supportGrantId:value.policy.supportGrantId??null,
    collection:`fuel.${collection}`,filter:JSON.stringify([value.session.session.id,businessDate,worksheetId,contributionId??null,rawLimit])};
  const token=query.get("cursor");
  try{
    const state=token===null?null:parseBoundedCursor(token,boundedCursorSecret(),scope);
    if(token!==null&&state===null)return error("INVALID_REQUEST",400);
    const snapshot=state?.snapshot===null||state===null?null:JSON.parse(state.snapshot) as {at:string;f:string;v?:number};
    const page=await discoverFuel(policyPool(),{...posSession(value),locationId,collection,limit:Number(rawLimit),
      ...(businessDate===null?{}:{businessDate}),...(worksheetId===null?{}:{worksheetId}),...(contributionId===undefined?{}:{contributionId}),
      ...(state===null?{}:{afterId:state.lastId}),...(snapshot===null?{}:{asOf:snapshot.at,authority:snapshot.f,...(snapshot.v==null?{}:{afterVersion:snapshot.v})})});
    if(collection==="detail")return success(page);
    const next=page.next===null?null:encodeBoundedCursor(boundedCursorSecret(),scope,{lastId:page.next,
      snapshot:JSON.stringify({at:page.as_of,f:page.authority,...(page.last_version===null?{}:{v:page.last_version})})});
    return success({items:page.items,next_cursor:next});
  }catch(e){return failure(e);}
};}
