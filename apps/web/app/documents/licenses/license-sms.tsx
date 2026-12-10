'use client';

import { useEffect, useState, type FormEvent } from 'react';
import type { LicenseSmsContact, LicenseSmsSettings } from '@bm/database';
import { apiGet, apiSend, idempotencyKey } from '../../module-client-utils';
import { KeptNotice, useKeptState } from '../../form-session';

const own = '/api/v1/me/license-sms';
const issue = (e: unknown) => e instanceof Error ? e.message : 'Please try again.';
type Contact = LicenseSmsContact & { readonly available: boolean };
const empty = { phone: '', consent: false };
export function MyLicenseSms() {
  const [contact, setContact] = useState<Contact | null>(null), [problem, setProblem] = useState<string | null>(null);
  const [value, setValue] = useState(empty), [initial, setInitial] = useState(empty);
  const [challenge, setChallenge] = useState<string | null>(null), [code, setCode] = useState(''), [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const kept = useKeptState({ kind: 'license.sms.phone', path: own, label: 'My SMS reminder phone', value, initial, restore: setValue, ready: contact?.available === true });
  useEffect(() => {
    let alive = true;
    void apiGet<Contact>(own).then(c => { if (alive) { setContact(c); setChallenge(c.challenge_id); } }).catch(e => { if (alive) setProblem(issue(e)); });
    return () => { alive = false; };
  }, []);
  async function request(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setBusy(true); setProblem(null); setNotice(''); kept.markSubmitted();
    try {
      const r = await apiSend<{ challenge_id: string }>(`${own}/request`, 'POST', value, idempotencyKey('sms-code'));
      setChallenge(r.challenge_id); setCode(''); setInitial(value); kept.confirmSaved(); setNotice('Enter the code sent to your phone. It expires in 10 minutes.');
    } catch (e) { setProblem(issue(e)); } finally { setBusy(false); }
  }
  async function confirm(event: FormEvent) {
    event.preventDefault(); if (busy || !challenge) return;
    setBusy(true); setProblem(null); setNotice('');
    try { setContact(await apiSend<Contact>(`${own}/confirm`, 'POST', { challenge_id: challenge, code }, idempotencyKey('sms-confirm'))); setChallenge(null); setCode(''); setNotice('Your phone is verified and SMS reminders are enabled. Select recipients on each license.'); }
    catch (e) { setProblem(issue(e)); } finally { setBusy(false); }
  }
  async function disable() {
    if (busy) return; setBusy(true); setProblem(null); setNotice('');
    try { setContact(await apiSend<Contact>(own, 'PATCH', { action: 'disable' }, idempotencyKey('sms-disable'))); setChallenge(null); setCode(''); kept.cancel(); setValue(empty); setInitial(empty); setNotice('SMS reminders are turned off for your account in this business.'); }
    catch (e) { setProblem(issue(e)); } finally { setBusy(false); }
  }
  return <section className="lc-location" aria-label="My SMS reminders"><h2>My SMS reminders</h2>
    {problem && <p className="dc-error" role="alert">{problem}</p>}{notice && <p role="status">{notice}</p>}
    {!contact && !problem && <p role="status">Loading SMS settings…</p>}
    {contact && !contact.available && <p>SMS reminders are not available yet. Email and app reminders remain available.</p>}
    {contact?.available && <>
      <p>{contact.opted_in ? `Enabled for ${contact.phone}.` : 'SMS is optional. Verify your own phone to receive license reminders.'}</p>
      <KeptNotice session={kept} />
      <form onSubmit={request}><label>My US mobile number<input type="tel" autoComplete="tel" inputMode="tel" required pattern="\+1[2-9][0-9]{2}[2-9][0-9]{6}" placeholder="+12025550102" value={value.phone} disabled={busy} onChange={e => setValue(v => ({ ...v, phone: e.target.value }))} /></label>
        <label className="lc-check"><input type="checkbox" required checked={value.consent} disabled={busy} onChange={e => setValue(v => ({ ...v, consent: e.target.checked }))} />
          I agree to receive Fuel Hub verification codes and license renewal reminders at my number. Up to three reminders per license renewal, plus codes I request. Message and data rates may apply. Reply STOP to opt out or HELP for help. Consent is optional.</label>
        <p><a href="/legal/sms-terms" target="_blank" rel="noreferrer">SMS terms</a> · <a href="/legal/sms-privacy" target="_blank" rel="noreferrer">SMS privacy</a></p>
        <button type="submit" className="dc-btn" disabled={busy}>{busy ? 'Please wait…' : 'Send verification code'}</button>
      </form>
      {challenge && <form onSubmit={confirm}><label>Verification code<input type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6} required value={code} disabled={busy} onChange={e => setCode(e.target.value)} /></label>
        <button type="submit" className="dc-btn" disabled={busy}>Verify phone &amp; enable SMS</button></form>}
    </>}
    {contact && (contact.opted_in || contact.challenge_id || challenge) && <button type="button" className="dc-btn dc-btn--outline" disabled={busy} onClick={() => void disable()}>Turn off my SMS reminders</button>}
  </section>;
}

interface Choices { readonly version: number; readonly revision: number; readonly members: readonly string[] }
export function LicenseSmsRecipients({ locationId, licenseId }: { readonly locationId: string; readonly licenseId: string }) {
  const path = `/api/v1/locations/${locationId}/licenses/${licenseId}/sms`;
  const [settings, setSettings] = useState<LicenseSmsSettings | null>(null), [problem, setProblem] = useState<string | null>(null), [notice, setNotice] = useState('');
  const [value, setValue] = useState<Choices>({ version: 0, revision: 0, members: [] }), [initial, setInitial] = useState(value), [busy, setBusy] = useState(false);
  const kept = useKeptState({ kind: 'license.sms.recipients', path, record: licenseId, label: 'License SMS recipients', value, initial, restore: setValue, ready: settings !== null });
  function accept(next: LicenseSmsSettings) {
    const choices = { version: next.version, revision: next.revision, members: next.recipients.filter(p => p.selected).map(p => p.membership_id) };
    setSettings(next); setInitial(choices); setValue(choices);
  }
  useEffect(() => {
    let alive = true;
    void apiGet<LicenseSmsSettings>(path).then(s => { if (alive) accept(s); }).catch(e => { if (alive) setProblem(issue(e)); });
    return () => { alive = false; };
  }, [path]);
  async function save(event: FormEvent) {
    event.preventDefault(); if (busy || !settings) return; setBusy(true); setProblem(null); setNotice(''); kept.markSubmitted();
    try { accept(await apiSend<LicenseSmsSettings>(path, 'PUT', value, idempotencyKey('sms-recipients'))); kept.confirmSaved(); setNotice('SMS recipient choices saved.'); }
    catch (e) { setProblem(issue(e)); } finally { setBusy(false); }
  }
  async function reload() {
    if (busy) return; setBusy(true); setProblem(null); setNotice('');
    try { const next = await apiGet<LicenseSmsSettings>(path); kept.cancel(); accept(next); }
    catch (e) { setProblem(issue(e)); } finally { setBusy(false); }
  }
  return <section className="lc-location" aria-label="License SMS recipients"><h2>SMS recipients</h2>
    <p>Recipients enable SMS and verify their own phones under My SMS reminders. These texts follow this license&apos;s saved reminder schedule.</p>
    {problem && <p className="dc-error" role="alert">{problem}</p>}{notice && <p role="status">{notice}</p>}
    {!settings && !problem && <p role="status">Loading SMS recipients…</p>}
    <KeptNotice session={kept} />
    {settings && <form onSubmit={save}><fieldset disabled={busy}><legend>Who receives SMS reminders?</legend>
      {settings.recipients.map(p => <label className="lc-check" key={p.membership_id}><input type="checkbox" aria-label={`SMS for ${p.name}`} checked={value.members.includes(p.membership_id)} disabled={!p.available && !value.members.includes(p.membership_id)}
        onChange={e => setValue(v => ({ ...v, members: e.target.checked ? [...v.members, p.membership_id] : v.members.filter(id => id !== p.membership_id) }))} />{p.name}{!p.available && ' — SMS not enabled'}</label>)}</fieldset>
      <button className="dc-btn" type="submit" disabled={busy || !kept.dirty}>Save SMS recipients</button>
    </form>}
    <button className="dc-btn dc-btn--outline" type="button" disabled={busy || kept.dirty} onClick={() => void reload()}>Refresh SMS settings</button>
    {settings && <><h3>SMS delivery history</h3>{settings.deliveries.length === 0 ? <p>No SMS reminders attempted yet.</p> : <ul>{settings.deliveries.map((d, i) => <li key={i}>{d.status.replaceAll('_', ' ')}{d.error_code ? ` (provider code ${d.error_code})` : ''} · {new Date(d.created_at).toLocaleString()}</li>)}</ul>}<p>Queued or accepted means the provider has not yet confirmed delivery.</p></>}
  </section>;
}
