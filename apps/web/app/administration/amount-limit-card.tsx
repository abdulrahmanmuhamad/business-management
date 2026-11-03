'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { apiGet, apiSend, idempotencyKey, moneyMinorUnits } from '../module-client-utils';

interface Limit { readonly large_amount_minor_units: string; readonly version: number; readonly can_edit: boolean }
const dollars = (minor: string) => (Number(minor) / 100).toFixed(2);

/** Owner/partner: the amount above which a manager or owner must confirm a Safe Drop or Payout at this location. */
export function AmountLimitCard({ locationId, locationName }: { readonly locationId: string; readonly locationName: string }) {
  const [limit, setLimit] = useState<Limit | null>(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setLimit(await apiGet<Limit>(`/api/v1/locations/${locationId}/amount-limit`)); } catch { setLimit(null); }
  }, [locationId]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (limit === null) return;
    const minor = moneyMinorUnits(String(new FormData(event.currentTarget).get('limit') ?? ''));
    if (minor === null || Number(minor) < 100) return setMessage('Enter an amount of at least $1.00.');
    setBusy(true); setMessage('');
    try {
      await apiSend(`/api/v1/locations/${locationId}/amount-limit`, 'PUT',
        { large_amount_minor_units: minor, expected_version: limit.version }, idempotencyKey('amount-limit'));
      await load(); setMessage('Limit saved.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The limit was not saved. Refresh and try again.'); }
    finally { setBusy(false); }
  }
  if (limit === null || !limit.can_edit) return null;
  return <form className="module-card module-form" onSubmit={event => void save(event)}>
    <h2>Large-amount limit · {locationName}</h2>
    <p className="field-note">Safe Drops and Payouts above this amount need a manager, partner or owner to confirm. Employees cannot save them.</p>
    <label className="form-field">Limit (USD)<input name="limit" inputMode="decimal" required defaultValue={dollars(limit.large_amount_minor_units)} key={limit.version} /></label>
    <button className="module-button" disabled={busy}>Save limit</button>
    {message !== '' && <p role="status">{message}</p>}
  </form>;
}
