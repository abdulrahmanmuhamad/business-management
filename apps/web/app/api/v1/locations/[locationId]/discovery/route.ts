import { databaseErrorCode, discoverLocationOptions } from "@bm/database";
import { requireSameOriginRead } from "../../../../../../lib/api-security";
import { discoveryCursor, discoveryPrivateHeaders, readLocationDiscovery } from "../../../../../../lib/discovery-api";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

export async function GET(request: Request,{params}:{params:Promise<{locationId:string}>}) {
  if(!requireSameOriginRead(request))return Response.json({error:"forbidden"},{status:403,headers:discoveryPrivateHeaders});
  const current=await authenticatedContext();
  if(current===null)return Response.json({error:"unauthenticated"},{status:401,headers:discoveryPrivateHeaders});
  const {locationId}=await params,input=readLocationDiscovery(request,current.session.session.id,locationId);
  if(input===null)return Response.json({error:"invalid_request"},{status:400,headers:discoveryPrivateHeaders});
  try {
    const page=await discoverLocationOptions(policyPool(),{sessionId:current.session.session.id,
      ...(current.policy.supportGrantId===undefined?{}:{supportGrantId:current.policy.supportGrantId}),locationId,...input});
    if(page===null)return Response.json({error:"not_found"},{status:404,headers:discoveryPrivateHeaders});
    return Response.json({items:page.items,next_cursor:discoveryCursor(current.session.session.id,locationId,input.kind,input.query,input.limit,page.nextKey)},
      {headers:discoveryPrivateHeaders});
  } catch(error) {
    const code=databaseErrorCode(error);
    return Response.json({error:code==="BM422"?"invalid_request":"forbidden"},{status:code==="BM422"?400:403,headers:discoveryPrivateHeaders});
  }
}
