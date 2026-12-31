'use client';
import type { AutoClockAsk, AutoClockMine, AutoClockSettings, AutoClockWeek, AutoDayChange, HoursDay, VirtualList } from '@bm/database';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { zonedInstant } from '../cash/cash-format';
import { workInstantInput } from '../../lib/work-record-edit';
import { ModalDialog } from '../modal-dialog';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';
import './virtual.css';

/** Automatic clock in and out (owner, 31 Dec 2026): hours come from the published schedule. */
export const AUTO_NAME = 'Automatic clock in and out';
const said = (error: unknown, fallback: string) => error instanceof Error && error.message !== '' ? error.message : fallback;
const time = (value: string, timeZone: string) => new Date(value).toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
const dayText = (value: string, timeZone: string) => new Date(value).toLocaleDateString('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric' });
const hoursText = (seconds: string) => { const minutes = Math.round(Number(seconds) / 60), rest = minutes % 60; return `${Math.floor(minutes / 60)}h${rest === 0 ? '' : ` ${rest}m`}`; };

export function AutoSwitch({ on, label, disabled = false, onChange }: { readonly on: boolean; readonly label: string; readonly disabled?: boolean; readonly onChange: (on: boolean) => void }) {
  return <button type="button" role="switch" className="access-switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)}><span /></button>;
}

/** Hours › Setup: the whole store, then person by person. Owner and partners only; nothing shows for anyone else. */
export function StoreAutoClock({ locationId, locationName }: { readonly locationId: string; readonly locationName: string }) {
  const url = `/api/v1/locations/${locationId}/auto-clock`;
  const [data, setData] = useState<AutoClockSettings | null>(null), [busy, setBusy] = useState(false), [problem, setProblem] = useState(''), [asking, setAsking] = useState<boolean | null>(null), [note, setNote] = useState('');
  useEffect(() => { let live = true; apiGet<AutoClockSettings>(url).then((value) => { if (live) setData(value); }).catch(() => { if (live) setData(null); }); return () => { live = false; }; }, [url]);
  if (data === null || data.location_id !== locationId) return null;
  async function change(person: string | null, on: boolean) {
    setBusy(true); setProblem(''); setNote('');
    try { setData(await apiSend<AutoClockSettings>(url, 'PUT', { employee_location_id: person, on }, idempotencyKey('auto-clock'))); setNote('Saved. It starts with the next shift.'); setAsking(null); }
    catch (error) { setProblem(said(error, 'This was not saved.')); } finally { setBusy(false); }
  }
  const regular = data.people.filter((person) => !person.virtual).length;
  return <section className="hp-card" aria-label={AUTO_NAME}><h2>{AUTO_NAME}</h2>
    <div><div className="ve-row"><span><strong>For everyone at {locationName}</strong><small>{data.store ? 'On' : 'Off'}</small></span><AutoSwitch on={data.store} label={`${AUTO_NAME} for everyone at ${locationName}`} disabled={busy} onChange={(on) => setAsking(on)} /></div></div>
    <h3>Or choose person by person</h3>
    <div>{data.people.map((person) => <div key={person.employee_location_id} className="ve-row"><span><strong>{person.name}</strong><small>{person.virtual ? 'Virtual employee' : person.on ? 'From the schedule' : 'Clocks in and out'}</small></span>
      {person.virtual ? <span className="hp-chip hp-chip--teal">Always on</span> : <AutoSwitch on={person.on} label={`${AUTO_NAME} for ${person.name}`} disabled={busy} onChange={(on) => void change(person.employee_location_id, on)} />}</div>)}</div>
    <p className="hp-muted">A change starts with each person’s next shift. A shift already running is not touched.</p>
    {problem !== '' && asking === null && <p role="alert" className="module-message module-message--error">{problem}</p>}{note !== '' && <p role="status" className="field-note">{note}</p>}
    {asking !== null && <ModalDialog title={asking ? `Turn it on for everyone at ${locationName}?` : `Turn it off for everyone at ${locationName}?`} onClose={() => setAsking(null)}><div className="ve-form">
      <p>{asking ? `All ${regular} employees and managers here are paid for their scheduled hours, without clocking in. The app no longer notices late, early or missed shifts.` : 'Everyone here goes back to clocking in and out, except virtual employees.'} You can still change one person afterwards.</p>
      {problem !== '' && <p role="alert" className="module-message module-message--error">{problem}</p>}
      <div className="ve-actions"><button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => setAsking(null)}>Cancel</button><button type="button" className="module-button" disabled={busy} onClick={() => void change(null, asking)}>{asking ? 'Turn on for everyone' : 'Turn off for everyone'}</button></div></div></ModalDialog>}
  </section>;
}

/** What happened that day: as scheduled, other times, or didn't come. The owner changes it; the employee asks for it. */
export function AutoDayForm({ day, timeZone, ask, send, onDone }: { readonly day: HoursDay; readonly timeZone: string; readonly ask: boolean; readonly send: (body: { what: AutoDayChange; starts_at: string | null; ends_at: string | null; reason: string | null }) => Promise<unknown>; readonly onDone: (text: string) => void }) {
  const input = (value: string | null) => { try { return value === null ? '' : workInstantInput(value, timeZone).slice(0, 16); } catch { return ''; } };
  const [what, setWhat] = useState<AutoDayChange>(day.status === 'absent' ? 'absent' : 'times'), [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget), reason = String(form.get('reason') ?? '').trim(); setBusy(true); setProblem('');
    try {
      const starts = what === 'times' ? zonedInstant(String(form.get('start')), timeZone) : null, ends = what === 'times' ? zonedInstant(String(form.get('end')), timeZone) : null;
      if (what === 'times' && (starts === null || ends === null || Date.parse(ends) <= Date.parse(starts))) throw new Error('The end must be after the start.');
      await send({ what, starts_at: starts, ends_at: ends, reason: reason === '' ? null : reason });
      onDone(ask ? 'Sent. A manager or the owner decides.' : 'The day was changed.');
    } catch (error) { setProblem(said(error, 'This was not saved.')); } finally { setBusy(false); }
  }
  const options: readonly (readonly [AutoDayChange, string])[] = [...(ask ? [] : [['scheduled', 'Worked as scheduled'] as const]), ['times', 'Worked different times'], ['absent', ask ? 'I didn’t work' : 'Didn’t come']];
  return <form className="ve-form" onSubmit={(event) => void submit(event)} aria-label={ask ? 'Ask to change this day' : 'Change this day'}>
    <fieldset className="ve-choices" disabled={busy}><legend>What happened?</legend>{options.map(([id, label]) => <label key={id}><input type="radio" name="what" value={id} checked={what === id} onChange={() => setWhat(id)} />{label}</label>)}</fieldset>
    {what === 'times' && <div className="ve-two"><label className="form-field">Started<input type="datetime-local" name="start" required defaultValue={input(day.recorded_start ?? day.planned_start)} /></label><label className="form-field">Finished<input type="datetime-local" name="end" required defaultValue={input(day.recorded_end ?? day.planned_end)} /></label></div>}
    <label className="form-field">{ask ? 'What was different?' : 'Reason (optional)'}<input name="reason" maxLength={500} required={ask} placeholder={ask ? 'I left early' : 'Left early'} /></label>
    <p className="field-note">The earlier time stays in the history.</p>
    {problem !== '' && <p role="alert" className="module-message module-message--error">{problem}</p>}
    <div><button className="module-button" disabled={busy}>{busy ? 'Saving…' : ask ? 'Send' : 'Save this day'}</button></div>
  </form>;
}
export const sendAutoDay = (locationId: string, shiftId: string) => (body: unknown) => apiSend(`/api/v1/locations/${locationId}/auto-clock/days/${shiftId}`, 'PUT', body, idempotencyKey('auto-day'));
export const askAutoDay = (shiftId: string) => (body: unknown) => apiSend(`/api/v1/me/auto-clock/days/${shiftId}`, 'POST', body, idempotencyKey('auto-ask'));

/** Hours › Requests: days counted from the schedule that someone asks to change. */
export function AutoAsks({ locationId, onChanged }: { readonly locationId: string; readonly onChanged: () => void }) {
  const [items, setItems] = useState<readonly AutoClockAsk[]>([]), [busy, setBusy] = useState(''), [problem, setProblem] = useState('');
  const load = useCallback(async () => { try { setItems((await apiGet<{ items: AutoClockAsk[] }>(`/api/v1/auto-clock/asks${locationId === '' ? '' : `?location=${locationId}`}`)).items); } catch (error) { setProblem(said(error, 'Requests to change a day could not be loaded.')); } }, [locationId]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load]);
  async function decide(item: AutoClockAsk, approve: boolean) {
    setBusy(item.id); setProblem('');
    try { await apiSend(`/api/v1/auto-clock/asks/${item.id}`, 'POST', { approve }, idempotencyKey('auto-decide')); await load(); onChanged(); }
    catch (error) { setProblem(said(error, 'This was not saved.')); } finally { setBusy(''); }
  }
  if (items.length === 0 && problem === '') return null;
  return <section className="hp-col" aria-label="Asked to change a day"><h2>Asked to change a day · {items.length}</h2>
    {problem !== '' && <p role="alert" className="module-message module-message--error">{problem}</p>}
    {items.map((item) => <article key={item.id} className="hp-card" aria-label={`${item.name}: change a day`}><strong>{item.name} · {item.location_name}</strong>
      <dl className="ve-facts"><div><dt>Scheduled</dt><dd>{dayText(item.planned_start, item.timezone)}, {time(item.planned_start, item.timezone)} – {time(item.planned_end, item.timezone)}</dd></div>
        <div><dt>Says</dt><dd>{item.what === 'absent' || item.starts_at === null || item.ends_at === null ? 'Didn’t work' : `${time(item.starts_at, item.timezone)} – ${time(item.ends_at, item.timezone)}`}</dd></div></dl><span>“{item.reason}”</span>
      {item.mine ? <p className="hp-muted">This is your own day.</p> : null}
      <div className="ve-actions"><button type="button" className="module-button module-button--secondary" disabled={busy !== ''} onClick={() => void decide(item, false)}>Decline</button><button type="button" className="module-button" disabled={busy !== ''} onClick={() => void decide(item, true)}>Change the day</button></div></article>)}
  </section>;
}

/** Home, once a week: hours counted without a clock, for the owner to check before paying. */
export function AutoWeekCard({ locationId, locationName, week }: { readonly locationId: string; readonly locationName: string; readonly week: AutoClockWeek }) {
  const [gone, setGone] = useState(false), [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  if (gone || week.week === null) return null;
  const from = new Date(`${week.week}T12:00:00Z`), through = new Date(from.getTime() + 6 * 86_400_000), short = (date: Date) => date.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
  async function checked() { setBusy(true); try { await apiSend(`/api/v1/locations/${locationId}/auto-clock/week`, 'POST', { week: week.week }, idempotencyKey('auto-week')); setGone(true); } catch (error) { setProblem(said(error, 'This was not saved.')); } finally { setBusy(false); } }
  return <section className="ld-card" aria-label={`Hours counted automatically at ${locationName}`}><h2>Hours counted automatically</h2><p className="ld-note">{locationName} · {short(from)} – {short(through)}</p>
    <dl className="ve-facts">{week.items.map((item) => <div key={item.employee_location_id}><dt>{item.name}</dt><dd>{hoursText(item.counted_seconds)} of {hoursText(item.planned_seconds)}</dd></div>)}</dl>
    <p className="ld-note">Check that they really worked before you pay them.</p>{problem !== '' && <p role="alert">{problem}</p>}
    <div className="ve-actions"><a className="module-button module-button--secondary" href={`/workforce?location=${locationId}&date=${week.week}`}>Check hours</a><button type="button" className="module-button" disabled={busy} onClick={() => void checked()}>Looks right</button></div></section>;
}

export function useMyAutoClock(enabled: boolean, reload: unknown = null): AutoClockMine | null {
  const [mine, setMine] = useState<AutoClockMine | null>(null);
  useEffect(() => { if (!enabled) return; let live = true; apiGet<AutoClockMine>('/api/v1/me/auto-clock').then((value) => { if (live) setMine(value); }).catch(() => undefined); return () => { live = false; }; }, [enabled, reload]);
  return mine;
}

/** The virtual employees of a store this person may enter work for. Empty for everyone else, so nothing shows. */
export function useShiftPeople(locationId: string, enabled: boolean): readonly { readonly id: string; readonly name: string }[] {
  const [people, setPeople] = useState<{ readonly at: string; readonly list: readonly { readonly id: string; readonly name: string }[] }>({ at: '', list: [] });
  useEffect(() => { if (!enabled) return; let live = true;
    apiGet<VirtualList>('/api/v1/virtual-employees').then((value) => { if (!live) return; const may = value.stores.find((store) => store.id === locationId)?.can.includes('shifts') === true;
      setPeople({ at: locationId, list: may ? value.people.flatMap((person) => person.stores.filter((store) => store.location_id === locationId).map((store) => ({ id: store.employee_location_id, name: person.name }))) : [] }); }).catch(() => undefined);
    return () => { live = false; }; }, [locationId, enabled]);
  return people.at === locationId ? people.list : [];
}
export function ForPerson({ people, value, onChange, disabled = false }: { readonly people: readonly { readonly id: string; readonly name: string }[]; readonly value: string; readonly onChange: (value: string) => void; readonly disabled?: boolean }) {
  if (people.length === 0) return null;
  return <label className="form-field">Whose shift is this for?<select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}><option value="">My own work</option>{people.map((person) => <option key={person.id} value={person.id}>{person.name} (Virtual)</option>)}</select></label>;
}
export const forQuery = (value: string) => value === '' ? '' : `?for=${encodeURIComponent(value)}`;
