import { parseReconcileRequest } from './pnc-api';
import { randomUUID } from 'node:crypto';
import { enqueuePncReconciliation, readPncComparison, databaseErrorCode, type PncPage } from '@bm/database';
import { authenticatedContext, policyPool } from './server-context';
import { requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { posError, posSuccess, posSession, posIdempotencyKey, posJsonRequest, readPosJson } from './pos-api';
import { consumeBusinessReadRateLimit, consumeBusinessMutationRateLimit } from './business-rate-limit';
import { boundedCursorSecret } from './bounded-cursor';
import { encodePncCursor, parsePncCursor, type PncCursorScope } from './pnc-cursor';


type Kind='windows'|'window'|'overview'|'current'|'run'|'history'|'status'|'inputs'|'enqueue';
type Params={params:Promise<{locationId:string;windowId?:string;reconciliationId?:string;operationId?:string}>};
export async function pncComparisonRoute(request:Request,context:Params,kind:Kind){
 const read=request.method==='GET';
 if(!(read?requireSameOriginRead(request):requireSameOrigin(request)))return posError('FORBIDDEN',403,'Request origin is not authorized.');
 const current=await authenticatedContext();if(!current)return posError('UNAUTHENTICATED',401,'Authentication is required.');
 const params=await context.params,url=new URL(request.url),loc=params.locationId;
 if(!current.policy.tenantId||Object.values(params).some(v=>!uuidString(v)))return posError('NOT_FOUND',404,'PNC comparison is unavailable.');
 const paged=kind==='windows'||kind==='history';
 if([...url.searchParams.keys()].some(k=>!paged||!['limit','cursor'].includes(k)||url.searchParams.getAll(k).length!==1))return posError('INVALID_REQUEST',400,'Invalid comparison query.');
 const limit=Number(url.searchParams.get('limit')??25);
 if(!Number.isInteger(limit)||limit<1||limit>100)return posError('INVALID_REQUEST',400,'Invalid page limit.');
 const rate=read?consumeBusinessReadRateLimit({actorUserId:current.session.user.id,sessionId:current.session.session.id,tenantId:current.policy.tenantId,locationId:loc,supportGrantId:current.policy.supportGrantId??null,operation:'pnc.reconciliation.read'}):
 consumeBusinessMutationRateLimit({actorUserId:current.session.user.id,tenantId:current.policy.tenantId,operation:'pnc.reconciliation.mutate'});
 if(!rate.allowed)return posError('RATE_LIMITED',429,'Too many comparison requests.',{'retry-after':String(rate.retryAfterSeconds)});
 const base={...posSession(current),locationId:loc},recordId=params.windowId??params.reconciliationId??params.operationId;
 try{
  if(kind==='enqueue'){
   const key=posIdempotencyKey(request);if(!key||!posJsonRequest(request))return posError('INVALID_REQUEST',400,'A command key and JSON body are required.');
   const command=parseReconcileRequest(await readPosJson(request).catch(()=>null));
   if(!command||!params.windowId)return posError('INVALID_REQUEST',400,'Invalid comparison request.');
   const receipt=await enqueuePncReconciliation(policyPool(),{...base,windowId:params.windowId,command,idempotencyKey:key});
   return posSuccess({...receipt,state:'accepted',request_id:randomUUID()},202);
  }
  if(paged){
   const scope:PncCursorScope={actorUserId:current.session.user.id,sessionId:current.session.session.id,tenantId:current.policy.tenantId,locationId:loc,supportGrantId:current.policy.supportGrantId??null,kind:kind==='windows'?'windows':'comparison_history',recordId:recordId??null,limit};
   const secret=boundedCursorSecret(),token=url.searchParams.get('cursor'),cursor=token===null?null:parsePncCursor(token,secret,scope);
   if(token!==null&&!cursor)return posError('INVALID_REQUEST',400,'Invalid or expired comparison cursor. Refresh before continuing.');
   const page=await readPncComparison<PncPage>(policyPool(),{...base,kind,...(recordId?{recordId}:{}),limit,
    ...(cursor?{...(cursor.afterId?{afterId:cursor.afterId}:{}),...(cursor.afterVersion?{afterVersion:cursor.afterVersion}:{}),asOf:cursor.asOf,authority:cursor.authority}:{})});
   const next=page.next_id===null&&page.next_version===null?null:encodePncCursor(secret,scope,{afterId:page.next_id,afterVersion:page.next_version,asOf:page.as_of,authority:page.authority});
   return posSuccess({items:page.items,next_cursor:next});
  }
  return posSuccess(await readPncComparison(policyPool(),{...base,kind,...(recordId?{recordId}:{})}));
 }catch(error){
  const code=databaseErrorCode(error);
  if(code==='BM404'||code==='BM403'||code==='42501')return posError('NOT_FOUND',404,'PNC comparison is unavailable under current access.');
  if(code==='23505')return posError('IDEMPOTENCY_CONFLICT',409,'Command key conflicts with another request.');
  if(['BM409','40001','55000'].includes(code??''))return posError('STATE_CONFLICT',409,'PNC inputs changed. Refresh before continuing.');
  if(['BM422','22023','22P02','22003'].includes(code??''))return posError('INVALID_FIELDS',422,'PNC comparison inputs are invalid.');
  return posError('UNAVAILABLE',503,'PNC comparison is unavailable. Retry the same request.');
 }
}
