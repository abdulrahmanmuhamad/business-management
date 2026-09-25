"use client";
import { useEffect,useState } from "react";
import { apiSend,idempotencyKey } from "../../module-client-utils";
export function RedeemInvitationClient({invitationId}:{readonly invitationId:string}){const [token,setToken]=useState(""),[message,setMessage]=useState("");
 useEffect(()=>{const handle=window.setTimeout(()=>{const hash=new URLSearchParams(window.location.hash.slice(1));setToken(hash.get("token")??"");window.history.replaceState(null,"",window.location.pathname)},0);return()=>window.clearTimeout(handle)},[]);
 async function redeem(){try{await apiSend(`/api/v1/support-invitations/${invitationId}/redeem`,"POST",{token},idempotencyKey("support-invitation-redeem"));setMessage("Support request submitted. The owner must approve it before you can activate access.")}catch(error){setMessage(error instanceof Error?error.message:"Invitation could not be redeemed.")}}
 return <div className="module-form">{token?<button className="module-button" type="button" onClick={()=>void redeem()}>Submit Support Request</button>:<p role="alert">This invitation link is incomplete.</p>}{message?<p role="status">{message}</p>:null}</div>}
