"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

const tenantId = "00000000-0000-4000-8000-000000001000";
const locationId = "00000000-0000-4000-8000-000000001101";
const users = {
  "admin-none@platform-demo.invalid": { id: "00000000-0000-4000-8000-000000003006" },
  "admin-read@platform-demo.invalid": { id: "00000000-0000-4000-8000-000000003007", grant: "00000000-0000-4000-8000-000000006001" },
  "admin-full@platform-demo.invalid": { id: "00000000-0000-4000-8000-000000003008", grant: "00000000-0000-4000-8000-000000006002" }
} as const;

export function DemoSupportActions({ email }: { readonly email: string }) {
  const router = useRouter(); const [message, setMessage] = useState(""); const [busy, setBusy] = useState(false);
  const actor = users[email as keyof typeof users]; if (actor === undefined) return null;
  async function send(url: string, body: Record<string, unknown>) {
    setBusy(true); setMessage(""); try { const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) });
      const value = await response.json().catch(() => null) as { message?: string } | null; if (!response.ok) throw new Error(value?.message ?? `Request failed (${response.status})`); return true;
    } catch (error) { setMessage(error instanceof Error ? error.message : "Unable to continue."); return false; } finally { setBusy(false); }
  }
  if ("grant" in actor) return <section className="pending-action"><h2>Approved demo support</h2><p>Select the bounded Harbor support grant. The business owner remains the authority; this is not impersonation.</p>
    <button disabled={busy} onClick={() => void send("/api/v1/session/support-grant", { tenantId, grantId: actor.grant }).then((ok) => { if (ok) { router.push("/"); router.refresh(); } })}>Enter approved support mode</button><p role="status">{message}</p></section>;
  return <section className="pending-action"><h2>No business access</h2><p>This administrator has no grant. Request one-hour READ ONLY access for Maple Harbor Fuel, then sign in as the owner to approve it.</p>
    <button disabled={busy} onClick={() => void send("/api/v1/support-grants", { administrator_id: actor.id, location_ids: [locationId], actions: ["view"], fields: ["operations.*"],
      starts_at: new Date().toISOString(), ends_at: new Date(Date.now()+3600000).toISOString(), notes: "Owner Demo support request", mode: "READ_ONLY", record_types: ["operations"] }).then((ok) => { if (ok) setMessage("Support requested. Switch to the owner account to approve it."); })}>Request READ ONLY support</button><p role="status">{message}</p></section>;
}
