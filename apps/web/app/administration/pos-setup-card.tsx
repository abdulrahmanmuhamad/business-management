'use client';
import { useCallback, useEffect, useState } from 'react';
import { LastChanged } from './last-changed';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';
import { KeptNotice, useKeptState } from '../form-session';
import { clockLabel, typedCents } from '../../lib/pos-checks';

type Grade = 'regular' | 'mid' | 'premium' | 'diesel' | 'not_fuel';
interface Register { readonly shift_position: number; readonly register_no: number; readonly pos_number: string | null; readonly required: boolean }
interface Setup {
  readonly can_edit: boolean; readonly till_on: boolean; readonly alert_minor_units: number | null; readonly version: number;
  readonly shifts: readonly { readonly position: number; readonly label: string; readonly start: string; readonly end: string; readonly sends_day: boolean }[];
  readonly registers: readonly Register[]; readonly fuel_names: readonly { readonly printed: string; readonly grade: Grade }[];
}
const GRADES: readonly [Grade, string][] = [['regular', 'Regular'], ['mid', 'Mid-grade'], ['premium', 'Premium'], ['diesel', 'Diesel'], ['not_fuel', 'Not fuel (ignore this line)']];
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : 'The setup was not saved. Refresh and try again.';

/**
 * Owner, 18 Nov 2026: POS reports in Operational setup. The day report is always on; POS till (shift summary) is
 * switched on per store, with the registers of each shift, the short/over alert and the fuel names on the report.
 * Owners and managers of the store see and change the same box.
 */
export function PosSetupCard({ locationId, locationName }: { readonly locationId: string; readonly locationName: string }) {
  const [setup, setSetup] = useState<Setup | null>(null);
  const [tillOn, setTillOn] = useState(false), [alert, setAlert] = useState(''), [registers, setRegisters] = useState<Register[]>([]);
  const [names, setNames] = useState<Record<string, Grade>>({});
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [namesMessage, setNamesMessage] = useState('');
  const apply = useCallback((value: Setup) => {
    setSetup(value); setTillOn(value.till_on); setAlert(value.alert_minor_units === null ? '' : (value.alert_minor_units / 100).toFixed(2));
    setRegisters([...value.registers]); setNames(Object.fromEntries(value.fuel_names.map((item) => [item.printed, item.grade])));
  }, []);
  const load = useCallback(async () => {
    try { apply(await apiGet<Setup>(`/api/v1/locations/${locationId}/pos/setup`)); } catch { setSetup(null); }
  }, [locationId, apply]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  // FX-06: the day-report setup (till, alert, registers) and the fuel names are kept per location in this app session until a
  // confirmed save; the saved setup loads first and the kept changes are put back over it.
  const keptSetup = useKeptState({ kind: 'pos.setup', path: `/api/v1/locations/${locationId}`, label: `POS setup · ${locationName}`, ready: setup?.can_edit === true,
    value: { tillOn, alert, registers }, initial: setup === null ? { tillOn, alert, registers } : { tillOn: setup.till_on, alert: setup.alert_minor_units === null ? '' : (setup.alert_minor_units / 100).toFixed(2), registers: [...setup.registers] },
    restore: (value) => { setTillOn(value.tillOn); setAlert(value.alert); setRegisters(value.registers); } });
  const keptNames = useKeptState({ kind: 'pos.fuel-names', path: `/api/v1/locations/${locationId}`, label: `POS fuel names · ${locationName}`, ready: setup?.can_edit === true,
    value: names, initial: setup === null ? names : Object.fromEntries(setup.fuel_names.map((item) => [item.printed, item.grade])) as Record<string, Grade>, restore: setNames });
  if (setup === null || !setup.can_edit) return null;
  const ofShift = (position: number) => registers.filter((item) => item.shift_position === position);
  function change(position: number, register: number, patch: Partial<Register>) {
    setRegisters((current) => current.map((item) => item.shift_position === position && item.register_no === register ? { ...item, ...patch } : item));
  }
  function add(position: number) {
    const used = ofShift(position).map((item) => item.register_no);
    const next = [1, 2, 3, 4, 5, 6, 7, 8, 9].find((n) => !used.includes(n));
    if (next !== undefined) setRegisters((current) => [...current, { shift_position: position, register_no: next, pos_number: null, required: used.length === 0 }]);
  }
  const remove = (position: number, register: number) => setRegisters((current) => current.filter((item) => !(item.shift_position === position && item.register_no === register)));
  async function save() {
    if (setup === null) return;
    const cents = typedCents(alert);
    if (cents === undefined || cents !== null && cents < 1) { setMessage('Enter the alert amount in dollars, for example 20.00, or leave it empty for no alert.'); return; }
    setBusy(true); setMessage(''); keptSetup.markSubmitted();
    try {
      apply(await apiSend<Setup>(`/api/v1/locations/${locationId}/pos/setup`, 'PUT', { expected_version: setup.version, till_on: tillOn, alert_minor_units: cents,
        registers: registers.map((item) => ({ ...item, pos_number: item.pos_number?.trim() ? item.pos_number.trim() : null })) }, idempotencyKey('pos-setup')));
      keptSetup.confirmSaved(); setMessage('Saved.');
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  async function saveNames() {
    setBusy(true); setNamesMessage(''); keptNames.markSubmitted();
    try {
      apply(await apiSend<Setup>(`/api/v1/locations/${locationId}/pos/setup/fuel-names`, 'PUT',
        { names: Object.entries(names).map(([printed, grade]) => ({ printed, grade })) }, idempotencyKey('pos-fuel-names')));
      keptNames.confirmSaved(); setNamesMessage('Saved. Reports read from now on use these fuels.');
    } catch (error) { setNamesMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  return <section className="module-card module-form pos-setup" aria-labelledby={`pos-setup-${locationId}`}>
    <h2 id={`pos-setup-${locationId}`}>POS reports · {locationName}</h2>
    <KeptNotice session={keptSetup} />
    <KeptNotice session={keptNames} />
    <div className="pos-setup__part">
      <h3>Day report</h3>
      <p className="field-note">Always on. Sent by whoever has “Sends the POS report” ticked in the shift pattern (usually the last shift).</p>
    </div>
    <div className="pos-setup__part">
      <div className="pos-setup__switch">
        <div><h3 id={`pos-till-${locationId}`}>POS till (shift summary)</h3><p className="field-note">Each shift uploads the till report of its registers</p></div>
        <input type="checkbox" role="switch" className="pos-switch" checked={tillOn} aria-label="POS till (shift summary)" onChange={(event) => setTillOn(event.target.checked)} />
      </div>
      {tillOn && <>
        <h4 className="pos-setup__sub">Registers per shift</h4>
        {setup.shifts.length === 0 && <p className="field-note">Set up the shift pattern first: registers belong to its shifts.</p>}
        {setup.shifts.map((shift) => <div key={shift.position} className="pos-setup__shift" role="group" aria-label={`${shift.label} registers`}>
          <strong>{shift.label} · {clockLabel(shift.start)} – {clockLabel(shift.end)}</strong>
          {ofShift(shift.position).map((item) => <div key={item.register_no} className="pos-setup__register">
            <span>Register {item.register_no}</span>
            <input value={item.pos_number ?? ''} maxLength={20} placeholder="POS #"
              aria-label={`${shift.label} register ${item.register_no} POS number`} onChange={(event) => change(shift.position, item.register_no, { pos_number: event.target.value })} />
            <select value={item.required ? 'required' : 'optional'} aria-label={`${shift.label} register ${item.register_no} required or optional`}
              onChange={(event) => change(shift.position, item.register_no, { required: event.target.value === 'required' })}>
              <option value="required">Required</option><option value="optional">Optional</option></select>
            <button type="button" className="pos-setup__remove" onClick={() => remove(shift.position, item.register_no)} aria-label={`Remove ${shift.label} register ${item.register_no}`}>✕</button>
          </div>)}
          {ofShift(shift.position).length < 9 && <button type="button" className="pos-setup__add" onClick={() => add(shift.position)}>+ Add a register</button>}
        </div>)}
        <p className="field-note">The POS number is optional and only helps people pick the right paper when there is more than one register.</p>
      </>}
    </div>
    {tillOn && <div className="pos-setup__part">
      <h3>Short / over alert</h3>
      <p className="field-note">Tell managers and the owner when a till is short or over by more than</p>
      <span className="pos-setup__money"><span aria-hidden="true">$</span><input inputMode="decimal" value={alert} placeholder="No alert" aria-label="Short / over alert (USD)" onChange={(event) => setAlert(event.target.value)} /></span>
    </div>}
    <div className="pos-setup__part pos-setup__save">
      <button type="button" className="module-button" disabled={busy} onClick={() => void save()}>Save</button>
      {message !== '' && <p role="status">{message}</p>}
    </div>
    <div className="pos-setup__part">
      <h3>Fuel names on the report</h3>
      <p className="field-note">Added by itself the first time a report shows a name. If one was matched wrong, pick the right fuel in its box and tap Save fuel names.</p>
      {Object.keys(names).length === 0 ? <p className="field-note">No fuel names yet. They appear after the first day report is read.</p> : <>
        {Object.entries(names).map(([printed, grade]) => <label key={printed} className="form-field pos-setup__name"><span>{printed}</span>
          <select value={grade} aria-label={`${printed} fuel`} onChange={(event) => setNames((current) => ({ ...current, [printed]: event.target.value as Grade }))}>
            {GRADES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>)}
        <button type="button" className="module-button" disabled={busy} onClick={() => void saveNames()}>Save fuel names</button>
        <p className="field-note">The new choice is used for every report read after saving. Reports already saved keep their numbers; fix those one by one on the report if needed.</p>
      </>}
      {namesMessage !== '' && <p role="status">{namesMessage}</p>}
    </div>
    <LastChanged locationId={locationId} box="pos_setup" />
  </section>;
}
