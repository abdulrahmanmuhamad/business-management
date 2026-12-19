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
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const load = useCallback(async () => {
    try { const next = (await apiGet<{ items: OutsideShift[] }>(`/api/v1/locations/${locationId}/outside-calendar`)).items; setItems(next); setPicked(next.filter(item => item.removable).map(item => item.assignment_id)); }
    catch { setItems(null); }
  }, [locationId]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load]);
  if (items === null) return null;
  const chosen = items.filter(item => item.removable && picked.includes(item.assignment_id));
  async function remove() {
    setBusy(true); setMessage(null);
    try {
      const result = await apiSend<ApiRecord>(`/api/v1/locations/${locationId}/outside-calendar`, 'POST',
        { assignment_ids: chosen.map(item => item.assignment_id) }, idempotencyKey('outside-calendar'));
      const kept = Number(result.kept_shifts ?? 0);
      setMessage({ tone: 'success', text: `${Number(result.removed_shifts ?? 0)} shift${Number(result.removed_shifts ?? 0) === 1 ? '' : 's'} removed.${kept > 0 ? ` ${kept} kept because ${kept === 1 ? 'it has' : 'they have'} started or saved work.` : ''}` });
      await load(); await onChanged();
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : 'The shifts could not be removed. Try again.' });
    } finally { setBusy(false); }
  }
  return <section className="sched-card outside-calendar" aria-labelledby="outside-calendar-heading">
    <h2 id="outside-calendar-heading">Shifts outside the calendar</h2>
    <p className="sched-muted">Older shifts that don&apos;t match the pattern. They still count when you publish, which is why a spot can look empty and still say &quot;Double-booking found&quot;. Remove the ones nobody worked; worked ones stay as history.</p>
    {items.length === 0 ? <p className="sched-muted">None. Every shift is on the calendar.</p> : <>
      <ul className="sched-outside">
        {items.map(item => <li key={item.assignment_id}><label>
          <input type="checkbox" disabled={!item.removable || busy} checked={item.removable && picked.includes(item.assignment_id)}
            onChange={(event) => setPicked(event.target.checked ? [...picked, item.assignment_id] : picked.filter(id => id !== item.assignment_id))} />
          <span><strong>{item.person ?? 'Unknown person'}</strong> · {when(item.local_start)} – {until(item.local_end)}
            {!item.record_active ? <span className="sched-muted"> · ended work record</span> : null}
            {item.started ? <span className="sched-muted"> · started, kept</span> : item.has_records ? <span className="sched-muted"> · worked, kept</span> : null}</span>
        </label></li>)}
      </ul>
      {items.some(item => item.removable)
        ? <button type="button" className="sched-button sched-button--danger" style={{ alignSelf: 'flex-start' }} disabled={busy || chosen.length === 0} onClick={() => void remove()}>Remove selected ({chosen.length})</button>
        : <p className="sched-muted">Nothing here can be removed now.</p>}
    </>}
    {message !== null && <p className={`module-message module-message--${message.tone}`} role={message.tone === 'error' ? 'alert' : 'status'}>{message.text}</p>}
  </section>;
}
