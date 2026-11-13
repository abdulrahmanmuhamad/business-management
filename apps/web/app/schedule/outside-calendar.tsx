'use client';
import { useCallback, useEffect, useState } from 'react';
import { apiGet, apiSend, idempotencyKey, type ApiRecord } from '../module-client-utils';

interface OutsideShift {
  readonly assignment_id: string;
  readonly person: string | null;
  readonly record_active: boolean;
  readonly local_start: string;
  readonly local_end: string;
  readonly started: boolean;
  readonly has_records: boolean;
  readonly removable: boolean;
}

const when = (value: string) => {
  const date = new Date(`${value.slice(0, 19)}Z`);
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);
};
const until = (value: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' }).format(new Date(`${value.slice(0, 19)}Z`));

/**
 * Owner, 13 Nov 2026: the calendar is the only place shifts are planned. Lists published shifts that are not in a
 * calendar spot (retired template builder, a duplicate work record) and removes them. Hidden for anyone but the owner
 * or a partner (the server refuses them). Started shifts and shifts with saved work are kept.
 */
export function OutsideCalendarShifts({ locationId, onChanged }: { readonly locationId: string; readonly onChanged: () => void | Promise<void> }) {
  const [items, setItems] = useState<readonly OutsideShift[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const load = useCallback(async () => {
    try { setItems((await apiGet<{ items: OutsideShift[] }>(`/api/v1/locations/${locationId}/outside-calendar`)).items); }
    catch { setItems(null); }
  }, [locationId]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load]);
  if (items === null || (items.length === 0 && message === null)) return null;
  const removable = items.filter(item => item.removable);
  async function remove() {
    setBusy(true); setMessage(null);
    try {
      const result = await apiSend<ApiRecord>(`/api/v1/locations/${locationId}/outside-calendar`, 'POST',
        { assignment_ids: removable.map(item => item.assignment_id) }, idempotencyKey('outside-calendar'));
      const kept = Number(result.kept_shifts ?? 0);
      setMessage({ tone: 'success', text: `${Number(result.removed_shifts ?? 0)} shift${Number(result.removed_shifts ?? 0) === 1 ? '' : 's'} removed.${kept > 0 ? ` ${kept} kept because ${kept === 1 ? 'it has' : 'they have'} started or saved work.` : ''}` });
      await load(); await onChanged();
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : 'The shifts could not be removed. Try again.' });
    } finally { setBusy(false); }
  }
  return <section className="module-card outside-calendar" aria-labelledby="outside-calendar-heading">
    <h2 id="outside-calendar-heading">Shifts outside the calendar</h2>
    {items.length > 0 ? <>
      <p className="field-note">These shifts are live but not in any calendar spot, so the calendar cannot show or change them. They still count when you publish, which is why a spot can look empty and still say &quot;Double-booking found&quot;. Plan shifts on the calendar only.</p>
      <ul className="outside-calendar__list">
        {items.map(item => <li key={item.assignment_id}>
          <strong>{item.person ?? 'Unknown person'}</strong> · {when(item.local_start)} – {until(item.local_end)}
          {!item.record_active ? <span className="field-note"> · ended work record</span> : null}
          {item.started ? <span className="field-note"> · started, kept</span> : item.has_records ? <span className="field-note"> · saved work, kept</span> : null}
        </li>)}
      </ul>
      {removable.length > 0
        ? <button type="button" className="module-button" disabled={busy} onClick={() => void remove()}>Remove {removable.length} shift{removable.length === 1 ? '' : 's'}</button>
        : <p className="field-note">Nothing here can be removed now.</p>}
    </> : null}
    {message !== null && <p className={`module-message module-message--${message.tone}`} role={message.tone === 'error' ? 'alert' : 'status'}>{message.text}</p>}
  </section>;
}
