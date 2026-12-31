'use client';
import type { AutoClockSettings, VirtualEmployee, VirtualList, VirtualRight, VirtualSummary } from '@bm/database';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ModalDialog } from '../modal-dialog';
import { apiGet, apiSend, idempotencyKey, minorUnitsToDollars } from '../module-client-utils';
import { AUTO_NAME, AutoSwitch } from './auto-clock';
import './virtual.css';

/** Virtual employees on People & access (owner, 31 Dec 2026): people who work here without using the app. */
const said = (error: unknown, fallback: string) => error instanceof Error && error.message !== '' ? error.message : fallback;
const initials = (name: string) => name.split(/\s+/u).slice(0, 2).map((part) => part[0]).join('');
const hours = (seconds: string) => { const minutes = Math.round(Number(seconds) / 60), rest = minutes % 60; return `${Math.floor(minutes / 60)}h${rest === 0 ? '' : ` ${rest}m`}`; };
const when = (value: { starts_at: string; ends_at: string }, timeZone: string) => {
  const time = (at: string) => new Date(at).toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
  return `${new Date(value.starts_at).toLocaleDateString('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric' })}, ${time(value.starts_at)} – ${time(value.ends_at)}`;
};
const RATE = /^\d{1,5}(\.\d{1,4})?$/u;

export function useVirtualEmployees(): { readonly data: VirtualList | null; readonly error: string; readonly reload: () => Promise<void> } {
  const [data, setData] = useState<VirtualList | null>(null), [error, setError] = useState('');
  const reload = useCallback(async () => {
    try { setData(await apiGet<VirtualList>('/api/v1/virtual-employees')); setError(''); }
    catch (failure) { setError(said(failure, 'Virtual employees could not be loaded.')); }
  }, []);
  useEffect(() => { const first = window.setTimeout(() => void reload(), 0); return () => window.clearTimeout(first); }, [reload]);
  return { data, error, reload };
}

export function VirtualGroup({ people, picked, disabled = false, onPick }: { readonly people: readonly VirtualEmployee[]; readonly picked: string; readonly disabled?: boolean; readonly onPick: (person: VirtualEmployee, from: HTMLButtonElement) => void }) {
  if (people.length === 0) return null;
  return <div role="group" aria-label="Virtual employees"><h2 className="people__label">Virtual employees</h2>
    {people.map((person) => <button key={person.id} type="button" className="people__row" aria-pressed={person.id === picked} disabled={disabled} onClick={(event) => onPick(person, event.currentTarget)}>
      <span className="owner-avatar ve-avatar" aria-hidden="true">{initials(person.name)}</span>
      <span className="people__name"><strong>{person.name}</strong><small>{person.stores.length <= 2 ? person.stores.map((store) => store.name).join(', ') : `${person.stores.length} stores`}</small></span>
      <span className="ve-tag">Virtual</span></button>)}</div>;
}

type Stores = VirtualList['stores'];
/** Name, stores and a rate for each. Only stores this person may add to, or edit, can be ticked. */
function Fields({ stores, person, busy }: { readonly stores: Stores; readonly person: VirtualEmployee | null; readonly busy: boolean }) {
  const has = (id: string) => person?.stores.find((store) => store.location_id === id);
  const shown = stores.filter((store) => person === null ? store.can.includes('add') : has(store.id) !== undefined || store.can.includes('add'));
  const [ticked, setTicked] = useState<readonly string[]>(() => person === null ? (shown.length === 1 && shown[0] ? [shown[0].id] : []) : person.stores.map((store) => store.location_id));
  return <>
    <div className="ve-two">
      <label className="form-field">First name<input name="first_name" required maxLength={60} autoComplete="off" defaultValue={person?.first_name ?? ''} disabled={busy} /></label>
      <label className="form-field">Last name<input name="last_name" required maxLength={60} autoComplete="off" defaultValue={person?.last_name ?? ''} disabled={busy} /></label>
    </div>
    <fieldset className="ve-stores" disabled={busy}><legend>Stores and pay rate</legend>
      {shown.map((store) => { const on = ticked.includes(store.id), mine = has(store.id);
        // Taking someone off a store is like deleting: the owner or a partner does it.
        const fixed = mine !== undefined && !store.owner_side, seesRate = store.can.includes('edit') || mine === undefined;
        return <div key={store.id} className="ve-store">
          <label><input type="checkbox" name="store" value={store.id} checked={on} disabled={fixed} onChange={(event) => setTicked((now) => event.target.checked ? [...now, store.id] : now.filter((id) => id !== store.id))} />{store.name}</label>
          {fixed && <input type="hidden" name="store" value={store.id} />}
          {on && seesRate && <label className="ve-store__rate">$ an hour<input name={`rate_${store.id}`} inputMode="decimal" required placeholder="14.00" defaultValue={mine?.hourly_rate ?? ''} aria-label={`Hourly rate at ${store.name}`} /></label>}
        </div>; })}
    </fieldset>
  </>;
}
function read(form: FormData): { first_name: string; last_name: string; stores: { location_id: string; hourly_rate: number }[] } {
  const stores = form.getAll('store').map(String).map((id) => { const rate = String(form.get(`rate_${id}`) ?? '').trim().replace(/^\$/u, ''); if (!RATE.test(rate)) throw new Error('Enter the hourly rate for each store, like 14.50.'); return { location_id: id, hourly_rate: Number(rate) }; });
  if (stores.length === 0) throw new Error('Pick at least one store.');
  return { first_name: String(form.get('first_name')).trim(), last_name: String(form.get('last_name')).trim(), stores };
}

export function AddVirtual({ stores, onAdded, onClose }: { readonly stores: Stores; readonly onAdded: (id: string, name: string) => void; readonly onClose: () => void }) {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  const today = stores.map((store) => store.today).sort().at(-1) ?? '';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget); setBusy(true); setProblem('');
    try { const body = read(form); const made = await apiSend<{ id: string }>('/api/v1/virtual-employees', 'POST', { ...body, starts_on: String(form.get('starts_on')) }, idempotencyKey('virtual-add')); onAdded(made.id, `${body.first_name} ${body.last_name}`); }
    catch (error) { setProblem(said(error, 'This person was not added. What you typed is still here.')); setBusy(false); }
  }
  return <ModalDialog title="Add a virtual employee" sub="For someone who works here but doesn’t use the app." onClose={onClose}>
    <form className="ve-form" onSubmit={(event) => void submit(event)}>
      <Fields stores={stores} person={null} busy={busy} />
      <label className="form-field">Starts on<input name="starts_on" type="date" required min={today} defaultValue={today} disabled={busy} /></label>
      <p className="field-note">They show only on the schedules of the stores you tick. No email, and nobody can sign in as them.</p>
      <p className="ve-info"><strong>Hours count by themselves.</strong> When a published shift ends, its scheduled hours go to Hours and Pay. If they miss a shift or leave early, change that day in Hours.</p>
      {problem !== '' && <p role="alert" className="module-message module-message--error">{problem}</p>}
      <div className="ve-actions"><button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onClose}>Cancel</button><button className="module-button" disabled={busy}>{busy ? 'Adding…' : 'Add virtual employee'}</button></div>
    </form>
  </ModalDialog>;
}

export function VirtualPerson({ person, stores, onSaved, onDeleted }: { readonly person: VirtualEmployee; readonly stores: Stores; readonly onSaved: (note: string) => Promise<void>; readonly onDeleted: (note: string) => Promise<void> }) {
  const [summary, setSummary] = useState<VirtualSummary | null>(null), [busy, setBusy] = useState(false), [problem, setProblem] = useState(''), [asking, setAsking] = useState(false);
  useEffect(() => { let live = true; apiGet<VirtualSummary>(`/api/v1/virtual-employees/${person.id}`).then((value) => { if (live) setSummary(value); }).catch(() => undefined); return () => { live = false; }; }, [person.id, person.version]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget); setBusy(true); setProblem('');
    try { const body = read(form); await apiSend(`/api/v1/virtual-employees/${person.id}`, 'PUT', { ...body, expected_version: person.version }, idempotencyKey('virtual-save')); await onSaved(`Saved ${body.first_name} ${body.last_name}.`); }
    catch (error) { setProblem(said(error, 'The changes were not saved.')); }
    finally { setBusy(false); }
  }
  return <>
    <div className="people__head"><span className="owner-avatar ve-avatar" aria-hidden="true">{initials(person.name)}</span>
      <div><h2>{person.name}</h2><p>{person.stores.length === 1 ? person.stores[0]?.name : `${person.stores.length} stores`}</p></div><span className="ve-tag">Virtual Employee</span></div>
    {person.can_edit ? <form key={person.version} className="ve-form" onSubmit={(event) => void save(event)}>
      <Fields stores={stores} person={person} busy={busy} />
      <p className="field-note">A new rate starts today. Untick a store to take them off that store’s schedule; past hours there stay.</p>
      {problem !== '' && <p role="alert" className="module-message module-message--error">{problem}</p>}
      <div><button className="module-button" disabled={busy}>{busy ? 'Saving…' : 'Save changes'}</button></div>
    </form> : <p className="field-note">Only the owner, a partner, or a manager they allow can change this person.</p>}
    <div className="ve-block"><div className="ve-row"><span><strong>{AUTO_NAME}</strong><small>No sign-in, so the hours always come from the schedule.</small></span><span className="hp-chip hp-chip--teal">Always on</span></div></div>
    {summary?.stores.map((store) => <div key={store.location_id} className="ve-block"><h3>This week{summary.stores.length > 1 ? ` at ${store.name}` : ''}</h3>
      <dl className="ve-facts"><div><dt>Hours counted</dt><dd>{hours(store.counted_seconds)}</dd></div>{store.earned_minor !== null && <div><dt>Earned</dt><dd>${minorUnitsToDollars(store.earned_minor)}</dd></div>}
        <div><dt>Next shift</dt><dd>{store.next_shift === null ? 'None published' : when(store.next_shift, store.timezone)}</dd></div></dl>
      <div className="ve-actions"><a className="module-button module-button--secondary" href={`/workforce?location=${store.location_id}`}>Open hours</a>{store.earned_minor !== null && <a className="module-button module-button--secondary" href={`/pay?location=${store.location_id}`}>Open pay</a>}</div></div>)}
    <div className="ve-block"><h3>Delete</h3><p className="field-note">Only the owner or a partner can delete a virtual employee.</p>
      {person.can_delete && <div><button type="button" className="module-button module-button--danger" disabled={busy || summary === null} onClick={() => setAsking(true)}>Delete {person.name}</button></div>}</div>
    {asking && summary !== null && <DeleteVirtual person={person} summary={summary} onClose={() => setAsking(false)} onDeleted={async () => { setAsking(false); await onDeleted(`${person.name} was deleted.`); }} />}
  </>;
}

function DeleteVirtual({ person, summary, onClose, onDeleted }: { readonly person: VirtualEmployee; readonly summary: VirtualSummary; readonly onClose: () => void; readonly onDeleted: () => Promise<void> }) {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(''), due = BigInt(summary.due_minor);
  async function remove() {
    setBusy(true); setProblem('');
    try { await apiSend(`/api/v1/virtual-employees/${person.id}/delete`, 'POST', { expected_version: person.version }, idempotencyKey('virtual-delete')); await onDeleted(); }
    catch (error) { setProblem(said(error, 'This person was not deleted.')); setBusy(false); }
  }
  return <ModalDialog title={`Delete ${person.name}?`} onClose={onClose}><div className="ve-form">
    {summary.worked ? <><p>They leave every list and can’t be put on the schedule again. This can’t be undone.</p>
      <dl className="ve-facts"><div><dt>Shifts still to come</dt><dd>{summary.shifts_ahead === 0 ? 'None' : `${summary.shifts_ahead} removed`}</dd></div><div><dt>Hours already counted</dt><dd>Kept</dd></div><div><dt>Pay and payouts</dt><dd>Kept</dd></div></dl>
      {due > 0n && <p className="module-message module-message--warning">About ${minorUnitsToDollars(summary.due_minor)} is still not paid. You can still pay it in Pay after deleting.</p>}</>
      : <p>They have no hours and no pay.{summary.shifts_ahead > 0 ? ` ${summary.shifts_ahead} coming shift${summary.shifts_ahead === 1 ? ' is' : 's are'} removed.` : ''} Only the change history keeps that they were added. This can’t be undone.</p>}
    {problem !== '' && <p role="alert" className="module-message module-message--error">{problem}</p>}
    <div className="ve-actions"><button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onClose}>Keep</button><button type="button" className="module-button module-button--danger" disabled={busy} onClick={() => void remove()}>{busy ? 'Deleting…' : `Delete ${person.name}`}</button></div>
  </div></ModalDialog>;
}

const rightWords: readonly (readonly [VirtualRight, string, string])[] = [
  ['add', 'Add', 'Create a virtual employee at this store'], ['edit', 'Edit', 'Change the name and the hourly rate'],
  ['hours', 'Correct hours', 'Change a day’s times, or mark Didn’t come'], ['shifts', 'Handle their shifts', 'Enter their drops, payouts, POS and PNC reports']];
/** On a manager's page: what they may do with virtual employees at the store. Off until the owner or a partner chooses. */
export function VirtualRights({ locationId, membershipId, name }: { readonly locationId: string; readonly membershipId: string; readonly name: string }) {
  const url = `/api/v1/locations/${locationId}/virtual-rights/${membershipId}`;
  const [saved, setSaved] = useState<{ can_edit: boolean; rights: readonly VirtualRight[] } | null>(null), [picked, setPicked] = useState<readonly VirtualRight[]>([]), [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [note, setNote] = useState(''), [problem, setProblem] = useState('');
  useEffect(() => { let live = true; apiGet<{ can_edit: boolean; rights: VirtualRight[] }>(url).then((value) => { if (live) { setSaved(value); setPicked(value.rights); setOpen(value.rights.length > 0); } }).catch(() => undefined); return () => { live = false; }; }, [url]);
  if (saved === null) return null;
  const changed = [...picked].sort().join() !== [...saved.rights].sort().join();
  async function save(rights: readonly VirtualRight[]) {
    setBusy(true); setProblem(''); setNote('');
    try { const value = await apiSend<{ can_edit: boolean; rights: VirtualRight[] }>(url, 'PUT', { rights }, idempotencyKey('virtual-rights')); setSaved(value); setPicked(value.rights); setNote('Saved.'); }
    catch (error) { setProblem(said(error, 'This was not saved.')); setPicked(saved?.rights ?? []); setOpen((saved?.rights.length ?? 0) > 0); }
    finally { setBusy(false); }
  }
  const edit = saved.can_edit && !busy;
  return <section className="ve-block" aria-label="Virtual employees"><div className="ve-row"><span><strong>Virtual employees</strong><small>{saved.rights.length === 0 ? 'Off. They can still be put on the schedule.' : `${saved.rights.length} of 4`}</small></span>
    <AutoSwitch on={open} label={`Virtual employees for ${name}`} disabled={!edit} onChange={(on) => { setOpen(on); if (!on && saved.rights.length > 0) void save([]); else if (!on) setPicked([]); }} /></div>
    {open && <div className="access-choices">{rightWords.map(([id, label, help]) => <div key={id} className="access-choice"><label title={help}><input type="checkbox" checked={picked.includes(id)} disabled={!edit} onChange={(event) => setPicked((now) => event.target.checked ? [...now, id] : now.filter((item) => item !== id))} />
      <span>{label}<br /><small className="field-note">{help}</small></span></label></div>)}
      <p className="access-choices__note">Deleting stays with the owner and partners. Paying follows payout access.</p></div>}
    {problem !== '' && <p role="alert" className="module-message module-message--error">{problem}</p>}{note !== '' && !changed && <p role="status" className="field-note">{note}</p>}
    {saved.can_edit && open && changed && <div><button type="button" className="module-button" disabled={busy} onClick={() => void save(picked)}>{busy ? 'Saving…' : 'Save virtual employee access'}</button></div>}
  </section>;
}

/** On any employee's or manager's page: automatic clock in and out at the store shown. */
export function PersonAutoClock({ locationId, locationName, membershipId, name }: { readonly locationId: string; readonly locationName: string; readonly membershipId: string; readonly name: string }) {
  const url = `/api/v1/locations/${locationId}/auto-clock`;
  const [data, setData] = useState<AutoClockSettings | null>(null), [busy, setBusy] = useState(false), [problem, setProblem] = useState(''), [note, setNote] = useState('');
  useEffect(() => { let live = true; apiGet<AutoClockSettings>(url).then((value) => { if (live) setData(value); }).catch(() => undefined); return () => { live = false; }; }, [url]);
  const person = data?.people.find((item) => item.membership_id === membershipId);
  if (person === undefined) return null;
  async function change(on: boolean) {
    setBusy(true); setProblem(''); setNote('');
    try { setData(await apiSend<AutoClockSettings>(url, 'PUT', { employee_location_id: person?.employee_location_id, on }, idempotencyKey('auto-clock'))); setNote('Saved. It starts with the next shift.'); }
    catch (error) { setProblem(said(error, 'This was not saved.')); } finally { setBusy(false); }
  }
  return <section className="ve-block" aria-label={AUTO_NAME}><div className="ve-row"><span><strong>{AUTO_NAME}</strong><small>{person.on ? `${name} doesn’t press Clock in or Clock out at ${locationName}` : `${name} clocks in and out at ${locationName}`}</small></span>
    <AutoSwitch on={person.on} label={`${AUTO_NAME} for ${name}`} disabled={busy} onChange={(on) => void change(on)} /></div>
    {person.on && <p className="ve-info">{name} is paid for the scheduled hours. The app no longer notices late, early or missed shifts; change the day in Hours if something was different.</p>}
    {problem !== '' && <p role="alert" className="module-message module-message--error">{problem}</p>}{note !== '' && <p role="status" className="field-note">{note}</p>}
  </section>;
}
