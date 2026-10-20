"use client";
import { useEffect, useRef, useState } from 'react';
import { apiGet, apiSend, ApiRequestError, idempotencyKey, type ApiRecord } from '../module-client-utils';
function money(value:unknown) {
 if(!value||typeof value!=='object')return 'Unavailable';
 const v=value as ApiRecord;
 return `${String(v.currency)} ${String(v.minor_units)} minor units`;
}
function local(instant:unknown,timezone:string){return new Intl.DateTimeFormat('en-US',{timeZone:timezone,dateStyle:'medium',timeStyle:'long',hour12:false}).format(new Date(String(instant)));}
export function PncReconciliationClient({locationId}:{locationId:string}){
 const endpoint='/api/v1/locations/'+locationId;
 const [windows,setWindows]=useState<ApiRecord[]>([]),[next,setNext]=useState<string|null>(null),[overview,setOverview]=useState<ApiRecord|null>(null),
 [run,setRun]=useState<ApiRecord|null>(null),[history,setHistory]=useState<ApiRecord[]>([]),[historyNext,setHistoryNext]=useState<string|null>(null),
 [inputs,setInputs]=useState<ApiRecord|null>(null),[operation,setOperation]=useState<ApiRecord|null>(null),[message,setMessage]=useState(''),[busy,setBusy]=useState(false),[denied,setDenied]=useState(false);
 const generation=useRef(0),selection=useRef(0),pending=useRef<{signature:string;key:string}|null>(null);
 useEffect(()=>{const list=generation,detail=selection;return()=>{list.current++;detail.current++;};},[locationId]);
 function fail(error:unknown){
  if(error instanceof ApiRequestError&&[401,403,404].includes(error.status)){
   generation.current++;selection.current++;setDenied(true);setWindows([]);setNext(null);setOverview(null);setRun(null);setInputs(null);setHistory([]);setHistoryNext(null);setOperation(null);pending.current=null;setBusy(false);
  }
  setMessage(error instanceof Error?error.message:'Comparison unavailable. Refresh and retry.');
 }
 async function load(append=false){const g=++generation.current;setBusy(true);try{
  const page=await apiGet<{items:ApiRecord[];next_cursor:string|null}>(endpoint+'/pnc-windows?limit=25'+(append&&next?'&cursor='+encodeURIComponent(next):''));
  if(g!==generation.current)return;setWindows(old=>append?[...old,...page.items]:page.items);setNext(page.next_cursor);setMessage(page.items.length?'':'No posted PNC report windows yet. Upload, review and post a valid source report first.');
 }catch(e){if(g===generation.current)fail(e);}finally{if(g===generation.current)setBusy(false);}}
 async function inspect(windowId:string){const g=++selection.current;setBusy(true);setOverview(null);setRun(null);setInputs(null);setHistory([]);setHistoryNext(null);setOperation(null);try{
  const value=await apiGet<ApiRecord>(endpoint+'/pnc-windows/'+windowId+'/comparison');
  const page=await apiGet<{items:ApiRecord[];next_cursor:string|null}>(endpoint+'/pnc-windows/'+windowId+'/reconciliation-history?limit=25');
  if(g!==selection.current)return;setOverview(value);setRun(value.current as ApiRecord|null);setHistory(page.items);setHistoryNext(page.next_cursor);setMessage(value.current?'':'No completed comparison yet. Run reconciliation when authorized.');
 }catch(e){if(g===selection.current)fail(e);}finally{if(g===selection.current)setBusy(false);}}
 async function rerun(){if(!overview)return;const g=selection.current;setBusy(true);try{
  const w=overview.window as ApiRecord,report=overview.report as ApiRecord;
  const body={scope:'ONE_MACHINE',machine_id:(w.applicable_machine_ids as string[])[0],reports:[{report_id:report.id,expected_report_version:report.version}],expected_window_config_version_id:w.config_version_id};
  const signature=JSON.stringify([w.id,body]);if(pending.current?.signature!==signature)pending.current={signature,key:idempotencyKey('pnc-reconcile')};
  const receipt=await apiSend<ApiRecord>(endpoint+'/pnc-windows/'+String(w.id)+'/reconciliations','POST',body,pending.current.key);
  if(g!==selection.current)return;setOperation(receipt);pending.current=null;setMessage('Queued. This receipt is not a completed reconciliation.');
 }catch(e){if(g===selection.current)fail(e);}finally{if(g===selection.current)setBusy(false);}}
 async function status(){if(!operation||!overview)return;const g=selection.current;setBusy(true);try{
  const op=await apiGet<ApiRecord>(endpoint+'/pnc-reconciliation-operations/'+String(operation.operation_id));if(g!==selection.current)return;
  if(op.state==='succeeded'){await inspect(String((overview.window as ApiRecord).id));}else{setOperation(op);setMessage(op.state==='failed'?'Comparison could not complete under current authority. Refresh before retrying.':'Comparison is '+String(op.state)+'.');}
 }catch(e){if(g===selection.current)fail(e);}finally{if(g===selection.current)setBusy(false);}}
 async function oldRun(id:string){const g=++selection.current;setBusy(true);setInputs(null);try{
  const value=await apiGet<ApiRecord>(endpoint+'/pnc-reconciliations/'+id);if(g!==selection.current)return;setRun(value);setMessage('Retained run '+String(value.version)+'. Current authorization applies.');
 }catch(e){if(g===selection.current)fail(e);}finally{if(g===selection.current)setBusy(false);}}
 async function drill(){if(!run)return;const g=selection.current;try{
  const value=await apiGet<ApiRecord>(endpoint+'/pnc-reconciliations/'+String(run.id)+'/inputs');if(g===selection.current)setInputs(value);
 }catch(e){if(g===selection.current)fail(e);}}
 async function moreHistory(){if(!historyNext||!overview)return;const g=selection.current;try{
  const page=await apiGet<{items:ApiRecord[];next_cursor:string|null}>(endpoint+'/pnc-windows/'+String((overview.window as ApiRecord).id)+'/reconciliation-history?limit=25&cursor='+encodeURIComponent(historyNext));
  if(g!==selection.current)return;setHistory(old=>[...old,...page.items]);setHistoryNext(page.next_cursor);
 }catch(e){if(g===selection.current)fail(e);}}
 const window=overview?.window as ApiRecord|undefined,report=overview?.report as ApiRecord|undefined;
 const scopeResults=run?.scope_results as ApiRecord[]|undefined;
 const sourceId=run?(inputs?.report as ApiRecord|undefined)?.id??scopeResults?.[0]?.report_id:report?.id;
 return <section className="module-card" aria-label="PNC reconciliation" style={{overflowWrap:'anywhere'}}>
  <h2>PNC reconciliation</h2><p>Compare posted PNC reports with attributed PNC Safe Drops. POS receipt and daily completeness are separate.</p>
  <button className="module-button module-button--secondary" disabled={busy||denied} onClick={()=>void load()}>Browse PNC windows</button>
  {message&&<p role="status">{message}</p>}{denied&&<p role="alert">Access is unavailable. Reload to establish current authority.</p>}
  <ul>{windows.map(w=><li key={String(w.id)}><button className="module-button module-button--secondary" disabled={busy||denied} onClick={()=>void inspect(String(w.id))}>{String(w.local_start_date)} to {String(w.local_end_date)} — {String(w.timezone)}</button></li>)}</ul>
  {next&&<button disabled={busy||denied} onClick={()=>void load(true)}>More windows</button>}
  {window&&<div><h3>Window comparison</h3><p>{local(window.starts_at,String(window.timezone))} to {local(window.ends_at,String(window.timezone))} ({String(window.timezone)}). Start included; end excluded.</p>
   <p>Difference = report total − recorded total</p><p>Zero tolerance. Complete valid source coverage is required for a match.</p>
   <dl className="detail-grid"><div><dt>Recorded PNC Safe Drop total</dt><dd>{money(run?.recorded_total)}</dd></div><div><dt>Posted PNC report total</dt><dd>{money(run?run.machine_total:report?.machine_total)}</dd></div><div><dt>Difference</dt><dd>{money(run?.difference)}</dd></div><div><dt>Comparison state</dt><dd>{String(run?.status??'pending').replaceAll('_',' ')}</dd></div></dl>
   {Boolean(sourceId)&&<a href={endpoint+'/pnc-reports/'+String(sourceId)}>{run?'Read captured source report':'Read posted source report'}</a>}
   {overview?.can_rerun===true&&!denied&&<button className="module-button module-button--secondary" disabled={busy||Boolean(operation)&&operation?.state!=='failed'} onClick={()=>void rerun()}>Run reconciliation</button>}
   <button className="module-button module-button--secondary" disabled={denied} onClick={()=>void inspect(String(window.id))}>Refresh comparison</button>
   {operation&&<div><p>Processing: {String(operation.state)}</p><button disabled={busy||denied} onClick={()=>void status()}>Check reconciliation processing</button></div>}
   {run&&<><p>Run version {String(run.version)}</p><button disabled={busy||denied} onClick={()=>void drill()}>View included records</button></>}
   {inputs&&<div><h4>Captured inputs</h4><p><a href={endpoint+'/pnc-reports/'+String((inputs.report as ApiRecord).id)}>Source report {String((inputs.report as ApiRecord).report_identifier)}</a>; report version {String((inputs.report as ApiRecord).version)}.</p><ul>{(inputs.drops as ApiRecord[]).map(d=><li key={String(d.id)}><a href={endpoint+'/safe-drops/'+String(d.record_id)+'/revisions'}>PNC Safe Drop revision {String(d.version)}</a>: {String(d.currency)} {String(d.amount)} minor units at {local(d.occurred_at,String(window.timezone))}</li>)}</ul></div>}
   <h4>Retained run history</h4><ul>{history.map(h=><li key={String(h.id)}><button disabled={busy||denied} onClick={()=>void oldRun(String(h.id))}>Run {String(h.version)} — {String(h.status)}</button></li>)}</ul>{historyNext&&<button disabled={busy||denied} onClick={()=>void moreHistory()}>More run history</button>}
  </div>}
 </section>;
}
