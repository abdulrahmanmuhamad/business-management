import { getSalesCategoryHistory,mutateSalesCategory } from "@bm/database";
import { requireSameOrigin,requireSameOriginRead,strictObjectBody,uuidString,idempotencyKey } from "../../../../../../../lib/api-security";
import { authenticatedContext,policyPool } from "../../../../../../../lib/server-context";
const headers={"cache-control":"no-store, private",pragma:"no-cache"};
function error(status:number,message:string){return Response.json({error:message},{status,headers})}
export async function GET(request:Request,{params}:{params:Promise<{locationId:string;categoryId:string}>}){
 if(!requireSameOriginRead(request))return error(403,"forbidden");const current=await authenticatedContext();if(!current)return error(401,"unauthenticated");const value=await params;
 if(!uuidString(value.locationId)||!uuidString(value.categoryId))return error(404,"not_found");
 try{return Response.json(await getSalesCategoryHistory(policyPool(),{sessionId:current.session.session.id,...value}),{headers})}catch{return error(403,"forbidden")}
}
export async function PATCH(request:Request,{params}:{params:Promise<{locationId:string;categoryId:string}>}){
 if(!requireSameOrigin(request))return error(403,"forbidden");const current=await authenticatedContext();if(!current)return error(401,"unauthenticated");const value=await params,key=idempotencyKey(request);
 const body=strictObjectBody(await request.json().catch(()=>null),["action","label","available","expected_version"]);
 if(!uuidString(value.locationId)||!uuidString(value.categoryId)||!key||!body||!["rename","activate","deactivate","availability"].includes(String(body.action))||!Number.isSafeInteger(body.expected_version))return error(400,"invalid_request");
 try{return Response.json(await mutateSalesCategory(policyPool(),{sessionId:current.session.session.id,...value,action:body.action as "rename"|"activate"|"deactivate"|"availability",...(typeof body.label==="string"?{label:body.label}:{}),...(typeof body.available==="boolean"?{available:body.available}:{}),expectedVersion:Number(body.expected_version),idempotencyKey:key}),{headers})}catch{return error(409,"state_conflict")}
}
