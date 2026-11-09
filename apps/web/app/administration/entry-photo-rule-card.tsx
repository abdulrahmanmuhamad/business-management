'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';

interface EntryPhotoRule { readonly required: boolean; readonly version: number; readonly can_edit: boolean }

/** Owner/partner: require a photo with every employee Safe Drop and Payout at this location. */
export function EntryPhotoRuleCard({ locationId, locationName }: { readonly locationId: string; readonly locationName: string }) {
  const [rule, setRule] = useState<EntryPhotoRule | null>(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setRule(await apiGet<EntryPhotoRule>(`/api/v1/locations/${locationId}/entry-photo-rule`)); } catch { setRule(null); }
  }, [locationId]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (rule === null) return;
    const required = new FormData(event.currentTarget).get('required') === 'on';
    setBusy(true); setMessage('');
    try {
      await apiSend(`/api/v1/locations/${locationId}/entry-photo-rule`, 'PUT', { required, expected_version: rule.version }, idempotencyKey('entry-photo-rule'));
      await load(); setMessage(required ? 'Photos are now required.' : 'Photos are now optional.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The photo rule was not saved. Refresh and try again.'); }
    finally { setBusy(false); }
  }
  if (rule === null || !rule.can_edit) return null;
  return <form className="module-card module-form" onSubmit={event => void save(event)} aria-label={`Photo with entries · ${locationName}`}>
    <h2>Photo with entries · {locationName}</h2>
    <p className="field-note">When this is on, an employee must attach a photo (drop slip or receipt) to every new Safe Drop and Payout. Owners and managers can attach one too and see every photo on the record.</p>
    <label className="toggle-field"><input type="checkbox" name="required" defaultChecked={rule.required} key={`required-${rule.version}`} /> Require a photo with employee Safe Drops and Payouts</label>
    <button className="module-button" disabled={busy}>Save photo rule</button>
    {message !== '' && <p role="status">{message}</p>}
  </form>;
}
