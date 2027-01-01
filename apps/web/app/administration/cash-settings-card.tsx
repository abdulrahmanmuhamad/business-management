'use client';
import { KeptForm } from "../form-session";
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { CategoryLists } from '../categories/category-lists';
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

/** Owner, partner or manager: when to be told about a large Safe Drop or Payout, and its Safe Drop and Payout categories (owner, 31 Dec 2026). */
export function CashSettingsCard({ locationId, locationName, panel = false }: { readonly locationId: string; readonly locationName: string; /** Inside the "Names and alerts" panel of Daily transactions. */ readonly panel?: boolean }) {
  const [settings, setSettings] = useState<Settings | null>(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false), [saves, setSaves] = useState(0);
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
    // The names are changed in the lists below, each by itself; here they are sent back as they are.
    const named = (stored: string, standard: string) => stored === standard ? null : stored;
    setBusy(true); setMessage('');
    try {
      await apiSend(`/api/v1/locations/${locationId}/cash-settings`, 'PUT', {
        alert_over_minor_units: alert, expected_version: settings.version,
        pnc_safe_label: named(settings.labels.pnc_safe, defaultCashLabels.pnc_safe), reg_safe_label: named(settings.labels.reg_safe, defaultCashLabels.reg_safe), liquid_cash_label: named(settings.labels.liquid_cash, defaultCashLabels.liquid_cash)
      }, idempotencyKey('cash-settings'));
      await load(); setSaves(value => value + 1); window.dispatchEvent(new Event(cashSettingsChanged)); setMessage('Saved.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The settings were not saved. Refresh and try again.'); }
    finally { setBusy(false); }
  }
  if (settings === null || !settings.can_edit) return panel ? <p className="field-note" role="status">{settings === null ? 'Loading names and alerts…' : 'Only owners, partners and managers can change these.'}</p> : null;
  const form = <KeptForm kind="setup.cash-settings" locationId={locationId} label="Cash settings" className={panel ? 'tx-form' : 'module-card module-form'} onSubmit={event => void save(event)} key={saves} aria-label={`Names and alerts for ${locationName}`}>
    {panel ? null : <h2>Names and alerts · {locationName}</h2>}
    <p className="field-note">Owners, partners and managers only. These apply to {locationName}.</p>
    <label className="toggle-field"><input type="checkbox" name="alert_enabled" defaultChecked={settings.alert_enabled === true} /> Tell us about large safe drops and payouts</label>
    <div className="form-field"><label htmlFor={`cash-alert-${locationId}`}>Tell us when it is more than</label><input id={`cash-alert-${locationId}`} aria-describedby={`cash-alert-note-${locationId}`} name="alert_over" data-request-field="alert_over_minor_units" inputMode="decimal" defaultValue={dollars(settings.alert_over_minor_units)} />
      <small id={`cash-alert-note-${locationId}`} className="tx-hint">The notice goes to owners and managers when someone else records it. It never shows the amount.</small></div>
    {message !== '' && <p role="status">{message}</p>}
    <LastChanged locationId={locationId} box="cash_settings" />
    <div><button className="module-button" disabled={busy}>Save</button></div>
  </KeptForm>;
  const lists = <CategoryLists locationId={locationId} locationName={locationName} onNames={() => void load()} />;
  return panel ? <div className="tx-form">{form}{lists}</div> : <>{form}<section className="module-card module-form" aria-label="Safe drop and payout categories"><h2>Categories · {locationName}</h2>{lists}</section></>;
}
