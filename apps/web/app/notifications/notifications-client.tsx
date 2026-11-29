'use client';
import { Skeleton } from "../skeleton";
import {Fragment,useCallback,useEffect,useRef,useState} from 'react';
import type {PersonalNotification,NotificationDetail,NotificationPreferences} from '@bm/database';
import {useAuthorizedRead,authorityLost} from '../use-authorized-read';
import {apiGet,apiSend,ApiRequestError,displayMoney,idempotencyKey} from '../module-client-utils';
import {useSupportAuthority} from '../support-context';
import {announceNoticesChanged,NOTICES_CHANGED,TAB_ID} from '../notification-bell';

interface Page {readonly items:readonly PersonalNotification[];readonly next_cursor:string|null;readonly snapshot?:string;readonly unread_count:number;readonly unread_capped:boolean;readonly action_count?:number;readonly action_capped?:boolean}
type Filter='all'|'unread'|'action';
const filterNames:Record<Filter,string>={all:'All',unread:'Unread',action:'Needs action'};
/** Details that the one-line summary leaves out; shown on a second line (migration 191). */
const moreLabels=new Set(['Time','Note','Reason','Sent by','Entered by','Change','How','Published','On duty','Status']);
/** The event's before value and any later change (migration 201), each on its own line. */
const historyLabels=new Set(['Before','Since then']);
export function NotificationsClient({pushPublicKey,notificationContext,managerPersonalWorkspace=false}:{readonly pushPublicKey:string;readonly notificationContext:string;readonly managerPersonalWorkspace?:boolean}){
  const authority=useSupportAuthority(),[cursor,setCursor]=useState<string|null>(null),[filter,setFilter]=useState<Filter>('all');
  // Owner, 23 Nov 2026 (Codex NTF-01): All, Unread or Needs action. Done notices stay under All, marked Done.
  const list=useAuthorizedRead<Page>(`/api/v1/me/notifications?limit=20${filter==='all'?'':`&filter=${filter}`}${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`,notificationContext);
  const [undo,setUndo]=useState<{readonly ids:readonly string[];readonly readAt:string|null}|null>(null);
  // Owner, 23 Nov 2026 (Codex NTF-04): offer only the channels that really work here.
  const channels=useAuthorizedRead<{email:boolean;push:boolean}>('/api/v1/me/notification-channels',notificationContext);
  const prefs=useAuthorizedRead<NotificationPreferences>('/api/v1/me/notification-preferences',notificationContext);
  const [readFailed,setReadFailed]=useState<{id:string;target:string}|null>(null),[selection,setSelection]=useState<{detail:NotificationDetail;source:Page|null}|null>(null),[message,setMessage]=useState(''),[busy,setBusy]=useState(false),[denied,setDenied]=useState(false),[uncertain,setUncertain]=useState(false),[pushState,setPushState]=useState('Checking browser support…');
  const lost=denied||list.denied||prefs.denied;
  const selected=!lost&&selection?.source===list.data?selection?.detail:null;
  if(lost&&selection!==null)setSelection(null);
  const life=useRef(0),lock=useRef(false),detailGeneration=useRef(0),pending=useRef<{path:string;method:'PATCH'|'POST'|'DELETE';body:object;key:string}|null>(null);
  const detailOrigin=useRef<HTMLButtonElement|null>(null),pushLock=useRef(false),[pushBusy,setPushBusy]=useState(false);
  const focusDetail=useCallback((node:HTMLElement|null)=>node?.focus(),[]);
  useEffect(()=>{const ref=life;return()=>{ref.current++;};},[]);
  useEffect(()=>{const update=()=>setPushState(!('Notification' in window)||!('serviceWorker' in navigator)||!('PushManager' in window)?'Browser push is unsupported here.':Notification.permission==='denied'?'Browser permission is denied. Change it in browser settings before opting in.':Notification.permission==='granted'?'Browser permission is granted. Use Enable push to register this account.':'Browser push is off. Permission is requested only when you choose Enable push.');const timer=window.setTimeout(update,0);window.addEventListener('focus',update);return()=>{window.clearTimeout(timer);window.removeEventListener('focus',update);};},[]);
  // Another tab changed the inbox: read it again so both show the same (Codex NTF-01).
  const refreshList=list.refresh;
  useEffect(()=>{let channel:BroadcastChannel|undefined;try{channel=new BroadcastChannel(NOTICES_CHANGED);channel.onmessage=(event:MessageEvent)=>{if(event.data!==TAB_ID)void refreshList();};}catch{channel=undefined;}return()=>channel?.close();},[refreshList]);
  /** Mark all read: every unread notice shown since the inbox was opened (at most 500), with Undo. */
  async function markAll(page:Page){
    if(lock.current||page.snapshot===undefined)return;
    lock.current=true;setBusy(true);setMessage('Saving…');setUndo(null);
    try{const done=await apiSend<{ids:readonly string[];read_at:string|null}>('/api/v1/me/notifications/mark','POST',{read:true,up_to:page.snapshot},idempotencyKey('notifications-all'),authority,notificationContext);
      setMessage(done.ids.length===0?'Nothing to mark.':`Marked ${done.ids.length} read.`);setUndo(done.ids.length===0?null:{ids:done.ids,readAt:done.read_at});announceNoticesChanged();await list.refresh();}
    catch(e){if(authorityLost(e)){setDenied(true);setMessage('Access was removed. Protected content has been cleared.');}else setMessage('Couldn’t mark them read. Try again.');}
    finally{lock.current=false;setBusy(false);}
  }
  // UXN-07: Undo sends the batch stamp, so a notice opened in another tab since then stays read.
  async function undoAll({ids,readAt}:{readonly ids:readonly string[];readonly readAt:string|null}){
    if(lock.current)return;
    lock.current=true;setBusy(true);setMessage('Saving…');
    try{await apiSend('/api/v1/me/notifications/mark','POST',readAt===null?{read:false,ids}:{read:false,ids,read_at:readAt},idempotencyKey('notifications-undo'),authority,notificationContext);
      setUndo(null);setMessage('Marked unread again.');announceNoticesChanged();await list.refresh();}
    catch{setMessage('Couldn’t undo. Try again.');}
    finally{lock.current=false;setBusy(false);}
  }
  useEffect(()=>{if(list.denied||prefs.denied){pending.current=null;detailGeneration.current++;}},[list.denied,prefs.denied]);
  function destination(detail:NotificationDetail):string|null{
    const href=detail.href;if(!href)return null;
    if(managerPersonalWorkspace&&detail.kind==='advance'&&href.split('?')[0]==='/pay')return '/workspace?view=pay';
    // Schedule notices: the server sends a manager to their own schedule only when they work in it, else to the team schedule (NTF-03).
    return href;
  }
  async function open(id:string,origin:HTMLButtonElement){
    detailOrigin.current=origin;
    const g=++detailGeneration.current,l=life.current,source=list.data;setSelection(null);setMessage('Loading notification…');
    try{const value=await apiGet<NotificationDetail>(`/api/v1/me/notifications/${id}`,authority,notificationContext);if(g!==detailGeneration.current||l!==life.current)return;
      // One tap opens what the notice is about (owner, 12 Nov 2026); it is marked read first. Notices without a page show here.
      const target=destination(value);
      if(target){await markAndGo(id,target,g,l);return;}
      setSelection({detail:value,source});setMessage('');}
    catch(e){if(g!==detailGeneration.current||l!==life.current)return;if(authorityLost(e)){setSelection(null);void list.refresh();}setMessage(authorityLost(e)?'This notification is no longer available.':'Could not load this notification. Select it again to retry.');}
  }
  /** Marks the notice read, then opens its page. A failed save says so and can be retried, or the page opened anyway (NTF-03). */
  async function markAndGo(id:string,target:string,g=detailGeneration.current,l=life.current){
    setReadFailed(null);setMessage('Opening…');
    const saved=await apiSend(`/api/v1/me/notifications/${id}`,'PATCH',{read:true},idempotencyKey('notification-read'),authority,notificationContext).then(()=>true,()=>false);
    if(g!==detailGeneration.current||l!==life.current)return;
    if(!saved){setMessage('Couldn’t mark this notice as read.');setReadFailed({id,target});return;}
    announceNoticesChanged();window.location.assign(target);
  }
  async function mutate(path?:string,body?:object,method:'PATCH'|'POST'|'DELETE'='PATCH'){
    if(lock.current)return false;
    if(!pending.current){if(!path||!body)return false;pending.current={path,body,method,key:idempotencyKey('notifications')};}
    const command=pending.current,l=life.current;lock.current=true;setBusy(true);setMessage('Saving…');
    try{
      await apiSend(command.path,command.method,command.body,command.key,authority,notificationContext);
      if(l!==life.current)return false;pending.current=null;setUncertain(false);setSelection(null);setMessage('Saved.');if(command.path.startsWith('/api/v1/me/notifications/'))announceNoticesChanged();await Promise.all([list.refresh(),prefs.refresh()]);return true;
    }catch(e){
      if(l!==life.current)return false;
      if(authorityLost(e)){pending.current=null;setUncertain(false);setSelection(null);setDenied(true);setMessage('Access was removed. Protected content has been cleared.');void list.refresh();}
      else if(e instanceof ApiRequestError&&e.status<500){pending.current=null;setUncertain(false);setMessage(e.status===409?'The saved state changed. Reload preferences and try again.':'The change was not accepted. Please reload and retry.');void prefs.refresh();}
      else{setUncertain(true);setMessage('The save outcome is uncertain. Retry the same change before making another change.');}
      return false;
    }finally{if(l===life.current){lock.current=false;setBusy(false);}}
  }
  async function enablePush(){
    if(lock.current||pending.current||pushLock.current)return;
    if(!('Notification' in window)||!('serviceWorker' in navigator)||!('PushManager' in window)){setPushState('Browser push is unsupported here.');return;}
    if(!pushPublicKey){setPushState('Push delivery is unavailable until an approved provider is configured. Your inbox and email preferences remain available.');return;}
    const l=life.current;pushLock.current=true;setPushBusy(true);setPushState('Setting up browser push…');
    try{
      const permission=await Notification.requestPermission();if(l!==life.current)return;
      if(permission!=='granted'){setPushState(permission==='denied'?'Browser permission was denied. You can change it in browser settings.':'Permission was not granted. Push remains off.');return;}
      const registration=await navigator.serviceWorker.register('/notifications-sw.js');
      await navigator.serviceWorker.ready;if(l!==life.current)return;
      // A new explicit enrollment replaces the browser's previous account binding.
      const old=await registration.pushManager.getSubscription();
      if(old){
        const removed=await mutate('/api/v1/me/push-subscriptions',{endpoint:old.endpoint},'DELETE');
        if(!removed||l!==life.current)return;
        await old.unsubscribe();
      }
      const bytes=Uint8Array.from(atob(pushPublicKey.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
      const subscription=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes});
      if(l!==life.current){await subscription.unsubscribe();return;}
      const json=subscription.toJSON();
      const saved=await mutate('/api/v1/me/push-subscriptions',{endpoint:json.endpoint,p256dh:json.keys?.p256dh,auth:json.keys?.auth},'POST');
      if(saved&&l===life.current){const current=await prefs.refresh();if(current&&l===life.current){const enabled=await mutate('/api/v1/me/notification-preferences',{expected_version:current.version,push_opt_in:true,email_fallback:current.email_fallback});if(enabled&&l===life.current)setPushState('This browser is registered. Delivery depends on browser and device availability.');}}
    }catch{if(l===life.current)setPushState('Push setup failed or permission was revoked. Retry Enable push, or keep using the inbox.');}
    finally{if(l===life.current){pushLock.current=false;setPushBusy(false);}}
  }
  async function disablePush(){
    if(lock.current||pending.current||pushLock.current)return;
    const l=life.current;pushLock.current=true;setPushBusy(true);setPushState('Removing browser push…');
    try{
      const registration='serviceWorker' in navigator?await navigator.serviceWorker.getRegistration('/notifications-sw.js'):undefined;
      const subscription=await registration?.pushManager.getSubscription();
      if(l!==life.current)return;
      if(subscription){await subscription.unsubscribe();if(l!==life.current)return;const removed=await mutate('/api/v1/me/push-subscriptions',{endpoint:subscription.endpoint},'DELETE');if(!removed)return;}
      const current=await prefs.refresh();if(current&&l===life.current){const disabled=await mutate('/api/v1/me/notification-preferences',{expected_version:current.version,push_opt_in:false,email_fallback:current.email_fallback});if(disabled&&l===life.current)setPushState('Push is off for this account.');}
    }catch{if(l===life.current)setPushState('Could not finish removing push. Retry to verify the saved state.');}
    finally{if(l===life.current){pushLock.current=false;setPushBusy(false);}}
  }
  const visible=!lost?list.data:null,p=prefs.data;
  return <div className="module-stack"><section className="module-hero"><p className="module-eyebrow">Personal inbox</p><h1>Notifications</h1>
    <p>{visible?`${visible.unread_count}${visible.unread_capped?'+':''} unread`:'Unread count unavailable'}</p>
    {visible&&(visible.action_count??0)>0?<p>{`${visible.action_count}${visible.action_capped?'+':''} need${visible.action_count===1&&!visible.action_capped?'s':''} action`}</p>:null}<p>Only notifications you can currently access appear here.</p><a className="text-link" href="#notification-preferences">Notification preferences</a></section>
    <p role="status" aria-live="polite">{message}</p>
    {readFailed&&!lost?<div className="button-cluster"><button className="module-button module-button--secondary" type="button" onClick={()=>void markAndGo(readFailed.id,readFailed.target)}>Try again</button><a className="button-link button-link--secondary" href={readFailed.target}>Open without marking read</a></div>:null}
    {uncertain&&!busy&&!lost?<button className="module-button module-button--secondary" type="button" onClick={()=>void mutate()}>Retry same change</button>:null}
    <div className="button-cluster" role="group" aria-label="Show">{(['all','unread','action'] as const).map(f=><button key={f} type="button" className={`module-button ${filter===f?'':'module-button--secondary'}`} aria-pressed={filter===f} onClick={()=>{setFilter(f);setCursor(null);setSelection(null);setUndo(null);}}>{filterNames[f]}</button>)}
      {visible&&visible.unread_count>0?<button className="module-button module-button--secondary" type="button" disabled={busy||uncertain} onClick={()=>void markAll(visible)}>Mark all read</button>:null}
      {undo?<button className="module-button module-button--secondary" type="button" disabled={busy} onClick={()=>void undoAll(undo)}>Undo</button>:null}</div>
    {list.loading?<><p role="status">Loading notifications…</p><Skeleton lines={4}/></>:null}
    {list.error?<div role="alert"><p>{list.error}</p><button className="module-button module-button--secondary" type="button" onClick={()=>void list.refresh()}>Retry inbox</button></div>:null}
    {visible?.items.length===0?<p>{filter==='all'?'No notifications to show.':filter==='unread'?'Nothing unread.':'Nothing needs your action.'}</p>:null}
    {visible?<ul className="module-stack notification-list" aria-label="Your notifications">{visible.items.map(n=><li key={n.id} className="module-card"><button className="module-button module-button--secondary" type="button" disabled={busy||pushBusy} onClick={event=>void open(n.id,event.currentTarget)}>{n.title}{n.done?' — Done':n.read?'':' — Unread'}</button>
      {n.summary_line?<p className="notification-line">{n.summary_line}</p>:null}
      {(()=>{const more=(n.details??[]).filter(item=>moreLabels.has(item.label));return more.length>0?<p className="notification-line notification-line--more">{more.map(item=>`${item.label}: ${item.value}`).join(' · ')}</p>:null;})()}
      {/* Post-#227 audit F14: what it was before this event, and whether it changed again since, always on their own lines
          (a long summary such as a Vendor payout's fills its six places and used to leave them out). */}
      {(n.details??[]).filter(item=>historyLabels.has(item.label)).map(item=><p key={item.label} className="notification-line notification-line--history"><strong>{item.label}:</strong> {item.value}</p>)}<p><time dateTime={n.created_at}>{new Date(n.created_at).toLocaleString()}</time></p>
      <button className="module-button module-button--secondary" type="button" disabled={busy||uncertain} onClick={()=>void mutate(`/api/v1/me/notifications/${n.id}`,{read:!n.read})}>Mark {n.read?'unread':'read'}</button></li>)}</ul>:null}
    <div>{cursor?<button className="module-button module-button--secondary" type="button" onClick={()=>{setCursor(null);setSelection(null);}}>Newest notifications</button>:null}{visible?.next_cursor?<button className="module-button module-button--secondary" type="button" disabled={list.loading} onClick={()=>{setCursor(visible.next_cursor);setSelection(null);}}>Older notifications</button>:null}</div>
    {selected&&!lost?<section ref={focusDetail} tabIndex={-1} className="module-card" aria-label="Notification detail"><h2>{selected.title}</h2>
      <dl className="notification-facts">
        {selected.station?<><dt>Station</dt><dd>{selected.station}</dd></>:null}
        {selected.who?<><dt>By</dt><dd>{selected.who}</dd></>:null}
        {(selected.details??[]).map((item,index)=><Fragment key={`${item.label}-${index}`}><dt>{item.label}</dt><dd>{item.value}</dd></Fragment>)}
        <dt>When</dt><dd><time dateTime={selected.created_at}>{new Date(selected.created_at).toLocaleString()}</time></dd>
      </dl>
      {selected.summary?<><p>{selected.summary.business_date} · revision {selected.summary.version}</p><p>{selected.summary.state==='missing_report'?'POS report is missing.':selected.summary.state==='not_recorded'?'Void total has not been recorded.':`Void total: ${displayMoney(selected.summary.void_total)}`}</p><p>Business day ends {selected.summary.ends_at} ({selected.summary.timezone}).</p></>:null}
      {selected.href?<a href={destination(selected)??selected.href}>Open authorized destination</a>:<p>This notice has no page to open.</p>}<button className="module-button module-button--secondary" type="button" onClick={()=>{setSelection(null);detailOrigin.current?.focus();}}>Close detail</button></section>:null}
    <section id="notification-preferences" className="module-card"><h2>Notification preferences</h2>{prefs.loading?<p role="status">Loading preferences…</p>:null}{prefs.error?<p role="alert">{prefs.error}</p>:null}
      {channels.loading&&channels.data===null?<p role="status">Checking which channels work here…</p>:null}
      {p&&!lost&&channels.data!==null&&!channels.data.email?<p>Email isn’t set up on this system yet, so notices stay in your inbox here.</p>:null}
      {p&&!lost&&channels.data!==null&&channels.data.email?<><p>Email fallback: {p.email_fallback?'On':'Off'}. Required owner notices remain enabled.</p><button className="module-button module-button--secondary" type="button" disabled={busy||uncertain} onClick={()=>void mutate('/api/v1/me/notification-preferences',{expected_version:p.version,push_opt_in:p.push_opt_in,email_fallback:!p.email_fallback})}>{p.email_fallback?'Turn off':'Turn on'} optional email fallback</button></>:null}
      {p&&!lost&&channels.data!==null&&!channels.data.push?<p>Browser push isn’t set up on this system yet.{p.push_opt_in?' You can still turn it off on this browser.':''}</p>:null}
      {p&&!lost&&channels.data!==null&&channels.data.push?<p>Push preference: {p.push_opt_in?'On':'Off'}</p>:null}
      {channels.data!==null&&(channels.data.push||p?.push_opt_in)?<><p role="status">{pushState}</p>{channels.data.push?<button className="module-button module-button--secondary" type="button" disabled={busy||pushBusy||lost||uncertain} onClick={()=>void enablePush()}>Enable push</button>:null}<button className="module-button module-button--secondary" type="button" disabled={busy||pushBusy||lost||uncertain} onClick={()=>void disablePush()}>Disable push</button></>:null}
      <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={()=>void prefs.refresh()}>Reload preferences</button></section>
  </div>;
}
