'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiGet, apiSend, idempotencyKey, today } from '../module-client-utils';

type Duty = 'pos_report' | 'pnc_report';
interface Shift { label: string; start: string; end: string; staff_needed: number; duties: Duty[] }
interface PatternShift extends Shift { readonly position: number; readonly end_day_offset: 0 | 1 }
interface Pattern { readonly id: string; readonly effective_from: string; readonly version: number; readonly shifts: readonly PatternShift[] }
interface View {
  readonly today: string; readonly can_edit: boolean; readonly version: number;
  readonly patterns: readonly Pattern[]; readonly days: readonly { readonly local_date: string; readonly shifts: readonly PatternShift[] }[];
}

/** The gas-station default (D-45): two 12-hour shifts, one person each; the evening shift sends the POS and PNC reports. */
export const gasStationDefault: readonly Shift[] = [
  { label: 'Morning', start: '06:00', end: '18:00', staff_needed: 1, duties: [] },
  { label: 'Evening', start: '18:00', end: '06:00', staff_needed: 1, duties: ['pos_report', 'pnc_report'] }
];

const times = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 === 0 ? '00' : '30'}`);
export function clock(value: string): string {
  const hour = Number(value.slice(0, 2)), minute = value.slice(3);
  return `${hour % 12 === 0 ? 12 : hour % 12}:${minute} ${hour < 12 ? 'AM' : 'PM'}`;
}
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const summary = (shift: Shift) => `${shift.label}: ${clock(shift.start)} to ${clock(shift.end)}, ${shift.staff_needed} ${shift.staff_needed === 1 ? 'person' : 'people'}${shift.duties.length ? `, sends ${shift.duties.map(d => d === 'pos_report' ? 'POS report' : 'PNC report').join(' and ')}` : ''}`;

/** Owner/partner (D-45): the day's shifts, how many people each needs and which report each one sends. */
export function ShiftPatternCard({ locationId, locationName, timezone }: { readonly locationId: string; readonly locationName: string; readonly timezone?: string | undefined }) {
  const [view, setView] = useState<View | null>(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<Shift[]>([]), [startsOn, setStartsOn] = useState(today(timezone));
  const load = useCallback(async () => {
    try {
      const start = today(timezone);
      const next = await apiGet<View>(`/api/v1/locations/${locationId}/calendar-pattern?from=${start}&through=${addDays(start, 60)}`);
      setView(next);
      const inForce = next.days[0]?.shifts ?? [];
      setRows(inForce.map(s => ({ label: s.label, start: s.start, end: s.end, staff_needed: s.staff_needed === 0 ? 1 : (s as PatternShift & { default_staff_needed?: number }).default_staff_needed ?? s.staff_needed, duties: [...s.duties] })));
      setStartsOn(next.patterns.length === 0 ? next.today : addDays(next.today, 1));
    } catch { setView(null); }
  }, [locationId, timezone]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  const upcoming = useMemo(() => (view?.patterns ?? []).filter(p => p.effective_from > (view?.today ?? '')), [view]);
  const update = (index: number, change: Partial<Shift>) => setRows(list => list.map((row, i) => i === index ? { ...row, ...change } : row));
  const toggleDuty = (index: number, duty: Duty, on: boolean) => setRows(list => list.map((row, i) => i !== index ? row
    : { ...row, duties: on ? [...row.duties.filter(d => d !== duty), duty] : row.duties.filter(d => d !== duty) }));
  async function save() {
    if (view === null) return;
    setBusy(true); setMessage('');
    try {
      const result = await apiSend<{ cleared_day_needs: number }>(`/api/v1/locations/${locationId}/calendar-pattern`, 'PUT',
        { effective_from: startsOn, expected_version: view.version, shifts: rows }, idempotencyKey('calendar-pattern'));
      await load();
      setMessage(result.cleared_day_needs > 0
        ? `Shift pattern saved from ${startsOn}. ${result.cleared_day_needs} one-day staffing change${result.cleared_day_needs === 1 ? ' was' : 's were'} cleared.`
        : `Shift pattern saved from ${startsOn}.`);
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The shift pattern was not saved. Reload and try again.'); }
    finally { setBusy(false); }
  }
  if (view === null) return null;
  const inForce = view.days[0]?.shifts ?? [];
  if (!view.can_edit) {
    return <section id="shift-pattern" className="module-card" aria-label={`Shift pattern · ${locationName}`}><h2>Shift pattern · {locationName}</h2>
      {inForce.length === 0 ? <p className="field-note">No shift pattern is set yet.</p> : <ul>{inForce.map(s => <li key={s.position}>{summary({ ...s, staff_needed: s.staff_needed })}</li>)}</ul>}</section>;
  }
  return <section id="shift-pattern" className="module-card module-form" aria-label={`Shift pattern · ${locationName}`}>
    <h2>Shift pattern · {locationName}</h2>
    <p className="field-note">Up to six shifts a day, in 30-minute steps, at least 1 hour each, never overlapping. Time between shifts is Closed. The shift that sends a report is the one whose person may upload it.</p>
    {inForce.length > 0 && <p className="field-note">In force today: {inForce.map(s => `${s.label} ${clock(s.start)}–${clock(s.end)}`).join(', ')}.</p>}
    {upcoming.length > 0 && <p className="field-note">Already planned: {upcoming.map(p => `from ${p.effective_from} (${p.shifts.length} shift${p.shifts.length === 1 ? '' : 's'})`).join('; ')}.</p>}
    {rows.map((row, index) => <fieldset key={index} className="module-form">
      <legend>Shift {index + 1}</legend>
      <label className="form-field"><span>Name</span><input value={row.label} maxLength={60} onChange={e => update(index, { label: e.target.value })} /></label>
      <label className="form-field"><span>Starts</span><select value={row.start} onChange={e => update(index, { start: e.target.value })}>{times.map(t => <option key={t} value={t}>{clock(t)}</option>)}</select></label>
      <label className="form-field"><span>Ends</span><select value={row.end} onChange={e => update(index, { end: e.target.value })}>{times.map(t => <option key={t} value={t}>{clock(t)}</option>)}</select></label>
      <label className="form-field"><span>People needed</span><input type="number" min={1} max={20} value={row.staff_needed} onChange={e => update(index, { staff_needed: Number(e.target.value) })} /></label>
      <label className="toggle-field"><input type="checkbox" checked={row.duties.includes('pos_report')} onChange={e => toggleDuty(index, 'pos_report', e.target.checked)} /> Sends the POS report</label>
      <label className="toggle-field"><input type="checkbox" checked={row.duties.includes('pnc_report')} onChange={e => toggleDuty(index, 'pnc_report', e.target.checked)} /> Sends the PNC report</label>
      <button type="button" className="module-button module-button--secondary" disabled={rows.length <= 1 || busy} onClick={() => setRows(list => list.filter((_, i) => i !== index))}>Remove shift {index + 1}</button>
    </fieldset>)}
    <div className="button-row">
      <button type="button" className="module-button module-button--secondary" disabled={rows.length >= 6 || busy}
        onClick={() => setRows(list => [...list, { label: `Shift ${list.length + 1}`, start: '09:00', end: '17:00', staff_needed: 1, duties: [] }])}>Add a shift</button>
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => setRows(gasStationDefault.map(s => ({ ...s, duties: [...s.duties] })))}>Use the gas-station default</button>
    </div>
    <label className="form-field"><span>Starts on</span><input type="date" value={startsOn} min={view.today} onChange={e => setStartsOn(e.target.value)} /></label>
    <p className="field-note">Days before this date keep the pattern they had. Saving clears one-day staffing changes from this date on.</p>
    <button type="button" className="module-button" disabled={busy || rows.length === 0} onClick={() => void save()}>Save shift pattern</button>
    {message !== '' && <p role="status">{message}</p>}
  </section>;
}
