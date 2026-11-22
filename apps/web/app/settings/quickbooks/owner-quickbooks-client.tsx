"use client";

import { useState } from "react";
import type { QbOwnerPage } from "@bm/database";

const when = (iso: string | null | undefined) => iso ? new Date(iso).toLocaleString("en-US", { day: "numeric", month: "short", year: "numeric" }) : "";
const monthOf = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

/** The owner's QuickBooks settings (canvas "Owner · Settings → QuickBooks"). */
export function OwnerQuickbooksClient({ initial, addresses }: { readonly initial: QbOwnerPage; readonly addresses: readonly { readonly label: string; readonly url: string }[] }) {
  const [page, setPage] = useState(initial);
  const [environment, setEnvironment] = useState<"sandbox" | "production">(initial.app?.environment ?? "sandbox");
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const switching = page.app !== null && environment !== page.app.environment;
  const connectedCount = page.locations.filter(l => l.connection !== null).length;

  async function call(url: string, body: object, ok: string) {
    setBusy(true); setMessage(null);
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({})) as QbOwnerPage & { message?: string };
      if (!res.ok) { setMessage({ kind: "error", text: data.message ?? "That did not save." }); return; }
      setPage(data); setMessage({ kind: "ok", text: ok }); setSecret(""); setClientId(""); setConfirm(null);
    } catch { setMessage({ kind: "error", text: "The connection dropped. Try again." }); } finally { setBusy(false); }
  }
  function save(event: React.FormEvent) {
    event.preventDefault();
    const id = clientId.trim();
    if (id === "" && page.app === null) { setMessage({ kind: "error", text: "Paste the Client ID." }); return; }
    if (switching && connectedCount > 0 && confirm !== "switch") { setConfirm("switch"); return; }
    void call("/api/v1/quickbooks/owner", { environment, client_id: id === "" ? undefined : id, client_secret: secret.trim() }, "Keys saved.");
  }
  async function copy(url: string) {
    try { await navigator.clipboard.writeText(url); setCopied(url); } catch { setCopied(null); }
  }

  return <div className="qb-owner">
    <a className="text-link" href="/settings">‹ Back to Settings</a>
    <header className="owner-heading"><h1>QuickBooks</h1>
      <p>Your accountant sends closed months to QuickBooks Online, one company per location. Set up once here; he connects each company on his QuickBooks page.</p></header>
    {message ? <p className={`module-message module-message--${message.kind === "ok" ? "success" : "error"}`} role={message.kind === "ok" ? "status" : "alert"}>{message.text}</p> : null}

    <section className="section-card qb-owner__card" aria-labelledby="qb-steps">
      <h2 id="qb-steps">1 · Your Intuit app</h2>
      <ol className="qb-owner__steps">
        <li>Sign in at <a href="https://developer.intuit.com" target="_blank" rel="noreferrer">developer.intuit.com</a> → <strong>Create an app</strong> → QuickBooks Online and Payments → scope <strong>Accounting</strong>.</li>
        <li>In the app&apos;s <strong>Settings → Redirect URIs</strong>, add the Redirect URI below (once under Development, once under Production).</li>
        <li>Copy the <strong>Client ID</strong> and <strong>Client Secret</strong> from <strong>Keys and credentials</strong> and paste them in step 2.</li>
        <li>For real companies: <strong>Production → App assessment questionnaire</strong>, using the addresses below.</li>
      </ol>
      <div className="qb-owner__urls">
        {addresses.map(a => <div className="qb-owner__url" key={a.label}>
          <span className="muted">{a.label}</span><code>{a.url}</code>
          <button type="button" className="module-button module-button--secondary" onClick={() => void copy(a.url)}>{copied === a.url ? "Copied" : "Copy"}</button>
        </div>)}
      </div>
    </section>

    <form className="section-card qb-owner__card" aria-labelledby="qb-keys" onSubmit={save}>
      <div className="qb-owner__head">
        <h2 id="qb-keys">2 · Keys</h2>
        {page.app ? <span className="qb-owner__saved">Saved · {page.app.environment === "production" ? "real companies" : "test companies"} · by {page.app.updated_by ?? "you"}, {when(page.app.updated_at)}</span> : null}
      </div>
      <fieldset className="qb-owner__env">
        <legend>Which companies</legend>
        <label className="toggle-field"><input type="radio" name="env" checked={environment === "sandbox"} onChange={() => { setEnvironment("sandbox"); setConfirm(null); }} /> Test companies (Development keys)</label>
        <label className="toggle-field"><input type="radio" name="env" checked={environment === "production"} onChange={() => { setEnvironment("production"); setConfirm(null); }} /> Real companies (Production keys, after Intuit&apos;s approval)</label>
      </fieldset>
      <div className="qb-owner__fields">
        <label className="form-field"><span>Client ID</span><input autoComplete="off" spellCheck={false} maxLength={200} value={clientId}
          placeholder={page.app ? `${page.app.client_id_hint} (saved) · paste a new one to replace it` : "Paste from Intuit"} onChange={e => setClientId(e.target.value)} /></label>
        <label className="form-field"><span>Client Secret</span><input type="password" autoComplete="new-password" spellCheck={false} maxLength={200} value={secret}
          placeholder={page.app ? "Saved · paste a new one to replace it" : "Paste from Intuit"} onChange={e => setSecret(e.target.value)} /></label>
      </div>
      <p className="field-note">The secret is stored encrypted and never shown again. Switching between test and real companies (or to another app) disconnects every company; he connects them again.</p>
      {confirm === "switch" ? <p className="module-message module-message--warning" role="alert">This disconnects {connectedCount} compan{connectedCount === 1 ? "y" : "ies"}. Press Save keys again to go ahead.</p> : null}
      <div className="button-cluster"><button className="module-button" disabled={busy}>Save keys</button></div>
    </form>

    <section className="section-card qb-owner__card" aria-labelledby="qb-cos">
      <h2 id="qb-cos">3 · Connected companies</h2>
      {page.locations.map(l => <div className="qb-owner__row" key={l.id}>
        <div><strong>{l.name}</strong>
          <div className={l.connection === null ? "muted" : l.connection.status === "reconnect" ? "qb-owner__bad" : "qb-owner__good"}>
            {l.connection === null ? "Not connected" : l.connection.status === "reconnect" ? `Reconnect needed: ${l.connection.last_error ?? "QuickBooks sign-in expired"}`
              : `Connected to "${l.connection.company_name ?? "QuickBooks company"}" · ${l.last_sent ? `last sent ${monthOf(l.last_sent.month)} on ${when(l.last_sent.finished_at)}` : "nothing sent yet"}`}
          </div>
          {l.connection === null || l.connection.status !== "active" ? null : <div className={l.approval.approved ? "qb-owner__good" : "qb-owner__bad"}>
            {l.approval.approved ? `Approved: nothing but "${l.approval.approved_company ?? "this company"}" (company ${l.approval.approved_realm ?? ""}) gets entries.`
              : `Not approved yet: nothing is sent. Check that "${l.connection.company_name ?? "this company"}" (company ${l.approval.connected_realm ?? ""}) is the right books for ${l.name}, then approve it.`}
          </div>}</div>
        {l.connection === null || l.connection.status !== "active" ? null : l.approval.approved
          ? <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void call("/api/v1/quickbooks/owner/withdraw", { location_id: l.id }, `Approval withdrawn for ${l.name}.`)}>Withdraw approval</button>
          : l.approval.connected_realm === null ? null
            : <button type="button" className="module-button" disabled={busy} onClick={() => void call("/api/v1/quickbooks/owner/approve", { location_id: l.id, realm_id: l.approval.connected_realm }, `${l.name}: company approved.`)}>Approve this company</button>}
        {l.connection === null ? null : confirm === l.id
          ? <div className="button-cluster"><button type="button" className="module-button module-button--secondary" onClick={() => setConfirm(null)}>Keep</button>
            <button type="button" className="module-button module-button--danger" disabled={busy} onClick={() => void call("/api/v1/quickbooks/owner/disconnect", { location_id: l.id }, `${l.name} disconnected.`)}>Disconnect</button></div>
          : <button type="button" className="module-button module-button--danger" disabled={busy} onClick={() => setConfirm(l.id)}>Disconnect</button>}
      </div>)}
      <p className="field-note">Every send is in the accountant&apos;s activity list on People → Accountants.</p>
    </section>
  </div>;
}
