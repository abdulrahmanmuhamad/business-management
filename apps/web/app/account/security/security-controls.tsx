"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { authClient } from "../../../lib/auth-client";

interface PasskeySummary { readonly id: string; readonly name?: string | undefined; readonly createdAt: Date }

export function SecurityControls({initialName}:{readonly initialName:string}) {
  const router = useRouter();
  const [passkeys, setPasskeys] = useState<readonly PasskeySummary[]>([]);
  const [message, setMessage] = useState("");
  const [name,setName]=useState(initialName);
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
    const result = await authClient.passkey.addPasskey({ name: "Business Management passkey" });
    if (result.error !== null) setMessage(result.error.message ?? "Passkey registration failed.");
    else { setMessage("Passkey registered."); await refresh(); }
  }
  async function signOut() {
    await authClient.signOut();
    router.push("/sign-in");
    router.refresh();
  }
  async function updateProfile(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setMessage("");const normalized=name.trim();
    if(normalized.length<1||normalized.length>100){setMessage("Display name must contain 1 to 100 characters.");return;}
    const result=await authClient.updateUser({name:normalized});
    if(result.error!==null)setMessage(result.error.message??"Display name update failed.");
    else{setName(normalized);setMessage("Display name updated. Business authority and role were unchanged.");router.refresh();}
  }
  return (
    <section className="security-card">
      <h2>Profile</h2>
      <p>Your display name is separate from your authoritative business membership and role.</p>
      <form className="module-form" onSubmit={(event)=>void updateProfile(event)}><label className="form-field"><span>Display name</span><input value={name} onChange={(event)=>setName(event.target.value)} required maxLength={100} autoComplete="name"/></label><button type="submit" className="primary">Update display name</button></form>
      <h2>Passkeys</h2>
      <p>Passkeys are the preferred authentication and recovery-resistant factor.</p>
      <ul>{passkeys.map((key) => <li key={key.id}>{key.name ?? "Passkey"}</li>)}</ul>
      <button type="button" className="primary" onClick={() => void addPasskey()}>Register a passkey</button>
      <button type="button" onClick={() => void signOut()}>Sign out and revoke this session</button>
      <p role="status" aria-live="polite">{message}</p>
    </section>
  );
}
