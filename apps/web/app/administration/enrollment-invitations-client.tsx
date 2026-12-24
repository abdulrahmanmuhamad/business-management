"use client";

import { KeptForm } from "../form-session";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiRequestError, apiGet, apiSend, idempotencyKey, type ApiRecord } from "../module-client-utils";
import { StoreChoice } from './partner-stores';
import { authorityLost } from '../use-authorized-read';

/** `stores`: the owner's stores, for inviting a partner with only some of them. Left out for everyone else. */
export function EnrollmentInvitationsClient({ stores }: { readonly stores?: readonly { readonly locationId: string; readonly name: string }[] } = {}) {
  const [role, setRole] = useState('employee'), [all, setAll] = useState(true), [picked, setPicked] = useState<readonly string[]>([]);
  const partnerStores = stores !== undefined && role === 'partner', names = (stores ?? []).filter(store => picked.includes(store.locationId)).map(store => store.name);
  const [items, setItems] = useState<readonly ApiRecord[]>([]);
  const [link, setLink] = useState("");
  const [message, setMessage] = useState("");
  const [tone, setTone] = useState<"success" | "warning" | "error">("success");
  const say = (text: string, kind: "success" | "warning" | "error" = "success") => { setMessage(text); setTone(kind); };
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState(1), [filter, setFilter] = useState('all'), [loaded, setLoaded] = useState(false);
  const alive = useRef(true), generation = useRef(0);
  const pendingRotation = useRef(new Map<string, string>());
  async function load() {
    const epoch = ++generation.current;
    try { const result = await apiGet<{ items: ApiRecord[] }>("/api/v1/enrollment-invitations");
      if (alive.current && epoch === generation.current) { setItems(result.items ?? []); setLoaded(true); }
    } catch (error) { if (alive.current && epoch === generation.current) { if (authorityLost(error)) { setItems([]); setLoaded(false); setLink(''); } setMessage('Invitations unavailable. Refresh to recheck current access.'); setTone('error'); } }
  }
  useEffect(() => { alive.current = true; const epoch = generation; const timer = window.setTimeout(() => void load(), 0); return () => { alive.current = false; epoch.current++; window.clearTimeout(timer); }; }, []);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (step === 1) setRole(String(new FormData(event.currentTarget).get("role")));
    if (step === 2 && partnerStores && !all && names.length === 0) { say("Pick at least one store.", "error"); return; }
    if (step < 3) { setMessage(""); setStep(step + 1); return; } setBusy(true); setLink(""); setMessage("");
    const form = new FormData(event.currentTarget);
    try {
      const result = await apiSend<ApiRecord>("/api/v1/enrollment-invitations", "POST", {
        email: String(form.get("email") ?? "").trim(), role: String(form.get("role")),
        expiresInHours: Number(form.get("expiry")), ...(partnerStores && !all ? { location_ids: picked } : {})
      }, idempotencyKey("user-enrollment-create"));
      setLink(`${window.location.origin}${String(result.redeem_url ?? "")}`);
      say(result.email_sent === true
        ? "Invitation created and emailed. The private link is also shown here once, as a backup."
        : "Invitation created, but the email could not be sent. Copy this private link now and send it to them yourself.",
      result.email_sent === true ? "success" : "warning");
      await load();
    } catch (error) { say(error instanceof Error ? error.message : "Invitation could not be created.", "error"); }
    finally { setBusy(false); }
  }
  async function action(item: ApiRecord, operation: "revoke" | "rotate") {
    setBusy(true); setLink(""); setMessage("");
    try {
      const commandId = `${String(item.id)}:${Number(item.version)}`;
      const replacementSecret = pendingRotation.current.get(commandId) ?? (() => {
        const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
        return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
      })();
      if (operation === "rotate") pendingRotation.current.set(commandId, replacementSecret);
      await apiSend<ApiRecord>(`/api/v1/enrollment-invitations/${String(item.id)}/${operation}`, "POST",
        operation === "rotate" ? { expectedVersion: Number(item.version), expiresInHours: 24, replacementSecret } : { expectedVersion: Number(item.version) },
        idempotencyKey(`user-enrollment-${operation}`));
      if (operation === "rotate") { setLink(`${window.location.origin}/enroll#token=${encodeURIComponent(replacementSecret)}`); pendingRotation.current.delete(commandId); }
      say(operation === "rotate" ? "Invitation rotated. The previous link is invalid." : "Invitation revoked.");
      await load();
    } catch (error) {
      if (operation === "rotate" && error instanceof ApiRequestError && error.status < 500) pendingRotation.current.delete(`${String(item.id)}:${Number(item.version)}`);
      say(error instanceof Error ? error.message : "Invitation could not be updated.", "error");
    }
    finally { setBusy(false); }
  }
  return <details className="module-card" id="invitations">
    <summary>Invitations — {loaded ? items.length < 50 ? `${items.filter(item => item.state === 'pending').length} pending` : 'pending count unavailable (latest 50)' : 'loading pending count'}</summary>
    <p className="module-eyebrow">Controlled enrollment</p><h2 id="user-enrollment-heading">Invite user</h2>
    <p>Invite an exact recipient. Membership activates only after that recipient verifies the email and redeems this link.</p>
    {message ? <p className={`module-message module-message--${tone}`} role="status">{message}</p> : null}
    <KeptForm kind="setup.invitation" locationId={""} label="Invitation" className="module-form" onSubmit={(event) => void create(event)}>
      <p>Step {step} of 3 · {step === 1 ? 'Email and role' : step === 2 ? 'Location & access' : 'Review and submit'}</p>
      <div hidden={step !== 1 && step !== 3}><label className="form-field"><span>Exact recipient email</span><input name="email" type="email" required maxLength={254} autoComplete="off" readOnly={step === 3} /></label>
      <label className="form-field"><span>Intended tenant role</span><select name="role" aria-readonly={step === 3}><option value="employee">Employee</option><option value="manager">Manager</option><option value="partner">Partner</option></select></label>
      <label className="form-field"><span>Expires after</span><select name="expiry" defaultValue="24"><option value="1">1 hour</option><option value="24">24 hours</option><option value="72">3 days</option><option value="168">7 days</option></select></label></div>
      {step === 2 && partnerStores && <><StoreChoice all={all} picked={picked} stores={stores} onAll={setAll} onPick={setPicked} /><p className="field-note">The stores are ready the first time the partner signs in. You can change them later.</p></>}
      {step === 2 && !partnerStores && <section><h3>Location & access</h3><p>The invitation backend creates enrollment only. After the recipient verifies their email and redeems the invitation, open the person on this page: Role & stores adds locations, and the switches choose what they can use.</p><p>No location assignment or permission is submitted with this invitation.</p></section>}
      {step === 3 && partnerStores && <p>Partner with {all ? 'all stores' : `only ${names.join(', ')}`}. Check the email, role and expiry above. This creates a private enrollment link.</p>}
      {step === 3 && !partnerStores && <p>Review the recipient, business role and expiry above. Location access will be configured separately after redemption. This creates a private enrollment link using existing delivery behavior.</p>}
      <div className="button-cluster">{step > 1 && <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => setStep(step - 1)}>Back</button>}<button className="module-button" disabled={busy}>{step < 3 ? 'Continue' : 'Create Invitation'}</button></div>
    </KeptForm>
    {link ? <div className="module-form module-form--inline"><label className="form-field"><span>Private invitation link — copy now</span><input value={link} readOnly /></label><button className="module-button module-button--secondary" type="button" onClick={() => void navigator.clipboard.writeText(link)}>Copy Link</button></div> : null}
    <h3>Invitation history</h3><label className="form-field">Invitation status<select value={filter} onChange={event => setFilter(event.target.value)}><option value="all">All statuses</option>{['pending', 'redeemed', 'expired', 'revoked', 'invalid'].map(state => <option key={state}>{state}</option>)}</select></label><button className="module-button module-button--secondary" disabled={busy} onClick={() => void load()}>Refresh invitations</button>
    {items.length === 50 && <p>Only the latest 50 invitations are supplied. A complete pending count and older-history pagination are unavailable.</p>}
    {loaded && items.length === 0 ? <p className="empty-inline">No invitations.</p> : <div className="record-list">{items.filter(item => filter === 'all' || item.state === filter).map((item) =>
      <div className="record-row record-row--static" key={String(item.id)}><span><strong>{String(item.recipient_label)}</strong><small>{String(item.intended_role)}{item.location ? ` · ${String(item.location)}` : ''} · {String(item.state)} · expires {String(item.expires_at)}</small>{item.invited_by_role === 'manager' && item.invited_by ? <small>Invited by {String(item.invited_by)} (manager)</small> : null}</span>
        {item.state === "pending" ? <span className="button-cluster"><button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => void action(item, "rotate")}>Rotate Link</button><button className="module-button module-button--danger" type="button" disabled={busy} onClick={() => void action(item, "revoke")}>Revoke</button></span> : <span>{item.state === 'invalid' ? 'invalid: the person who sent it can no longer invite to this store' : String(item.state)}</span>}</div>)}</div>}
    <p className="field-note">Location assignment and delegated permissions are separate owner actions after redemption.</p>
  </details>;
}
