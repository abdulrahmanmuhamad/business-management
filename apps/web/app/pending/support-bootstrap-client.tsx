"use client";
import { useEffect,useState } from "react";
import { useRouter } from "next/navigation";
import { apiGet,apiSend,idempotencyKey,type ApiRecord,type PageResult,valueOf } from "../module-client-utils";

export function SupportBootstrapClient(){const [grants,setGrants]=useState<readonly ApiRecord[]>([]),[message,setMessage]=useState("");
 const router=useRouter();
 async function load(){try{const page=await apiGet<PageResult>("/api/v1/me/support-grants");setGrants(page.items??[])}catch{/* Non-administrators remain in the ordinary pending state. */}}
 useEffect(()=>{const handle=window.setTimeout(()=>void load(),0);return()=>window.clearTimeout(handle)},[]);
 async function activate(item:ApiRecord){try{await apiSend("/api/v1/session/support-grant","POST",{grantId:String(item.id)},idempotencyKey("support-activate"));router.push("/");router.refresh()}catch(error){setMessage(error instanceof Error?error.message:"Grant activation failed.")}}
 if(grants.length===0)return null;
 return <section className="record-panel"><h2>Support Requests</h2>{message?<p role="alert">{message}</p>:null}{grants.map(item=><div className="record-row record-row--static" key={String(item.id)}><span><strong>{valueOf(item,"state")}</strong><small>{valueOf(item,"mode")} · {Array.isArray(item.location_ids)?item.location_ids.length:0} location(s)</small></span>{item.state==="approved"?<button className="module-button" type="button" onClick={()=>void activate(item)}>Activate Approved Access</button>:<span>Owner approval required</span>}</div>)}</section>
}
