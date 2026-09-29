import { createLocation } from "@bm/database";
import { commandErrorResponse, idempotencyKey, requireSameOrigin, strictObjectBody, uuidString } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";

export async function POST(request:Request){
  if(!requireSameOrigin(request))return Response.json({error:"forbidden"},{status:403});
  const current=await authenticatedContext();
  if(current===null)return Response.json({error:"unauthenticated"},{status:401});
  const key=idempotencyKey(request),body=strictObjectBody(await request.json().catch(()=>null),
    ["legal_entity_id","name","type","timezone","business_day_cutoff","currency","pnc_reporting_policy"]);
  const policy=strictObjectBody(body?.pnc_reporting_policy,["cutoff_local_time","tolerance_minor_units","effective_from"]);
  const legalEntityId=uuidString(body?.legal_entity_id);
  if(key===null||body===null||policy===null||legalEntityId===null||typeof body.name!=="string"||
    !["gas_station","restaurant"].includes(String(body.type))||typeof body.timezone!=="string"||
    typeof body.business_day_cutoff!=="string"||typeof body.currency!=="string"||
    typeof policy.cutoff_local_time!=="string"||policy.tolerance_minor_units!=="0"||typeof policy.effective_from!=="string"){
    return Response.json({error:"invalid_request"},{status:400});
  }
  try{return Response.json(await createLocation(policyPool(),{
    sessionId:current.session.session.id,legalEntityId,name:body.name,type:body.type as "gas_station"|"restaurant",
    timezone:body.timezone,businessDayCutoff:body.business_day_cutoff,currency:body.currency,
    pncReportingPolicy:{cutoffLocalTime:policy.cutoff_local_time,toleranceMinorUnits:"0",effectiveFrom:policy.effective_from},
    idempotencyKey:key
  }));}catch(error){return commandErrorResponse(error);}
}
