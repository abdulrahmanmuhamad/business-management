import { createHash,createHmac } from "node:crypto";
import { createSupportInvitation,findVerifiedAdministrator,listSupportInvitations } from "@bm/database";
import { requireSameOrigin,requireSameOriginRead,strictObjectBody,idempotencyKey,stringArray,uuidString } from "../../../../lib/api-security";
import { authenticatedContext,policyPool } from "../../../../lib/server-context";
const headers={"cache-control":"no-store, private",pragma:"no-cache"};
function error(status:number,message:string){return Response.json({error:message},{status,headers})}
export async function GET(request:Request){if(!requireSameOriginRead(request))return error(403,"forbidden");const current=await authenticatedContext();if(!current)return error(401,"unauthenticated");
 const email=new URL(request.url).searchParams.get("email");try{if(email!==null)return Response.json({item:await findVerifiedAdministrator(policyPool(),{sessionId:current.session.session.id,email})},{headers});return Response.json(await listSupportInvitations(policyPool(),{sessionId:current.session.session.id}),{headers})}catch{return error(403,"forbidden")}}
export async function POST(request:Request){if(!requireSameOrigin(request))return error(403,"forbidden");const current=await authenticatedContext();if(!current)return error(401,"unauthenticated");const key=idempotencyKey(request);
 const body=strictObjectBody(await request.json().catch(()=>null),["administrator_id","location_ids","mode","record_types","actions","fields","starts_at","ends_at","notes"]);
 const locations=stringArray(body?.location_ids),records=stringArray(body?.record_types),actions=stringArray(body?.actions),fields=stringArray(body?.fields);
 if(!key||!body||!uuidString(body.administrator_id)||!locations?.every(Boolean)||!locations.every(id=>uuidString(id)!==null)||!records||!actions||!fields||!['READ_ONLY','FULL'].includes(String(body.mode))||typeof body.starts_at!=="string"||typeof body.ends_at!=="string")return error(400,"invalid_request");
 const signingSecret=process.env.BETTER_AUTH_SECRET;if(!signingSecret)return error(503,"unavailable");
 const secret=createHmac("sha256",signingSecret).update(`${current.session.session.id}:${key}`).digest("base64url"),tokenHash=createHash("sha256").update(secret).digest();
 try{const result=await createSupportInvitation(policyPool(),{sessionId:current.session.session.id,administratorId:String(body.administrator_id),locationIds:locations,mode:body.mode as "READ_ONLY"|"FULL",recordTypes:records as never,actions:actions as never,fields,startsAt:body.starts_at,endsAt:body.ends_at,...(typeof body.notes==="string"?{notes:body.notes}:{}),tokenHash,idempotencyKey:key});
 const url=new URL(`/support-invitation/${result.id}`,request.url);url.hash=`token=${secret}`;return Response.json({...result,redeem_url:url.toString()},{status:201,headers})}catch{return error(403,"forbidden")}}
