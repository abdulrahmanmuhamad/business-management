'use client';
import { useCallback, useEffect, useState } from 'react';
import type { CalendarList, CalendarView } from '@bm/database';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';
import { monday, moveDate } from '../../lib/employee-presentation';
import { copyPlan, dutiesText, shiftSpan } from '../../lib/shift-calendar-view';
import { OutsideCalendarShifts } from './outside-calendar';

/**
 * Owner, 18 Dec 2026 (canvas "Setup tab"): how the calendar is planned and filled. The shift pattern, copying last
 * week (automatically or now), filling the month, clearing drafts, shifts outside the calendar, and what happens
 * when someone leaves.
 */
export function SetupTab({ locationId, canClean, timezone, initialDate, onChanged }: {
  readonly locationId: string; readonly canClean: boolean; readonly timezone: string; readonly initialDate: string;
  readonly onChanged: () => Promise<void>;
}) {
  const endpoint = `/api/v1/locations/${locationId}`;
  const [pattern, setPattern] = useState<CalendarView | null>(null);
  const [autocopy, setAutocopy] = useState<{ readonly enabled: boolean; readonly last: { readonly week_start: string; readonly copied: number } | null } | null>(null);
  const [week, setWeek] = useState<CalendarList | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const from = monday(initialDate), through = moveDate(from, 6);
  const load = useCallback(async () => {
    const [p, a, w] = await Promise.all([
      apiGet<CalendarView>(`${endpoint}/calendar-pattern?from=${initialDate}&through=${initialDate}`).catch(() => null),
      apiGet<{ enabled: boolean; last: { week_start: string; copied: number } | null }>(`${endpoint}/calendar-autocopy`).catch(() => null),
      apiGet<CalendarList>(`${endpoint}/calendar?from=${from}&through=${through}`).catch(() => null)]);
    setPattern(p); setAutocopy(a); setWeek(w);
  }, [endpoint, initialDate, from, through]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load]);

  async function run(action: () => Promise<string>) {
    setBusy(true); setMessage(null);
    try { setMessage({ tone: 'success', text: await action() }); await load(); await onChanged(); }
    catch (error) { setMessage({ tone: 'error', text: error instanceof Error ? error.message : 'That did not work.' }); }
    finally { setBusy(false); }
  }
  const copy = (kind: 'week' | 'month') => run(async () => {
    const plan = copyPlan(kind, initialDate);
    if (plan === null) return 'Nothing to fill: this is the last week of the month.';
    const result = await apiSend<{ copied: number; kept_existing: number; skipped: number }>(`${endpoint}/calendar-copy`, 'POST', plan, idempotencyKey('calendar-copy'));
    return `${result.copied} spot${result.copied === 1 ? '' : 's'} copied as drafts${result.kept_existing > 0 ? `, ${result.kept_existing} already filled` : ''}${result.skipped > 0 ? `, ${result.skipped} could not be copied (no such shift, already started, or person not available)` : ''}. Publish to make them live.`;
  });
  const toggle = (enabled: boolean) => run(async () => {
    await apiSend(`${endpoint}/calendar-autocopy`, 'PUT', { enabled }, idempotencyKey('calendar-autocopy'));
    return enabled ? 'Automatic copy is on.' : 'Automatic copy is off.';
  });
  const drafts = week?.days.reduce((total, day) => total + day.shifts.reduce((n, shift) => n + shift.spots.filter((spot) => spot.draft !== null).length, 0), 0) ?? 0;
  const clear = () => run(async () => {
    const result = await apiSend<{ discarded: number }>(`${endpoint}/calendar-drafts-discard`, 'POST', { from, through, position: null, spot: null }, idempotencyKey('calendar-discard'));
    return result.discarded === 0 ? 'There were no drafts to clear this week.' : `${result.discarded} draft${result.discarded === 1 ? '' : 's'} cleared.`;
  });
  const shifts = pattern?.days[0]?.shifts ?? [];
  const canEdit = pattern?.can_edit === true;

  return <div className="sched-setup">
    {message !== null ? <p className={`module-message module-message--${message.tone}`} role={message.tone === 'error' ? 'alert' : 'status'} style={{ gridColumn: '1 / -1' }}>{message.text}</p> : null}
    <section className="sched-card" aria-labelledby="setup-pattern">
      <div className="sched-card__head"><h2 id="setup-pattern">Shift pattern</h2>
        {canEdit ? <a className="sched-button sched-button--secondary" style={{ display: 'inline-flex', alignItems: 'center', textDecoration: 'none', minHeight: 38 }} href={`/administration?location=${locationId}&view=modules&screen=pattern`}>Edit pattern</a> : null}</div>
      {shifts.length === 0 ? <p className="sched-muted">No shifts are set up yet. Set the shift pattern to plan on the calendar.</p> : <table>
        <thead><tr><th scope="col">Shift</th><th scope="col">Time</th><th scope="col">People</th><th scope="col">Report duties</th></tr></thead>
        <tbody>{shifts.map((shift) => <tr key={shift.position}><td><strong>{shift.label}</strong></td><td>{shiftSpan(shift)}{shift.end_day_offset === 1 ? ' (+1)' : ''}</td>
          <td>{shift.default_staff_needed}</td><td className="sched-muted">{dutiesText(shift.duties)}</td></tr>)}</tbody>
      </table>}
      <p className="sched-muted">Change the number for one day from the spot panel on the calendar. Times are {timezone.replace(/_/gu, ' ')}.</p>
    </section>
    {canEdit ? <section className="sched-card" aria-labelledby="setup-copy">
      <h2 id="setup-copy">Copy and fill</h2>
      {autocopy !== null ? <label className="sched-check"><input type="checkbox" checked={autocopy.enabled} disabled={busy} onChange={(event) => void toggle(event.target.checked)} />
        <span><strong>Copy last week automatically</strong><small className="sched-muted">If next week is still empty 3 days before it starts (Friday), last week is copied into it and published. People no longer at this location are skipped and their spot stays open.</small></span></label> : null}
      {autocopy?.last ? <p className="sched-callout sched-callout--ok">Last automatic copy: week of {autocopy.last.week_start}, {autocopy.last.copied} spot{autocopy.last.copied === 1 ? '' : 's'}.</p> : null}
      <div className="sched-wrap">
        <button type="button" className="sched-button sched-button--secondary" disabled={busy} onClick={() => void copy('week')}>Copy last week now</button>
        <button type="button" className="sched-button sched-button--secondary" disabled={busy} onClick={() => void copy('month')}>Fill the month from this week</button>
        <button type="button" className="sched-button sched-button--secondary" disabled={busy || drafts === 0} onClick={() => void clear()}>Clear drafts this week{drafts > 0 ? ` (${drafts})` : ''}</button>
      </div>
    </section> : null}
    {canClean ? <OutsideCalendarShifts locationId={locationId} onChanged={async () => { await load(); await onChanged(); }} /> : null}
    <section className="sched-card" aria-labelledby="setup-leaving">
      <h2 id="setup-leaving">When someone leaves</h2>
      <p style={{ margin: 0, fontSize: 14 }}>Suspending an account, or taking a person off this location, removes their shifts that haven&apos;t started. Their spots show as open on the calendar.</p>
      <a className="sched-link" href={`/schedule?location=${locationId}`}>See open spots on the calendar</a>
    </section>
  </div>;
}

