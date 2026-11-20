import { monthClosedResponse } from "./month-closed";
import { randomUUID } from 'node:crypto';
import { capturePncOperation, discoverPnc, getPncOperationStatus, resolveAndPostPncCandidate, pncSiteSettings, databaseErrorCode, type PncPage } from '@bm/database';
import { requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { authenticatedContext, policyPool } from './server-context';
import { posError, posSuccess, posIdempotencyKey, posJsonRequest, readPosJson, posSession } from './pos-api';
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from './business-rate-limit';
import { parsePncSubmission, parsePncResolution } from './pnc-api';
import { boundedCursorSecret } from './bounded-cursor';
import { encodePncCursor, parsePncCursor, type PncCursorScope } from './pnc-cursor';
type Params={params:Promise<{locationId?:string;candidateId?:string;reportId?:string;operationId?:string}>};
function failure(error:unknown, read:boolean) {
  const monthClosed = monthClosedResponse(error); if (monthClosed) return monthClosed;
 const code=databaseErrorCode(error);
 if(code==='BM403'||code==='BM404')return posError(read?'NOT_FOUND':'FORBIDDEN',read?404:403,'PNC scope is unavailable under current access.');
 if(['BM409','40001','55000'].includes(code??''))return posError('STATE_CONFLICT',409,'PNC state changed. Refresh before continuing.');
 if(code==='23505')return posError('IDEMPOTENCY_CONFLICT',409,'Command key conflicts with another request.');
 if(['BM422','22023','22003','22007','22008','23514'].includes(code??''))return posError('INVALID_FIELDS',422,'PNC source fields are invalid.');
 return posError('UNAVAILABLE',503,'PNC processing is unavailable. Retry the same request.');
}
export async function pncRoute(request:Request, context:Params, kind:'capture'|'resolve'|'candidates'|'candidate'|'report'|'history'|'report_history'|'status'|'candidate_status'|'settings') {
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
 if(kind==='settings'){
  if(read)return posSuccess(await pncSiteSettings(policyPool(),base));
  const key=posIdempotencyKey(request);if(!key||!posJsonRequest(request))return posError('INVALID_REQUEST',400,'A command key and JSON body are required.');
  const raw=await readPosJson(request).catch(()=>null);
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return posError('INVALID_REQUEST',400,'Invalid PNC settings.');
  const v=raw as Record<string,unknown>;
  if(Object.keys(v).some(k=>!['expected_version','site_name','safe_serial','mapping_evidence_id','mapping_evidence_version','approval_note'].includes(k))||
    !Number.isInteger(v.expected_version)||Number(v.expected_version)<0||!Number.isInteger(v.mapping_evidence_version)||Number(v.mapping_evidence_version)<1||
    typeof v.site_name!=='string'||!v.site_name.trim()||v.site_name.length>200||
    !(v.safe_serial===null||typeof v.safe_serial==='string'&&v.safe_serial.length<=200)||
    typeof v.mapping_evidence_id!=='string'||!uuidString(v.mapping_evidence_id)||typeof v.approval_note!=='string'||!v.approval_note.trim()||v.approval_note.length>2000)
    return posError('INVALID_REQUEST',400,'Invalid PNC settings.');
  return posSuccess(await pncSiteSettings(policyPool(),{...base,command:{expected_version:Number(v.expected_version),site_name:v.site_name,
    safe_serial:v.safe_serial as string|null,mapping_evidence_id:v.mapping_evidence_id,mapping_evidence_version:Number(v.mapping_evidence_version),approval_note:v.approval_note,idempotency_key:key}}));
 }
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
 const scope:PncCursorScope={actorUserId:current.session.user.id,sessionId:current.session.session.id,tenantId:current.policy.tenantId,locationId:loc,supportGrantId:current.policy.supportGrantId??null,kind:kind as PncCursorScope['kind'],recordId:params.candidateId??params.reportId??null,limit};
 const token=url.searchParams.get('cursor'),secret=boundedCursorSecret();
 const cursor=token===null?null:parsePncCursor(token,secret,scope);
 if(token!==null&&!cursor)return posError('INVALID_REQUEST',400,'Invalid or expired PNC cursor. Refresh before continuing.');
 const page=await discoverPnc(policyPool(),{...base,collection:kind==='history'?'candidate_history':kind==='report_history'?'report_history':'candidates',...(params.candidateId??params.reportId?{recordId:(params.candidateId??params.reportId) as string}:{}),limit,...(cursor?{...(cursor.afterId===null?{}:{afterId:String(cursor.afterId)}),...(cursor.afterVersion===null?{}:{afterVersion:Number(cursor.afterVersion)}),asOf:String(cursor.asOf),authority:String(cursor.authority)}:{})}) as PncPage;
 const next=page.next_id===null&&page.next_version===null?null:encodePncCursor(secret,scope,{afterId:page.next_id,afterVersion:page.next_version,asOf:page.as_of,authority:page.authority});
 return posSuccess({items:page.items,next_cursor:next});
 }
 return posSuccess(await discoverPnc(policyPool(),{...base,collection:kind==='history'?'candidate_history':kind==='report_history'?'report_history':kind,recordId:(params.candidateId??params.reportId) as string}));
 }catch(error){return failure(error,read);}
}
