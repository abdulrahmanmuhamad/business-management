import {discoverOperationalReports} from '@bm/database';
import {policyPool} from './server-context';
import {posSession} from './pos-api';
import {uuidString} from './api-security';
import {boundedCursorSecret} from './bounded-cursor';
import {encodeCatalogCursor,parseCatalogCursor} from './report-catalog-cursor';
import {reportContext,reportError,reportFailure} from './report-routes';
export async function reportDiscoveryGET(request:Request,context?:{params:Promise<{reportId:string}>}){
 const c=await reportContext(request);if(c instanceof Response)return c;
 const q=new URL(request.url).searchParams,locationId=q.get('location'),limit=q.get('limit')??'20';
 const anchorId=context?(await context.params).reportId:undefined;
 if(!locationId||!uuidString(locationId)||anchorId!==undefined&&!uuidString(anchorId)||! /^(?:[1-9]|[1-9][0-9]|100)$/u.test(limit)||[...q.keys()].some(k=>!['location','limit','cursor'].includes(k)||q.getAll(k).length!==1))return reportError('INVALID_REQUEST',400);
 const scope=JSON.stringify([c.session.user.id,c.session.session.id,c.policy.tenantId,c.policy.supportGrantId??null,'catalog',locationId,anchorId??null,limit]);
 try{
  const secret=boundedCursorSecret(),token=q.get('cursor'),cursor=token===null?null:parseCatalogCursor(secret,scope,token);
  if(token!==null&&cursor===null)return reportError('INVALID_REQUEST',400);
  const page=await discoverOperationalReports(policyPool(),{...posSession(c),locationId,...(anchorId?{anchorId}:{}),...(cursor?{afterId:cursor.lastId}:{}),limit:Number(limit)});
  return Response.json({items:page.items,next_cursor:page.next_id===null?null:encodeCatalogCursor(secret,scope,page.next_id,cursor?.expiresAt)}, {headers:{'cache-control':'no-store, private',pragma:'no-cache'}});
 }catch(e){return reportFailure(e);}
}
