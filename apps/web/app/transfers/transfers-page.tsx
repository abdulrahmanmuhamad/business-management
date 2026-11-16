'use client';

import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { ApiRequestError, apiGet, apiSend, idempotencyKey } from '../module-client-utils';
import { EntryPhotoField, useEntryPhoto } from '../operations/entry-photo-field';
import { MovementSheet, Sheet } from '../cash/cash-page';
import { KIND_NAME, SHORT_NAME, addDays, dayName, dollars, isWeekend, newId, pncDay, toCents, when, type CashKind, type CashMovement, type CashTarget } from '../cash/cash-format';
import '../landing/landing.css';
import '../documents/documents.css';
import '../cash/cash.css';

/** Money transfers (owner, 16 Nov 2026): move cash between locations, or between kinds at one location. */
interface Place {
  readonly id: string; readonly name: string; readonly timezone: string; readonly today: string; readonly setup: boolean;
  readonly start_date: string | null; readonly ones: number | null; readonly weekend: number | null;
}
interface Data { readonly owner: boolean; readonly places: readonly Place[]; readonly transfers: readonly CashMovement[] }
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

  const act = async (work: () => Promise<unknown>, done: string) => {
    setBusy(true); setProblem(null); setNotice(null);
    try { await work(); setCreating(false); setOpen(null); setNotice(done); await load(); }
    catch (error) { setProblem(message(error)); }
    finally { setBusy(false); }
  };
  const shown = (data?.transfers ?? []).filter((item) => place === 'all' || item.from.location_id === place || item.to?.location_id === place);
  const tz = (id: string) => data?.places.find((item) => item.id === id)?.timezone ?? 'UTC';

  return <div className="ld dc cr">
    <div><p className="ld-eyebrow">Business</p><h1>Money transfers</h1><p className="cr-lead">Move cash between your locations.</p></div>
    {problem && <p className="dc-error" role="alert">{problem}</p>}
    {notice && <p className="dc-ok" role="status">{notice}</p>}
    {denied && <section className="dc-card"><p>You don&apos;t have access to money transfers. Ask the owner to turn on cash reconciliation for you.</p></section>}
    {data === null && !denied && !problem && <p className="dc-sub" role="status">Loading…</p>}
    {data !== null && <>
      <button type="button" className="dc-btn" onClick={() => setCreating(true)} disabled={!data.places.some((item) => item.setup)}>+ New transfer</button>
      {!data.places.some((item) => item.setup) && <p className="dc-sub">Set the starting balance on Cash reconciliation first.</p>}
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
            <span className="cr-transfer__top"><strong>{item.from.location} → {item.to?.location ?? ''}{off ? ' · Cancelled' : ''}</strong>{off ? <s>{dollars(item.cents)}</s> : <strong>{dollars(item.cents)}</strong>}</span>
            {off ? <span className="dc-sub">Cancelled by {item.undone_by ?? ''} · &quot;{item.undo_reason ?? ''}&quot;</span> : <>
              <span className="cr-lead">{item.from.type_name} → {item.to?.type === 'pnc'
                ? <><span className="cr-badge cr-badge--pnc">PNC</span> · counts in {item.to.location} PNC on {dayName(item.pnc_date ?? item.on)}</> : item.to?.type_name}</span>
              <span className="dc-sub">Date {dayName(item.on)} · by {item.by} · saved {when(item.saved_at, tz(item.from.location_id))}{item.note ? ` · "${item.note}"` : ''}</span></>}
          </button></li>;
        })}</ul>}
      </section>
      <p className="dc-sub">Tap a transfer to see all details.{data.owner ? ' Owners can cancel one with a reason; both balances go back and it stays here, crossed out.' : ' Managers see only transfers between locations they manage.'}</p>
    </>}
    {creating && data !== null && <NewTransfer places={data.places} busy={busy} onClose={() => setCreating(false)}
      onSave={(body) => act(() => apiSend('/api/v1/cash/transfers', 'POST', body, idempotencyKey('cash-transfer')), 'Transfer saved.')} />}
    {open && <MovementSheet movement={open} tz={tz(open.from.location_id)} owner={data?.owner ?? false} busy={busy} onClose={() => setOpen(null)}
      onUndo={(reason) => act(() => apiSend(`/api/v1/cash/movements/${open.id}/undo`, 'POST', { reason }, idempotencyKey('cash-undo')), 'Transfer cancelled.')} />}
  </div>;
}

function NewTransfer({ places, busy, onClose, onSave }: {
  readonly places: readonly Place[]; readonly busy: boolean; readonly onClose: () => void; readonly onSave: (body: Record<string, unknown>) => void;
}) {
  const sources = places.filter((item) => item.setup);
  const [from, setFrom] = useState(sources[0]?.id ?? ''), [fromKind, setFromKind] = useState<CashKind>('ones');
  const [to, setTo] = useState(places.find((item) => item.id !== sources[0]?.id)?.id ?? sources[0]?.id ?? ''), [toKind, setToKind] = useState<CashTarget>('pnc');
  const source = places.find((item) => item.id === from), target = places.find((item) => item.id === to);
  const [amount, setAmount] = useState(''), [date, setDate] = useState(source?.today ?? ''), [note, setNote] = useState(''), [error, setError] = useState<string | null>(null);
  const fromName = useId(), toName = useId();
  const photo = useEntryPhoto(from);
  const balance = source ? (fromKind === 'ones' ? source.ones : source.weekend) ?? 0 : 0;
  const cents = toCents(amount);
  const targetNeedsSetup = toKind !== 'pnc' && target !== undefined && !target.setup;
  const same = from === to && fromKind === toKind;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (cents === null) { setError('Enter the amount.'); return; }
    if (cents > balance) { setError(`That is more than the ${dollars(balance)} on hand.`); return; }
    if (same) { setError('Pick a different place or kind of money to move it to.'); return; }
    if (targetNeedsSetup) { setError(`${target?.name ?? 'That location'} has no starting balance yet. Pick PNC or set it up first.`); return; }
    if (!date || (source && date > source.today)) { setError('Pick today or an earlier date.'); return; }
    if (photo.photo.status === 'uploading' || photo.photo.status === 'checking') { setError('Wait for the photo to finish.'); return; }
    setError(null);
    onSave({ request_id: newId(), from_location_id: from, from_kind: fromKind, to_location_id: to, to_kind: toKind, cents, date, note: note.trim() || null,
      photo: photo.ready ? photo.photo.evidenceId : null });
  };
  return <Sheet label="New transfer" onClose={onClose}>
    <form className="cr-form" onSubmit={submit}>
      <div className="cr-box">
        <p className="cr-cap">FROM</p>
        <label className="cr-field">Location<select className="dc-input" value={from} onChange={(event) => { setFrom(event.target.value); photo.clear(); }}>
          {sources.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <div role="radiogroup" aria-label="From kind of money" className="cr-pick">
          {(['ones', 'weekend'] as const).map((value) => <label key={value} className="dc-rad"><input type="radio" name={fromName} checked={fromKind === value} onChange={() => setFromKind(value)} />
            <span className="dc-rad__o" aria-hidden="true" /><span><strong>{SHORT_NAME[value]}</strong><br /><span className="dc-sub">{dollars((value === 'ones' ? source?.ones : source?.weekend) ?? 0)} on hand</span></span></label>)}
        </div>
      </div>
      <div className="cr-box">
        <p className="cr-cap">TO</p>
        <label className="cr-field">Location<select className="dc-input" value={to} onChange={(event) => setTo(event.target.value)}>
          {places.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <div role="radiogroup" aria-label="To kind of money" className="cr-pick">
          {(['ones', 'weekend', 'pnc'] as const).map((value) => <label key={value} className="dc-rad"><input type="radio" name={toName} checked={toKind === value} onChange={() => setToKind(value)} />
            <span className="dc-rad__o" aria-hidden="true" /><strong>{SHORT_NAME[value]}</strong></label>)}
        </div>
      </div>
      <div className="dc-row2">
        <label className="cr-field">Amount<input className="dc-input" inputMode="decimal" placeholder="$0.00" value={amount} onChange={(event) => setAmount(event.target.value)} /></label>
        <label className="cr-field">Date<input className="dc-input" type="date" value={date} min={source?.start_date ?? undefined} max={source?.today} required onChange={(event) => setDate(event.target.value)} /></label>
      </div>
      {toKind === 'pnc' && date && <p className="cr-info">{isWeekend(date)
        ? <>{dayName(date)} is a {new Date(`${date}T12:00:00Z`).getUTCDay() === 6 ? 'Saturday' : 'Sunday'}, so this {cents ? <strong>{dollars(cents)}</strong> : 'money'} joins {target?.name ?? ''}&apos;s PNC total on <strong>Monday {dayName(pncDay(date), false)}</strong>.</>
        : <>This {cents ? <strong>{dollars(cents)}</strong> : 'money'} joins {target?.name ?? ''}&apos;s PNC total on <strong>{dayName(date)}</strong>.</>}</p>}
      {same && <p className="dc-sub">Pick a different place or kind of money to move it to.</p>}
      {targetNeedsSetup && <p className="dc-sub">{target?.name} has no starting balance yet, so only PNC can be picked there.</p>}
      <label className="cr-field">Note (optional)<input className="dc-input" value={note} maxLength={500} placeholder="Why the money moved" onChange={(event) => setNote(event.target.value)} /></label>
      <EntryPhotoField label="Photo" required={false} photo={photo.photo} onChoose={(file) => void photo.choose(file)} onClear={photo.clear} />
      <p className="dc-sub">Please take a photo for documentation.</p>
      {error && <p className="dc-error" role="alert">{error}</p>}
      <p className="dc-sub">Can&apos;t be more than what is on hand. Saved with your name and the time. {KIND_NAME[fromKind]} at {source?.name ?? ''}: {dollars(balance)}.</p>
      <button type="submit" className="dc-btn" disabled={busy || sources.length === 0}>Transfer{cents ? ` ${dollars(cents)}` : ''}</button>
    </form>
  </Sheet>;
}
