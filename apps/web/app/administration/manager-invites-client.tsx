'use client';
import { KeptForm } from "../form-session";
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';

/**
 * Owner, 18 Nov 2026: a manager invites employees and managers to the stores where the owner turned "Invite people"
 * on. Same card as the owner's invitations, plus the store. Accepting the link puts the person to work at that store.
 */
interface Invites {
  readonly stores: readonly { readonly location_id: string; readonly name: string }[];
  readonly items: readonly { readonly id: string; readonly version: number; readonly recipient_label: string; readonly intended_role: string;
    readonly location: string | null; readonly expires_at: string; readonly state: string }[];
}

export function ManagerInvitesClient() {
  const [data, setData] = useState<Invites | null>(null), [link, setLink] = useState(''), [message, setMessage] = useState(''), [tone, setTone] = useState<'success' | 'warning' | 'error'>('success'), [busy, setBusy] = useState(false);
  const say = (text: string, kind: 'success' | 'warning' | 'error' = 'success') => { setMessage(text); setTone(kind); };
  const [step, setStep] = useState(1), [filter, setFilter] = useState('all');
  const alive = useRef(true);
  async function load() {
    try { const value = await apiGet<Invites>('/api/v1/manager-invites'); if (alive.current) setData(value); }
    catch { if (alive.current) setData(null); }
  }
  useEffect(() => { alive.current = true; const timer = window.setTimeout(() => void load(), 0); return () => { alive.current = false; window.clearTimeout(timer); }; }, []);
  if (data === null || (data.stores.length === 0 && data.items.length === 0)) return null;
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (step < 3) { setStep(step + 1); return; }
    const form = new FormData(event.currentTarget);
    setBusy(true); setLink(''); setMessage('');
    try {
      const result = await apiSend<{ redeem_url: string; email_sent?: boolean }>('/api/v1/manager-invites', 'POST', {
        email: String(form.get('email') ?? '').trim(), role: String(form.get('role')), location_id: String(form.get('location')),
        expires_in_hours: Number(form.get('expiry'))
      }, idempotencyKey('manager-invite'));
      setLink(`${window.location.origin}${result.redeem_url}`);
      say(result.email_sent === true
        ? 'Invitation created and emailed. The private link is also shown here once, as a backup.'
        : 'Invitation created, but the email could not be sent. Copy this private link now and send it to them yourself.',
      result.email_sent === true ? 'success' : 'warning'); setStep(1);
      await load();
    } catch (error) { say(error instanceof Error ? error.message : 'Invitation could not be created.', 'error'); }
    finally { setBusy(false); }
  }
  async function revoke(id: string, version: number) {
    setBusy(true); setLink(''); setMessage('');
    try { setData(await apiSend<Invites>(`/api/v1/manager-invites/${id}/revoke`, 'POST', { expected_version: version }, idempotencyKey('manager-invite-revoke'))); say('Invitation revoked.'); }
    catch (error) { say(error instanceof Error ? error.message : 'Invitation could not be updated.', 'error'); }
    finally { setBusy(false); }
  }
  const pending = data.items.filter(item => item.state === 'pending').length;
  return <details className="module-card" id="invitations">
    <summary>Invitations — {pending} pending</summary>
    <p className="module-eyebrow">Controlled enrollment</p><h2 id="manager-invite-heading">Invite user</h2>
    {data.stores.length === 0
      ? <><p>The owner has turned off inviting for you. Your earlier invitations are listed below.</p>{message ? <p className={`module-message module-message--${tone}`} role="status">{message}</p> : null}</>
      : <>
        <p>Invite an exact recipient to a location you manage. When they verify the email and open the link, they join the business and start at that location with the normal employee or manager access. The owner sees them on the People list.</p>
        {message ? <p className={`module-message module-message--${tone}`} role="status">{message}</p> : null}
        <KeptForm kind="setup.manager-invite" locationId={""} label="Manager invitation" className="module-form" onSubmit={(event) => void create(event)}>
          <p>Step {step} of 3 · {step === 1 ? 'Email and role' : step === 2 ? 'Location' : 'Review and submit'}</p>
          <div hidden={step === 2}>
            <label className="form-field"><span>Exact recipient email</span><input name="email" type="email" required maxLength={254} autoComplete="off" readOnly={step === 3} /></label>
            <label className="form-field"><span>Role</span><select name="role" aria-readonly={step === 3}><option value="employee">Employee</option><option value="manager">Manager</option></select></label>
            <label className="form-field"><span>Expires after</span><select name="expiry" defaultValue="24"><option value="1">1 hour</option><option value="24">24 hours</option><option value="72">3 days</option><option value="168">7 days</option></select></label>
          </div>
          <div hidden={step === 1}>
            <label className="form-field"><span>Location</span><select name="location" required aria-readonly={step === 3}>{data.stores.map(store => <option key={store.location_id} value={store.location_id}>{store.name}</option>)}</select></label>
            <p className="field-note">Only locations you manage where the owner turned on Invite people for you.</p>
          </div>
          {step === 3 && <p>Review the recipient, role, location and expiry above. This creates a private enrollment link.</p>}
          <div className="button-cluster">{step > 1 && <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => setStep(step - 1)}>Back</button>}<button className="module-button" disabled={busy}>{step < 3 ? 'Continue' : 'Create Invitation'}</button></div>
        </KeptForm>
      </>}
    {link ? <div className="module-form module-form--inline"><label className="form-field"><span>Private invitation link — copy now</span><input value={link} readOnly /></label><button className="module-button module-button--secondary" type="button" onClick={() => void navigator.clipboard.writeText(link)}>Copy Link</button></div> : null}
    <h3>Invitation history</h3><label className="form-field">Invitation status<select value={filter} onChange={event => setFilter(event.target.value)}><option value="all">All statuses</option>{['pending', 'redeemed', 'expired', 'revoked', 'invalid'].map(state => <option key={state}>{state}</option>)}</select></label>
    {data.items.length === 0 ? <p className="empty-inline">No invitations.</p> : <div className="record-list">{data.items.filter(item => filter === 'all' || item.state === filter).map(item =>
      <div className="record-row record-row--static" key={item.id}><span><strong>{item.recipient_label}</strong><small>{item.intended_role} · {item.location ?? ''} · {item.state} · expires {item.expires_at}</small></span>
        {item.state === 'pending' ? <span className="button-cluster"><button className="module-button module-button--danger" type="button" disabled={busy} onClick={() => void revoke(item.id, item.version)}>Revoke</button></span> : <span>{item.state === 'invalid' ? 'invalid: you can no longer invite to this store' : item.state}</span>}</div>)}</div>}
  </details>;
}
