"use client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CustomerExportReceipt } from "@bm/database";
import { apiGet, apiSend, ApiRequestError, idempotencyKey } from "../../module-client-utils";
import { useConfirm } from "../../confirm-dialog";

const states = { queued: "Waiting to prepare", preparing: "Preparing your files", ready: "Ready to download",
  failed: "Could not prepare", authorization_lost: "Access changed — sign in and retry", prepared:"Prepared — check the archive",unavailable:"Archive unavailable" };
const reasons: Readonly<Record<string,string>> = {
  INTEGRITY_FAILURE: "An original file could not be verified. Ask support to check it before retrying.",
  PROVIDER_UNAVAILABLE: "Private storage is unavailable. Check status or contact support before retrying.",
  CAPACITY_UNAVAILABLE: "Export storage is busy. Existing records remain available; ask support if this continues.",
  SCHEMA_COVERAGE: "Export coverage needs an engineering update. Ask support to check this request.",
  AUTHORIZATION_LOST: "Your access changed while this was being prepared. Sign in and retry the same request.",
  SNAPSHOT_FAILED: "The consistent data snapshot could not finish. Check status before retrying.",
  EXPORT_FAILED: "Preparation did not finish. Check status or contact support before starting another export.",
  ARTIFACT_UNAVAILABLE:"The saved archive cannot be verified. Contact support before preparing another export. Your receipt and business records are kept."
};
const pendingChange = "bm-customer-export-pending";
const noChange = () => () => undefined;
function subscribePending(changed: () => void) {
  window.addEventListener("storage", changed); window.addEventListener(pendingChange, changed);
  return () => { window.removeEventListener("storage", changed); window.removeEventListener(pendingChange, changed); };
}
function retainedRequest(storageKey: string): string|null {
  try {
    const value=sessionStorage.getItem(storageKey);
    return value!==null&&value.length>=8&&value.length<=200?value:null;
  } catch { return null; }
}
function retainRequest(storageKey: string, value: string|null) {
  try {
    if(value===null)sessionStorage.removeItem(storageKey);else sessionStorage.setItem(storageKey,value);
    window.dispatchEvent(new Event(pendingChange));
  } catch { /* In-memory original-command recovery remains available. */ }
}
export function CustomerExportClient({ tenantId, actorId, initial }: { readonly tenantId: string; readonly actorId: string; readonly initial: readonly CustomerExportReceipt[] }) {
  const confirm = useConfirm(), storageKey = `bm.customer-export.pending.${tenantId}.${actorId}`;
  const [items,setItems] = useState(initial), [message,setMessage] = useState("");
  const [busy,setBusy] = useState(false), [denied,setDenied] = useState(false), [memoryPending,setPending] = useState(false);
  const hydrated=useSyncExternalStore(noChange,()=>true,()=>false);
  const retained=useSyncExternalStore(subscribePending,useCallback(()=>retainedRequest(storageKey),[storageKey]),()=>null);
  const pending=memoryPending||retained!==null;
  const [checking,setChecking] = useState<string|null>(null);
  const key = useRef<string|null>(null), locked = useRef(false), active = useRef(true);
  const path = `/api/v1/customer/exports?tenant_id=${tenantId}`;
  useEffect(() => {
    active.current = true;
    return () => { active.current=false; };
  },[storageKey]);
  const refresh = useCallback(async () => {
    try {
      const result = await apiGet<{ readonly items: readonly CustomerExportReceipt[] }>(path);
      if (active.current) { setItems(result.items); setDenied(false); }
    } catch (error) {
      if (!active.current) return;
      if (error instanceof ApiRequestError && [401,403,404].includes(error.status)) { setItems([]); setDenied(true); }
      setMessage(error instanceof Error ? error.message : "Export status could not be refreshed.");
    }
  },[path]);
  const running = items.some(item => item.state === "queued" || item.state === "preparing");
  useEffect(() => {
    if (!running || denied) return;
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(); },5000);
    return () => window.clearInterval(timer);
  },[running,denied,refresh]);
  async function prepare() {
    if (locked.current || denied || !hydrated) return;
    locked.current=true; setBusy(true); setMessage("");
    try {
      if(key.current===null&&retained!==null)key.current=retained;
      if (key.current === null) {
        const decision = await confirm({ title: "Prepare the business export?",
          message: "The archive includes every location, retained financial and payroll history, and private original files. Download it only to a device you trust.",
          confirmLabel: "Prepare export", cancelLabel: "Cancel" });
        if (!decision.confirmed || !active.current) return;
        key.current=idempotencyKey("customer-export"); setPending(true);
        retainRequest(storageKey,key.current);
      }
      const record = await apiSend<CustomerExportReceipt>("/api/v1/customer/exports","POST",{ tenant_id:tenantId,format_version:1 },key.current);
      retainRequest(storageKey,null);
      key.current=null;
      if (active.current) {
        setPending(false); setItems(previous=>[record,...previous.filter(item=>item.id!==record.id)].slice(0,20));
        setMessage(record.state==="ready"?"Your original export is ready.":"Your export request is recorded. You can leave this page and return to check it.");
      }
    } catch (error) {
      if (active.current) {
        if (error instanceof ApiRequestError && [401,403,404].includes(error.status)) { setItems([]); setDenied(true); }
        setMessage(error instanceof Error ? error.message : "No confirmation arrived. Retry the same request or refresh status.");
      }
    } finally { locked.current=false; if (active.current) setBusy(false); }
  }
  async function verify(record:CustomerExportReceipt) {
    if(checking!==null||denied)return;
    setChecking(record.id);setMessage("");
    try {
      const checked=await apiGet<CustomerExportReceipt>(`/api/v1/customer/exports/${record.id}?tenant_id=${tenantId}`);
      if(active.current)setItems(previous=>previous.map(item=>item.id===checked.id?checked:item));
    } catch(error) {
      if(active.current){
        if(error instanceof ApiRequestError&&[401,403,404].includes(error.status)){setItems([]);setDenied(true);}
        setMessage(error instanceof Error?error.message:"Archive availability could not be checked.");
      }
    } finally {if(active.current)setChecking(null);}
  }
  return <div className="module-stack"><header className="owner-heading"><h1>Customer data export</h1>
    <p>All locations and retained business history for the selected business, with original file versions and checksums.</p></header>
    <section className="module-card"><h2>Prepare a complete copy</h2>
      <p>Preparation runs in the background. Credentials, other businesses and other people’s private unfinished forms are excluded; the archive describes its coverage.</p>
      <p>Exporting keeps your records. It does not cancel the service or delete history.</p>
      {message && <p role="status">{message}</p>}
      {pending && <p role="status">Retry will use the same export request. You can refresh status first.</p>}
      {denied ? <p role="alert">Your current access does not allow this business export. Sign in again or ask the primary owner.</p>
        : <button className="module-button" type="button" disabled={busy||!hydrated} onClick={()=>void prepare()}>{busy?"Checking request…":pending?"Retry same export request":"Prepare business export"}</button>}
      <button className="module-button module-button--secondary" type="button" disabled={busy||denied} onClick={()=>void refresh()}>Refresh export status</button>
    </section>
    {!denied && <section className="module-card"><h2>Recent requests</h2>
      {items.length===0 ? <p>No export requests yet.</p> : <ul>{items.map(item=><li key={item.id}>
        <strong>{states[item.state]}</strong><span> · {new Date(item.created_at).toLocaleString()}</span>
        {item.error_code && <p>{reasons[item.error_code]??"Preparation needs review. Contact support."}</p>}
        {(item.state==="prepared"||item.state==="unavailable")&&<button type="button" className="module-button module-button--secondary" disabled={checking!==null||busy} onClick={()=>void verify(item)}>{checking===item.id?"Checking archive…":item.state==="unavailable"?"Recheck archive":"Check archive for download"}</button>}
        {(item.state==="failed"||item.state==="authorization_lost")&&item.attempts<5&&<button type="button" className="module-button module-button--secondary" disabled={busy||pending} onClick={()=>{
          key.current=item.request_key; setPending(true); retainRequest(storageKey,item.request_key);
          void prepare();
        }}>Retry this export request</button>}
        {item.state==="failed"&&item.attempts>=5&&<p>Automatic attempts ended. Contact support to resolve the problem before preparing another export.</p>}
        {item.state==="ready"&&item.download_path&&<p><a className="text-link" href={item.download_path}>Download complete archive</a></p>}
        {item.state==="ready"&&item.sha256&&<details><summary>Verify this download</summary><p>SHA-256: <code>{item.sha256}</code></p><p>Archive size: {item.byte_size} bytes. File and data checksums are inside the archive.</p></details>}
      </li>)}</ul>}
    </section>}
  </div>;
}
