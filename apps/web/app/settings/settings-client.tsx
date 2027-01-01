'use client';
import { KeptForm } from '../form-session';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { LocationSettings } from '@bm/database';
import { apiSend, ApiRequestError, idempotencyKey } from '../module-client-utils';
import { authorityLost, useAuthorizedRead } from '../use-authorized-read';
import { OperationalConfiguration } from './operational-configuration';
import { PncSetupCard } from '../administration/pnc-setup-card';
import { BankAccounts } from './bank-accounts';
import { useRouter } from 'next/navigation';
import { useSupportAuthority } from '../support-context';

type Proposal = { name: string; timezone: string; business_day_cutoff: string; pnc_cutoff: string };
const zoneLabel = (zone: string): string => {
  try {
    const generic = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longGeneric' }).formatToParts(new Date()).find(part => part.type === 'timeZoneName')?.value;
    const city = zone.split('/').slice(1).join(' / ').replaceAll('_', ' ');
    return generic && city ? `${generic} (${city})` : zone;
  } catch { return zone; }
};
const zoneOptions = (current: string): string[] => {
  const all = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return all.includes(current) ? all : [current, ...all];
};
const proposalOf = (s: LocationSettings): Proposal => ({ name: s.name, timezone: s.timezone, business_day_cutoff: s.business_day_cutoff, pnc_cutoff: s.pnc_cutoff });
export function SettingsClient({ locationId, canConfigureOperations, canExportCustomer = false }: { readonly locationId: string; readonly canConfigureOperations: boolean; readonly canExportCustomer?: boolean }) {
  const router = useRouter();
  const authority = useSupportAuthority();
  // Owner, 18 Nov 2026: the whole page was redrawn every 30 seconds. Now: when you come back to it, and every
  // 2 minutes while it is on screen (the boxes on it still check their own data every 30 seconds).
  useEffect(() => {
    const refresh = () => router.refresh();
    const tick = () => { if (document.visibilityState === 'visible') refresh(); };
    const timer = window.setInterval(tick, 120_000);
    window.addEventListener('focus', refresh); document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', tick); };
  }, [router]);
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
  const today = visible ? new Intl.DateTimeFormat('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: visible.timezone }).format(new Date()) : '';
  const dirty = Object.keys(proposal ?? {}).length > 0;
  const gas = visible?.type === 'gas_station';
  const related: ReadonlyArray<readonly [string, string, string]> = [
    ['Entry rules & modules', 'Amount cap, shift grace, photos, EBT and Lottery', `/administration?location=${locationId}&view=modules`],
    ...(gas ? [['PNC safe', 'Site Name, safe serial and cashier names', canConfigureOperations ? '#pnc-source' : `/administration?location=${locationId}&view=modules`] as const] : []),
    // Owner, 31 Dec 2026: opens the Names and alerts panel of Daily transactions.
    ['Safe drop and payout categories', 'Add, rename, remove and see history', `/operations?location=${locationId}&module=cash#names-and-alerts`],
    ['Shift pattern', 'Effective dates, staffing and duties', `/administration?location=${locationId}&view=modules&screen=pattern`],
    ...(gas ? [['Fuel setup', 'Fuel types and tank capacities', '#fuel-setup'] as const] : []),
    // Owner, 19 Nov 2026: buy and sell, or a commission per gallon (Settings → Fuel).
    ...(gas ? [['How we earn from gas', 'Buy and sell, or commission per gallon', `/settings/fuel?location=${locationId}`] as const] : []),
    // Owner, 6 Dec 2026: the store's register sends its sales live (Settings → Register connection).
    ['Register connection', 'Live sales from the register through a store computer', `/settings/register?location=${locationId}`],
    // Owner, 12 Dec 2026: the station's tank gauge (live levels, deliveries and alarms on the Fuel page).
    ...(gas ? [['Tank gauge', 'Live tank levels, deliveries and alarms from the tank gauge', `/settings/tank-gauge?location=${locationId}`] as const] : []),
    // Owner, 21 Nov 2026: the Intuit app keys for the accountant's QuickBooks Online companies.
    ['QuickBooks', 'Your accountant sends closed months to QuickBooks', '/settings/quickbooks'],
    ...(canExportCustomer ? [['Customer data export', 'Complete business history and private original files', '/settings/customer-export'] as const] : [])
  ];
  return <div className="module-stack"><header className="owner-heading"><p className="module-eyebrow">Make it yours</p><h1>Location settings</h1><p>{visible ? `${today} · ${visible.name}` : 'Changes apply to future work.'}</p></header>
    {read.loading && <p role="status">Loading current settings…</p>}{read.error && <p role="alert">{read.error}</p>}{message && <p role="status">{message}</p>}
    {visible && draft && <div className="settings-layout"><section className="module-card" aria-labelledby="settings-about-heading"><h2 id="settings-about-heading">About {visible.name}</h2>
      {!canManage && <p role="status">You can view these settings. Editing is not permitted.</p>}
      <KeptForm kind="setup.location" locationId={locationId} label="Location settings" className="module-form settings-form" onSubmit={event => void save(event)}>
        <div className="settings-form__grid">
          <label className="form-field">Location name<input required name="name" maxLength={200} value={draft.name} readOnly={!canManage || busy || uncertain} onChange={e => edit('name', e.target.value)} /></label>
          <label className="form-field">Business type<input value={visible.type === 'restaurant' ? 'Restaurant' : 'Gas station'} readOnly /></label>
          <div className="form-field"><label htmlFor="settings-timezone">Time zone</label><select id="settings-timezone" name="timezone" required value={draft.timezone} disabled={!canManage || restricted('timezone') || busy || uncertain} onChange={e => edit('timezone', e.target.value)}>{zoneOptions(draft.timezone).map(zone => <option key={zone} value={zone}>{zoneLabel(zone)}</option>)}</select></div>
          <label className="form-field">Business day cutoff<input required name="business_day_cutoff" type="time" value={draft.business_day_cutoff} readOnly={!canManage || restricted('business_day_cutoff') || busy || uncertain} onChange={e => edit('business_day_cutoff', e.target.value)} /></label>
          {gas && <label className="form-field">PNC window cutoff<input required name="pnc_cutoff" type="time" value={draft.pnc_cutoff} readOnly={!canManage || restricted('pnc_cutoff') || busy || uncertain} onChange={e => edit('pnc_cutoff', e.target.value)} /></label>}
          <label className="form-field">Currency<input value="USD · 2 decimal places" readOnly /></label>
        </div>
        {restricted('timezone') && <p className="field-note">Time zone changes need review because dependent schedules, pay or PNC history exist.</p>}
        {gas && <p className="field-note">PNC reporting uses its own half-open interval, separate from the business date.{restricted('pnc_cutoff') ? ' Existing PNC history requires review before this cutoff can change.' : ''} Other currencies, precision changes and currency conversion are not supported.</p>}
        <div className="settings-form__actions">
          {canManage && <button className="module-button" disabled={busy || conflict || read.loading || Boolean(read.error)}>{uncertain ? 'Retry same save' : 'Review & save settings'}</button>}
          {canManage && <button type="button" className="module-button module-button--secondary" disabled={busy || uncertain || !dirty} onClick={() => { setProposal(null); setBase(null); setConflict(false); setMessage(''); }}>Cancel</button>}
          <button type="button" className="module-button module-button--secondary" disabled={busy || read.loading || uncertain} onClick={() => void reload()}>Reload current settings</button>
        </div>
        <p className="field-note">Historical day and report snapshots retain their original calendar settings. Version conflicts require review. Changes apply to future work; conflicting calendar intervals cannot be overwritten.</p>
      </KeptForm>
    </section><section className="module-card" aria-labelledby="settings-related-heading"><h2 id="settings-related-heading">Related configuration</h2>
      <ul className="related-config">{related.map(([title, note, href]) => <li key={title}><span className="related-config__icon" aria-hidden="true" /><span className="related-config__text"><strong>{title}</strong><small>{note}</small></span><a className="text-link" href={href} aria-label={`Open ${title}`}>Open</a></li>)}</ul>
      <p className="field-note">Each workflow checks its own location permissions. View access here does not authorize changes elsewhere.</p>
    </section></div>}
    {visible && <OperationalConfiguration key={`${locationId}:${canConfigureOperations}`} locationId={locationId} gas={visible.type === 'gas_station'} canManage={canConfigureOperations} />}
    {visible && <BankAccounts key={`bank:${locationId}`} locationId={locationId} />}
    {visible?.type === 'gas_station' && canConfigureOperations && <div id="pnc-source"><PncSetupCard key={`pnc:${locationId}`} locationId={locationId} /></div>}
  </div>;
}
