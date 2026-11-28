import {randomUUID} from 'node:crypto';
import {databaseErrorCode,readDeliveryChannels,readDeliveryStatus,listNotificationPage,markNotifications,readUnreadNotificationCount,personalNotification,notificationPreferences,notificationSubscription,type NotificationDetail} from '@bm/database';
import {authenticatedContext,policyPool} from './server-context';
import {requireSameOrigin,requireSameOriginRead,uuidString} from './api-security';
import {posJsonRequest,posIdempotencyKey,readPosJson} from './pos-api';
import {boundedCursorSecret,encodeBoundedCursor,parseBoundedCursor} from './bounded-cursor';
import {consumeBusinessReadRateLimit,consumeBusinessMutationRateLimit} from './business-rate-limit';

const headers={'cache-control':'no-store, private',pragma:'no-cache'};
const response=(value:unknown,status=200)=>Response.json(value,{status,headers});
const error=(code:string,status:number)=>response({code,request_id:randomUUID(),message:'Notifications are unavailable. Please retry.'},status);
function failure(e:unknown){const code=databaseErrorCode(e);return ['BM404','42501','23503'].includes(code)?error('NOT_FOUND',404):['BM409','23505','40001','40P01'].includes(code)?error('STATE_CONFLICT',409):['BM422','22P02','23514','22003'].includes(code)?error('INVALID_FIELDS',422):error('UNAVAILABLE',503);}
async function current(request:Request){
  if(!(request.method==='GET'?requireSameOriginRead(request):requireSameOrigin(request)))return error('FORBIDDEN',403);
  const c=await authenticatedContext().catch(()=>undefined);
  if(c===undefined)return error('UNAVAILABLE',503);if(c===null)return error('UNAUTHENTICATED',401);
  const expected=request.headers.get('x-bm-notification-context');
  if(expected!==null&&expected!==`${c.session.user.id}:${c.policy.tenantId}:${c.session.session.id}`)return error('UNAUTHENTICATED',401);
  if(c.policy.supportGrantId||!c.policy.tenantId)return error('NOT_FOUND',404);
  const limited=request.method==='GET'?consumeBusinessReadRateLimit({actorUserId:c.session.user.id,tenantId:c.policy.tenantId,
    sessionId:c.session.session.id,supportGrantId:null,locationId:'personal',operation:'notifications.read'}):consumeBusinessMutationRateLimit({actorUserId:c.session.user.id,tenantId:c.policy.tenantId,operation:'notifications.write'});
  return limited.allowed?c:error('RATE_LIMITED',429);
}
export async function notificationsGET(request:Request){
  const c=await current(request);if(c instanceof Response)return c;
  const q=new URL(request.url).searchParams,limit=q.get('limit')??'50',filter=q.get('filter')??'all';
  if(!/^(?:[1-9]|[1-9][0-9]|100)$/u.test(limit)||!['all','unread','action'].includes(filter)||[...q.keys()].some(k=>!['limit','cursor','filter'].includes(k)||q.getAll(k).length!==1))return error('INVALID_REQUEST',400);
  const scope={actorUserId:c.session.user.id,tenantId:c.policy.tenantId??'',locationId:'personal',supportGrantId:null,
    collection:'notifications.v1',filter:JSON.stringify(filter==='all'?[c.session.session.id,limit]:[c.session.session.id,limit,filter])};
  try{
    const token=q.get('cursor'),state=token===null?null:parseBoundedCursor(token,boundedCursorSecret(),scope);
    if(token!==null&&(state===null||state.snapshot===null||!/^\d{1,19}$/u.test(state.snapshot)))return error('INVALID_REQUEST',400);
    const page=await listNotificationPage(policyPool(),{sessionId:c.session.session.id,limit:Number(limit),filter:filter as 'all'|'unread'|'action',...(state===null?{}:{afterId:state.lastId,snapshot:state.snapshot??''})});
    return response({items:page.items,next_cursor:page.next_id===null?null:encodeBoundedCursor(boundedCursorSecret(),scope,{lastId:page.next_id,snapshot:page.snapshot}),
      snapshot:page.snapshot,unread_count:page.unread_count,unread_capped:page.unread_capped,action_count:page.action_count,action_capped:page.action_capped});
  }catch(e){return failure(e);}
}
/** GET /api/v1/me/notifications/unread: the bell's count (PR 6; shared by the bell and the inbox). */
export async function notificationsUnreadGET(request:Request){
  const c=await current(request);if(c instanceof Response)return c;
  if(new URL(request.url).searchParams.size)return error('INVALID_REQUEST',400);
  try{return response(await readUnreadNotificationCount(policyPool(),c.session.session.id));}catch(e){return failure(e);}
}
/**
 * POST /api/v1/me/notifications/mark: {"read":true,"up_to":"<snapshot>"} marks every unread notice shown up to that
 * inbox snapshot read (at most 500); {"read":true|false,"ids":[…]} marks those (Undo). Answers with the ones changed.
 */
export async function notificationsMarkPOST(request:Request){
  const c=await current(request);if(c instanceof Response)return c;
  if(new URL(request.url).searchParams.size||!posJsonRequest(request))return error('INVALID_REQUEST',400);
  const b=await readPosJson(request).catch(()=>null) as Record<string,unknown>|null;
  if(b===null||typeof b!=='object'||Array.isArray(b)||typeof b.read!=='boolean')return error('INVALID_REQUEST',400);
  const keys=Object.keys(b).sort().join(',');
  const ids=Array.isArray(b.ids)&&b.ids.length>=1&&b.ids.length<=500&&b.ids.every(id=>typeof id==='string'&&uuidString(id)!==null)?b.ids as string[]:null;
  const upTo=typeof b.up_to==='string'&&/^\d{1,19}$/u.test(b.up_to)?b.up_to:null;
  try{
    if(keys==='ids,read'&&ids!==null)return response(await markNotifications(policyPool(),{sessionId:c.session.session.id,read:b.read,ids}));
    if(keys==='ids,read,read_at'&&ids!==null&&!b.read&&typeof b.read_at==='string'&&!Number.isNaN(Date.parse(b.read_at)))
      return response(await markNotifications(policyPool(),{sessionId:c.session.session.id,read:false,ids,readAt:b.read_at}));
    if(keys==='read,up_to'&&upTo!==null&&b.read)return response(await markNotifications(policyPool(),{sessionId:c.session.session.id,read:true,upTo}));
    return error('INVALID_REQUEST',400);
  }catch(e){return failure(e);}
}
export async function notificationItem(request:Request,context:{params:Promise<{notificationId:string}>}){
  const c=await current(request);if(c instanceof Response)return c;
  // Personal capabilities survive assignment loss; workspace selection must not
  // gate the destination. Destination APIs still recheck the subject's authority.
  const present=(detail:NotificationDetail)=>{
    const destination=detail.href===null?null:/^\/(pay|my-entries)\?location=([a-f0-9-]{36})$/u.exec(detail.href);
    return destination!==null&&(c.policy.membership?.role==='employee'||!c.policy.locations.some(l=>l.locationId===destination[2]))
      ?{...detail,href:destination[1]==='pay'?'/pay':'/my-entries'}:detail;
  };
  const {notificationId}=await context.params;
  if(uuidString(notificationId)===null)return error('NOT_FOUND',404);
  if(new URL(request.url).searchParams.size)return error('INVALID_REQUEST',400);
  try{
    if(request.method==='GET')return response(present(await personalNotification(policyPool(),{sessionId:c.session.session.id,id:notificationId})));
    if(!posJsonRequest(request))return error('INVALID_REQUEST',400);
    const body=await readPosJson(request).catch(()=>null);
    if(body===null||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||typeof (body as {read?:unknown}).read!=='boolean')return error('INVALID_REQUEST',400);
    // Absolute assignment is naturally idempotent; retry keeps the same state.
    return response(present(await personalNotification(policyPool(),{sessionId:c.session.session.id,id:notificationId,read:(body as {read:boolean}).read})));
  }catch(e){return failure(e);}
}
export async function preferences(request:Request){
  const c=await current(request);if(c instanceof Response)return c;
  if(new URL(request.url).searchParams.size)return error('INVALID_REQUEST',400);
  try{
    if(request.method==='GET')return response(await notificationPreferences(policyPool(),c.session.session.id));
    const key=posIdempotencyKey(request);if(key===null||!posJsonRequest(request))return error('INVALID_REQUEST',400);
    const b=await readPosJson(request).catch(()=>null) as Record<string,unknown>|null;
    if(b===null||Array.isArray(b)||Object.keys(b).length!==3||!Number.isSafeInteger(b.expected_version)||Number(b.expected_version)<1||typeof b.push_opt_in!=='boolean'||typeof b.email_fallback!=='boolean')return error('INVALID_REQUEST',400);
    return response(await notificationPreferences(policyPool(),c.session.session.id,{expected_version:Number(b.expected_version),push_opt_in:b.push_opt_in,email_fallback:b.email_fallback},key));
  }catch(e){return failure(e);}
}
/** GET /api/v1/me/notification-channels: which channels really work here (Codex NTF-04; reported by the worker). */
export async function channelsGET(request:Request){
  const c=await current(request);if(c instanceof Response)return c;
  if(new URL(request.url).searchParams.size)return error('INVALID_REQUEST',400);
  try{const value=await readDeliveryChannels(policyPool());return response({email:value.email,push:value.push});}catch(e){return failure(e);}
}
/** GET /api/v1/delivery-status: the owner's accountant email and notice delivery results (Codex NTF-04). */
export async function deliveryStatusGET(request:Request){
  const c=await current(request);if(c instanceof Response)return c;
  if(new URL(request.url).searchParams.size)return error('INVALID_REQUEST',400);
  try{return response(await readDeliveryStatus(policyPool(),c.session.session.id));}catch(e){return failure(e);}
}
export async function subscriptions(request:Request){
  const c=await current(request);if(c instanceof Response)return c;
  if(new URL(request.url).searchParams.size||!posJsonRequest(request))return error('INVALID_REQUEST',400);
  try{
    const b=await readPosJson(request).catch(()=>null) as Record<string,unknown>|null;
    const remove=request.method==='DELETE';
    if(b===null||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!(remove?['endpoint']:['endpoint','p256dh','auth']).includes(k))||typeof b.endpoint!=='string')return error('INVALID_REQUEST',400);
    if(!remove&&(typeof b.p256dh!=='string'||typeof b.auth!=='string'))return error('INVALID_REQUEST',400);
    const endpoint=new URL(b.endpoint);
    if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.hash)return error('INVALID_REQUEST',400);
    return response(await notificationSubscription(policyPool(),c.session.session.id,{endpoint:b.endpoint,...(remove?{}:{p256dh:b.p256dh as string,auth:b.auth as string})},remove));
  }catch(e){return e instanceof TypeError?error('INVALID_REQUEST',400):failure(e);}
}
