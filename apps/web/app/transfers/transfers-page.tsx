'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiRequestError, apiGet, apiSend, intentAt, idempotencyKey } from '../module-client-utils';
import { KeptNotice, forgetKept, useFormSession } from '../form-session';
import { EntryPhotoField, useEntryPhoto } from '../operations/entry-photo-field';
import { MovementSheet, Sheet } from '../cash/cash-page';
import { KIND_NAME, addDays, dayName, dollars, isWeekend, pncDay, requestIdFor, toCents, when, type CashMovement, type TransferFrom, type TransferTo } from '../cash/cash-format';
import '../landing/landing.css';
import '../documents/documents.css';
import '../cash/cash.css';

/** Money transfers (owner, 16 Nov 2026): move money between locations, the owner and bank accounts, or between kinds at one location. */
interface Place {
  readonly id: string; readonly name: string; readonly timezone: string; readonly today: string; readonly setup: boolean;
  readonly start_date: string | null; readonly ones: number | null; readonly weekend: number | null;
}
interface Bank { readonly id: string; readonly location_id: string; readonly location: string; readonly bank_name: string; readonly account_type: string; readonly last4: string; readonly active: boolean }
interface Data { readonly owner: boolean; readonly places: readonly Place[]; readonly banks: readonly Bank[]; readonly transfers: readonly CashMovement[] }
interface OwedData { readonly parties: readonly { readonly key: string; readonly name: string }[]; readonly cells: readonly { readonly debtor: string; readonly creditor: string; readonly cents: number; readonly transfers: readonly CashMovement[] }[] }
const bankName = (bank: Bank) => `${bank.bank_name} ••••${bank.last4}`;
const FROM_KINDS: readonly TransferFrom[] = ['ones', 'weekend', 'owner', 'bank'];
const TO_KINDS: readonly TransferTo[] = ['ones', 'weekend', 'owner', 'bank', 'pnc'];
const KIND_LABEL: Record<TransferTo, string> = { ones: "1's and 5's", weekend: 'Weekend', owner: 'Owner', bank: 'Bank account', pnc: 'PNC' };
type Period = 'month' | 'last' | 'three';

const message = (error: unknown) => error instanceof ApiRequestError || error instanceof Error ? error.message : 'Something went wrong. Try again.';
function range(period: Period, today: string): [string, string] {
  const first = `${today.slice(0, 8)}01`;
  if (period === 'month') return [first, today];
  const lastEnd = addDays(first, -1), lastStart = `${lastEnd.slice(0, 8)}01`;
  if (period === 'last') return [lastStart, lastEnd];
  const two = addDays(lastStart, -1);
  return [`${two.slice(0, 8)}01`, today];
}

export function TransfersPage() {
  const [data, setData] = useState<Data | null>(null), [problem, setProblem] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const [denied, setDenied] = useState(false), [period, setPeriod] = useState<Period>('month'), [place, setPlace] = useState('all'), [cancelled, setCancelled] = useState(false);
  const [creating, setCreating] = useState(false), [open, setOpen] = useState<CashMovement | null>(null), [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<'list' | 'owed'>('list'), [owed, setOwed] = useState<OwedData | null>(null);
  const today = data?.places[0]?.today ?? new Date().toISOString().slice(0, 10);

  const load = useCallback(async () => {
    try {
      const [from, to] = range(period, today);
      const next = await apiGet<Data>(`/api/v1/cash/transfers?from=${from}&to=${to}${cancelled ? '&cancelled=1' : ''}`);
      setData(next); setDenied(false); setProblem(null);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 404) { setDenied(true); return; }
      setProblem(message(error));
    }
  }, [period, today, cancelled]);
  useEffect(() => { const timer = setTimeout(() => void load(), 0); return () => clearTimeout(timer); }, [load]);
  const loadOwed = useCallback(async () => {
    try { setOwed(await apiGet<OwedData>('/api/v1/cash/owed')); } catch (error) { setProblem(message(error)); }
  }, []);
  useEffect(() => { if (tab !== 'owed' || !data?.owner) return; const timer = setTimeout(() => void loadOwed(), 0); return () => clearTimeout(timer); }, [tab, data?.owner, loadOwed]);

  const act = async (work: () => Promise<unknown>, done: string, onConfirmed?: () => void) => {
    setBusy(true); setProblem(null); setNotice(null);
    // FX-06: a confirmed save forgets what was kept for its form (the sheet closes instead of resetting).
    try { await work(); onConfirmed?.(); setCreating(false); setOpen(null); setNotice(done); await load(); if (tab === 'owed') await loadOwed(); }
    catch (error) { setProblem(message(error)); }
    finally { setBusy(false); }
  };
  const shown = (data?.transfers ?? []).filter((item) => place === 'all' || item.from.location_id === place || item.to?.location_id === place);
  const tz = (id: string | null) => data?.places.find((item) => item.id === id)?.timezone ?? data?.places[0]?.timezone ?? 'UTC';

  return <div className="ld dc cr">
    <div><p className="ld-eyebrow">Business</p><h1>Money transfers</h1><p className="cr-lead">{data?.owner ? 'Move money between your locations, the owner and bank accounts, and see who owes whom.' : 'Move cash between your locations.'}</p></div>
    {problem && <p className="dc-error" role="alert">{problem}</p>}
    {notice && <p className="dc-ok" role="status">{notice}</p>}
    {denied && <section className="dc-card"><p>You don&apos;t have access to money transfers. Ask the owner to turn on cash reconciliation for you.</p></section>}
    {data === null && !denied && !problem && <p className="dc-sub" role="status">Loading…</p>}
    {data !== null && <>
      <button type="button" className="dc-btn" onClick={() => setCreating(true)} disabled={!data.places.some((item) => item.setup)}>+ New transfer</button>
      {!data.places.some((item) => item.setup) && <p className="dc-sub">Set the starting balance on Cash reconciliation first.</p>}
      {data.owner && <div className="dc-bar" role="group" aria-label="Money transfers view">
        <button type="button" className="dc-chip" aria-pressed={tab === 'list'} onClick={() => setTab('list')}>Transfers</button>
        <button type="button" className="dc-chip" aria-pressed={tab === 'owed'} onClick={() => setTab('owed')}>Who owes whom</button>
      </div>}
      {tab === 'owed' && data.owner && <OwedMatrix data={owed} onOpen={setOpen} />}
      {tab === 'list' && <>
      <div className="dc-bar">
        {data.places.length > 1 && <label className="dc-chip">Location
          <select value={place} onChange={(event) => setPlace(event.target.value)} aria-label="Location">
            <option value="all">All locations</option>{data.places.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>}
        <label className="dc-chip">Period
          <select value={period} onChange={(event) => setPeriod(event.target.value as Period)} aria-label="Period">
            <option value="month">This month</option><option value="last">Last month</option><option value="three">Last 3 months</option>
          </select></label>
        <button type="button" className="dc-chip" aria-pressed={cancelled} onClick={() => setCancelled(!cancelled)}>Show cancelled</button>
      </div>
      <section className="dc-card dc-card--list" aria-label="Transfers">
        {shown.length === 0 ? <p className="dc-empty">No transfers in this period.</p> : <ul className="cr-transfers">{shown.map((item) => {
          const off = item.state === 'undone';
          return <li key={item.id}><button type="button" className={`cr-transfer${off ? ' cr-transfer--off' : ''}`} onClick={() => setOpen(item)}>
            <span className="cr-transfer__top"><strong>{item.from.type === 'owner' ? 'Owner' : item.from.location} → {item.to?.type === 'owner' ? 'Owner' : item.to?.location ?? ''}{off ? ' · Cancelled' : ''}</strong>{off ? <s>{dollars(item.cents)}</s> : <strong>{dollars(item.cents)}</strong>}</span>
            {off ? <span className="dc-sub">Cancelled by {item.undone_by ?? ''} · &quot;{item.undo_reason ?? ''}&quot;</span> : <>
              <span className="cr-lead">{item.from.type_name} → {item.to?.type === 'pnc'
                ? <><span className="cr-badge cr-badge--pnc">PNC</span> · counts in {item.to.location} PNC on {dayName(item.pnc_date ?? item.on)}</> : item.to?.type_name}</span>
              <span className="dc-sub">Date {dayName(item.on)} · by {item.by} · saved {when(item.saved_at, tz(item.from.location_id ?? item.to?.location_id ?? null))}{item.note ? ` · "${item.note}"` : ''}</span></>}
          </button></li>;
        })}</ul>}
      </section>
      <p className="dc-sub">Tap a transfer to see all details.{data.owner ? ' Owners can cancel one with a reason; both balances go back and it stays here, crossed out.' : ' Managers see only transfers between locations they manage.'}</p>
      </>}
    </>}
    {creating && data !== null && <NewTransfer places={data.places} banks={data.banks} owner={data.owner} busy={busy} onClose={() => setCreating(false)}
      onSave={(body, scope) => act(() => apiSend('/api/v1/cash/transfers', 'POST', body, idempotencyKey('cash-transfer'), undefined, undefined, intentAt('cash.transfer', scope)), 'Transfer saved.', () => forgetKept('cash.transfer', { locationId: data.places.find((item) => item.setup)?.id ?? '' }))} />}
    {open && <MovementSheet movement={open} tz={tz(open.from.location_id ?? open.to?.location_id ?? null)} owner={data?.owner ?? false} busy={busy} onClose={() => setOpen(null)}
      onUndo={(reason) => act(() => apiSend(`/api/v1/cash/movements/${open.id}/undo`, 'POST', { reason }, idempotencyKey('cash-undo'), undefined, undefined, intentAt('cash.undo', open.from.location_id ?? open.to?.location_id)), 'Transfer cancelled.')} />}
  </div>;
}

function OwedMatrix({ data, onOpen }: { readonly data: OwedData | null; readonly onOpen: (movement: CashMovement) => void }) {
  const [pair, setPair] = useState<string | null>(null);
  if (data === null) return <p className="dc-sub" role="status">Loading…</p>;
  const name = (key: string) => data.parties.find((item) => item.key === key)?.name ?? '';
  const cell = (debtor: string, creditor: string) => data.cells.find((item) => item.debtor === debtor && item.creditor === creditor);
  const picked = pair === null ? null : data.cells.find((item) => `${item.debtor}|${item.creditor}` === pair) ?? null;
  return <section className="dc-card" aria-label="Who owes whom">
    <p className="cr-lead">Read a row as &quot;this one owes…&quot; and a column as &quot;…this one&quot;. Amounts are net: money going both ways is already netted out. Pickups and moves inside one location are not counted.</p>
    <div className="cr-owed" role="region" aria-label="Owed matrix" tabIndex={0}>
      <table className="cr-owed__table">
        <thead><tr><th scope="col">Owes ↓ / to →</th>{data.parties.map((item) => <th key={item.key} scope="col">{item.name}</th>)}</tr></thead>
        <tbody>{data.parties.map((row) => <tr key={row.key}><th scope="row">{row.name}</th>{data.parties.map((col) => {
          if (row.key === col.key) return <td key={col.key} className="cr-owed__self">—</td>;
          const hit = cell(row.key, col.key);
          return <td key={col.key}>{hit ? <button type="button" className="cr-owed__cell" aria-label={`${row.name} owes ${col.name} ${dollars(hit.cents)}`} onClick={() => setPair(`${hit.debtor}|${hit.creditor}`)}>{dollars(hit.cents)}</button> : <span className="cr-owed__zero">$0</span>}</td>;
        })}</tr>)}</tbody>
      </table>
    </div>
    <h3 className="cr-owed__h">In plain words</h3>
    {data.cells.length === 0 ? <p className="dc-empty">Nobody owes anything.</p> : <ul className="cr-owed__list">{data.cells.map((item) =>
      <li key={`${item.debtor}|${item.creditor}`}><button type="button" className="cr-owed__line" onClick={() => setPair(`${item.debtor}|${item.creditor}`)}>{name(item.debtor)} owes {name(item.creditor)} <strong>{dollars(item.cents)}</strong></button></li>)}</ul>}
    <p className="dc-sub">To pay it back, record a transfer the other way. Tap an amount to see the transfers behind it.</p>
    {picked && <div className="cr-owed__why"><strong>{name(picked.debtor)} owes {name(picked.creditor)} {dollars(picked.cents)}</strong>
      <ul>{picked.transfers.map((item) => <li key={item.id}><button type="button" className="cr-owed__line" onClick={() => onOpen(item)}>
        {dayName(item.on)} · {item.from.type === 'owner' ? 'Owner' : item.from.location} → {item.to?.type === 'owner' ? 'Owner' : item.to?.location ?? ''} · {dollars(item.cents)}{item.state === 'undone' ? ' (cancelled)' : ''}</button></li>)}</ul>
      <button type="button" className="dc-chip" onClick={() => setPair(null)}>Close</button></div>}
  </section>;
}

function NewTransfer({ places, banks, owner, busy, onClose, onSave }: {
  readonly places: readonly Place[]; readonly banks: readonly Bank[]; readonly owner: boolean; readonly busy: boolean; readonly onClose: () => void;
  readonly onSave: (body: Record<string, unknown>, scope: string | null) => void;
}) {
  const fromKinds = FROM_KINDS.filter((value) => owner || (value !== 'owner' && value !== 'bank'));
  const toKinds = TO_KINDS.filter((value) => owner || (value !== 'owner' && value !== 'bank'));
  const activeBanks = banks.filter((item) => item.active);
  const sources = places.filter((item) => item.setup);
  const [from, setFrom] = useState(sources[0]?.id ?? ''), [fromKind, setFromKind] = useState<TransferFrom>('ones'), [fromBank, setFromBank] = useState(activeBanks[0]?.id ?? '');
  const [to, setTo] = useState(places.find((item) => item.id !== sources[0]?.id)?.id ?? sources[0]?.id ?? ''), [toKind, setToKind] = useState<TransferTo>('pnc'), [toBank, setToBank] = useState(activeBanks[0]?.id ?? '');
  const bankOf = (id: string) => activeBanks.find((item) => item.id === id);
  // Where each end is: a bank account sits at its own location; the Owner is nowhere.
  const fromPlaceId = fromKind === 'owner' ? null : fromKind === 'bank' ? bankOf(fromBank)?.location_id ?? null : from;
  const toPlaceId = toKind === 'owner' ? null : toKind === 'bank' ? bankOf(toBank)?.location_id ?? null : to;
  const source = places.find((item) => item.id === fromPlaceId), target = places.find((item) => item.id === toPlaceId);
  const refPlace = source ?? target ?? places[0];
  const [amount, setAmount] = useState(''), [date, setDate] = useState(refPlace?.today ?? ''), [note, setNote] = useState(''), [error, setError] = useState<string | null>(null);
  // FX-06/FX-07: the amount, date and note survive leaving and reload (online draft at the first source location).
  const formRef = useRef<HTMLFormElement>(null);
  const session = useFormSession(formRef, { kind: 'cash.transfer', scope: { locationId: sources[0]?.id ?? '' }, label: 'New transfer', fields: ['amount', 'date', 'note'], persist: true });
  const fromName = useId(), toName = useId();
  const photo = useEntryPhoto(refPlace?.id ?? '');
  const requestId = useRef<{ key: string; id: string } | null>(null);
  const tracked = fromKind === 'owner' || fromKind === 'bank';
  const balance = !tracked && source ? (fromKind === 'ones' ? source.ones : source.weekend) ?? 0 : 0;
  const cents = toCents(amount);
  const targetNeedsSetup = (toKind === 'ones' || toKind === 'weekend') && target !== undefined && !target.setup;
  const sourceNeedsSetup = !tracked && source !== undefined && !source.setup;
  const same = fromPlaceId === toPlaceId && fromKind === toKind && (fromKind !== 'bank' || fromBank === toBank);
  const fromParty = fromKind === 'owner' ? 'Owner' : source?.name ?? '', toParty = toKind === 'owner' ? 'Owner' : target?.name ?? '';
  const debt = fromPlaceId !== toPlaceId && fromParty !== '' && toParty !== '';
  const minDate = [source, target].map((item, index) => index === 0 ? (tracked ? null : item?.start_date) : (toKind === 'ones' || toKind === 'weekend' ? item?.start_date : null))
    .filter((value): value is string => typeof value === 'string').sort().at(-1);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (cents === null) { setError('Enter the amount.'); return; }
    if (!tracked && cents > balance) { setError(`That is more than the ${dollars(balance)} on hand.`); return; }
    if (same) { setError('Pick a different place or kind of money to move it to.'); return; }
    if (fromKind === 'owner' && toKind === 'owner') { setError('Pick a different place or kind of money to move it to.'); return; }
    if ((fromKind === 'bank' && !bankOf(fromBank)) || (toKind === 'bank' && !bankOf(toBank))) { setError('Pick a bank account. The owner adds them in Settings.'); return; }
    if (sourceNeedsSetup) { setError(`${source?.name ?? 'That location'} has no starting balance yet.`); return; }
    if (targetNeedsSetup) { setError(`${target?.name ?? 'That location'} has no starting balance yet. Pick PNC, the Owner, a bank or set it up first.`); return; }
    if (!date || (refPlace && date > refPlace.today)) { setError('Pick today or an earlier date.'); return; }
    if (minDate && date < minDate) { setError('Pick a date from the start date on.'); return; }
    if (photo.photo.status === 'uploading' || photo.photo.status === 'checking') { setError('Wait for the photo to finish.'); return; }
    setError(null);
    const details = { from_location_id: fromKind === 'owner' || fromKind === 'bank' ? null : from, from_kind: fromKind, from_account_id: fromKind === 'bank' ? fromBank : null,
      to_location_id: toKind === 'owner' || toKind === 'bank' ? null : to, to_kind: toKind, to_account_id: toKind === 'bank' ? toBank : null,
      cents, date, note: note.trim() || null, photo: photo.ready ? photo.photo.evidenceId : null };
    // FX-07: the intent belongs to the place the money leaves (or, from the owner, the place it reaches).
    onSave({ request_id: requestIdFor(requestId, details), ...details }, fromPlaceId ?? toPlaceId);
  };
  const bankPicker = (value: string, change: (id: string) => void, label: string) => activeBanks.length === 0
    ? <p className="dc-sub">No bank accounts yet. The owner adds them in Settings, under the location.</p>
    : <label className="cr-field">{label}<select className="dc-input" value={value} onChange={(event) => change(event.target.value)}>
      {activeBanks.map((item) => <option key={item.id} value={item.id}>{bankName(item)} · {item.location}</option>)}</select></label>;
  return <Sheet label="New transfer" onClose={onClose}>
    <form ref={formRef} className="cr-form" onSubmit={submit}>
      <KeptNotice session={session} onDiscard={() => { setAmount(''); setDate(refPlace?.today ?? ''); setNote(''); }} />
      <div className="cr-box">
        <p className="cr-cap">FROM</p>
        {(fromKind === 'ones' || fromKind === 'weekend') && <label className="cr-field">Location<select className="dc-input" value={from} onChange={(event) => { setFrom(event.target.value); photo.clear(); }}>
          {sources.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
        <div role="radiogroup" aria-label="From kind of money" className="cr-pick">
          {fromKinds.map((value) => <label key={value} className="dc-rad"><input type="radio" name={fromName} checked={fromKind === value} onChange={() => setFromKind(value)} />
            <span className="dc-rad__o" aria-hidden="true" /><span><strong>{KIND_LABEL[value]}</strong>{(value === 'ones' || value === 'weekend') && <><br /><span className="dc-sub">{dollars((value === 'ones' ? source?.ones : source?.weekend) ?? 0)} on hand</span></>}</span></label>)}
        </div>
        {fromKind === 'bank' && bankPicker(fromBank, setFromBank, 'Bank account')}
      </div>
      <div className="cr-box">
        <p className="cr-cap">TO</p>
        {(toKind === 'ones' || toKind === 'weekend' || toKind === 'pnc') && <label className="cr-field">Location<select className="dc-input" value={to} onChange={(event) => setTo(event.target.value)}>
          {places.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
        <div role="radiogroup" aria-label="To kind of money" className="cr-pick">
          {toKinds.map((value) => <label key={value} className="dc-rad"><input type="radio" name={toName} checked={toKind === value} onChange={() => setToKind(value)} />
            <span className="dc-rad__o" aria-hidden="true" /><strong>{KIND_LABEL[value]}</strong></label>)}
        </div>
        {toKind === 'bank' && bankPicker(toBank, setToBank, 'Bank account')}
      </div>
      <div className="dc-row2">
        <label className="cr-field">Amount<input name="amount" data-request-field="cents" className="dc-input" inputMode="decimal" placeholder="$0.00" value={amount} onChange={(event) => setAmount(event.target.value)} /></label>
        <label className="cr-field">Date<input name="date" className="dc-input" type="date" value={date} min={minDate} max={refPlace?.today} required onChange={(event) => setDate(event.target.value)} /></label>
      </div>
      {toKind === 'pnc' && date && <p className="cr-info">{isWeekend(date)
        ? <>{dayName(date)} is a {new Date(`${date}T12:00:00Z`).getUTCDay() === 6 ? 'Saturday' : 'Sunday'}, so this {cents ? <strong>{dollars(cents)}</strong> : 'money'} joins {target?.name ?? ''}&apos;s PNC total on <strong>Monday {dayName(pncDay(date), false)}</strong>.</>
        : <>This {cents ? <strong>{dollars(cents)}</strong> : 'money'} joins {target?.name ?? ''}&apos;s PNC total on <strong>{dayName(date)}</strong>.</>}</p>}
      {debt && !same && <p className="cr-info cr-info--owed"><strong>This will be tracked as owed.</strong> {toParty} will owe {fromParty} {cents ? <strong>{dollars(cents)}</strong> : 'this money'}. Pay it back later with a transfer the other way.</p>}
      {same && <p className="dc-sub">Pick a different place or kind of money to move it to.</p>}
      {targetNeedsSetup && <p className="dc-sub">{target?.name} has no starting balance yet, so only PNC, the Owner or a bank can be picked there.</p>}
      <label className="cr-field">Note (optional)<input name="note" className="dc-input" value={note} maxLength={500} placeholder="Why the money moved" onChange={(event) => setNote(event.target.value)} /></label>
      <EntryPhotoField label="Photo" required={false} photo={photo.photo} onChoose={(file) => void photo.choose(file)} onClear={photo.clear} />
      <p className="dc-sub">Please take a photo for documentation.</p>
      {error && <p className="dc-error" role="alert">{error}</p>}
      <p className="dc-sub">{tracked ? 'The Owner and bank accounts are tracked only: nothing moves at a real bank and there is no balance limit. ' : `Can't be more than what is on hand: ${KIND_NAME[fromKind as 'ones' | 'weekend']} at ${source?.name ?? ''}, ${dollars(balance)}. `}Saved with your name and the time.</p>
      <button type="submit" className="dc-btn" disabled={busy || (sources.length === 0 && !tracked)}>Transfer{cents ? ` ${dollars(cents)}` : ''}</button>
    </form>
  </Sheet>;
}
