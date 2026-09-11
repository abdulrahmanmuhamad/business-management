"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { authClient } from "../../../lib/auth-client";

interface PasskeySummary { readonly id: string; readonly name?: string | undefined; readonly createdAt: Date }

export function SecurityControls() {
  const router = useRouter();
  const [passkeys, setPasskeys] = useState<readonly PasskeySummary[]>([]);
  const [message, setMessage] = useState("");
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
  return (
    <section className="security-card">
      <h2>Passkeys</h2>
      <p>Passkeys are the preferred authentication and recovery-resistant factor.</p>
      <ul>{passkeys.map((key) => <li key={key.id}>{key.name ?? "Passkey"}</li>)}</ul>
      <button type="button" className="primary" onClick={() => void addPasskey()}>Register a passkey</button>
      <button type="button" onClick={() => void signOut()}>Sign out and revoke this session</button>
      <p role="status" aria-live="polite">{message}</p>
    </section>
  );
}
