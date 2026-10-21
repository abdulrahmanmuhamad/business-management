"use client";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { apiGet, apiSend, idempotencyKey, ApiRequestError, type ApiRecord } from "../module-client-utils";
import { ebtMinorUnits } from "../../lib/ebt-api";

interface Day { business_date:string; currency_precision:number; timezone:string; subtotal:{currency:string;minor_units:string};
  missing_shift_ids:string[]; contributions:ApiRecord[]; shifts:ApiRecord[] }
function money(units:string,precision:number):string {
  if(precision===0)return units;
  const digits=units.padStart(precision+1,"0");return `${digits.slice(0,-precision)}.${digits.slice(-precision)}`;
}
export function EbtCard({locationId,businessDate}:{readonly locationId:string;readonly businessDate:string}) {
  const [day,setDay]=useState<Day|null>(null),[message,setMessage]=useState(""),[busy,setBusy]=useState(false);
  const [selected,setSelected]=useState<ApiRecord|null>(null),[history,setHistory]=useState<ApiRecord[]>([]),[next,setNext]=useState<string|null>(null);
  const [draft,setDraft]=useState<{amount:string;reason:string;recordId:string|null}|null>(null);
  const generation=useRef(0),alive=useRef(true);
  const [denied,setDenied]=useState(false);
  useEffect(()=>{alive.current=true;const g=generation;return()=>{alive.current=false;g.current++;};},[]);
  const current=(g:number)=>alive.current&&g===generation.current;
  function fail(error:unknown) {
    if(error instanceof ApiRequestError&&[401,403,404].includes(error.status)) {
      generation.current++;setDenied(true);setDay(null);setSelected(null);setHistory([]);setNext(null);setDraft(null);
    }
    setMessage("EBT is unavailable under your current access. Reload to establish current authority.");
  }
  const root=`/api/v1/locations/${locationId}/ebt`;
  const load=useCallback(async()=>{const g=generation.current;try{const result=await apiGet<Day>(`${root}?business_date=${businessDate}`);if(!current(g))return null;setDay(result);return result;}
    catch(error){if(current(g))fail(error);return null;}},[root,businessDate]);
  useEffect(()=>{let active=true;const g=generation.current;void apiGet<Day>(`${root}?business_date=${businessDate}`).then(result=>{if(active&&current(g)){setDay(result);setMessage("");setSelected(null);}})
    .catch(()=>{if(active&&current(g)){setDay(null);setMessage("EBT coverage is unavailable under your current access.");}});return()=>{active=false;};},[root,businessDate]);
  async function view(record:ApiRecord) {
    const g=++generation.current;
    try{const page=await apiGet<{items:ApiRecord[];next_cursor:string|null}>(`${root}/contributions/${String(record.id)}/revisions`);
      if(!current(g))return;setSelected(record);setHistory(page.items);setNext(page.next_cursor);}catch(error){if(current(g))fail(error);}
  }
  async function submit(event:FormEvent<HTMLFormElement>,action:"create"|"correct"|"cancel",shift?:string) {
    event.preventDefault();if(day===null||busy||denied)return;const g=generation.current;const form=event.currentTarget,data=new FormData(form);
    const units=action==="cancel"?null:ebtMinorUnits(String(data.get("amount")??""),day.currency_precision);
    if(action!=="cancel"&&units===null){setMessage("Enter a nonnegative amount using the location currency precision.");return;}
    const amount={currency:day.subtotal.currency,minor_units:units};
    const body=action==="create"?{business_date:businessDate,shift_assignment_id:shift,amount}:
      {expected_version:selected?.version,...(action==="correct"?{amount}:{}),reason:String(data.get("reason")??"")};
    const url=action==="create"?`${root}/contributions`:`${root}/contributions/${String(selected?.id)}/${action==="correct"?"corrections":"cancellation"}`;
    setBusy(true);
    try{await apiSend(url,"POST",body,idempotencyKey("ebt"));if(!current(g))return;form.reset();setDraft(null);setSelected(null);setMessage(action==="cancel"?"Contribution cancelled; shift coverage is missing.":"EBT contribution saved.");await load();}
    catch(error){if(!current(g))return;if(error instanceof ApiRequestError&&error.status===409){const fresh=await load();
        const target=selected??fresh?.contributions.find(c=>c.shift_assignment_id===shift)??null;
        setDraft({amount:String(data.get("amount")??""),reason:String(data.get("reason")??""),recordId:target?String(target.id):null});
        if(selected&&fresh){setSelected(await apiGet<ApiRecord>(`${root}/contributions/${String(selected.id)}`).catch(()=>null));}
        else if(fresh&&shift){setSelected(fresh.contributions.find(c=>c.shift_assignment_id===shift)??null);}
        setMessage("This contribution changed. Your values are retained; review the current version before saving again.");}
      else {fail(error);}}
    finally{setBusy(false);}
  }
  return <section className="module-card" aria-label="EBT coverage"><h2>EBT</h2>
    <p>Shift contributions are a tender breakdown. Enter zero when there was no EBT; an empty shift remains missing.</p>
    {message?<p role="status">{message}</p>:null}
    {draft?<p>Unsaved values: {draft.amount?`amount ${draft.amount}`:""}{draft.reason?` · reason ${draft.reason}`:""}. These values have not been posted.</p>:null}
    {day&&!denied?<><p><strong>EBT subtotal: {day.subtotal.currency} {money(day.subtotal.minor_units,day.currency_precision)}</strong></p>
      <p>{day.missing_shift_ids.length===0&&day.shifts.length>0?"All shifts received":`${day.missing_shift_ids.length} shifts missing`}</p>
      <div className="module-stack">{day.shifts.map((shift,index)=>{const contribution=day.contributions.find(c=>c.shift_assignment_id===shift.shift_assignment_id);
        return <div className="module-card" key={String(shift.shift_assignment_id)}><h3>Shift {index+1}</h3>
          <p>{new Date(String(shift.starts_at)).toLocaleString(undefined,{timeZone:day.timezone,month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})} – {new Date(String(shift.ends_at)).toLocaleString(undefined,{timeZone:day.timezone,month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})}</p><p>{shift.status==="received"?"Received":"Missing"}</p>
          {contribution?<><p>{day.subtotal.currency} {money(String((contribution.amount as ApiRecord).minor_units),day.currency_precision)}</p>
            <button className="module-button module-button--secondary" type="button" onClick={()=>void view(contribution)}>View EBT history for Shift {index+1}</button></>:
            shift.can_contribute===true?<form className="module-form" onSubmit={event=>void submit(event,"create",String(shift.shift_assignment_id))}>
              <label className="form-field">EBT amount for Shift {index+1}<input name="amount" inputMode="decimal" required/></label>
              <button className="module-button" disabled={busy}>Save EBT for Shift {index+1}</button></form>:<p>Read-only shift</p>}
        </div>;})}</div>
      {selected?<div><h3>EBT contribution history</h3>{history.map(r=><p key={String(r.version)}>Revision {String(r.version)} · {String(r.status)}</p>)}
        {next?<button className="module-button" onClick={()=>void apiGet<{items:ApiRecord[];next_cursor:string|null}>(`${root}/contributions/${String(selected.id)}/revisions?cursor=${encodeURIComponent(next)}`)
          .then(page=>{setHistory(current=>[...current,...page.items]);setNext(page.next_cursor);}).catch(()=>setMessage("Refresh EBT history before continuing."))}>Load more EBT revisions</button>:null}
        {(selected.capabilities as ApiRecord)?.can_correct===true?<form key={String(selected.id)+":correct"} className="module-form" onSubmit={event=>void submit(event,"correct")}>
          <label className="form-field">Correct EBT amount<input name="amount" inputMode="decimal" defaultValue={draft?.recordId===String(selected.id)?draft.amount:""} required/></label>
          <label className="form-field">Correction reason<input name="reason" defaultValue={draft?.recordId===String(selected.id)?draft.reason:""} required/></label><button className="module-button" disabled={busy}>Save EBT correction</button></form>:null}
        {(selected.capabilities as ApiRecord)?.can_cancel===true?<form key={String(selected.id)+":cancel"} className="module-form" onSubmit={event=>void submit(event,"cancel")}>
          <label className="form-field">Cancellation reason<input name="reason" required/></label><button className="module-button" disabled={busy}>Cancel EBT contribution</button></form>:null}
      </div>:null}</>:<p>Coverage unavailable.</p>}
  </section>;
}
