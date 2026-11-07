"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useConfirmLarge } from "../use-confirm-large";
import { apiGet, apiSend, groupThousands, idempotencyKey, ApiRequestError, loadLargeLimit, type ApiRecord } from "../module-client-utils";
import { ebtMinorUnits } from "../../lib/ebt-api";

interface Day { business_date:string; currency_precision:number; timezone:string; subtotal:{currency:string;minor_units:string};
  missing_shift_ids:string[]; contributions:ApiRecord[]; shifts:ApiRecord[] }
function money(units:string,precision:number):string {
  if(precision===0)return units;
  const digits=units.padStart(precision+1,"0");return `${groupThousands(digits.slice(0,-precision))}.${digits.slice(-precision)}`;
}
interface EbtCardProps { readonly locationId: string; readonly businessDate: string; readonly canConfirmLarge?: boolean }
export function EbtCard(props: EbtCardProps) {
  return <EbtDayCard key={props.locationId+":"+props.businessDate} {...props}/>;
}
function EbtDayCard({locationId,businessDate,canConfirmLarge=false}: EbtCardProps) {
  const confirmLarge = useConfirmLarge();
  const [day,setDay]=useState<Day|null>(null),[message,setMessage]=useState(""),[busy,setBusy]=useState(false);
  const [selected,setSelected]=useState<ApiRecord|null>(null),[history,setHistory]=useState<ApiRecord[]>([]),[next,setNext]=useState<string|null>(null);
  const [draft,setDraft]=useState<{amount:string;reason:string;recordId:string|null}|null>(null);
  const generation=useRef(0),alive=useRef(true);
  const dayGeneration=useRef(0),detailGeneration=useRef(0),historyGeneration=useRef(0);
  const selectedId=useRef<string|null>(null);
  const [headBusy,setHeadBusy]=useState(false);
  const [denied,setDenied]=useState(false);
  useEffect(()=>{alive.current=true;const g=generation;return()=>{alive.current=false;g.current++;};},[]);
  const current=(g:number)=>alive.current&&g===generation.current;
  function fail(error:unknown) {
    if(error instanceof ApiRequestError&&[401,403,404].includes(error.status)) {
      generation.current++;selectedId.current=null;setHeadBusy(false);setBusy(false);setDenied(true);setDay(null);setSelected(null);setHistory([]);setNext(null);setDraft(null);
    }
    setMessage("EBT is unavailable under your current access. Reload to establish current authority.");
  }
  const root=`/api/v1/locations/${locationId}/ebt`;
  async function load() {
    const g=generation.current,request=++dayGeneration.current;
    try { const result=await apiGet<Day>(`${root}?business_date=${businessDate}`);
      if(!current(g)||request!==dayGeneration.current)return null;setDay(result);return result;
    } catch(error) { if(current(g)&&request===dayGeneration.current)fail(error);return null; }
  }
  useEffect(()=>{let active=true;const g=generation.current,request=++dayGeneration.current;
    void apiGet<Day>(`${root}?business_date=${businessDate}`).then(result=>{
      if(active&&current(g)&&request===dayGeneration.current){setDay(result);setMessage("");}
    }).catch(error=>{if(active&&current(g)&&request===dayGeneration.current)fail(error);});
    return()=>{active=false;};},[root,businessDate]);
  function clearSelection() {
    detailGeneration.current++;historyGeneration.current++;selectedId.current=null;
    setSelected(null);setHistory([]);setNext(null);setHeadBusy(false);
  }
  async function readHistory(recordId:string,cursor:string|null,g=generation.current) {
    const request=++historyGeneration.current;
    try { const page=await apiGet<{items:ApiRecord[];next_cursor:string|null}>(
      `${root}/contributions/${recordId}/revisions${cursor?`?cursor=${encodeURIComponent(cursor)}`:""}`);
      if(!current(g)||request!==historyGeneration.current||selectedId.current!==recordId)return;
      setHistory(items=>cursor?[...items,...page.items]:page.items);setNext(page.next_cursor);
    } catch(error) {
      if(!current(g)||request!==historyGeneration.current||selectedId.current!==recordId)return;
      if(error instanceof ApiRequestError&&[401,403,404].includes(error.status))fail(error);
      else setMessage("Refresh EBT history before continuing.");
    }
  }
  async function view(record:ApiRecord) {
    const g=generation.current,request=++detailGeneration.current,recordId=String(record.id);
    historyGeneration.current++;selectedId.current=recordId;
    setSelected(null);setHistory([]);setNext(null);setHeadBusy(true);
    try {
      // Historical revisions never supply the current command head or capabilities.
      const head=await apiGet<ApiRecord>(`${root}/contributions/${recordId}`);
      if(!current(g)||request!==detailGeneration.current||selectedId.current!==recordId)return null;
      setSelected(head);
      await readHistory(recordId,null,g);
      if(!current(g)||request!==detailGeneration.current||selectedId.current!==recordId)return null;
      return head;
    } catch(error) {
      if(current(g)&&request===detailGeneration.current&&selectedId.current===recordId)fail(error);
      return null;
    } finally { if(current(g)&&request===detailGeneration.current)setHeadBusy(false); }
  }
  async function submit(event:FormEvent<HTMLFormElement>,action:"create"|"correct"|"cancel",shift?:string) {
    event.preventDefault();if(day===null||busy||headBusy||denied||action!=="create"&&selected===null)return;
    const g=generation.current,selectionRequest=detailGeneration.current,recordId=selected?String(selected.id):null;
    const form=event.currentTarget,data=new FormData(form);
    const units=action==="cancel"?null:ebtMinorUnits(String(data.get("amount")??""),day.currency_precision);
    if(action!=="cancel"&&units===null){setMessage("Enter a nonnegative amount using the location currency precision.");return;}
    const amount={currency:day.subtotal.currency,minor_units:units};
    if(units!==null){const large=await confirmLarge(units,canConfirmLarge,await loadLargeLimit(locationId));if(!large.ok){setMessage(large.message);return;}}
    const body=action==="create"?{business_date:businessDate,shift_assignment_id:shift,amount}:
      {expected_version:selected?.version,...(action==="correct"?{amount}:{}),reason:String(data.get("reason")??"")};
    const url=action==="create"?`${root}/contributions`:`${root}/contributions/${recordId}/${action==="correct"?"corrections":"cancellation"}`;
    setBusy(true);
    try {
      await apiSend(url,"POST",body,idempotencyKey("ebt"));if(!current(g))return;
      form.reset();setDraft(null);
      if(selectedId.current===recordId)clearSelection();
      setMessage(action==="cancel"?"Contribution cancelled; shift coverage is missing.":"EBT contribution saved.");
      await load();
    } catch(error) {
      if(!current(g))return;
      if(error instanceof ApiRequestError&&error.status===409) {
        if(selectedId.current===recordId&&selectionRequest===detailGeneration.current)setHeadBusy(true);
        const fresh=await load();
        if(!current(g)||selectionRequest!==detailGeneration.current||selectedId.current!==recordId)return;
        const target=recordId??fresh?.contributions.find(c=>c.shift_assignment_id===shift)?.id;
        setDraft({amount:String(data.get("amount")??""),reason:String(data.get("reason")??""),recordId:target?String(target):null});
        const recoveryRequest=target?detailGeneration.current+1:detailGeneration.current;
        const head=target?await view({id:target}):null;
        if(!current(g)||recoveryRequest!==detailGeneration.current||selectedId.current!==(target?String(target):recordId))return;
        setMessage(head?"This contribution changed. Your values are retained; review the current version before saving again.":
          "Your values are retained. Reopen EBT history to establish the current contribution before saving again.");
        if(!target)setHeadBusy(false);
      } else fail(error);
    } finally { if(current(g))setBusy(false); }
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
              <button className="module-button" disabled={busy||headBusy}>Save EBT for Shift {index+1}</button></form>:<p>Read-only shift</p>}
        </div>;})}</div>
      {selected?<div><h3>EBT contribution history</h3>{history.map(r=><p key={String(r.version)}>Revision {String(r.version)} · {String(r.status)}</p>)}
        <p>Current contribution version: {String(selected.version)}</p>
        {next?<button className="module-button" onClick={()=>void readHistory(String(selected.id),next)}>Load more EBT revisions</button>:null}
        {(selected.capabilities as ApiRecord)?.can_correct===true?<form key={String(selected.id)+":"+String(selected.version)+":correct"} className="module-form" onSubmit={event=>void submit(event,"correct")}>
          <label className="form-field">Correct EBT amount<input name="amount" inputMode="decimal" defaultValue={draft?.recordId===String(selected.id)?draft.amount:""} required/></label>
          <label className="form-field">Correction reason<input name="reason" defaultValue={draft?.recordId===String(selected.id)?draft.reason:""} required/></label><button className="module-button" disabled={busy||headBusy}>Save EBT correction</button></form>:null}
        {(selected.capabilities as ApiRecord)?.can_cancel===true?<form key={String(selected.id)+":"+String(selected.version)+":cancel"} className="module-form" onSubmit={event=>void submit(event,"cancel")}>
          <label className="form-field">Cancellation reason<input name="reason" defaultValue={draft?.recordId===String(selected.id)?draft.reason:""} required/></label><button className="module-button" disabled={busy||headBusy}>Cancel EBT contribution</button></form>:null}
      </div>:null}</>:<p>Coverage unavailable.</p>}
  </section>;
}
