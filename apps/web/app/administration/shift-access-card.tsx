'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';

interface ShiftAccess { readonly shift_only: boolean; readonly grace_minutes: number; readonly version: number; readonly can_edit: boolean }

/** Owner/partner: lock employee entry to their shifts at this location, and the one grace setting. */
export function ShiftAccessCard({ locationId, locationName }: { readonly locationId: string; readonly locationName: string }) {
  const [access, setAccess] = useState<ShiftAccess | null>(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setAccess(await apiGet<ShiftAccess>(`/api/v1/locations/${locationId}/shift-access`)); } catch { setAccess(null); }
  }, [locationId]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (access === null) return;
    const form = new FormData(event.currentTarget);
    const grace = Number(form.get('grace'));
    if (!Number.isInteger(grace) || grace < 0 || grace > 240) return setMessage('Enter a grace between 0 and 240 minutes.');
    setBusy(true); setMessage('');
    try {
      await apiSend(`/api/v1/locations/${locationId}/shift-access`, 'PUT',
        { shift_only: form.get('shift_only') === 'on', grace_minutes: grace, expected_version: access.version }, idempotencyKey('shift-access'));
      await load(); setMessage('Shift access saved.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Shift access was not saved. Refresh and try again.'); }
    finally { setBusy(false); }
  }
  if (access === null || !access.can_edit) return null;
  return <form className="module-card module-form" onSubmit={event => void save(event)} aria-label={`Shift-only entry · ${locationName}`}>
    <h2>Shift-only entry · {locationName}</h2>
    <p className="field-note">When this is on, employees can enter Safe Drops, Payouts and Lottery only during their shift, plus the grace before and after. Hours, pay and correcting their own entries within 36 hours stay open. Managers and owners are never locked.</p>
    <label className="toggle-field"><input type="checkbox" name="shift_only" defaultChecked={access.shift_only} key={`on-${access.version}`} /> Employees enter only during their shift</label>
    <label className="form-field">Grace before and after a shift (minutes)<input name="grace" type="number" min={0} max={240} step={1} inputMode="numeric" required defaultValue={access.grace_minutes} key={`grace-${access.version}`} /></label>
    <p className="field-note">Shifts that had already ended when you turn this on keep their own grace.</p>
    <button className="module-button" disabled={busy}>Save shift access</button>
    {message !== '' && <p role="status">{message}</p>}
  </form>;
}
