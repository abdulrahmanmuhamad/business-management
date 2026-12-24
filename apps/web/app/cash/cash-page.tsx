'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useConfirm } from '../confirm-dialog';
import { ApiRequestError, apiGet, apiSend, intentAt, idempotencyKey } from '../module-client-utils';
import { KeptForm, KeptNotice, forgetKept, useFormSession } from '../form-session';
import { EntryPhotoField, EntryPhotoGallery, useEntryPhoto } from '../operations/entry-photo-field';
import {
  centsText, dayName, deadlineText, dollars, requestIdFor, sideName, toCents, when, zonedInstant, zonedNow, type CashKind, type CashMovement
} from './cash-format';
import '../landing/landing.css';
import '../documents/documents.css';
import './cash.css';

/** Cash reconciliation (owner, 16 Nov 2026): the approved canvas "Cash reconciliation & Money transfers". */
interface Book {
  readonly balance: number; readonly last_pickup: CashMovement | null; readonly drop_count: number;
  readonly drops: readonly { readonly at: string; readonly cents: number; readonly person: string; readonly changed: boolean }[];
  readonly history: readonly CashMovement[];
}
interface Data {
  readonly location_id: string; readonly location: string; readonly timezone: string; readonly owner: boolean; readonly manage?: boolean; readonly today: string;
  readonly setup: { readonly start_date: string; readonly ones_opening: number; readonly weekend_opening: number; readonly weekend_mode: 'all' | 'sat_sun';
    readonly auto_convert: boolean; readonly version: number; readonly set_by: string; readonly set_at: string } | null;
  readonly next_convert: string; readonly ones: Book | null; readonly weekend: Book | null;
  readonly managers: readonly { readonly membership_id: string; readonly name: string; readonly on: boolean }[];
}
type Sheet = null | { kind: 'pickup' } | { kind: 'start' } | { kind: 'detail'; movement: CashMovement };

const message = (error: unknown) => error instanceof ApiRequestError || error instanceof Error ? error.message : 'Something went wrong. Try again.';
function readTab(): CashKind | null {
  try { const value = window.localStorage.getItem('bm.cash.tab'); return value === 'ones' || value === 'weekend' ? value : null; } catch { return null; }
}
function saveTab(value: CashKind) { try { window.localStorage.setItem('bm.cash.tab', value); } catch { /* per-viewer convenience only */ } }

export function Sheet({ label, onClose, children }: { readonly label: string; readonly onClose: () => void; readonly children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); }, []);
  return <dialog ref={ref} className="dc-sheet ld" aria-label={label} onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="dc-sheet__panel">
      <div className="cr-sheet-head"><h2>{label}</h2><button type="button" className="cr-close" aria-label="Close" onClick={onClose}>✕</button></div>
      {children}
    </div>
  </dialog>;
}

export function CashPage({ locations, initialLocation }: { readonly locations: readonly { readonly id: string; readonly name: string }[]; readonly initialLocation: string }) {
  const confirm = useConfirm();
  const [location, setLocation] = useState(initialLocation), [tab, setTab] = useState<CashKind>('ones');
  const [data, setData] = useState<Data | null>(null), [problem, setProblem] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const convertId = useRef<{ key: string; id: string } | null>(null);
  const [denied, setDenied] = useState(false), [sheet, setSheet] = useState<Sheet>(null), [allDrops, setAllDrops] = useState(false), [busy, setBusy] = useState(false);

  useEffect(() => { const saved = readTab(); queueMicrotask(() => { if (saved) setTab(saved); }); }, []);
  // FX-03: the location a request was sent for. A reply for a location the person has since switched away from is not
  // shown under the new one (the save itself already went to the location captured when it was submitted).
  const shownLocation = useRef(location);
  useEffect(() => { shownLocation.current = location; }, [location]);
  const load = useCallback(async () => {
    if (location === '') return;
    try {
      const next = await apiGet<Data>(`/api/v1/cash?location=${location}`);
      if (shownLocation.current !== location) return;
      setData(next); setDenied(false); setProblem(null);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 404) { setData(null); setDenied(true); return; }
      setProblem(message(error));
    }
  }, [location]);
  useEffect(() => { const timer = setTimeout(() => void load(), 0); return () => clearTimeout(timer); }, [load]);

  const act = async (work: () => Promise<unknown>, done: string, onConfirmed?: () => void): Promise<void> => {
    const target = location;
    setBusy(true); setProblem(null); setNotice(null);
    try {
      const result = await work();
      // FX-06: a confirmed save forgets what was kept for its form (the sheet closes instead of resetting).
      onConfirmed?.();
      if (shownLocation.current !== target) return;
      if (result && typeof result === 'object' && 'location_id' in result && (result as { location_id?: unknown }).location_id === target) setData(result as Data); else await load();
      setSheet(null); setNotice(done);
    }
    catch (error) { setProblem(message(error)); }
    finally { setBusy(false); }
  };
  const pickTab = (value: CashKind) => { setTab(value); saveTab(value); setAllDrops(false); setNotice(null); };
  const book = data === null ? null : tab === 'ones' ? data.ones : data.weekend;
  const tz = data?.timezone ?? 'UTC';

  const convert = async () => {
    if (data === null || data.weekend === null) return;
    const balance = data.weekend.balance;
    const answer = await confirm({ title: 'Convert to PNC', message: `Add ${dollars(balance)} of weekend money to the PNC total now? The weekend balance goes to $0.00.`,
      confirmLabel: 'Convert to PNC' });
    if (!answer.confirmed) return;
    await act(() => apiSend<Data>('/api/v1/cash/conversions', 'POST', { request_id: requestIdFor(convertId, { location, balance }), location_id: location, note: null }, idempotencyKey('cash-convert'), undefined, undefined, intentAt('cash.conversion', location)),
      'Weekend money added to PNC.');
  };

  return <div className="ld dc cr">
    <div><p className="ld-eyebrow">Business{data ? ` · ${data.location}` : ''}</p><h1>Cash reconciliation</h1></div>
    {locations.length > 1 && <label className="cr-field">Location
      <select className="dc-input" value={location} onChange={(event) => { setLocation(event.target.value); setData(null); setNotice(null); setProblem(null); setDenied(false); setSheet(null); }}>
        {location === '' && <option value="">Choose a location</option>}
        {locations.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>}
    {location === '' && <p className="dc-sub" role="status">Choose the location whose cash you want to count. Nothing is shown or changed until you choose one.</p>}
    {problem && <p className="dc-error" role="alert">{problem}</p>}
    {notice && <p className="dc-ok" role="status">{notice}</p>}
    {denied && <section className="dc-card"><p>You don&apos;t have access to cash reconciliation at this location. Ask the owner to turn it on for you.</p></section>}
    {location !== '' && data === null && !denied && !problem && <p className="dc-sub" role="status">Loading…</p>}
    {data !== null && data.setup === null && <StartCard data={data} busy={busy} onSave={(body) => act(() => apiSend<Data>('/api/v1/cash/start', 'POST', body, idempotencyKey('cash-start'), undefined, undefined, intentAt('cash.start', location)), 'Tracking started.', () => forgetKept('cash.start', { locationId: location }))} />}
    {data !== null && data.setup !== null && book !== null && <>
      <div className="dc-seg" role="group" aria-label="Kind of cash">
        <button type="button" aria-pressed={tab === 'ones'} onClick={() => pickTab('ones')}>1&apos;s and 5&apos;s</button>
        <button type="button" aria-pressed={tab === 'weekend'} onClick={() => pickTab('weekend')}>Weekend Safe Drop</button>
      </div>
      <section className="dc-card cr-balance" aria-label={tab === 'ones' ? "1's and 5's on hand" : 'Weekend money on hand'}>
        <p className="cr-label">{tab === 'ones' ? 'On hand now' : 'Weekend money on hand'}</p>
        <p className="cr-amount">{dollars(book.balance)}</p>
        <p className="dc-sub">{book.last_pickup ? `Since last ${book.last_pickup.kind === 'convert' ? 'conversion' : 'pickup'} on ${when(book.last_pickup.at, tz)}` : `Since ${dayName(data.setup.start_date)}`} · {book.drop_count} drop{book.drop_count === 1 ? '' : 's'}</p>
        {tab === 'weekend' && book.balance > 0 && (data.setup.auto_convert
          ? <p className="cr-warn">Joins PNC on <strong>{deadlineText(data.next_convert)}</strong> if it isn&apos;t picked up or moved before then.</p>
          : <p className="cr-info">Automatic conversion is off. It stays here until someone picks it up, moves it or converts it.</p>)}
        <div className={tab === 'weekend' ? 'dc-row2' : ''}>
          <button type="button" className="dc-btn cr-wide" disabled={busy || book.balance <= 0} onClick={() => setSheet({ kind: 'pickup' })}>Record pickup</button>
          {tab === 'weekend' && <button type="button" className="dc-btn dc-btn--outline cr-wide" disabled={busy || book.balance <= 0} onClick={() => void convert()}>Convert to PNC</button>}
        </div>
      </section>
      <section className="dc-card" aria-label="Drops since last pickup">
        <h2>Drops since last {tab === 'weekend' && book.last_pickup?.kind === 'convert' ? 'conversion' : 'pickup'}</h2>
        {book.drops.length === 0 ? <p className="dc-empty">No drops yet.</p> : <ul className="cr-rows">
          {(allDrops ? book.drops : book.drops.slice(0, 3)).map((drop, index) => <li key={`${drop.at}:${index}`}>
            <span>{when(drop.at, tz)}<br /><span className={drop.changed ? 'cr-changed' : 'dc-sub'}>{drop.changed ? `Changed after a pickup · ${drop.person}` : drop.person}</span></span>
            <strong>{dollars(drop.cents)}</strong></li>)}
        </ul>}
        {book.drops.length > 3 && <button type="button" className="cr-link" onClick={() => setAllDrops(!allDrops)}>{allDrops ? 'Show fewer' : `Show all ${book.drops.length} drops`}</button>}
      </section>
      {tab === 'weekend' && <WeekendSettings data={data} busy={busy}
        onSave={(mode, auto) => act(() => apiSend<Data>('/api/v1/cash/weekend-settings', 'PUT', { location_id: location, mode, auto, expected_version: data.setup?.version ?? 0 },
          idempotencyKey('cash-weekend')), 'Weekend settings saved.')} />}
      <section className="dc-card" aria-label={tab === 'ones' ? 'Pickup history' : 'History'}>
        <h2>{tab === 'ones' ? 'Pickup history' : 'History'}</h2>
        <ul className="cr-rows">
          {book.history.map((item) => <li key={item.id}><HistoryRow item={item} tz={tz} onOpen={() => setSheet({ kind: 'detail', movement: item })} /></li>)}
          <li><span><strong>{dayName(data.setup.start_date)}</strong> · Starting balance<br /><span className="dc-sub">Set by {data.setup.set_by}</span></span>
            <strong>{dollars(tab === 'ones' ? data.setup.ones_opening : data.setup.weekend_opening)}</strong></li>
        </ul>
      </section>
      <p className="dc-sub">Tap an entry to see its details and photo.{data.manage ? ' Owners and managers can undo a pickup with a reason; it stays in the history, crossed out.' : ''}</p>
      {data.manage && <section className="dc-card" aria-label="Starting balance">
        <h2>Starting balance</h2>
        <p className="dc-sub">From {dayName(data.setup.start_date)} · 1&apos;s and 5&apos;s {dollars(data.setup.ones_opening)} · Weekend {dollars(data.setup.weekend_opening)}</p>
        <button type="button" className="dc-btn dc-btn--outline" onClick={() => setSheet({ kind: 'start' })}>Change starting balance</button>
      </section>}
      {data.owner && <ManagerAccess data={data} busy={busy}
        onSave={(membershipId, allowed) => act(() => apiSend<Data>('/api/v1/cash/managers', 'PUT', { location_id: location, membership_id: membershipId, allowed },
          idempotencyKey('cash-manager')), allowed ? 'Access turned on.' : 'Access turned off.')} />}
    </>}
    {sheet?.kind === 'pickup' && data !== null && book !== null && <PickupSheet data={data} kind={tab} balance={book.balance} busy={busy} onClose={() => setSheet(null)}
      onSave={(body) => act(() => apiSend<Data>('/api/v1/cash/pickups', 'POST', body, idempotencyKey('cash-pickup'), undefined, undefined, intentAt('cash.pickup', location)), 'Pickup saved.', () => forgetKept('cash.pickup', { locationId: location }))} />}
    {sheet?.kind === 'start' && data?.setup && <Sheet label="Change starting balance" onClose={() => setSheet(null)}>
      <StartForm data={data} busy={busy} change onSave={(body) => act(() => apiSend<Data>('/api/v1/cash/start', 'POST', body, idempotencyKey('cash-start'), undefined, undefined, intentAt('cash.start', location)), 'Starting balance changed.', () => forgetKept('cash.start', { locationId: location }))} />
    </Sheet>}
    {sheet?.kind === 'detail' && <MovementSheet movement={sheet.movement} tz={tz} owner={data?.manage ?? false} busy={busy} onClose={() => setSheet(null)}
      onUndo={(reason) => act(() => apiSend(`/api/v1/cash/movements/${sheet.movement.id}/undo`, 'POST', { reason }, idempotencyKey('cash-undo'), undefined, undefined, intentAt('cash.undo', location)),
        sheet.movement.kind === 'transfer' ? 'Transfer cancelled.' : 'Undone.')} />}
  </div>;
}

function badge(item: CashMovement): [string, string] {
  if (item.kind === 'pickup') return ['Pickup', 'cr-badge--pickup'];
  if (item.kind === 'convert') return [item.auto ? 'Auto to PNC' : 'Converted to PNC', 'cr-badge--pnc'];
  return [item.side === 'out' ? 'Transfer out' : 'Transfer in', 'cr-badge--transfer'];
}
export function movementLine(item: CashMovement): string {
  if (item.kind === 'pickup') return `${item.by} · ${item.full ? 'Full amount' : 'Part'}${item.before === null ? '' : ` · ${dollars(item.before)} → ${dollars(item.after)}`}`;
  if (item.kind === 'convert') return `${item.auto ? '' : `By ${item.by} · `}Added to ${dayName(item.pnc_date ?? item.on)} PNC total`;
  const other = item.side === 'out' ? item.to : item.from;
  const type = item.side === 'out' ? other?.type_name : item.from.type_name;
  return `${item.side === 'out' ? 'To' : 'From'} ${other?.type === 'owner' ? 'Owner' : `${other?.location ?? ''} · ${type ?? ''}`}${item.to?.type === 'pnc' && item.pnc_date ? ` (${dayName(item.pnc_date)})` : ''} · by ${item.by}`;
}
function HistoryRow({ item, tz, onOpen }: { readonly item: CashMovement; readonly tz: string; readonly onOpen: () => void }) {
  const [label, tone] = badge(item), undone = item.state === 'undone';
  return <button type="button" className={`cr-row${undone ? ' cr-row--undone' : ''}`} onClick={onOpen}>
    <span><strong>{when(item.at, tz)}</strong> · <span className={`cr-badge ${undone ? 'cr-badge--off' : tone}`}>{undone ? (item.kind === 'transfer' ? 'Cancelled' : 'Undone') : label}</span><br />
      <span className="dc-sub">{undone ? `${item.kind === 'transfer' ? 'Cancelled' : 'Undone'} by ${item.undone_by ?? ''} · "${item.undo_reason ?? ''}"` : movementLine(item)}{item.note && !undone ? ` · "${item.note}"` : ''}{item.photo && !undone ? ' · photo' : ''}</span></span>
    {undone ? <s>{dollars(item.cents)}</s> : <strong>{dollars(item.cents)}</strong>}
  </button>;
}

export function MovementSheet({ movement, tz, owner, busy, onClose, onUndo }: {
  readonly movement: CashMovement; readonly tz: string; readonly owner: boolean; readonly busy: boolean; readonly onClose: () => void; readonly onUndo: (reason: string) => void;
}) {
  const [reason, setReason] = useState(''), [asking, setAsking] = useState(false), field = useId();
  const [label] = badge(movement), transfer = movement.kind === 'transfer';
  const rows: [string, string][] = [
    ['Amount', dollars(movement.cents)],
    ['When', transfer ? dayName(movement.on) : when(movement.at, tz)],
    ['From', sideName(movement.from)],
    ...(movement.to ? [['To', sideName(movement.to)] as [string, string]] : []),
    ...(movement.pnc_date ? [['Counts in PNC on', dayName(movement.pnc_date)] as [string, string]] : []),
    ...(movement.kind === 'pickup' ? [['Amount picked up', movement.full ? 'Full amount' : 'Part of it'] as [string, string]] : []),
    ...(movement.before !== null ? [['Balance', `${dollars(movement.before)} → ${dollars(movement.after)}`] as [string, string]] : []),
    ['By', movement.by], ['Saved', when(movement.saved_at, tz)],
    ...(movement.note ? [['Note', movement.note] as [string, string]] : []),
    ...(movement.state === 'undone' ? [[transfer ? 'Cancelled' : 'Undone', `${movement.undone_by ?? ''}${movement.undone_at ? `, ${when(movement.undone_at, tz)}` : ''} · "${movement.undo_reason ?? ''}"`] as [string, string]] : [])
  ];
  return <Sheet label={transfer ? 'Transfer' : label} onClose={onClose}>
    <dl className="cr-details">{rows.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
    {movement.photo && <div className="cr-photo"><span className="cr-label">Photo</span><EntryPhotoGallery evidenceIds={[movement.photo]} canView /></div>}
    {owner && movement.other_store !== true && movement.state === 'active' && !asking && <button type="button" className="dc-btn dc-btn--outline dc-btn--danger" onClick={() => setAsking(true)}>{transfer ? 'Cancel transfer' : 'Undo'}</button>}
    {asking && <KeptForm kind="cash.undo-reason" locationId="" record={movement.id} label={transfer ? 'Transfer cancellation' : 'Undo reason'} className="cr-form" onSubmit={(event) => { event.preventDefault(); if (reason.trim()) onUndo(reason.trim()); }}>
      <label className="cr-field" htmlFor={field}>Reason (required)</label>
      <input id={field} name="reason" className="dc-input" value={reason} maxLength={500} placeholder={transfer ? 'e.g. Wrong amount' : 'e.g. Counted twice'} onChange={(event) => setReason(event.target.value)} />
      <p className="dc-sub">{transfer ? 'Both balances go back. It stays in the history, crossed out.' : 'The money goes back on hand. It stays in the history, crossed out.'}</p>
      <button type="submit" className="dc-btn" disabled={busy || reason.trim() === ''}>{transfer ? 'Cancel transfer' : 'Undo'}</button>
    </KeptForm>}
  </Sheet>;
}

function StartCard({ data, busy, onSave }: { readonly data: Data; readonly busy: boolean; readonly onSave: (body: Record<string, unknown>) => void }) {
  if (!data.manage) return <section className="dc-card"><h2>Not set up yet</h2><p className="dc-sub">The owner needs to set the starting balance for {data.location} first.</p></section>;
  return <section className="dc-card" aria-label="Set the starting balance">
    <h2>Set the starting balance</h2>
    <p className="cr-lead">Count what is on hand today. Only drops from this date on are added; older drops are not counted.</p>
    <StartForm data={data} busy={busy} change={false} onSave={onSave} />
  </section>;
}

function StartForm({ data, busy, change, onSave }: { readonly data: Data; readonly busy: boolean; readonly change: boolean; readonly onSave: (body: Record<string, unknown>) => void }) {
  const [start, setStart] = useState(data.setup?.start_date ?? data.today);
  const [ones, setOnes] = useState(data.setup ? centsText(data.setup.ones_opening) : ''), [weekend, setWeekend] = useState(data.setup ? centsText(data.setup.weekend_opening) : '');
  const [reason, setReason] = useState(''), [error, setError] = useState<string | null>(null);
  // FX-06: typed balances survive leaving the page inside the app (kept in this app session; balances are not drafted online).
  const formRef = useRef<HTMLFormElement>(null);
  const session = useFormSession(formRef, { kind: 'cash.start', scope: { locationId: data.location_id }, label: change ? 'Starting balance change' : 'Starting balance', fields: ['start_date', 'ones', 'weekend', 'reason'] });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const a = toCents(ones || '0', true), b = toCents(weekend || '0', true);
    if (a === null || b === null) { setError('Enter amounts like 250 or 250.00.'); return; }
    if (change && !reason.trim()) { setError('Write a reason for the change.'); return; }
    setError(null);
    onSave({ location_id: data.location_id, start_date: start, ones: a, weekend: b, expected_version: data.setup?.version ?? 0, reason: change ? reason.trim() : null });
  };
  return <form ref={formRef} className="cr-form" onSubmit={submit}>
    <KeptNotice session={session} onDiscard={() => { setStart(data.setup?.start_date ?? data.today); setOnes(data.setup ? centsText(data.setup.ones_opening) : ''); setWeekend(data.setup ? centsText(data.setup.weekend_opening) : ''); setReason(''); }} />
    <label className="cr-field">Start date<input name="start_date" className="dc-input" type="date" value={start} max={data.today} required onChange={(event) => setStart(event.target.value)} /></label>
    <label className="cr-field">1&apos;s and 5&apos;s on hand<input name="ones" className="dc-input" inputMode="decimal" placeholder="$0.00" value={ones} onChange={(event) => setOnes(event.target.value)} /></label>
    <label className="cr-field">Weekend Safe Drop on hand<input name="weekend" className="dc-input" inputMode="decimal" placeholder="$0.00" value={weekend} onChange={(event) => setWeekend(event.target.value)} /></label>
    {change && <label className="cr-field">Reason (required)<input name="reason" className="dc-input" value={reason} maxLength={500} placeholder="e.g. Recounted the drawer" onChange={(event) => setReason(event.target.value)} /></label>}
    {error && <p className="dc-error" role="alert">{error}</p>}
    <button type="submit" className="dc-btn" disabled={busy}>{change ? 'Save starting balance' : 'Start tracking'}</button>
    <p className="dc-sub">Owners and managers. It shows in the history as &quot;Starting balance&quot;.{change ? ' Changing it moves both balances by the difference.' : ' It can be changed later with a reason.'}</p>
  </form>;
}

function WeekendSettings({ data, busy, onSave }: { readonly data: Data; readonly busy: boolean; readonly onSave: (mode: 'all' | 'sat_sun', auto: boolean) => void }) {
  const name = useId(), setup = data.setup;
  if (setup === null) return null;
  return <section className="dc-card" aria-label="Weekend settings">
    <h2>Weekend settings</h2>
    <p className="dc-label">Which drops count as weekend money</p>
    <div role="radiogroup" aria-label="Which drops count as weekend money" className="cr-stack">
      {([['all', 'Every Weekend Safe Drop entry', 'Whatever day it was entered'], ['sat_sun', 'Only Saturday and Sunday drops', "Weekday Weekend Safe Drops go to 1's and 5's"]] as const).map(([value, title, sub]) =>
        <label key={value} className="dc-rad"><input type="radio" name={name} checked={setup.weekend_mode === value} disabled={busy}
          onChange={() => onSave(value, setup.auto_convert)} /><span className="dc-rad__o" aria-hidden="true" />
          <span><strong>{title}</strong><br /><span className="dc-sub">{sub}</span></span></label>)}
    </div>
    <label className="cr-toggle"><span><strong>Auto-convert Monday 9 PM</strong><br /><span className="dc-sub">Off = it waits until someone converts or picks it up</span></span>
      <input type="checkbox" role="switch" checked={setup.auto_convert} disabled={busy} onChange={(event) => onSave(setup.weekend_mode, event.target.checked)} /></label>
    <p className="dc-sub">Owners and allowed managers can change these for this location. The choice applies to every drop since the start date.</p>
  </section>;
}

function ManagerAccess({ data, busy, onSave }: { readonly data: Data; readonly busy: boolean; readonly onSave: (membershipId: string, allowed: boolean) => void }) {
  return <section className="dc-card" aria-label="Manager access">
    <h2>Manager access</h2>
    <p className="dc-sub">On = the manager sees balances, records pickups, converts to PNC and makes transfers at {data.location}. For a transfer he needs it at both locations.</p>
    {data.managers.length === 0 ? <p className="dc-empty">No managers at this location.</p> : <ul className="cr-rows">
      {data.managers.map((manager) => <li key={manager.membership_id}><label className="cr-toggle cr-toggle--flat"><span>{manager.name}<br /><span className="dc-sub">Manager</span></span>
        <input type="checkbox" role="switch" aria-label={`Cash reconciliation and transfers for ${manager.name}`} checked={manager.on} disabled={busy}
          onChange={(event) => onSave(manager.membership_id, event.target.checked)} /></label></li>)}
    </ul>}
  </section>;
}

function PickupSheet({ data, kind, balance, busy, onClose, onSave }: {
  readonly data: Data; readonly kind: CashKind; readonly balance: number; readonly busy: boolean; readonly onClose: () => void; readonly onSave: (body: Record<string, unknown>) => void;
}) {
  const [full, setFull] = useState(true), [amount, setAmount] = useState(centsText(balance)), [at, setAt] = useState(() => zonedNow(data.timezone));
  const [note, setNote] = useState(''), [error, setError] = useState<string | null>(null);
  const photo = useEntryPhoto(data.location_id), requestId = useRef<{ key: string; id: string } | null>(null);
  const cents = full ? balance : toCents(amount);
  // FX-06/FX-07: typing survives leaving and reload (online draft, author-only, 24 h); the photo is chosen again.
  const formRef = useRef<HTMLFormElement>(null);
  const session = useFormSession(formRef, { kind: 'cash.pickup', scope: { locationId: data.location_id }, label: 'Cash pickup', fields: ['full', 'amount', 'at', 'note'], persist: true });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (cents === null || cents <= 0) { setError('Enter the amount picked up.'); return; }
    if (cents > balance) { setError(`That is more than the ${dollars(balance)} on hand.`); return; }
    if (photo.photo.status === 'uploading' || photo.photo.status === 'checking') { setError('Wait for the photo to finish.'); return; }
    const instant = zonedInstant(at, data.timezone);
    if (instant === null) { setError('Pick when it was picked up.'); return; }
    setError(null);
    const details = { location_id: data.location_id, kind, cents, full: full || cents === balance, at: instant, note: note.trim() || null,
      photo: photo.ready ? photo.photo.evidenceId : null };
    onSave({ request_id: requestIdFor(requestId, details), ...details });
  };
  return <Sheet label={`Record pickup · ${kind === 'ones' ? "1's and 5's" : 'Weekend'}`} onClose={onClose}>
    <form ref={formRef} className="cr-form" onSubmit={submit}>
      <KeptNotice session={session} onDiscard={() => { setFull(true); setAmount(centsText(balance)); setAt(zonedNow(data.timezone)); setNote(''); }} />
      <p className="cr-lead">{data.location} · on hand <strong>{dollars(balance)}</strong></p>
      <div role="radiogroup" aria-label="How much" className="cr-stack">
        <label className="dc-rad"><input type="radio" name="full" value="yes" checked={full} onChange={() => { setFull(true); setAmount(centsText(balance)); }} /><span className="dc-rad__o" aria-hidden="true" />
          <span><strong>Full amount</strong><br /><span className="dc-sub">{dollars(balance)} · balance goes to $0.00</span></span></label>
        <label className="dc-rad"><input type="radio" name="full" value="no" checked={!full} onChange={() => { setFull(false); setAmount(''); }} /><span className="dc-rad__o" aria-hidden="true" />
          <span><strong>Part of it</strong><br /><span className="dc-sub">Type the amount; the rest stays on hand</span></span></label>
      </div>
      <label className="cr-field">Amount<input name="amount" data-request-field="cents" className="dc-input" inputMode="decimal" value={full ? dollars(balance) : amount} readOnly={full} placeholder="$0.00"
        onChange={(event) => setAmount(event.target.value)} /></label>
      <label className="cr-field">Picked up at<input name="at" className="dc-input" type="datetime-local" value={at} max={zonedNow(data.timezone)} required onChange={(event) => setAt(event.target.value)} /></label>
      <label className="cr-field">Note (optional)<input name="note" className="dc-input" value={note} maxLength={500} placeholder="e.g. Bank deposit" onChange={(event) => setNote(event.target.value)} /></label>
      <EntryPhotoField label="Photo" required={false} photo={photo.photo} onChoose={(file) => void photo.choose(file)} onClear={photo.clear} />
      <p className="dc-sub">Please take a photo of the cash or deposit slip for documentation.</p>
      {error && <p className="dc-error" role="alert">{error}</p>}
      <p className="dc-sub">Saved with your name and the time. A pickup can&apos;t be more than what is on hand.</p>
      <button type="submit" className="dc-btn" disabled={busy}>Save pickup{cents ? ` of ${dollars(cents)}` : ''}</button>
    </form>
  </Sheet>;
}
