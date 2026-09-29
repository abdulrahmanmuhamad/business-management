import { createLegalEntity, listLegalEntities } from "@bm/database";
import { commandErrorResponse, idempotencyKey, requireSameOrigin, strictObjectBody } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";

export async function GET() {
  const current=await authenticatedContext();
  if(current===null)return Response.json({error:"unauthenticated"},{status:401});
  try{return Response.json(await listLegalEntities(policyPool(),{sessionId:current.session.session.id}));}
  catch(error){return commandErrorResponse(error);}
}

export async function POST(request:Request){
  if(!requireSameOrigin(request))return Response.json({error:"forbidden"},{status:403});
  const current=await authenticatedContext();
  if(current===null)return Response.json({error:"unauthenticated"},{status:401});
  const key=idempotencyKey(request),body=strictObjectBody(await request.json().catch(()=>null),["name"]);
  if(key===null||body===null||typeof body.name!=="string")return Response.json({error:"invalid_request"},{status:400});
  try{return Response.json(await createLegalEntity(policyPool(),{sessionId:current.session.session.id,name:body.name,idempotencyKey:key}));}
  catch(error){return commandErrorResponse(error);}
}
