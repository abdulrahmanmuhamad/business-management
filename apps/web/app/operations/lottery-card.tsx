"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useConfirmLarge } from "../use-confirm-large";
import { apiGet, apiSend, intentFor, groupThousands, idempotencyKey, ApiRequestError, loadLargeLimit, type ApiRecord } from "../module-client-utils";
import { lotteryMinorUnits } from "../../lib/lottery-api";

const components = [["lottery_sales","Lottery Sales"],["lottery_payouts","Lottery Payouts"],["scratch_off_sales","Scratch-Off Sales"]] as const;
interface Row { actual:ApiRecord|null; registered:ApiRecord|null; difference:{currency:string;minor_units:string}|null; status:string }
interface Day { currency:string; currency_precision:number; can_create:boolean; lottery_sales:Row; lottery_payouts:Row; scratch_off_sales:Row }
export function lotteryAccessDenied(error:unknown):boolean {
  return error instanceof ApiRequestError && [401,403,404].includes(error.status);
}
export function lotteryDisplay(units:string,precision:number,signed=false):string {
  const value=BigInt(units),digits=(value<0n?-value:value).toString().padStart(precision+1,"0");
  return `${value<0n?"-":signed&&value>0n?"+":""}${precision===0?digits:`${groupThousands(digits.slice(0,-precision))}.${digits.slice(-precision)}`}`;
}
export function LotteryCard({locationId,businessDate,enabled,settingsVersion,canSettings,onSettings,canConfirmLarge=false}:{readonly canConfirmLarge?:boolean;readonly locationId:string;readonly businessDate:string;readonly enabled:boolean;readonly settingsVersion:number;readonly canSettings:boolean;readonly onSettings:(settings:{enabled:boolean;version:number})=>void}) {
  const confirmLarge = useConfirmLarge();
  const root=`/api/v1/locations/${locationId}/lottery`;
  const [on,setOn]=useState(enabled),[version,setVersion]=useState(settingsVersion),[day,setDay]=useState<Day|null>(null);
  const [message,setMessage]=useState(""),[busy,setBusy]=useState(false),[selected,setSelected]=useState<ApiRecord|null>(null);
  const [history,setHistory]=useState<ApiRecord[]>([]),[next,setNext]=useState<string|null>(null);
  const [drafts,setDrafts]=useState<Record<string,string>>({}),[amount,setAmount]=useState(""),[reason,setReason]=useState("");
  const [retry,setRetry]=useState<{id:string|null;conflict:boolean}|null>(null);
  const [viewing,setViewing]=useState(false);
  const generation=useRef(0),alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;generation.current+=1;};},[]);
  useEffect(()=>{const g=++generation.current;if(!on)return;
    void apiGet<Day>(`${root}?business_date=${businessDate}`).then(result=>{if(alive.current&&g===generation.current)setDay(result);})
      .catch(()=>{if(alive.current&&g===generation.current){setDay(null);setMessage("Lottery is unavailable under your current access.");}});
  },[root,businessDate,on]);
  const current=(g:number)=>alive.current&&g===generation.current;
  function close() {++generation.current;setSelected(null);setHistory([]);setNext(null);setAmount("");setReason("");setRetry(null);if(busy)setDay(null);setBusy(false);setViewing(false);}
  async function refresh(g:number) {const result=await apiGet<Day>(`${root}?business_date=${businessDate}`);if(current(g))setDay(result);}
  async function recover(id:string|null,conflict:boolean,g:number) {
    // Cached capabilities and head preconditions must not survive a failed command.
    setSelected(null);setHistory([]);setNext(null);setDay(null);setRetry(null);
    setMessage("Checking current Lottery access…");
    try {
      const [freshDay,detail,page]=await Promise.all([
        apiGet<Day>(`${root}?business_date=${businessDate}`),
        id?apiGet<ApiRecord>(`${root}/contributions/${id}`):Promise.resolve(null),
        id?apiGet<{items:ApiRecord[];next_cursor:string|null}>(`${root}/contributions/${id}/revisions`):Promise.resolve(null)
      ]);
      if(!current(g))return;
      setDay(freshDay);setSelected(detail);setHistory(page?.items??[]);setNext(page?.next_cursor??null);
      const capabilities=detail?.capabilities as ApiRecord|undefined;
      if(!capabilities?.can_correct){setAmount("");setReason("");}
      setMessage(conflict&&(!id||capabilities?.can_correct===true)
        ?"This cell changed. Your values are retained; review the current version before saving again."
        :"Lottery access changed. Review the available actions before trying again.");
    }catch(error){if(!current(g))return;
      setSelected(null);setHistory([]);setNext(null);setDay(null);
      if(lotteryAccessDenied(error)){setAmount("");setReason("");setDrafts({});setRetry(null);setMessage("Lottery is unavailable under your current access.");}
      else {setRetry({id,conflict});setMessage("Current Lottery access could not be checked. Refresh access before trying again.");}
    }
  }
  async function retryAccess() {const pending=retry;if(!pending)return;const g=++generation.current;setBusy(true);
    try{await recover(pending.id,pending.conflict,g);}finally{if(current(g))setBusy(false);}}
  async function toggle() {const g=++generation.current;setBusy(true);setSelected(null);setHistory([]);setRetry(null);try {const result=await apiSend<{enabled:boolean;version:number}>(`${root}/settings`,"POST",{enabled:!on,expected_version:version},idempotencyKey("lottery-settings"));
      if(current(g)){setOn(result.enabled);setVersion(result.version);onSettings(result);setSelected(null);setDay(null);setMessage("Lottery settings saved.");}}
    catch {if(current(g))setMessage("Settings changed or access was lost. Reload before trying again.");}finally{if(current(g))setBusy(false);}}
  async function view(id:string,cursor?:string) {const g=++generation.current;
    setSelected(null);setRetry(null);setBusy(false);setViewing(true);
    try {const [detail,page]=await Promise.all([apiGet<ApiRecord>(`${root}/contributions/${id}`),apiGet<{items:ApiRecord[];next_cursor:string|null}>(`${root}/contributions/${id}/revisions${cursor?`?cursor=${encodeURIComponent(cursor)}`:""}`)]);
      if(!alive.current||g!==generation.current)return;setSelected(detail);setHistory(prior=>cursor?[...prior,...page.items]:page.items);setNext(page.next_cursor);if(!cursor){setAmount("");setReason("");}}
    catch {if(alive.current&&g===generation.current){setSelected(null);setHistory([]);setMessage("Lottery history is unavailable under your current access.");}}
    finally{if(current(g))setViewing(false);}}
  async function save(event:FormEvent<HTMLFormElement>,action:"create"|"correct"|"cancel",component?:string,field?:string) {
    event.preventDefault();if(day===null||busy||retry!==null)return;
    if(action==="create"&&!day.can_create)return;
    if(action!=="create"&&(!selected||(selected.capabilities as ApiRecord)[action==="correct"?"can_correct":"can_cancel"]!==true))return;
    const cellKey=`${component}:${field}`;
    const units=action==="cancel"?null:lotteryMinorUnits(action==="create"?(drafts[cellKey]??""):amount,day.currency_precision);
    if(action!=="cancel"&&units===null){setMessage("Enter an exact nonnegative amount using the location currency precision.");return;}
    if(units!==null){const large=await confirmLarge(units,canConfirmLarge,await loadLargeLimit(locationId));if(!large.ok){setMessage(large.message);return;}}
    const body=action==="create"?{business_date:businessDate,component,field,amount:{currency:day.currency,minor_units:units}}:
      {expected_version:selected?.version,reason,...(action==="correct"?{amount:{currency:day.currency,minor_units:units}}:{})};
    const g=++generation.current;setBusy(true);setViewing(false);
    try {await apiSend(action==="create"?`${root}/contributions`:`${root}/contributions/${String(selected?.id)}/${action==="correct"?"corrections":"cancellation"}`,"POST",body,idempotencyKey("lottery"),undefined,undefined,intentFor("lottery.day",root));
      if(!current(g))return;setDrafts(prior=>({...prior,[cellKey]:""}));setSelected(null);setHistory([]);setAmount("");setReason("");await refresh(g);if(current(g))setMessage(action==="cancel"?"Lottery cell cancelled; its row is incomplete.":"Lottery cell saved.");}
    catch(error){if(!current(g))return;
      await recover(action==="create"?null:String(selected?.id),error instanceof ApiRequestError&&error.status===409,g);}
    finally{if(current(g))setBusy(false);}
  }
  return <section className="module-card" aria-label="Lottery"><h2>Lottery</h2>
    <p>Each difference is Actual − Registered. These comparisons do not change POS sales.</p>
    {canSettings?<button className="module-button module-button--secondary" disabled={busy} onClick={()=>void toggle()}>{on?"Disable Lottery":"Enable Lottery"}</button>:null}
    {message?<p role="status">{message}</p>:null}
    {retry?<button className="module-button" disabled={busy} onClick={()=>void retryAccess()}>Refresh Lottery access</button>:null}
    {selected||busy||retry||viewing?<button className="module-button module-button--secondary" onClick={close}>Close Lottery history</button>:null}
    {!on?<p>Lottery is disabled for this location.</p>:day?<div className="module-stack">{components.map(([key,label])=><section className="module-card" key={key} aria-label={label}>
      <h3>{label}</h3><p>{day[key].status==="complete"?`Difference: ${day.currency} ${lotteryDisplay(day[key].difference?.minor_units??"0",day.currency_precision,true)}`:"Incomplete — Actual or Registered is missing"}</p>
      <div className="module-grid module-grid--two">{(["Actual","Registered"] as const).map(field=>{const cell=day[key][field==="Actual"?"actual":"registered"],cellKey=`${label}:${field}`;
        return <div key={field}><h4>{field}</h4>{cell?<><p>{day.currency} {lotteryDisplay(String((cell.amount as ApiRecord).minor_units),day.currency_precision)}</p>
          <p>Author: Authorized member · Revision {String(cell.version)}</p><button className="module-button module-button--secondary" onClick={()=>void view(String(cell.id))}>View {label} {field} history</button></>:
          day.can_create?<form className="module-form" onSubmit={event=>void save(event,"create",label,field)}><label className="form-field">{label} {field} amount<input inputMode="decimal" required value={drafts[cellKey]??""} onChange={e=>setDrafts(prior=>({...prior,[cellKey]:e.target.value}))}/></label><button className="module-button" disabled={busy}>Save {label} {field}</button></form>:<p>Missing · Read-only</p>}</div>;})}</div></section>)}</div>:<p>Lottery values unavailable.</p>}
    {selected?<section className="module-card"><h3>Lottery cell history</h3><p>{String(selected.component)} · {String(selected.field)} · Current revision {String(selected.version)}</p>
      {history.map(r=><p key={String(r.version)}>Revision {String(r.version)} · {String(r.status)} · {day?.currency} {lotteryDisplay(String((r.amount as ApiRecord).minor_units),Number(r.currency_precision))} · Actor {String(r.actor_id)}</p>)}
      {next?<button className="module-button" onClick={()=>void view(String(selected.id),next)}>Load more Lottery revisions</button>:null}
      {(selected.capabilities as ApiRecord).can_correct===true?<form className="module-form" onSubmit={e=>void save(e,"correct")}><label className="form-field">Correct Lottery amount<input inputMode="decimal" required value={amount} onChange={e=>setAmount(e.target.value)}/></label><label className="form-field">Lottery correction reason<input required value={reason} onChange={e=>setReason(e.target.value)}/></label><button className="module-button" disabled={busy}>Save Lottery correction</button></form>:null}
      {(selected.capabilities as ApiRecord).can_cancel===true?<form className="module-form" onSubmit={e=>void save(e,"cancel")}><label className="form-field">Lottery cancellation reason<input required value={reason} onChange={e=>setReason(e.target.value)}/></label><button className="module-button" disabled={busy}>Cancel Lottery cell</button></form>:null}
    </section>:null}
  </section>;
}
