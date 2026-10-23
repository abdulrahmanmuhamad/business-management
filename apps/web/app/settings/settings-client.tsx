'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { LocationSettings } from '@bm/database';
import { apiSend, ApiRequestError, idempotencyKey } from '../module-client-utils';
import { authorityLost, useAuthorizedRead } from '../use-authorized-read';
import { OperationalConfiguration } from './operational-configuration';
import { PncSettingsClient } from '../administration/pnc-settings-client';
import { useRouter } from 'next/navigation';
import { useSupportAuthority } from '../support-context';

type Proposal = { name: string; timezone: string; business_day_cutoff: string; pnc_cutoff: string };
const proposalOf = (s: LocationSettings): Proposal => ({ name: s.name, timezone: s.timezone, business_day_cutoff: s.business_day_cutoff, pnc_cutoff: s.pnc_cutoff });
export function SettingsClient({ locationId, canConfigureOperations }: { readonly locationId: string; readonly canConfigureOperations: boolean }) {
  const router = useRouter();
  const authority = useSupportAuthority();
  useEffect(() => { const refresh = () => router.refresh(); const timer = window.setInterval(refresh, 30_000); window.addEventListener('focus', refresh); return () => { window.clearInterval(timer); window.removeEventListener('focus', refresh); }; }, [router]);
  const url = `/api/v1/locations/${locationId}/settings`;
  const read = useAuthorizedRead<LocationSettings>(url);
  const [proposal, setProposal] = useState<Partial<Proposal> | null>(null), [base, setBase] = useState<LocationSettings | null>(null);
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false), [conflict, setConflict] = useState(false), [denied, setDenied] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const pending = useRef<{ body: object; key: string } | null>(null), lock = useRef(false), lifetime = useRef(0);
  useEffect(() => { const ref = lifetime; return () => { ref.current++; }; }, []);
  const settings = read.data;
  useEffect(() => { if (read.denied || settings?.transitions?.can_manage === false) pending.current = null; }, [read.denied, settings?.transitions?.can_manage]);
  const canManage = !denied && settings?.transitions?.can_manage === true && !read.denied;
  if ((read.denied || settings?.transitions?.can_manage === false) && (proposal !== null || base !== null || uncertain)) { setProposal(null); setBase(null); setUncertain(false); }
  async function reload() {
    if (lock.current) return;
    const current = await read.refresh();
    if (current) { setBase(current); setDenied(false); setConflict(false); setMessage('Current settings loaded. Review your retained proposal before saving.'); }
  }
  function edit(field: keyof Proposal, value: string) {
    if (!settings || uncertain || busy) return;
    setBase(previous => previous ?? settings);
    setProposal(previous => ({ ...previous, [field]: value }));
  }
  async function save(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (lock.current || !canManage || conflict || read.loading || read.error || !settings) return;
    const source = base ?? settings, draft = proposal ?? {};
    const changes = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== source[key as keyof Proposal]));
    if (!pending.current && Object.keys(changes).length === 0) { setMessage('No changes to save.'); return; }
    pending.current ??= { body: { expected_version: source.version, ...changes }, key: idempotencyKey('location-settings') };
    const command = pending.current, g = lifetime.current;
    lock.current = true; setBusy(true); setMessage('Saving settings…');
    try {
      await apiSend<LocationSettings>(url, 'PATCH', command.body, command.key, authority);
      if (g !== lifetime.current) return;
      pending.current = null; setUncertain(false); setProposal(null); setBase(null);
      setMessage('Settings saved. Reloading the persisted settings…');
      const saved = await read.refresh();
      if (g === lifetime.current && saved) setMessage('Settings saved and verified from the server. Historical records are preserved.');
    } catch (error) {
      if (g !== lifetime.current) return;
      if (authorityLost(error)) { setDenied(true); setProposal(null); setBase(null); pending.current = null; setUncertain(false); setMessage('Settings access was removed. Reload to check current access.'); void read.refresh(); }
      else if (error instanceof ApiRequestError && error.status === 409) { pending.current = null; setConflict(true); setUncertain(false); setMessage('Settings changed or this transition needs review. Your proposal is retained. Reload current settings before resubmitting.'); }
      else if (error instanceof ApiRequestError && error.status < 500) { pending.current = null; setUncertain(false); setMessage('The settings were not accepted. Check the name, time zone and cutoff values.'); }
      else { setUncertain(true); setMessage('The save outcome is uncertain. Retry the same save to resolve it safely before editing.'); }
    } finally { if (g === lifetime.current) { lock.current = false; setBusy(false); } }
  }
  const visible = !read.denied && !denied ? settings : null;
  const draft = visible ? { ...proposalOf(visible), ...proposal } : null;
  const restricted = (key: 'timezone' | 'business_day_cutoff' | 'pnc_cutoff') => (settings?.transitions?.[key].length ?? 1) > 0;
  return <div className="module-stack"><section className="module-hero"><p className="module-eyebrow">Location settings</p><h1>About and configuration</h1><p>Changes apply to future work. Saved business days, original amounts and report history keep their original configuration. Conflicting calendar intervals cannot be overwritten.</p></section>
    {read.loading && <p role="status">Loading current settings…</p>}{read.error && <p role="alert">{read.error}</p>}{message && <p role="status">{message}</p>}
    <div><button className="module-button module-button--secondary" disabled={busy || read.loading || uncertain} onClick={() => void reload()}>Reload current settings</button></div>
    {visible && draft && <><section className="module-card"><h2>{visible.name}</h2><p>{visible.type === 'restaurant' ? 'Restaurant' : 'Gas station'}</p><p>Amounts use US dollars with two decimal places. Other currencies, precision changes and currency conversion are not supported.</p>
      {!canManage && <p role="status">You can view these settings. Editing is not permitted.</p>}
      <form className="module-form" onSubmit={event => void save(event)}>
        <label className="form-field">Location name<input required maxLength={200} value={draft.name} readOnly={!canManage || busy || uncertain} onChange={e => edit('name', e.target.value)} /></label>
        <label className="form-field">Time zone<input required value={draft.timezone} readOnly={!canManage || restricted('timezone') || busy || uncertain} onChange={e => edit('timezone', e.target.value)} /></label>
        {restricted('timezone') && <p className="field-note">Time zone changes need review because dependent schedules, pay or PNC history exist.</p>}
        <label className="form-field">Business day cutoff<input required type="time" value={draft.business_day_cutoff} readOnly={!canManage || restricted('business_day_cutoff') || busy || uncertain} onChange={e => edit('business_day_cutoff', e.target.value)} /></label>
        {visible.type === 'gas_station' && <><label className="form-field">PNC reporting cutoff<input required type="time" value={draft.pnc_cutoff} readOnly={!canManage || restricted('pnc_cutoff') || busy || uncertain} onChange={e => edit('pnc_cutoff', e.target.value)} /></label><p className="field-note">PNC reporting uses its own half-open interval, separate from the business date.{restricted('pnc_cutoff') ? ' Existing PNC history requires review before this cutoff can change.' : ''}</p></>}
        {canManage && <button className="module-button" disabled={busy || conflict || read.loading || Boolean(read.error)}>{uncertain ? 'Retry same save' : 'Save settings'}</button>}
      </form>
    </section><section className="module-card"><h2>Related configuration</h2><p>Each workflow checks its own location permissions. View access here does not authorize changes elsewhere.</p><div className="dashboard-links"><a className="text-link" href={`/schedule?location=${locationId}`}>Shifts and report responsibility</a><a className="text-link" href={`/operations?location=${locationId}`}>Daily modules and operational configuration</a>{visible.type === 'gas_station' && <a className="text-link" href={`/administration?location=${locationId}`}>PNC source mapping and access administration</a>}</div></section></>}
    {visible && <OperationalConfiguration key={`${locationId}:${canConfigureOperations}`} locationId={locationId} gas={visible.type === 'gas_station'} canManage={canConfigureOperations} />}
    {visible?.type === 'gas_station' && canConfigureOperations && <PncSettingsClient key={`pnc:${locationId}`} locationId={locationId} />}
  </div>;
}
