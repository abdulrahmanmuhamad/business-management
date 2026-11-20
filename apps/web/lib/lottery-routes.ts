import { monthClosedResponse } from "./month-closed";
import { largeAmountConfirmed } from "./operations-api";
import { randomUUID } from "node:crypto";
import { configureLottery, databaseErrorCode, databaseErrorConstraint, discoverLottery, getLotteryDay, mutateLottery, type LotteryAction } from "@bm/database";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { authenticatedContext, policyPool } from "./server-context";
import { posIdempotencyKey, posJsonRequest, readPosJson, posSession } from "./pos-api";
import { boundedCursorSecret } from "./bounded-cursor";
import { encodePersonalFuelCursor, parsePersonalFuelCursor } from "./personal-fuel-cursor";
import { fuelDate } from "./fuel-api";
import { parseLotteryCommand } from "./lottery-api";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";

type Params = {params:Promise<{locationId?:string;contributionId?:string}>};
const headers = {"cache-control":"no-store, private",pragma:"no-cache"};
const response = (value:unknown,status=200)=>Response.json(value,{status,headers});
const error = (code:string,status:number)=>response({code,request_id:randomUUID(),message:"The requested Lottery operation is unavailable."},status);
function failure(e:unknown) {
  const monthClosed = monthClosedResponse(e); if (monthClosed) return monthClosed;
  const code=databaseErrorCode(e);
  if(databaseErrorConstraint(e)==="lottery_idempotency_conflict")return error("IDEMPOTENCY_CONFLICT",409);
  if(["BM404","42501","23503"].includes(code))return error("NOT_FOUND",404);
  if(["BM409","23505","40001"].includes(code))return error("STATE_CONFLICT",409);
  if(["BM422","22003","22007","22P02","23514"].includes(code))return error("INVALID_FIELDS",422);
  return error("UNAVAILABLE",503);
}
async function current(request:Request) {
  if(!(request.method==="GET"?requireSameOriginRead(request):requireSameOrigin(request)))return error("FORBIDDEN",403);
  const value=await authenticatedContext();
  if(value===null)return error("UNAUTHENTICATED",401);
  if(value.policy.tenantId===undefined)return error("NOT_FOUND",404);
  const limited=request.method==="GET"?consumeBusinessReadRateLimit({actorUserId:value.session.user.id,
    tenantId:value.policy.tenantId,sessionId:value.session.session.id,supportGrantId:value.policy.supportGrantId??null,
    locationId:new URL(request.url).pathname.split("/")[4]??"me",operation:"operations.lottery.read"}):
    consumeBusinessMutationRateLimit({actorUserId:value.session.user.id,tenantId:value.policy.tenantId,operation:"operations.lottery.mutate"});
  return limited.allowed?value:error("RATE_LIMITED",429);
}
export function lotteryMutation(action:LotteryAction) {return async(request:Request,context:Params)=>{
  const value=await current(request);if(value instanceof Response)return value;
  const {locationId,contributionId}=await context.params;
  if(uuidString(locationId??null)===null||contributionId!==undefined&&uuidString(contributionId)===null)return error("NOT_FOUND",404);
  if(new URL(request.url).searchParams.size!==0||!posJsonRequest(request))return error("INVALID_REQUEST",400);
  const key=posIdempotencyKey(request),payload=parseLotteryCommand(await readPosJson(request).catch(()=>null),action);
  if(key===null||payload===null)return error("INVALID_REQUEST",400);
  try{return response(await mutateLottery(policyPool(),{...posSession(value),enforceLargeAmountCap:true,...(largeAmountConfirmed(request,value.policy.membership?.role)?{largeAmountConfirmed:true}:{}),locationId:(locationId??""),action,payload,idempotencyKey:key,
    ...(contributionId===undefined?{}:{recordId:contributionId})}),action==="create"?201:200);}catch(e){return failure(e);}
};}
export async function lotteryDayGET(request:Request,context:Params) {
  const value=await current(request);if(value instanceof Response)return value;
  const {locationId}=await context.params,query=new URL(request.url).searchParams;
  const date=query.get("business_date");
  if(uuidString(locationId??null)===null||query.size!==1||!fuelDate(date))return error("INVALID_REQUEST",400);
  try{return response(await getLotteryDay(policyPool(),{...posSession(value),locationId:(locationId??""),businessDate:date}));}catch(e){return failure(e);}
}
export async function lotterySettings(request:Request,context:Params) {
  const value=await current(request);if(value instanceof Response)return value;
  const {locationId}=await context.params;
  if(uuidString(locationId??null)===null)return error("NOT_FOUND",404);
  if(new URL(request.url).searchParams.size!==0)return error("INVALID_REQUEST",400);
  if(request.method==="GET") {
    try{return response(await configureLottery(policyPool(),{...posSession(value),locationId:(locationId??"")}));}catch(e){return failure(e);}
  }
  const key=posIdempotencyKey(request);
  if(!posJsonRequest(request)||key===null)return error("INVALID_REQUEST",400);
  const p=await readPosJson(request).catch(()=>null) as Record<string,unknown>|null;
  if(p===null||Array.isArray(p)||Object.keys(p).length!==2||Object.keys(p).some(k=>!["enabled","expected_version"].includes(k))||
    typeof p.enabled!=="boolean"||!Number.isSafeInteger(p.expected_version)||Number(p.expected_version)<0)return error("INVALID_REQUEST",400);
  try{return response(await configureLottery(policyPool(),{...posSession(value),locationId:(locationId??""),enabled:p.enabled,
    expectedVersion:Number(p.expected_version),idempotencyKey:key}));}catch(e){return failure(e);}
}
export function lotteryDiscovery(collection:"contributions"|"detail"|"revisions",personal=false) {return async(request:Request,context:Params)=>{
  const value=await current(request);if(value instanceof Response)return value;
  if(personal&&(value.policy.membership===undefined||value.policy.supportGrantId!==undefined))return error("NOT_FOUND",404);
  const {locationId,contributionId}=(await context.params)??{};
  if(!personal&&uuidString(locationId??null)===null||collection!=="contributions"&&uuidString(contributionId??null)===null)return error("NOT_FOUND",404);
  const query=new URL(request.url).searchParams;
  if([...query.keys()].some(k=>!(collection==="detail"?[]:["limit","cursor"]).includes(k)||query.getAll(k).length!==1))return error("INVALID_REQUEST",400);
  const rawLimit=query.get("limit")??"25";
  if(!/^(?:[1-9][0-9]?|100)$/u.test(rawLimit))return error("INVALID_REQUEST",400);
  const scope={actorUserId:value.session.user.id,tenantId:(value.policy.tenantId??""),locationId:personal?"me":(locationId??""),
    supportGrantId:value.policy.supportGrantId??null,collection:`${personal?"personal.":""}lottery.${collection}`,
    filter:JSON.stringify([value.session.session.id,contributionId??null,rawLimit])};
  try {
    const token=query.get("cursor"),state=token===null?null:parsePersonalFuelCursor(token,boundedCursorSecret(),scope);
    if(token!==null&&state===null)return error("INVALID_REQUEST",400);
    const snapshot=state?.snapshot==null?null:JSON.parse(state.snapshot) as {at:string;f:string;v:number|null;h:number|null};
    const page=await discoverLottery(policyPool(),{...posSession(value),personal,collection,limit:Number(rawLimit),
      ...(personal?{}:{locationId:(locationId??"")}),...(contributionId===undefined?{}:{contributionId}),
      ...(state===null?{}:{afterId:state.lastId}),...(snapshot===null?{}:{asOf:snapshot.at,authority:snapshot.f,
        ...(snapshot.v===null?{}:{afterVersion:snapshot.v}),...(snapshot.h===null?{}:{headVersion:snapshot.h})})});
    if(collection==="detail")return response(page);
    const next=page.next===null?null:encodePersonalFuelCursor(boundedCursorSecret(),scope,{lastId:page.next,
      snapshot:JSON.stringify({at:page.as_of,f:page.authority,v:page.last_version,h:page.head_version})});
    return response({items:page.items,next_cursor:next});
  }catch(e){return failure(e);}
};}
