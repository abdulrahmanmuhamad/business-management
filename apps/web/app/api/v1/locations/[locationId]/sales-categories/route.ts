import { listSalesCategories,mutateSalesCategory } from "@bm/database";
import { requireSameOrigin,requireSameOriginRead,strictObjectBody,uuidString,idempotencyKey } from "../../../../../../lib/api-security";
import { authenticatedContext,policyPool } from "../../../../../../lib/server-context";

const headers={"cache-control":"no-store, private",pragma:"no-cache"};
function error(status:number,message:string){return Response.json({error:message},{status,headers})}
export async function GET(request:Request,{params}:{params:Promise<{locationId:string}>}){
  if(!requireSameOriginRead(request))return error(403,"forbidden");const current=await authenticatedContext();if(!current)return error(401,"unauthenticated");
  const {locationId}=await params;if(!uuidString(locationId))return error(404,"not_found");
  try{return Response.json(await listSalesCategories(policyPool(),{sessionId:current.session.session.id,locationId}),{headers})}catch{return error(403,"forbidden")}
}
export async function POST(request:Request,{params}:{params:Promise<{locationId:string}>}){
  if(!requireSameOrigin(request))return error(403,"forbidden");const current=await authenticatedContext();if(!current)return error(401,"unauthenticated");
  const {locationId}=await params,key=idempotencyKey(request),body=strictObjectBody(await request.json().catch(()=>null),["label"]);
  if(!uuidString(locationId)||!key||typeof body?.label!=="string")return error(400,"invalid_request");
  try{return Response.json(await mutateSalesCategory(policyPool(),{sessionId:current.session.session.id,locationId,action:"create",label:body.label,idempotencyKey:key}),{status:201,headers})}catch{return error(403,"forbidden")}
}
