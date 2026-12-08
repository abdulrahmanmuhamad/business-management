'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KeptNotice, useKeptState } from '../form-session';
import { LastChanged } from './last-changed';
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

const dutyNames = (duties: readonly Duty[]) => duties.length === 0 ? '—' : duties.map(d => d === 'pos_report' ? 'POS report' : 'PNC report').join(' and ');
const patternHref = (locationId: string) => `/administration?location=${locationId}&view=modules&screen=pattern`;

function usePattern(locationId: string, timezone: string | undefined) {
  const [view, setView] = useState<View | null>(null);
  const [rows, setRowsState] = useState<Shift[]>([]), [startsOn, setStartsOn] = useState(today(timezone));
  const touched = useRef(false); // once the person edits the rows, a late reload (e.g. the time zone arriving) must not overwrite them
  const setRows = useCallback((update: Shift[] | ((list: Shift[]) => Shift[])) => { touched.current = true; setRowsState(update); }, []);
  const load = useCallback(async () => {
    try {
      const start = today(timezone);
      const next = await apiGet<View>(`/api/v1/locations/${locationId}/calendar-pattern?from=${start}&through=${addDays(start, 60)}`);
      setView(next);
      const inForce = next.days[0]?.shifts ?? [];
      if (!touched.current) setRowsState(inForce.map(s => ({ label: s.label, start: s.start, end: s.end, staff_needed: s.staff_needed === 0 ? 1 : (s as PatternShift & { default_staff_needed?: number }).default_staff_needed ?? s.staff_needed, duties: [...s.duties] })));
      setStartsOn(next.patterns.length === 0 ? next.today : addDays(next.today, 1));
    } catch { setView(null); }
  }, [locationId, timezone]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  const reload = useCallback(async () => { touched.current = false; await load(); }, [load]);
  return { view, rows, setRows, startsOn, setStartsOn, load, reload };
}

/** Operational setup: the pattern in force today as a summary. Owner/partner change it on the Shift pattern screen (D-45). */
export function ShiftPatternCard({ locationId, locationName, timezone }: { readonly locationId: string; readonly locationName: string; readonly timezone?: string | undefined }) {
  const { view } = usePattern(locationId, timezone);
  if (view === null) return null;
  const inForce = view.days[0]?.shifts ?? [], upcoming = view.patterns.filter(p => p.effective_from > view.today);
  return <section id="shift-pattern" className="module-card setup-card" aria-label={`Shift pattern · ${locationName}`}><h2>Shift pattern · {locationName}</h2>
    {inForce.length === 0 ? <p className="field-note">No shift pattern is set yet.</p> : <ul className="setup-list">{inForce.map(s => <li key={s.position}>{summary({ ...s, staff_needed: s.staff_needed })}</li>)}</ul>}
    {upcoming.length > 0 && <p className="field-note">Already planned: {upcoming.map(p => `from ${p.effective_from} (${p.shifts.length} shift${p.shifts.length === 1 ? '' : 's'})`).join('; ')}.</p>}
    {view.can_edit && <div className="setup-actions"><a className="module-button module-button--secondary" href={patternHref(locationId)}>Edit future pattern</a></div>}<LastChanged locationId={locationId} box="shift_pattern" /></section>;
}

/** The Shift pattern screen (owner/partner, D-45): effective date, the day's shifts and one-day staffing. */
export function ShiftPatternScreen({ locationId, timezone }: { readonly locationId: string; readonly timezone?: string | undefined }) {
  const { view, rows, setRows, startsOn, setStartsOn, reload } = usePattern(locationId, timezone);
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false), [editing, setEditing] = useState(false), [choice, setChoice] = useState<'current' | 'gas'>('current');
  const [needDate, setNeedDate] = useState(''), [needCount, setNeedCount] = useState(''), [needReason, setNeedReason] = useState(''), [needPosition, setNeedPosition] = useState(1);
  const update = (index: number, change: Partial<Shift>) => setRows(list => list.map((row, i) => i === index ? { ...row, ...change } : row));
  const toggleDuty = (index: number, duty: Duty, on: boolean) => setRows(list => list.map((row, i) => i !== index ? row
    : { ...row, duties: on ? [...row.duties.filter(d => d !== duty), duty] : row.duties.filter(d => d !== duty) }));
  const dayNeedWanted = needCount.trim() !== '';
  // FX-06: the pattern rows, effective date, chosen day pattern and one-day staffing are kept for this location in this app
  // session until a confirmed save; a late reload never overwrites them (usePattern's touched rule), Cancel discards them.
  const start = useMemo(() => view === null ? null : { startsOn: view.patterns.length === 0 ? view.today : addDays(view.today, 1), choice: 'current' as 'current' | 'gas', editing: false,
    rows: (view.days[0]?.shifts ?? []).map(s => ({ label: s.label, start: s.start, end: s.end, staff_needed: s.staff_needed === 0 ? 1 : (s as PatternShift & { default_staff_needed?: number }).default_staff_needed ?? s.staff_needed, duties: [...s.duties] })),
    needDate: '', needCount: '', needReason: '', needPosition: 1 }, [view]);
  const keptPattern = useKeptState({ kind: 'shift.pattern', path: `/api/v1/locations/${locationId}`, label: 'Shift pattern', ready: start !== null && view?.can_edit === true,
    value: { startsOn, choice, editing, rows, needDate, needCount, needReason, needPosition }, initial: start ?? { startsOn, choice, editing, rows, needDate, needCount, needReason, needPosition },
    restore: (value) => { setStartsOn(value.startsOn); setChoice(value.choice); setEditing(value.editing); setRows(value.rows); setNeedDate(value.needDate); setNeedCount(value.needCount); setNeedReason(value.needReason); setNeedPosition(value.needPosition); } });
  async function save() {
    if (view === null) return;
    setBusy(true); setMessage(''); keptPattern.markSubmitted();
    try {
      const result = await apiSend<{ cleared_day_needs: number }>(`/api/v1/locations/${locationId}/calendar-pattern`, 'PUT',
        { effective_from: startsOn, expected_version: view.version, shifts: rows }, idempotencyKey('calendar-pattern'));
      let text = result.cleared_day_needs > 0
        ? `Shift pattern saved from ${startsOn}. ${result.cleared_day_needs} one-day staffing change${result.cleared_day_needs === 1 ? ' was' : 's were'} cleared.`
        : `Shift pattern saved from ${startsOn}.`;
      if (dayNeedWanted) {
        const count = Number(needCount);
        if (needDate === '' || !Number.isInteger(count) || count < 0 || count > 20) { text += ' The one-day staffing change was not saved: enter a date and a number from 0 to 20.'; }
        else {
          await apiSend(`/api/v1/locations/${locationId}/calendar-day-needs`, 'PUT', { date: needDate, position: needPosition, staff_needed: count, reason: needReason.trim() === '' ? null : needReason.trim() }, idempotencyKey('calendar-need'));
          text += ` ${needDate} now needs ${count} ${count === 1 ? 'person' : 'people'} for that shift.`; setNeedCount(''); setNeedReason(''); setNeedDate('');
        }
      }
      keptPattern.confirmSaved(); setEditing(false); setChoice('current'); await reload(); setMessage(text);
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The shift pattern was not saved. Reload and try again.'); }
    finally { setBusy(false); }
  }
  async function cancel() { keptPattern.cancel(); setEditing(false); setChoice('current'); setNeedCount(''); setNeedReason(''); setNeedDate(''); setMessage(''); await reload(); }
  if (view === null) return <p className="field-note">Loading the shift pattern…</p>;
  if (!view.can_edit) return <section className="module-card" aria-label="Shift pattern"><h2>Shift pattern</h2><p className="field-note">Only owners and the managers of this location can change the shift pattern.</p></section>;
  const upcoming = view.patterns.filter(p => p.effective_from > view.today);
  return <form className="module-card module-form pattern-screen" aria-label="Shift pattern" onSubmit={event => { event.preventDefault(); void save(); }}>
    <h2>A repeatable day, without repetitive work</h2>
    <KeptNotice session={keptPattern} />
    <div className="pattern-screen__grid">
      <div className="form-field"><label htmlFor="pattern-effective">Pattern effective date</label><input id="pattern-effective" type="date" value={startsOn} min={view.today} onChange={e => setStartsOn(e.target.value)} /></div>
      <div className="form-field"><label htmlFor="pattern-choice">Day pattern</label>
        <select id="pattern-choice" value={choice} onChange={e => { const next = e.target.value as 'current' | 'gas'; setChoice(next); if (next === 'gas') setRows(gasStationDefault.map(shift => ({ ...shift, duties: [...shift.duties] }))); else void reload(); }}>
          <option value="current">Current pattern</option><option value="gas">Gas station · 6 AM/6 PM default</option></select></div>
    </div>
    {upcoming.length > 0 && <p className="field-note">Already planned: {upcoming.map(p => `from ${p.effective_from} (${p.shifts.length} shift${p.shifts.length === 1 ? '' : 's'})`).join('; ')}.</p>}
    <div className="table-scroll"><table className="pattern-table"><thead><tr><th scope="col">Shift</th><th scope="col">Local times</th><th scope="col">People</th><th scope="col">Report duties</th></tr></thead>
      <tbody>{rows.map((row, index) => <tr key={index}><th scope="row">{row.label}</th><td>{clock(row.start)}–{clock(row.end)}{row.end <= row.start ? ' (+1 day)' : ''}</td><td>{row.staff_needed}</td><td>{dutyNames(row.duties)}</td></tr>)}</tbody></table></div>
    <div className="pattern-screen__grid">
      <div><button type="button" className="module-button module-button--secondary pattern-screen__edit" aria-expanded={editing} aria-controls="pattern-editor" onClick={() => setEditing(open => !open)}>Edit shift pattern</button></div>
      <div className="form-field"><label htmlFor="pattern-need-count">People needed on one future day</label><input id="pattern-need-count" type="number" min={0} max={20} inputMode="numeric" value={needCount} onChange={e => setNeedCount(e.target.value)} /></div>
      <div className="form-field"><label htmlFor="pattern-need-date">One-day staffing date</label><input id="pattern-need-date" type="date" value={needDate} min={view.today} onChange={e => setNeedDate(e.target.value)} /></div>
      {rows.length > 1 && <div className="form-field"><label htmlFor="pattern-need-shift">Shift for the one-day change</label><select id="pattern-need-shift" value={needPosition} onChange={e => setNeedPosition(Number(e.target.value))}>{rows.map((row, index) => <option key={index} value={index + 1}>{row.label}</option>)}</select></div>}
    </div>
    <div className="form-field"><label htmlFor="pattern-need-reason">Staffing change reason (optional)</label><textarea id="pattern-need-reason" maxLength={200} value={needReason} onChange={e => setNeedReason(e.target.value)} /></div>
    {editing && <div id="pattern-editor" className="pattern-editor">
      <p className="field-note">Up to six shifts a day, in 30-minute steps, at least 1 hour each, never overlapping. Time between shifts is Closed. The shift that sends a report is the one whose person may upload it.</p>
      {rows.map((row, index) => <fieldset key={index} className="module-form"><legend>Shift {index + 1}</legend>
        <div className="form-field"><label htmlFor={`pattern-name-${index}`}>Name</label><input id={`pattern-name-${index}`} value={row.label} maxLength={60} onChange={e => update(index, { label: e.target.value })} /></div>
        <div className="form-field"><label htmlFor={`pattern-start-${index}`}>Starts</label><select id={`pattern-start-${index}`} value={row.start} onChange={e => update(index, { start: e.target.value })}>{times.map(t => <option key={t} value={t}>{clock(t)}</option>)}</select></div>
        <div className="form-field"><label htmlFor={`pattern-end-${index}`}>Ends</label><select id={`pattern-end-${index}`} value={row.end} onChange={e => update(index, { end: e.target.value })}>{times.map(t => <option key={t} value={t}>{clock(t)}</option>)}</select></div>
        <div className="form-field"><label htmlFor={`pattern-people-${index}`}>People needed</label><input id={`pattern-people-${index}`} type="number" min={1} max={20} value={row.staff_needed} onChange={e => update(index, { staff_needed: Number(e.target.value) })} /></div>
        <label className="toggle-field"><input type="checkbox" checked={row.duties.includes('pos_report')} onChange={e => toggleDuty(index, 'pos_report', e.target.checked)} /> Sends the POS report</label>
        <label className="toggle-field"><input type="checkbox" checked={row.duties.includes('pnc_report')} onChange={e => toggleDuty(index, 'pnc_report', e.target.checked)} /> Sends the PNC report</label>
        <button type="button" className="module-button module-button--secondary" disabled={rows.length <= 1 || busy} onClick={() => setRows(list => list.filter((_, i) => i !== index))}>Remove shift {index + 1}</button>
      </fieldset>)}
      <div className="button-row"><button type="button" className="module-button module-button--secondary" disabled={rows.length >= 6 || busy}
        onClick={() => setRows(list => [...list, { label: `Shift ${list.length + 1}`, start: '09:00', end: '17:00', staff_needed: 1, duties: [] }])}>Add a shift</button></div>
    </div>}
    <div className="form-actions"><button className="module-button" disabled={busy || rows.length === 0}>Save future pattern</button>
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void cancel()}>Cancel</button>
      <small className="field-note">1–6 shifts; 30-minute steps; at least one hour; no overlaps. Started patterns are history. Saving clears one-day staffing changes from the effective date on.</small></div>
    {message !== '' && <p role="status">{message}</p>}
  </form>;
}
