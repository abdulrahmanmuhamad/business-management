'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import {useRouter} from 'next/navigation';
import {OutlineIcon} from '@bm/ui';
import {apiGet,apiSend,ApiRequestError,idempotencyKey} from '../module-client-utils';
import {authorityLost,useAuthorizedRead} from '../use-authorized-read';
import {useSupportAuthority} from '../support-context';
import {PosReportCard,type PosReportKind} from './pos-report-card';
import {presentReport,reportColumns,reportIdentity,lineCells,type CashLabels,type ReportRevision,type ReportDay,type ReportDocument} from '../../lib/report-presentation';

interface Props {readonly locationId:string;readonly locationName:string;readonly period:string;readonly from:string;readonly through:string;readonly revisionId:string;readonly canExport:boolean;readonly today?:string}
interface Catalog {items:ReportRevision[];next_cursor:string|null}
interface RowPage {report_id:string;items:ReportDay[];next_cursor:string|null}
export function ReportsClient(props:Props){
 const {locationId,locationName,period,from,through,revisionId}=props,router=useRouter(),authority=useSupportAuthority();
 const catalog=useAuthorizedRead<Catalog>(`/api/v1/reports?location=${locationId}`);
 const [document,setDocument]=useState<ReportDocument|null>(null),[message,setMessage]=useState(''),[busy,setBusy]=useState(!!revisionId),[denied,setDenied]=useState(false),[operation,setOperation]=useState(''),[state,setState]=useState(''),[history,setHistory]=useState<Catalog|null>(null),[more,setMore]=useState<ReportRevision[]>([]);
 const [what,setWhat]=useState<'ops'|PosReportKind>('ops');
 const [moreCursor,setMoreCursor]=useState<string|null|undefined>(undefined);
 const [operationPaused,setOperationPaused]=useState(false);
 const [exportDenied,setExportDenied]=useState(false);
 const epoch=useRef(0),actionEpoch=useRef(0),abort=useRef<AbortController|null>(null);
 const reportHref=useCallback((r:ReportRevision)=>`/reports?${new URLSearchParams({location:locationId,period:r.period,from:r.from_date,through:r.through_date,revision:r.id})}`,[locationId]);
 const fail=useCallback((error:unknown)=>{
  if(authorityLost(error)){epoch.current++;actionEpoch.current++;abort.current?.abort();setBusy(false);setDenied(true);setDocument(null);setHistory(null);setMore([]);setOperation('');setMessage('Report unavailable or access ended. Protected information has been cleared. Choose a permitted report or explicitly generate a new revision.');}
  else if(error instanceof ApiRequestError&&[400,422].includes(error.status))setMessage('Check the selected period. Weekly reports require Monday through Sunday; monthly and yearly reports require the complete calendar period. Custom ranges allow up to 366 days.');
  else setMessage('Temporarily unavailable. Your selections and last successful report are preserved. Retry when ready.');
 },[]);
 const load=useCallback(async()=>{
  if(!revisionId)return;const generation=++epoch.current;
  try{
   const revision=await apiGet<ReportRevision>(`/api/v1/reports/${revisionId}`,authority);
   const days:ReportDay[]=[];let cursor:string|null=null;
   for(let page=0;page<27;page++){
    const result:RowPage=await apiGet<RowPage>(`/api/v1/reports/${revisionId}/rows?limit=100${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`,authority);
    if(generation!==epoch.current)return;
    if(result.report_id!==revisionId)throw Error('Invalid report page.');days.push(...result.items);cursor=result.next_cursor;
    if(cursor===null)break;
   }
   const expected=((Date.parse(revision.through_date)-Date.parse(revision.from_date))/86400000+1)*revision.location_ids.length;
   if(cursor!==null||days.length!==expected||new Set(days.map(d=>`${d.location_id}:${d.business_date}`)).size!==expected||days.some(d=>!revision.location_ids.includes(d.location_id)||d.business_date<revision.from_date||d.business_date>revision.through_date))throw Error('Incomplete report.');
   const revisions=await apiGet<Catalog>(`/api/v1/reports/${revisionId}/history?location=${locationId}`,authority);
   // Each location's own Safe Drop category names; a location whose names cannot be read uses the defaults.
   const labels=new Map<string,CashLabels>();
   await Promise.all(revision.location_ids.map(async id=>{try{const found=await apiGet<{labels?:CashLabels}>(`/api/v1/locations/${id}/cash-settings`);if(found.labels)labels.set(id,found.labels);}catch{/* defaults */}}));
   if(generation===epoch.current){setDocument(presentReport(revision,days,labels));setHistory(revisions);setDenied(false);}
  }catch(error){if(generation===epoch.current)fail(error);}finally{if(generation===epoch.current)setBusy(false);}
 },[revisionId,locationId,authority,fail]);
 useEffect(()=>{const initial=window.setTimeout(()=>{void load();},0);const focus=()=>{void load();};const tick=()=>{if(window.document.visibilityState==='visible')focus();};const timer=window.setInterval(tick,30000);window.addEventListener('focus',focus);window.document.addEventListener('visibilitychange',tick);const counter=epoch,actions=actionEpoch;return()=>{counter.current++;actions.current++;abort.current?.abort();window.clearTimeout(initial);window.clearInterval(timer);window.removeEventListener('focus',focus);window.document.removeEventListener('visibilitychange',tick);};},[load]);
 useEffect(()=>{if(catalog.denied){epoch.current++;actionEpoch.current++;abort.current?.abort();queueMicrotask(()=>fail(new ApiRequestError('Access ended.',404)));}},[catalog.denied,fail]);
 useEffect(()=>{
  if(!operation||operationPaused)return;let active=true;let timer:number|undefined;
  const poll=async()=>{try{const result=await apiGet<{state:string;report_id:string|null}>(`/api/v1/reports/operations/${operation}`,authority);if(!active)return;setState(result.state);if(result.state==='available'&&result.report_id){const published=await apiGet<ReportRevision>(`/api/v1/reports/${result.report_id}`,authority);if(active){setOperation('');router.push(reportHref(published));}}else if(result.state==='failed'){setOperation('');setMessage('Generation failed. Your selected report is preserved. Generate again explicitly to retry.');}else timer=window.setTimeout(()=>{void poll();},1500);}catch(error){if(active){setOperationPaused(true);fail(error);}}};
  void poll();return()=>{active=false;window.clearTimeout(timer);};
 },[operation,operationPaused,authority,router,reportHref,fail]);
 const generate=async()=>{setBusy(true);setMessage('');const generation=actionEpoch.current;try{
  const selected=document?.revision;
  const result=await apiSend<{operation_id:string}>('/api/v1/reports','POST',{location_ids:selected?.location_ids??[locationId],period:selected?.period??period,from_date:selected?.from_date??from,through_date:selected?.through_date??(period==='daily'?from:through),format:'json'},idempotencyKey('report'),authority);
  if(generation===actionEpoch.current){setOperationPaused(false);setOperation(result.operation_id);setState('queued');}
 }catch(error){if(generation===actionEpoch.current)fail(error);}finally{if(generation===actionEpoch.current)setBusy(false);}};
 const download=async(format:string)=>{
  if(!document)return;const generation=actionEpoch.current;abort.current?.abort();const controller=new AbortController();abort.current=controller;setBusy(true);setMessage('');
  try{
   authority?.assertActive();const response=await fetch(`/api/v1/reports/${document.revision.id}/download?format=${format}`,{cache:'no-store',signal:controller.signal});authority?.response('/api/v1/reports/download',response.status);
   if(!response.ok){
    if(format==='pdf'&&response.status===422){const failure=await response.json().catch(()=>null);if(failure?.code==='PDF_TEXT_UNSUPPORTED'){
     authority?.assertActive();if(generation===actionEpoch.current&&!controller.signal.aborted)setMessage('PDF export cannot display some report characters accurately. Your selected report is preserved. Download XLSX, CSV or Print view instead.');return;
    }}
    if([401,403,404].includes(response.status))setExportDenied(true);throw new ApiRequestError('Download unavailable.',response.status);
   }
   const blob=await response.blob();authority?.assertActive();if(generation!==actionEpoch.current||controller.signal.aborted)return;
   const url=URL.createObjectURL(blob),anchor=window.document.createElement('a');anchor.href=url;
   anchor.download=`operational-report-r${document.revision.version}.${format==='print'?'html':format}`;
   anchor.click();window.setTimeout(()=>URL.revokeObjectURL(url),1000);
   setMessage(format==='print'?'Print view downloaded. Open it and use your browser’s Print command.':'Download ready. It contains the selected revision.');
  }catch(error){if(generation===actionEpoch.current&&!controller.signal.aborted)fail(error);}finally{if(generation===actionEpoch.current)setBusy(false);}
 };
 const loadMore=async(kind:'catalog'|'history')=>{const page=kind==='history'?history:catalog.data,cursor=kind==='catalog'&&moreCursor!==undefined?moreCursor:page?.next_cursor;if(!cursor)return;const generation=epoch.current;try{const result=await apiGet<Catalog>(`/api/v1/reports${kind==='history'?`/${revisionId}/history`:''}?location=${locationId}&cursor=${encodeURIComponent(cursor)}`,authority);if(generation!==epoch.current)return;if(kind==='history')setHistory(previous=>({items:[...(previous?.items??[]),...result.items],next_cursor:result.next_cursor}));else{setMore(previous=>[...previous,...result.items]);setMoreCursor(result.next_cursor);}}catch(error){if(generation===epoch.current)fail(error);}};
 const retry=async()=>{setOperationPaused(false);setMore([]);setMoreCursor(undefined);await load();const generation=actionEpoch.current,available=await catalog.refresh();if(available&&generation===actionEpoch.current){setDenied(false);setBusy(false);}};
 const blocked=denied||catalog.denied,shown=blocked?null:document;
 // Canvas screen 7 (owner, 18 Nov 2026): POS sales and Tills sit beside Daily operations in "Choose what to report".
 const chooser=<div className="report-kind" role="group" aria-label="Report">{([['ops','Daily operations'],['sales','POS sales'],['tills','Tills · short / over']] as const).map(([key,label])=><button key={key} type="button" aria-pressed={what===key} onClick={()=>setWhat(key)}>{label}</button>)}</div>;
 if(what!=='ops')return <div className="reports-workspace"><header className="owner-heading"><div><p className="module-eyebrow">Business at a glance</p><h1>Reports</h1><p>{locationName}</p></div></header>
  <PosReportCard locationId={locationId} locationName={locationName} today={props.today??new Date().toISOString().slice(0,10)} canExport={props.canExport} kind={what} chooser={chooser}/></div>;
 return <div className="reports-workspace"><header className="owner-heading owner-heading--action"><div><p className="module-eyebrow">Business at a glance</p><h1>Reports</h1><p>{locationName} · Daily and period summaries with source coverage.</p></div><button type="button" className="module-button header-generate" disabled={blocked||busy||!!operation||(!shown&&(!from||period!=='daily'&&!through))} onClick={()=>{void generate();}}><OutlineIcon name="reports"/>Generate report</button></header>
 <div className="reports-layout">
 <section className="report-controls" aria-label="Report selection"><h2>Choose what to report</h2>{chooser}<form action="/reports" method="get"><input type="hidden" name="location" value={locationId}/><label>Report period<select name="period" defaultValue={period}>{['daily','weekly','monthly','yearly','custom'].map(p=><option key={p} value={p}>{p[0]?.toUpperCase()}{p.slice(1)} operational report</option>)}</select></label><label>From<input required type="date" name="from" defaultValue={from}/></label><label>Through<input type="date" name="through" defaultValue={through}/></label><label>Location scope<input type="text" readOnly value={locationName}/></label><p className="report-note" role="note"><strong>Operational reports</strong> These summarize the sources you may see. They are not a profit-and-loss statement or balance sheet. Weekly: Monday–Sunday. Monthly/yearly: complete calendar period. Custom: up to 366 days. Daily uses From.</p><div className="form-actions"><button type="submit">Apply selection</button></div></form>
 <button type="button" disabled={blocked||busy||!!operation||(!shown&&(!from||period!=='daily'&&!through))} onClick={()=>{void generate();}}>{shown?'Regenerate selected period':'Generate report'}</button><button type="button" disabled={busy} onClick={()=>{void retry();}}>Refresh / retry</button></section>
 {!blocked&&<section className="report-catalog"><h2>Available revisions</h2>{catalog.loading&&!catalog.data?<p>Loading available reports…</p>:catalog.data?.items.length===0?<p>No available reports. Select a period and generate a report. Unavailable history may require a new generation.</p>:<ul className="revision-list">{[...(catalog.data?.items??[]),...more].map(r=><li key={r.id}><span className="revision-list__icon" aria-hidden="true"><OutlineIcon name="reports"/></span><span className="revision-list__copy"><strong>{r.period[0]?.toUpperCase()}{r.period.slice(1)} · {r.from_date} through {r.through_date}</strong><small>{r.freshness==='superseded'?`Revision ${r.version} · superseded`:`${locationName} · Revision ${r.version}`}</small></span>{r.freshness==='revision_pending'&&<span className="status-pill status-pill--warning">Sources changed</span>}<a href={reportHref(r)} aria-label={`Open ${r.period} report, ${r.from_date} through ${r.through_date}, revision ${r.version}`}>Open</a></li>)}</ul>}{(moreCursor===undefined?catalog.data?.next_cursor:moreCursor)&&<button onClick={()=>{void loadMore('catalog');}}>More reports</button>}</section>}
 </div>
 {(message||catalog.error)&&<p role="status">{message||catalog.error}</p>}{operation&&<p role="status">{operationPaused?'Generation status paused. Use Refresh / retry to resume checking.':`Generation ${state}. You may keep reviewing the selected revision.`}</p>}{busy&&<p role="status">Loading report…</p>}
 {shown&&<article className="report-document" aria-label="Selected operational report"><header>{reportIdentity(shown.revision).map((line,index)=>index===0?<h2 key={line}>{line}</h2>:<p key={line}>{line}</p>)}</header><div className="report-controls"><label>Revision<select value={revisionId} onChange={event=>{const selected=history?.items.find(r=>r.id===event.target.value);if(selected)router.push(reportHref(selected));}}>{[shown.revision,...(history?.items??[]).filter(r=>r.id!==shown.revision.id)].sort((a,b)=>b.version-a.version).map(r=><option key={r.id} value={r.id}>Revision {r.version} · {r.freshness.replaceAll('_',' ')} · {r.generated_at}</option>)}</select></label>{history?.next_cursor&&<button onClick={()=>{void loadMore('history');}}>More revisions</button>}{props.canExport&&!exportDenied&&<><button disabled={busy||blocked} onClick={()=>{void download('pdf');}}>Download PDF</button><button disabled={busy||blocked} onClick={()=>{void download('xlsx');}}>Download XLSX</button><button disabled={busy||blocked} onClick={()=>{void download('csv');}}>Download CSV</button><button disabled={busy||blocked} onClick={()=>{void download('print');}}>Print view</button></>}</div><div className="report-table-scroll"><table className="report-table"><thead><tr>{reportColumns.map(col=><th scope="col" key={col}>{col}</th>)}</tr></thead><tbody>{shown.lines.map((line,index)=><tr key={index}>{lineCells(line).map((cell,column)=><td key={column} data-label={reportColumns[column]}>{cell}</td>)}</tr>)}</tbody></table></div></article>}
 </div>;
}
