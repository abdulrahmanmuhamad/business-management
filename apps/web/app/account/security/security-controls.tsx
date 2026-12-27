"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { authClient, PASSKEY_EXTENSIONS } from "../../../lib/auth-client";
import { forgetMessages } from "../../messages/forget";
import { KeptNotice, useKeptState } from "../../form-session";

interface PasskeySummary { readonly id: string; readonly name?: string | undefined; readonly createdAt: Date }

export function SecurityControls({initialName}:{readonly initialName:string}) {
  const router = useRouter();
  const [passkeys, setPasskeys] = useState<readonly PasskeySummary[]>([]);
  const [message, setMessage] = useState("");
  const [name,setName]=useState(initialName);
  // FX-06: a changed display name is kept in this app session until it is saved (passkeys are never part of it).
  const kept=useKeptState({kind:"account.name",path:"",label:"Display name",value:name,initial:initialName,restore:setName});
  async function refresh() {
    const result = await authClient.passkey.listUserPasskeys();
    if (result.data !== null) setPasskeys(result.data);
  }
  useEffect(() => {
    let active = true;
    void authClient.passkey.listUserPasskeys().then((result) => {
      if (active && result.data !== null) setPasskeys(result.data);
    });
    return () => { active = false; };
  }, []);
  async function addPasskey() {
    setMessage("");
    const result = await authClient.passkey.addPasskey({ name: "Business Management passkey", extensions: PASSKEY_EXTENSIONS });
    if (result.error !== null) setMessage(result.error.message ?? "Passkey registration failed.");
    else { setMessage("Passkey registered."); await refresh(); }
  }
  async function signOut() {
    const result = await authClient.signOut();
    if (result.error !== null) { setMessage("You are still signed in. Check your connection, then try again."); return; }
    // Everything this tab holds for this person goes: Messages keys and words in memory, and typing that was never saved.
    // Then a full page load, so nothing in memory reaches the next person on the same phone.
    await forgetMessages();
    window.location.assign(new URL("/sign-in", window.location.href).href);
  }
  async function updateProfile(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setMessage("");const normalized=name.trim();
    if(normalized.length<1||normalized.length>100){setMessage("Display name must contain 1 to 100 characters.");return;}
    kept.markSubmitted();const result=await authClient.updateUser({name:normalized});
    if(result.error!==null)setMessage(result.error.message??"Display name update failed.");
    else{kept.confirmSaved();setName(normalized);setMessage("Display name updated. Business authority and role were unchanged.");router.refresh();}
  }
  return (
    <section className="security-card">
      <h2>Profile</h2>
      <p>Your display name does not change your role in the business.</p>
      <form className="module-form" onSubmit={(event)=>void updateProfile(event)}><KeptNotice session={kept}/><label className="form-field"><span>Display name</span><input value={name} onChange={(event)=>setName(event.target.value)} required maxLength={100} autoComplete="name"/></label><button type="submit" className="primary">Update display name</button></form>
      <h2>Passkeys</h2>
      <p>Passkeys are the preferred authentication and recovery-resistant factor.</p>
      <ul>{passkeys.map((key) => <li key={key.id}>{key.name ?? "Passkey"}</li>)}</ul>
      <button type="button" className="primary" onClick={() => void addPasskey()}>Register a passkey</button>
      <button type="button" onClick={() => void signOut()}>Sign out and revoke this session</button>
      <p role="status" aria-live="polite">{message}</p>
    </section>
  );
}
