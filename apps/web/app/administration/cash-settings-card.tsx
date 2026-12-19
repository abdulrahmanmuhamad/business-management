'use client';
import { KeptForm } from "../form-session";
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { LastChanged } from './last-changed';
import { apiGet, apiSend, idempotencyKey, moneyMinorUnits } from '../module-client-utils';
import { cashSettingsChanged, defaultCashLabels, type CashLabels } from '../cash-labels';

interface Settings {
  readonly labels: CashLabels;
  readonly alert_enabled: boolean | null;
  readonly alert_over_minor_units: string | null;
  readonly version: number;
  readonly can_edit: boolean;
}
const dollars = (minor: string | null) => minor === null ? '' : (Number(minor) / 100).toFixed(2);

/** Owner, partner or manager: when to be told about a large Safe Drop or Payout, and what this location calls its Safe Drop categories. */
export function CashSettingsCard({ locationId, locationName, panel = false }: { readonly locationId: string; readonly locationName: string; /** Inside the "Names and alerts" panel of Daily transactions. */ readonly panel?: boolean }) {
  const [settings, setSettings] = useState<Settings | null>(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setSettings(await apiGet<Settings>(`/api/v1/locations/${locationId}/cash-settings`)); } catch { setSettings(null); }
  }, [locationId]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (settings === null) return;
    const form = new FormData(event.currentTarget), text = (key: string) => String(form.get(key) ?? '').trim();
    const alertOn = form.get('alert_enabled') === 'on';
    let alert: string | null = null;
    if (alertOn) {
      alert = moneyMinorUnits(text('alert_over'));
      if (alert === null || Number(alert) < 1) return setMessage('Enter an alert amount of at least $0.01, or turn alerts off.');
    }
    const names = [text('pnc_safe'), text('reg_safe'), text('liquid_cash')].map((value, index) => value || Object.values(defaultCashLabels)[index] || '');
    if (new Set(names.map(value => value.toLowerCase())).size !== 3) return setMessage('Each category needs a different name.');
    setBusy(true); setMessage('');
    try {
      await apiSend(`/api/v1/locations/${locationId}/cash-settings`, 'PUT', {
        alert_over_minor_units: alert, expected_version: settings.version,
        pnc_safe_label: text('pnc_safe') || null, reg_safe_label: text('reg_safe') || null, liquid_cash_label: text('liquid_cash') || null
      }, idempotencyKey('cash-settings'));
      await load(); window.dispatchEvent(new Event(cashSettingsChanged)); setMessage('Saved.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The settings were not saved. Refresh and try again.'); }
    finally { setBusy(false); }
  }
  if (settings === null || !settings.can_edit) return panel ? <p className="field-note" role="status">{settings === null ? 'Loading names and alerts…' : 'Only owners, partners and managers can change these.'}</p> : null;
  const named = (stored: string, fallback: string) => stored === fallback ? '' : stored;
  return <KeptForm kind="setup.cash-settings" locationId={locationId} label="Cash settings" className={panel ? 'tx-form' : 'module-card module-form'} onSubmit={event => void save(event)} key={settings.version} aria-label={`Names and alerts for ${locationName}`}>
    {panel ? null : <h2>Names and alerts · {locationName}</h2>}
    <p className="field-note">Owners, partners and managers only. These apply to {locationName}.</p>
    <label className="toggle-field"><input type="checkbox" name="alert_enabled" defaultChecked={settings.alert_enabled === true} /> Tell us about large safe drops and payouts</label>
    <div className="form-field"><label htmlFor={`cash-alert-${locationId}`}>Tell us when it is more than</label><input id={`cash-alert-${locationId}`} aria-describedby={`cash-alert-note-${locationId}`} name="alert_over" data-request-field="alert_over_minor_units" inputMode="decimal" defaultValue={dollars(settings.alert_over_minor_units)} />
      <small id={`cash-alert-note-${locationId}`} className="tx-hint">The notice goes to owners and managers when someone else records it. It never shows the amount.</small></div>
    <label className="form-field">Name for {defaultCashLabels.pnc_safe}<input name="pnc_safe" data-request-field="pnc_safe_label" maxLength={40} placeholder={defaultCashLabels.pnc_safe} defaultValue={named(settings.labels.pnc_safe, defaultCashLabels.pnc_safe)} /></label>
    <label className="form-field">Name for {defaultCashLabels.reg_safe}<input name="reg_safe" data-request-field="reg_safe_label" maxLength={40} placeholder={defaultCashLabels.reg_safe} defaultValue={named(settings.labels.reg_safe, defaultCashLabels.reg_safe)} /></label>
    <label className="form-field">Name for {defaultCashLabels.liquid_cash}<input name="liquid_cash" data-request-field="liquid_cash_label" maxLength={40} placeholder={defaultCashLabels.liquid_cash} defaultValue={named(settings.labels.liquid_cash, defaultCashLabels.liquid_cash)} /></label>
    <p className="field-note">Leave a name empty to use the standard one.</p>
    {message !== '' && <p role="status">{message}</p>}
    <LastChanged locationId={locationId} box="cash_settings" />
    <div className={panel ? 'tx-foot' : undefined}><button className="module-button" disabled={busy}>Save</button></div>
  </KeptForm>;
}
