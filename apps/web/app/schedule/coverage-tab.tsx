'use client';
import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import type { CalendarList, ShiftSplit } from '@bm/database';
import { apiGet, apiSend, idempotencyKey, type ApiRecord } from '../module-client-utils';
import { localDate, moveDate } from '../../lib/employee-presentation';
import { clockLabel } from '../../lib/shift-calendar-view';

interface GuestDay { readonly pass_id: string; readonly name: string; readonly status: string; readonly date: string; readonly start: string | null; readonly end: string | null }
interface SplitRow { readonly split: ShiftSplit; readonly date: string; readonly main: string }
const dayLabel = (date: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(`${date}T12:00:00Z`));
const fields = (item: ApiRecord) => {
  const actions = Array.isArray(item.actions) ? item.actions.map(String) : [];
  return actions.includes('edit') ? 'View, create, correct and cancel entries' : actions.includes('create') ? 'View and create entries' : 'View entries';
};

/**
 * Owner, 18 Dec 2026 (canvas "Coverage tab"): who covers part of a shift, who is extra help and which guests come,
 * from today on, with Change times / Undo split / Remove; "Add extra help" on the side.
 */
export function CoverageTab({ locationId, timezone, coverage, filter, onFilter, canRevoke, onRevoke, employeeLabel, display, onChanged, revoke, form }: {
  readonly locationId: string; readonly timezone: string; readonly coverage: readonly ApiRecord[]; readonly filter: string;
  readonly onFilter: (value: string) => void; readonly canRevoke: boolean; readonly onRevoke: (item: ApiRecord) => void;
  readonly employeeLabel: (item: ApiRecord) => string; readonly display: (value: unknown) => string;
  readonly onChanged: () => Promise<void>; readonly revoke: ReactNode; readonly form: ReactNode;
}) {
  const endpoint = `/api/v1/locations/${locationId}`;
  const [splits, setSplits] = useState<readonly SplitRow[]>([]);
  const [guests, setGuests] = useState<readonly GuestDay[]>([]);
  const [tick, setTick] = useState(0);
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const upcoming = filter === 'all';
  useEffect(() => {
    let live = true;
    const from = localDate(new Date(), timezone), through = moveDate(from, 27);
    void apiGet<CalendarList>(`${endpoint}/calendar?from=${from}&through=${through}`).then((list) => {
      if (!live) return;
      const rows: SplitRow[] = [];
      for (const day of list.days) for (const shift of day.shifts) for (const spot of shift.spots) {
        const split = spot.published?.split;
        if (split) rows.push({ split, date: day.local_date, main: split.parts.find((part) => part.role === 'main')?.person ?? 'someone' });
      }
      setSplits(rows);
    }).catch(() => { if (live) setSplits([]); });
    void apiGet<{ items: GuestDay[] }>(`${endpoint}/guests/schedule?from=${from}&through=${through}`)
      .then((value) => { if (live) setGuests(value.items); }).catch(() => { if (live) setGuests([]); });
    return () => { live = false; };
  }, [endpoint, timezone, tick]);

  async function undo(split: ShiftSplit) {
    setBusy(true); setMessage(null);
    try {
      await apiSend(`${endpoint}/shift-split-undo`, 'POST', { split_id: split.split_id, expected_version: split.version }, idempotencyKey('shift-split-undo'));
      setMessage({ tone: 'success', text: 'Split undone. The shift is one shift again.' });
      setTick((value) => value + 1); await onChanged();
    } catch (error) { setMessage({ tone: 'error', text: error instanceof Error ? error.message : 'The split was not undone.' }); }
    finally { setBusy(false); }
  }

  const extra = coverage.filter((item) => !upcoming || ['scheduled', 'active'].includes(String(item.status ?? '')));
  const count = (upcoming ? splits.length + guests.length : 0) + extra.length;
  return <div className="sched-tab-layout">
    <div>
      <p className="sched-muted">People covering part of a shift, extra help and guests. Each can work only in the time shown.</p>
      <div className="sched-filter" role="group" aria-label="Show">
        <button type="button" aria-pressed={filter === 'all'} onClick={() => onFilter('all')}>Today and coming{filter === 'all' ? ` (${count})` : ''}</button>
        <button type="button" aria-pressed={filter === 'expired'} onClick={() => onFilter('expired')}>Past</button>
        <button type="button" aria-pressed={filter === 'revoked'} onClick={() => onFilter('revoked')}>Removed</button>
      </div>
      {message !== null ? <p className={`module-message module-message--${message.tone}`} role={message.tone === 'error' ? 'alert' : 'status'}>{message.text}</p> : null}
      <div className="sched-table" role="region" aria-label="Coverage" tabIndex={0}>
        <table>
          <thead><tr><th scope="col">Person</th><th scope="col">Kind</th><th scope="col">When</th><th scope="col">Can do</th><th scope="col">Actions</th></tr></thead>
          <tbody>
            {count === 0 ? <tr><td colSpan={5}>Nobody is covering or helping {upcoming ? 'from today on' : filter === 'expired' ? 'in the past list' : 'in the removed list'}.</td></tr> : null}
            {upcoming ? splits.map((row) => {
              const cover = row.split.parts.find((part) => part.role === 'cover');
              return <tr key={row.split.split_id}><td><strong>{cover?.person ?? 'Someone'}</strong></td>
                <td><span className="sched-badge sched-badge--cover">Covering {row.main}</span></td>
                <td>{dayLabel(row.date)} · {cover ? `${clockLabel(cover.local_start)} – ${clockLabel(cover.local_end)}` : ''}</td>
                <td className="sched-muted">Their part of the shift</td>
                <td><Link className="sched-button sched-button--secondary" href={`/schedule?location=${locationId}&date=${row.date}`}>Change times</Link>
                  <button type="button" className="sched-button sched-button--danger" disabled={busy} onClick={() => void undo(row.split)}>Undo split</button></td></tr>;
            }) : null}
            {extra.map((item) => <tr key={String(item.id)}><td><strong>{String(item.employee_label ?? employeeLabel(item))}</strong></td>
              <td><span className="sched-badge sched-badge--draft">Extra help</span></td>
              <td>{display(item.starts_at)} – {display(item.ends_at)}</td>
              <td className="sched-muted">{fields(item)}</td>
              <td>{canRevoke && item.can_revoke === true ? <button className="sched-button sched-button--danger" type="button" onClick={() => onRevoke(item)}>Revoke</button>
                : <span className="sched-muted">{String(item.status ?? '')}</span>}</td></tr>)}
            {upcoming ? guests.map((guest) => <tr key={`${guest.pass_id}:${guest.date}`}><td><strong>{guest.name}</strong></td>
              <td><span className="sched-badge sched-badge--guest">Guest</span></td>
              <td>{dayLabel(guest.date)} · {guest.start && guest.end ? `${clockLabel(guest.start.slice(0, 5))} – ${clockLabel(guest.end.slice(0, 5))}` : 'Whole day'}</td>
              <td className="sched-muted">{guest.status === 'invited' ? 'Not signed up yet' : 'Guest work day'}</td>
              <td><Link href={`/guests?location=${locationId}`}>Open in Guests</Link></td></tr>) : null}
          </tbody>
        </table>
      </div>
      {revoke}
    </div>
    {form}
  </div>;
}
