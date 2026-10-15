import { randomUUID } from 'node:crypto';
import { capturePncOperation, discoverPnc, getPncOperationStatus, resolveAndPostPncCandidate, databaseErrorCode, type PncPage } from '@bm/database';
import { requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { authenticatedContext, policyPool } from './server-context';
import { posError, posSuccess, posIdempotencyKey, posJsonRequest, readPosJson, posSession } from './pos-api';
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from './business-rate-limit';
import { parsePncSubmission, parsePncResolution } from './pnc-api';
type Params={params:Promise<{locationId?:string;candidateId?:string;reportId?:string;operationId?:string}>};
function failure(error:unknown, read:boolean) {
 const code=databaseErrorCode(error);
 if(code==='BM403'||code==='BM404')return posError(read?'NOT_FOUND':'FORBIDDEN',read?404:403,'PNC scope is unavailable under current access.');
 if(['BM409','40001','55000'].includes(code??''))return posError('STATE_CONFLICT',409,'PNC state changed. Refresh before continuing.');
 if(code==='23505')return posError('IDEMPOTENCY_CONFLICT',409,'Command key conflicts with another request.');
 if(['BM422','22023','22003','22007','22008','23514'].includes(code??''))return posError('INVALID_FIELDS',422,'PNC source fields are invalid.');
 return posError('UNAVAILABLE',503,'PNC processing is unavailable. Retry the same request.');
}
export async function pncRoute(request:Request, context:Params, kind:'capture'|'resolve'|'candidates'|'candidate'|'report'|'history'|'report_history'|'status'|'candidate_status') {
 const read=request.method==='GET';
 if(!(read?requireSameOriginRead(request):requireSameOrigin(request)))return posError('FORBIDDEN',403,'Request origin is not authorized.');
 const current=await authenticatedContext();
 if(!current)return posError('UNAUTHENTICATED',401,'Authentication is required.');
 const params=await context.params,url=new URL(request.url);
 const loc=params.locationId??url.searchParams.get('location_id');
 if(!current.policy.tenantId||!loc||!uuidString(loc)||Object.values(params).some(v=>!uuidString(v)))return posError('NOT_FOUND',404,'PNC scope was not found.');
 const allowed=kind==='status'?['location_id']:['candidates','history','report_history'].includes(kind)?['limit','cursor']:[];
 if([...url.searchParams.keys()].some(k=>!allowed.includes(k)||url.searchParams.getAll(k).length!==1))return posError('INVALID_REQUEST',400,'Invalid PNC query.');
 const limit=Number(url.searchParams.get('limit')??50);
 if(!Number.isInteger(limit)||limit<1||limit>100)return posError('INVALID_REQUEST',400,'Invalid page limit.');
 const rate=read?consumeBusinessReadRateLimit({actorUserId:current.session.user.id,tenantId:current.policy.tenantId,sessionId:current.session.session.id,supportGrantId:current.policy.supportGrantId??null,locationId:loc,operation:'ingestion.pnc.read'}):consumeBusinessMutationRateLimit({actorUserId:current.session.user.id,tenantId:current.policy.tenantId,operation:'ingestion.pnc.mutate'});
 if(!rate.allowed)return posError('RATE_LIMITED',429,'Too many PNC requests.',{'retry-after':String(rate.retryAfterSeconds)});
 const base={...posSession(current),locationId:loc};
 try {
 if(kind==='candidate_status')return posSuccess(await getPncOperationStatus(policyPool(),{...base,candidateId:params.candidateId as string}));
 if(kind==='status')return posSuccess(await getPncOperationStatus(policyPool(),{...base,operationId:params.operationId as string}));
 if(kind==='capture'||kind==='resolve') {
 const key=posIdempotencyKey(request);if(!key||!posJsonRequest(request))return posError('INVALID_REQUEST',400,'A command key and JSON body are required.');
 const raw=await readPosJson(request).catch(()=>null);
 if(kind==='capture'){
 const parsed=parsePncSubmission(raw);if(!parsed)return posError('INVALID_REQUEST',400,'Invalid PNC submission.');
 const op=await capturePncOperation(policyPool(),{...base,...parsed,idempotencyKey:key});
 return posSuccess({operation_id:op.operation_id,state:'accepted',request_id:randomUUID()},202);
 }
 const parsed=parsePncResolution(raw);if(!parsed||!params.candidateId)return posError('INVALID_REQUEST',400,'Source fields and field evidence are required.');
 return posSuccess(await resolveAndPostPncCandidate(policyPool(),{...base,...parsed,candidateId:params.candidateId,idempotencyKey:key}));
 }
 if(['candidates','history','report_history'].includes(kind)){
 let cursor:Record<string,unknown>|undefined;
 const token=url.searchParams.get('cursor');if(token){try{if(token.length>2000)throw Error();cursor=JSON.parse(Buffer.from(token,'base64url').toString('utf8'));if(cursor?.location!==loc||cursor?.session!==current.session.session.id||cursor?.tenant!==current.policy.tenantId||cursor?.limit!==limit||cursor?.kind!==kind||cursor?.record!==(params.candidateId??params.reportId??null)||typeof cursor?.authority!=='string'||typeof cursor?.asOf!=='string'||(cursor?.afterId!==null && (typeof cursor?.afterId!=='string'||!uuidString(cursor.afterId))) || (cursor?.afterVersion!==null && (!Number.isSafeInteger(cursor?.afterVersion)||Number(cursor?.afterVersion)<1)))throw Error();}catch{return posError('INVALID_REQUEST',400,'Invalid PNC cursor.');}}
 const page=await discoverPnc(policyPool(),{...base,collection:kind==='history'?'candidate_history':kind==='report_history'?'report_history':'candidates',...(params.candidateId??params.reportId?{recordId:(params.candidateId??params.reportId) as string}:{}),limit,...(cursor?{...(cursor.afterId===null?{}:{afterId:String(cursor.afterId)}),...(cursor.afterVersion===null?{}:{afterVersion:Number(cursor.afterVersion)}),asOf:String(cursor.asOf),authority:String(cursor.authority)}:{})}) as PncPage;
 const next=page.next_id===null&&page.next_version===null?null:Buffer.from(JSON.stringify({kind,record:params.candidateId??params.reportId??null,location:loc,session:current.session.session.id,tenant:current.policy.tenantId,limit,afterId:page.next_id,afterVersion:page.next_version,asOf:page.as_of,authority:page.authority})).toString('base64url');
 return posSuccess({items:page.items,next_cursor:next});
 }
 return posSuccess(await discoverPnc(policyPool(),{...base,collection:kind==='history'?'candidate_history':kind==='report_history'?'report_history':kind,recordId:(params.candidateId??params.reportId) as string}));
 }catch(error){return failure(error,read);}
}
