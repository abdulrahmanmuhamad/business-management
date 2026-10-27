import {randomUUID} from 'node:crypto';
import {databaseErrorCode,requestOperationalReport,readOperationalReport,type OperationalReportRequest} from '@bm/database';
import {authenticatedContext,policyPool} from './server-context';
import {requireSameOrigin,requireSameOriginRead,uuidString} from './api-security';
import {posSession,posIdempotencyKey,posJsonRequest,readPosJson} from './pos-api';
import {boundedCursorSecret} from './bounded-cursor';
import {encodeReportCursor,parseReportCursor} from './report-cursor';
import {consumeBusinessReadRateLimit,consumeBusinessMutationRateLimit} from './business-rate-limit';

const headers={'cache-control':'no-store, private',pragma:'no-cache'};
const response=(data:unknown,status=200)=>Response.json(data,{status,headers});
export const reportError=(code:string,status:number)=>response({code,request_id:randomUUID(),message:'The requested report is unavailable.'},status);
const error=reportError;
export function reportFailure(e:unknown){const c=databaseErrorCode(e);return ['BM404','42501','23503'].includes(c)?error('NOT_FOUND',404):['BM409','23505','40001','40P01'].includes(c)?error('STATE_CONFLICT',409):['BM422','22P02','22003','22007','22008'].includes(c)?error('INVALID_FIELDS',422):error('UNAVAILABLE',503);}
const failure=reportFailure;
export async function reportContext(request:Request){
 if(!(request.method==='GET'?requireSameOriginRead(request):requireSameOrigin(request)))return error('FORBIDDEN',403);
 const c=await authenticatedContext().catch(()=>undefined);
 if(c===undefined)return error('UNAVAILABLE',503);if(c===null)return error('UNAUTHENTICATED',401);
 const scope={actorUserId:c.session.user.id,tenantId:c.policy.tenantId??'platform'};
 const rate=request.method==='GET'?consumeBusinessReadRateLimit({...scope,sessionId:c.session.session.id,supportGrantId:c.policy.supportGrantId??null,locationId:'reports',operation:'reports.read'}):consumeBusinessMutationRateLimit({...scope,operation:'reports.request'});
 return rate.allowed?c:error('RATE_LIMITED',429);
}
const current=reportContext;
export async function reportPOST(request:Request){
 const c=await current(request);if(c instanceof Response)return c;
 const key=posIdempotencyKey(request);
 if(key===null||!posJsonRequest(request)||new URL(request.url).searchParams.size)return error('INVALID_REQUEST',400);
 const body=await readPosJson(request).catch(()=>null);
 if(body===null||typeof body!=='object'||Array.isArray(body))return error('INVALID_REQUEST',400);
 try{return response(await requestOperationalReport(policyPool(),{...posSession(c),command:body as OperationalReportRequest,idempotencyKey:key}),202);}catch(e){return failure(e);}
}
export async function reportGET(request:Request,context:{params:Promise<{reportId:string}>},kind:'report'|'status'|'rows'|'inputs'='report'){
 const c=await current(request);if(c instanceof Response)return c;
 const {reportId}=await context.params;if(uuidString(reportId)===null)return error('NOT_FOUND',404);
 const q=new URL(request.url).searchParams;
 if(kind==='report'||kind==='status'){
  if(q.size)return error('INVALID_REQUEST',400);
  try{return response(await readOperationalReport(policyPool(),{...posSession(c),kind,id:reportId}));}catch(e){return failure(e);}
 }
 const limit=q.get('limit')??'50';
 if(!/^(?:[1-9]|[1-9][0-9]|100)$/u.test(limit)||[...q.keys()].some(k=>!['limit','cursor'].includes(k)||q.getAll(k).length!==1))return error('INVALID_REQUEST',400);
 const scope=JSON.stringify([c.session.user.id,c.policy.tenantId??'',reportId,c.policy.supportGrantId??null,kind,c.session.session.id,limit]);
 try{
  const token=q.get('cursor'),cursor=token===null?null:parseReportCursor(token,boundedCursorSecret(),scope);
  if(token!==null&&cursor===null)return error('INVALID_REQUEST',400);
  const page=await readOperationalReport<{report_id:string;items:unknown[];next_ordinal:string|null}>(policyPool(),{...posSession(c),kind,id:reportId,limit:Number(limit),...(cursor===null?{}:{afterOrdinal:cursor.afterOrdinal})});
  return response({report_id:page.report_id,items:page.items,next_cursor:page.next_ordinal===null?null:encodeReportCursor(boundedCursorSecret(),scope,{afterOrdinal:page.next_ordinal,expiresAt:cursor?.expiresAt??Date.now()+15*60*1000})});
 }catch(e){return failure(e);}
}
