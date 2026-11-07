"use client";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useConfirmLarge } from "../use-confirm-large";
import { apiGet, apiSend, groupThousands, idempotencyKey, ApiRequestError, loadLargeLimit, type ApiRecord } from "../module-client-utils";
import { lotteryMinorUnits } from "../../lib/lottery-api";
interface Page {items:ApiRecord[];next_cursor:string|null}
export function LotteryHistory({ canConfirmLarge = false }: { readonly canConfirmLarge?: boolean }) {
  const confirmLarge = useConfirmLarge();
  const [items,setItems]=useState<ApiRecord[]>([]),[next,setNext]=useState<string|null>(null),[revisions,setRevisions]=useState<ApiRecord[]>([]);
  const [historyNext,setHistoryNext]=useState<string|null>(null),[selected,setSelected]=useState(""),[message,setMessage]=useState("");
  const [detail,setDetail]=useState<ApiRecord|null>(null),[busy,setBusy]=useState(false);
  const selectionGeneration=useRef(0);
  const root="/api/v1/me/lottery/contributions";
  const load=useCallback(async(cursor:string|null)=>{try{const page=await apiGet<Page>(root+(cursor?`?cursor=${encodeURIComponent(cursor)}`:""));
    setItems(current=>cursor?[...current,...page.items]:page.items);setNext(page.next_cursor);setMessage("");}
    catch{setItems([]);setNext(null);setRevisions([]);setMessage("Personal Lottery history is unavailable under your current access.");}},[]);
  useEffect(()=>{let active=true;void apiGet<Page>(root).then(page=>{if(active){setItems(page.items);setNext(page.next_cursor);}})
    .catch(()=>{if(active)setMessage("Personal Lottery history is unavailable under your current access.");});return()=>{active=false;};},[]);
  async function history(id:string,cursor:string|null=null) {
    const generation=selectionGeneration.current;
    try{const page=await apiGet<Page>(`${root}/${id}/revisions${cursor?`?cursor=${encodeURIComponent(cursor)}`:""}`);
      if(generation!==selectionGeneration.current)return;
      setSelected(id);setRevisions(current=>cursor?[...current,...page.items]:page.items);setHistoryNext(page.next_cursor);}
    catch{setRevisions([]);setMessage("Personal Lottery history is unavailable under your current access.");}
  }
  async function open(id:string) {
    const generation=++selectionGeneration.current;
    try{const [record,page]=await Promise.all([apiGet<ApiRecord>(`${root}/${id}`),apiGet<Page>(`${root}/${id}/revisions`)]);
      if(generation!==selectionGeneration.current)return;
      setSelected(id);setDetail(record);setRevisions(page.items);setHistoryNext(page.next_cursor);setMessage("");}
    catch{if(generation===selectionGeneration.current){setDetail(null);setRevisions([]);setMessage("Personal Lottery history is unavailable under your current access.");}}
  }
  async function mutate(event:FormEvent<HTMLFormElement>,action:"correct"|"cancel") {
    event.preventDefault();if(detail===null)return;const form=event.currentTarget,data=new FormData(form);
    const units=lotteryMinorUnits(String(data.get("amount")??""),Number(detail.currency_precision));
    if(action==="correct"&&units===null){setMessage("Enter an exact nonnegative Lottery amount.");return;}
    if(units!==null){const large=await confirmLarge(units,canConfirmLarge,await loadLargeLimit(String((detail.location as ApiRecord).id)));if(!large.ok){setMessage(large.message);return;}}
    setBusy(true);
    try{await apiSend(`/api/v1/locations/${String((detail.location as ApiRecord).id)}/lottery/contributions/${String(detail.id)}/${action==="correct"?"corrections":"cancellation"}`,
      "POST",{expected_version:detail.version,reason:String(data.get("reason")??""),...(action==="correct"?{amount:{currency:(detail.amount as ApiRecord).currency,minor_units:units}}:{})},idempotencyKey("my-lottery"));
      form.reset();setDetail(null);await load(null);await history(selected);setMessage("Your Lottery contribution was updated.");}
    catch(error){if(error instanceof ApiRequestError&&error.status===409){setDetail(await apiGet<ApiRecord>(`${root}/${selected}`).catch(()=>null));
        setMessage("This contribution changed. Your values are retained; review the current version before saving again.");}
      else setMessage("This Lottery change is unavailable under your current authority.");}
    finally{setBusy(false);}
  }
  if(items.length===0&&!message)return null;
  return <section className="module-card"><h2>My Lottery contributions</h2>{message?<p role="status">{message}</p>:null}
    {items.map(item=><div key={String(item.id)}><p>{String((item.location as ApiRecord).name)} · {String(item.business_date)} · {String(item.status)}</p>
      <button className="module-button module-button--secondary" onClick={()=>void open(String(item.id))}>View my Lottery history</button></div>)}
    {next?<button className="module-button" onClick={()=>void load(next)}>Load more of my Lottery contributions</button>:null}
    {revisions.map(r=>{const precision=Number(r.currency_precision),units=String((r.amount as ApiRecord).minor_units).padStart(precision+1,"0");
      return <p key={String(r.version)}>Lottery revision {String(r.version)} · {String((r.amount as ApiRecord).currency)} {precision===0?groupThousands(units):`${groupThousands(units.slice(0,-precision))}.${units.slice(-precision)}`} · {String(r.status)}</p>;})}
    {historyNext?<button className="module-button" onClick={()=>void history(selected,historyNext)}>Load more of my Lottery revisions</button>:null}
    {detail?<p>Selected Lottery contribution: {String((detail.location as ApiRecord).name)} · {String(detail.business_date)}</p>:null}
    {detail&&(detail.capabilities as ApiRecord)?.can_correct===true?<form key={String(detail.id)+":correct"} className="module-form" onSubmit={event=>void mutate(event,"correct")}>
      <label className="form-field">Correct my Lottery amount<input name="amount" inputMode="decimal" required/></label>
      <label className="form-field">My Lottery correction reason<input name="reason" required/></label><button className="module-button" disabled={busy}>Save my Lottery correction</button></form>:null}
    {detail&&(detail.capabilities as ApiRecord)?.can_cancel===true?<form key={String(detail.id)+":cancel"} className="module-form" onSubmit={event=>void mutate(event,"cancel")}>
      <label className="form-field">My Lottery cancellation reason<input name="reason" required/></label><button className="module-button" disabled={busy}>Cancel my Lottery contribution</button></form>:null}
  </section>;
}
