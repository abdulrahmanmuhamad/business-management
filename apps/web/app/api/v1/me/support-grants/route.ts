import { listOwnSupportGrants } from "@bm/database";
import { requireSameOriginRead } from "../../../../../lib/api-security";
import { authenticatedContext,policyPool } from "../../../../../lib/server-context";
export async function GET(request:Request){if(!requireSameOriginRead(request))return Response.json({error:"forbidden"},{status:403});const current=await authenticatedContext();if(!current)return Response.json({error:"unauthenticated"},{status:401});try{return Response.json(await listOwnSupportGrants(policyPool(),{sessionId:current.session.session.id}),{headers:{"cache-control":"no-store, private"}})}catch{return Response.json({error:"forbidden"},{status:403})}}
