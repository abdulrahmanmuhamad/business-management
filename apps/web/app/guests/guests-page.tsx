'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { ApiRequestError, apiGet, apiSend, idempotencyKey } from '../module-client-utils';
import { KeptNotice, formScopeKey, unsavedForms, useKeptState } from '../form-session';
import '../landing/landing.css';
import './guests.css';

/**
 * Guest employees (owner, 15 Nov 2026), built from the approved canvas "Guest employees": the owner or a manager adds
 * someone who works here for a short time, on picked days inside a period. Access closes by itself at the end.
 */
interface GuestDay { readonly date: string; readonly start: string | null; readonly end: string | null; readonly starts_at?: string; readonly ends_at?: string; readonly started?: boolean }
interface Guest {
  readonly id: string; readonly name: string; readonly first_name: string; readonly last_name: string; readonly email: string;
  readonly status: 'invited' | 'active' | 'ended'; readonly period_from: string; readonly period_to: string; readonly days: readonly GuestDay[];
  readonly starts_at: string; readonly ends_at: string; readonly hourly_rate: string | null; readonly ended_at: string | null;
  readonly end_reason: 'time' | 'early' | null; readonly clock_closed: boolean; readonly version: number; readonly clocked_in: boolean; readonly worked_seconds: number;
}
interface List { readonly today: string; readonly timezone: string; readonly items: readonly Guest[] }
interface Props { readonly locations: readonly { readonly id: string; readonly name: string }[]; readonly initialLocation: string }
type Hours = 'whole' | 'same' | 'each';

const DAY = 86_400_000;
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const range = (from: string, to: string) => { const out: string[] = []; for (let d = from; d <= to && out.length < 93; d = addDays(d, 1)) out.push(d); return out; };
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short' });
const dayNum = (date: string) => Number(date.slice(8, 10));
const longDay = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const clock = (time: string) => { const [h = 0, m = 0] = time.split(':').map(Number); const hour = h % 12 || 12; return `${hour}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`; };
const at = (iso: string, timezone: string) => new Date(iso).toLocaleString('en-US', { timeZone: timezone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
/** "end of Wed, Nov 18" when access ends at midnight, else the date and time. */
const endsAt = (iso: string, timezone: string) => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
  if (parts === '00:00') return `end of ${new Date(Date.parse(iso) - 1000).toLocaleDateString('en-US', { timeZone: timezone, weekday: 'short', month: 'short', day: 'numeric' })}`;
  return new Date(iso).toLocaleString('en-US', { timeZone: timezone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const hoursText = (day: GuestDay) => day.start === null || day.end === null ? 'all day' : `${clock(day.start)}–${clock(day.end)}`;
const message = (error: unknown) => error instanceof ApiRequestError ? error.message : 'Something went wrong. Try again.';
const money = (value: number) => `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plannedHours = (days: readonly GuestDay[]) => days.reduce((sum, day) => {
  if (day.start === null || day.end === null) return sum + 24;
  const [sh = 0, sm = 0] = day.start.split(':').map(Number), [eh = 0, em = 0] = day.end.split(':').map(Number);
  const minutes = eh * 60 + em - (sh * 60 + sm); return sum + (minutes <= 0 ? minutes + 1440 : minutes) / 60;
}, 0);
const daysLine = (days: readonly GuestDay[]) => days.map((day) => `${weekday(day.date)} ${dayNum(day.date)}`).join(', ');

function Tag() { return <span className="gs-tag">Guest</span>; }
function statusText(guest: Guest, timezone: string) {
  if (guest.status === 'ended') return `Ended ${longDay(guest.ended_at?.slice(0, 10) ?? guest.period_to)} · hours and pay kept`;
  if (guest.status === 'invited') return `Starts ${longDay(guest.days[0]?.date ?? guest.period_from)} · not signed up yet`;
  return `Works ${daysLine(guest.days)} · ends ${endsAt(guest.ends_at, timezone)}`;
}

export function GuestsPage({ locations, initialLocation }: Props) {
  const [location, setLocation] = useState(initialLocation);
  const [data, setData] = useState<List | null>(null), [problem, setProblem] = useState<string | null>(null);
  // FX-06: an unsaved new guest brings the person back to the Add form with the typing.
  const [view, setView] = useState<'list' | 'add' | string>(() => initialLocation !== '' && unsavedForms().some((item) => item.key === formScopeKey('guests.add:new', { locationId: initialLocation })) ? 'add' : 'list'), [tab, setTab] = useState<'open' | 'ended'>('open');
  const load = useCallback(async () => {
    if (location === '') return; // FX-03: nothing is loaded or changed until a location is chosen
    try { setData(await apiGet<List>(`/api/v1/locations/${location}/guests`)); setProblem(null); }
    catch (error) { setProblem(message(error)); }
  }, [location]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  const locationName = locations.find((item) => item.id === location)?.name ?? '';
  const chosen = data?.items.find((item) => item.id === view);

  if (view === 'add' && data) return <AddGuest locationId={location} locationName={locationName} today={data.today} timezone={data.timezone}
    onDone={async () => { await load(); }} onBack={() => setView('list')} />;
  if (chosen && data) return <GuestDetail locationId={location} guest={chosen} timezone={data.timezone} onBack={() => setView('list')} onChanged={load} />;

  const open = data?.items.filter((item) => item.status !== 'ended') ?? [], ended = data?.items.filter((item) => item.status === 'ended') ?? [];
  const shown = tab === 'open' ? open : ended;
  return <div className="ld gs">
    <div className="ld-head"><p className="ld-eyebrow">{locationName}</p><h1>Guests</h1>
      <p className="gs-lead">People who work here for a short time. Their access closes by itself at the end.</p></div>
    {locations.length > 1 && <div className="ld-pickers"><label>Location<select aria-label="Location" value={location} onChange={(event) => { setLocation(event.target.value); setView('list'); setData(null); }}>
      {location === '' && <option value="">Choose a location</option>}{locations.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label></div>}
    <div className="ld-seg" role="group" aria-label="Show">
      <button type="button" aria-pressed={tab === 'open'} onClick={() => setTab('open')}>Now and coming ({open.length})</button>
      <button type="button" aria-pressed={tab === 'ended'} onClick={() => setTab('ended')}>Ended ({ended.length})</button>
    </div>
    <section className="ld-card" aria-label="Guest list">
      {location === '' ? <p role="status" className="ld-note">Choose the location whose guests you want to see. Nothing changes until you choose one.</p>
        : problem !== null ? <p role="alert" className="gs-bad">{problem}</p>
        : data === null ? <p role="status" className="ld-note">Loading guests…</p>
        : shown.length === 0 ? <p className="ld-empty">{tab === 'open' ? 'No guests right now.' : 'No guest ended in the last 60 days.'}</p>
        : <ul className="gs-list">{shown.map((guest) => <li key={guest.id}>
          <button type="button" className="gs-person" onClick={() => setView(guest.id)} aria-label={`${guest.name}, guest`}>
            <span className="gs-avatar" aria-hidden="true">{guest.first_name.slice(0, 1)}{guest.last_name.slice(0, 1)}</span>
            <span className="gs-person__text"><span><strong>{guest.name}</strong> <Tag /></span><span className="gs-sub">{statusText(guest, data.timezone)}</span></span>
            <span className={`gs-state gs-state--${guest.status}`}>{guest.status === 'active' ? 'Active' : guest.status === 'invited' ? 'Invited' : 'Ended'}</span>
          </button></li>)}</ul>}
      <button type="button" className="gs-btn gs-btn--outline" disabled={data === null} onClick={() => setView('add')}>+ Add a guest</button>
    </section>
    <p className="ld-note">Guests are paid on the Pay page like everyone else and show on the schedule with a Guest tag. Hours, pay, entries and photos stay after access ends.</p>
  </div>;
}

/** Day chips for every date of the period; on = a work day. */
function DayChips({ dates, on, locked, onToggle, label }: { readonly dates: readonly string[]; readonly on: ReadonlySet<string>; readonly locked: ReadonlySet<string>;
  readonly onToggle: (date: string) => void; readonly label: string }) {
  return <div className="gs-days" role="group" aria-label={label}>{dates.map((date) => {
    const picked = on.has(date), fixed = locked.has(date);
    return <button key={date} type="button" className="gs-day" aria-pressed={picked} disabled={fixed} onClick={() => onToggle(date)}
      aria-label={`${longDay(date)}${picked ? ', working' : ', off'}${fixed ? ', already started' : ''}`}>
      <span>{weekday(date)}</span><b>{dayNum(date)}</b><small>{fixed ? 'started' : picked ? '✓' : 'off'}</small></button>;
  })}</div>;
}

function HoursFields({ hours, setHours, same, setSame, each, setEach, days }: {
  readonly hours: Hours; readonly setHours: (value: Hours) => void; readonly same: { start: string; end: string }; readonly setSame: (value: { start: string; end: string }) => void;
  readonly each: Record<string, { start: string; end: string }>; readonly setEach: (value: Record<string, { start: string; end: string }>) => void; readonly days: readonly string[];
}) {
  return <>
    <div className="ld-seg" role="group" aria-label="Hours">
      <button type="button" aria-pressed={hours === 'whole'} onClick={() => setHours('whole')}>Whole day</button>
      <button type="button" aria-pressed={hours === 'same'} onClick={() => setHours('same')}>Same hours</button>
      <button type="button" aria-pressed={hours === 'each'} onClick={() => setHours('each')}>Per day</button>
    </div>
    {hours === 'same' && <div className="gs-row">
      <label className="gs-field">Start<input type="time" required value={same.start} onChange={(event) => setSame({ ...same, start: event.target.value })} /></label>
      <label className="gs-field">End<input type="time" required value={same.end} onChange={(event) => setSame({ ...same, end: event.target.value })} /></label></div>}
    {hours === 'each' && days.map((date) => { const value = each[date] ?? same; return <div key={date} className="gs-row gs-row--day">
      <span className="gs-row__label">{longDay(date)}</span>
      <label className="gs-field">Start<input type="time" required aria-label={`${longDay(date)} start`} value={value.start} onChange={(event) => setEach({ ...each, [date]: { ...value, start: event.target.value } })} /></label>
      <label className="gs-field">End<input type="time" required aria-label={`${longDay(date)} end`} value={value.end} onChange={(event) => setEach({ ...each, [date]: { ...value, end: event.target.value } })} /></label></div>; })}
    {hours === 'whole' && <p className="ld-note">Whole days run midnight to midnight. Access closes at the end of the last work day.</p>}
    {hours !== 'whole' && <p className="ld-note">An end before the start runs past midnight. Access closes at the end of the last work day.</p>}
  </>;
}
const buildDays = (dates: readonly string[], hours: Hours, same: { start: string; end: string }, each: Record<string, { start: string; end: string }>): GuestDay[] =>
  dates.map((date) => hours === 'whole' ? { date, start: null, end: null } : { date, start: (hours === 'each' ? each[date] ?? same : same).start, end: (hours === 'each' ? each[date] ?? same : same).end });

function AddGuest({ locationId, locationName, today, timezone, onDone, onBack }: { readonly locationId: string; readonly locationName: string; readonly today: string;
  readonly timezone: string; readonly onDone: () => Promise<void>; readonly onBack: () => void }) {
  const [first, setFirst] = useState(''), [last, setLast] = useState(''), [email, setEmail] = useState(''), [rate, setRate] = useState('');
  const [from, setFrom] = useState(today), [to, setTo] = useState(addDays(today, 3));
  const dates = useMemo(() => from && to && to >= from ? range(from, to) : [], [from, to]);
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [hours, setHours] = useState<Hours>('same'), [same, setSame] = useState({ start: '06:00', end: '14:00' }), [each, setEach] = useState<Record<string, { start: string; end: string }>>({});
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null), [done, setDone] = useState<{ invite: string | null; name: string; ends: string } | null>(null);
  const picked = dates.filter((date) => !off.has(date)), planned = buildDays(picked, hours, same, each);
  // FX-06: identity, period, chosen days, hours and rate are kept for this location in this app session until the guest is
  // added; Back keeps them (the leave guard asks), Discard clears them.
  const [start] = useState(() => ({ first: '', last: '', email: '', rate: '', from: today, to: addDays(today, 3), off: [] as string[], hours: 'same' as Hours,
    same: { start: '06:00', end: '14:00' }, each: {} as Record<string, { start: string; end: string }> }));
  const keptGuest = useKeptState({ kind: 'guests.add', path: `/api/v1/locations/${locationId}`, label: 'New guest',
    value: { first, last, email, rate, from, to, off: [...off].sort(), hours, same, each }, initial: start,
    restore: (value) => { setFirst(value.first); setLast(value.last); setEmail(value.email); setRate(value.rate); setFrom(value.from); setTo(value.to); setOff(new Set(value.off)); setHours(value.hours); setSame(value.same); setEach(value.each); } });
  const last_ = planned.at(-1), rateValue = rate.trim() === '' ? null : Number(rate);
  const endsText = last_ ? (last_.end === null ? `end of ${longDay(last_.date)}` : `${longDay(last_.end <= (last_.start ?? '') ? addDays(last_.date, 1) : last_.date)} at ${clock(last_.end)}`) : '—';

  async function submit(event: FormEvent) {
    event.preventDefault(); setProblem(null);
    if (picked.length === 0) { setProblem('Pick at least one work day.'); return; }
    if (rateValue !== null && (!Number.isFinite(rateValue) || rateValue < 0)) { setProblem('Enter an hourly rate, or leave it empty.'); return; }
    setBusy(true); keptGuest.markSubmitted();
    try {
      const created = await apiSend<{ invite_url: string | null; ends_at: string }>(`/api/v1/locations/${locationId}/guests`, 'POST', {
        first_name: first.trim(), last_name: last.trim(), email: email.trim(), period_from: from, period_to: to, days: planned, hourly_rate: rateValue
      }, idempotencyKey('guest-add'));
      keptGuest.confirmSaved();
      setDone({ invite: created.invite_url === null ? null : `${window.location.origin}${created.invite_url}`, name: `${first.trim()} ${last.trim()}`, ends: endsAt(created.ends_at, timezone) });
      await onDone();
    } catch (error) { setProblem(message(error)); }
    finally { setBusy(false); }
  }

  if (done) return <div className="ld gs">
    <div className="ld-head"><p className="ld-eyebrow">Guests · {locationName}</p><h1>{done.name} added</h1></div>
    <section className="ld-card" aria-label="Invite">
      {done.invite ? <>
        <h2>Send the invite</h2>
        <p className="gs-lead">Send this link to {done.name}. They sign up with their email, enter their name and create a passkey. The link stops working when the period ends.</p>
        <input className="gs-link" readOnly value={done.invite} aria-label="Invite link" onFocus={(event) => event.currentTarget.select()} />
        <button type="button" className="gs-btn" onClick={() => void navigator.clipboard?.writeText(done.invite ?? '')}>Copy invite link</button>
        {typeof navigator !== 'undefined' && 'share' in navigator && <button type="button" className="gs-btn gs-btn--outline"
          onClick={() => void navigator.share({ title: 'Your guest access', text: `You're invited to work at ${locationName}.`, url: done.invite ?? '' }).catch(() => undefined)}>Share…</button>}
      </> : <><h2>Welcome back</h2><p className="gs-lead">{done.name} already has an account here, so their access starts on the first work day. No invite is needed.</p></>}
      <p className="ld-note">Access ends {done.ends}.</p>
    </section>
    <button type="button" className="gs-btn gs-btn--outline" onClick={onBack}>Back to guests</button>
  </div>;

  return <form className="ld gs" onSubmit={(event) => void submit(event)} aria-label="Add a guest">
    <div className="ld-head"><button type="button" className="gs-back" onClick={onBack}>‹ Guests</button><p className="ld-eyebrow">People · {locationName}</p><h1>Add a guest</h1>
      <p className="gs-lead">Someone who works here for a short time. Their access opens on the first day and closes by itself at the end.</p></div>
    <KeptNotice session={keptGuest} />
    <section className="ld-card" aria-label="Who"><h2>1 · Who</h2>
      <div className="gs-row"><label className="gs-field">First name<input required maxLength={60} autoComplete="off" value={first} onChange={(event) => setFirst(event.target.value)} /></label>
        <label className="gs-field">Last name<input required maxLength={60} autoComplete="off" value={last} onChange={(event) => setLast(event.target.value)} /></label></div>
      <label className="gs-field">Email (for the invite)<input required type="email" maxLength={254} autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
      <p className="ld-note">Location: {locationName}.</p></section>
    <section className="ld-card" aria-label="Period"><h2>2 · Period</h2>
      <div className="gs-row"><label className="gs-field">From<input type="date" required min={today} value={from} onChange={(event) => { setFrom(event.target.value); if (to < event.target.value) setTo(event.target.value); }} /></label>
        <label className="gs-field">To<input type="date" required min={from} max={addDays(from, 92)} value={to} onChange={(event) => setTo(event.target.value)} /></label></div>
      <p className="gs-label">Days they work <span className="ld-note">Tap to turn a day on or off</span></p>
      <DayChips label="Days they work" dates={dates} on={new Set(picked)} locked={new Set()} onToggle={(date) => setOff((now) => { const next = new Set(now); if (next.has(date)) next.delete(date); else next.add(date); return next; })} />
      <p className="gs-label">Hours</p>
      <HoursFields hours={hours} setHours={setHours} same={same} setSame={setSame} each={each} setEach={setEach} days={picked} /></section>
    <section className="ld-card" aria-label="Pay"><h2>3 · Pay</h2>
      <label className="gs-field">Hourly rate ($)<input inputMode="decimal" placeholder="15.00" value={rate} onChange={(event) => setRate(event.target.value)} /></label>
      <p className="ld-note">Paid on the Pay page like everyone else. Hours come from their clock in and out.</p></section>
    <section className="ld-card" aria-label="Check and send"><h2>Check and send</h2>
      <ul className="gs-check">
        <li><span>{first || 'First'} {last || 'Last'} <Tag /></span><span className="gs-sub">{locationName}</span></li>
        <li><span>Works</span><span className="gs-sub">{picked.length ? `${daysLine(planned)} · ${hours === 'each' ? 'hours per day' : hoursText(planned[0] ?? { date: '', start: null, end: null })}` : 'No day picked'}</span></li>
        <li><span>Access ends</span><strong>{endsText}</strong></li>
        <li><span>Pay</span><span className="gs-sub">{rateValue === null || !Number.isFinite(rateValue) ? 'No rate yet' : `${money(rateValue)} / hour · ${Math.round(plannedHours(planned) * 10) / 10} h planned`}</span></li>
      </ul>
      {problem && <p role="alert" className="gs-bad">{problem}</p>}
      <button type="submit" className="gs-btn" disabled={busy}>{busy ? 'Adding…' : 'Add guest and get invite link'}</button>
      <p className="ld-note">The work days show on the schedule, marked Guest. The invite link stops working when the period ends.</p></section>
  </form>;
}

function GuestDetail({ locationId, guest, timezone, onBack, onChanged }: { readonly locationId: string; readonly guest: Guest; readonly timezone: string;
  readonly onBack: () => void; readonly onChanged: () => Promise<void> }) {
  const [to, setTo] = useState(guest.period_to);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set(guest.days.map((day) => day.date)));
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null), [confirm, setConfirm] = useState(false);
  const dates = useMemo(() => range(guest.period_from, to >= guest.period_from ? to : guest.period_from), [guest.period_from, to]);
  const locked = new Set(guest.days.filter((day) => day.started).map((day) => day.date));
  const template = guest.days.find((day) => !day.started) ?? guest.days[0] ?? { date: '', start: null, end: null };
  const workedHours = guest.worked_seconds / 3600, rate = guest.hourly_rate === null ? null : Number(guest.hourly_rate);
  // FX-06: changed work days are kept per guest in this app session until a confirmed save; Discard restores the saved days.
  const keptDays = useKeptState({ kind: 'guests.days', path: `/api/v1/locations/${locationId}`, record: guest.id, label: `${guest.name}: work days`,
    value: { to, picked: [...picked].sort() }, initial: { to: guest.period_to, picked: guest.days.map((day) => day.date).sort() },
    restore: (value) => { setTo(value.to); setPicked(new Set(value.picked)); } });
  const changed = to !== guest.period_to || picked.size !== guest.days.length || guest.days.some((day) => !picked.has(day.date));

  async function save() {
    setBusy(true); setNotice(null);
    const days = [...picked].filter((date) => date <= to).sort().map((date) => {
      const old = guest.days.find((day) => day.date === date);
      return { date, start: old ? old.start : template.start, end: old ? old.end : template.end };
    });
    keptDays.markSubmitted();
    try {
      await apiSend(`/api/v1/locations/${locationId}/guests/${guest.id}/days`, 'PUT', { expected_version: guest.version, period_from: guest.period_from, period_to: to, days }, idempotencyKey('guest-days'));
      keptDays.confirmSaved(); setNotice({ ok: true, text: 'Work days saved.' }); await onChanged();
    } catch (error) { setNotice({ ok: false, text: message(error) }); }
    finally { setBusy(false); }
  }
  async function end() {
    setBusy(true); setNotice(null);
    try { await apiSend(`/api/v1/locations/${locationId}/guests/${guest.id}/end`, 'POST', {}, idempotencyKey('guest-end')); setConfirm(false); await onChanged(); }
    catch (error) { setNotice({ ok: false, text: message(error) }); }
    finally { setBusy(false); }
  }

  return <div className="ld gs">
    <div className="ld-head"><button type="button" className="gs-back" onClick={onBack}>‹ Guests</button>
      <h1>{guest.name} <Tag /></h1>
      <p className="gs-lead">{guest.status === 'ended' ? `Ended ${at(guest.ended_at ?? guest.ends_at, timezone)}${guest.end_reason === 'early' ? ' (ended early)' : ''}`
        : `${guest.status === 'active' ? 'Active' : 'Invited, not signed up yet'} · access ends ${endsAt(guest.ends_at, timezone)}`}</p></div>
    {guest.clock_closed && <div className="gs-banner gs-banner--warn" role="status"><strong>Shift closed at access end</strong><span>{guest.first_name} was still clocked in. Check their hours on the Hours page.</span></div>}
    <KeptNotice session={keptDays} />
    <section className="ld-card" aria-label="Work days"><h2>Work days</h2>
      {guest.status === 'ended' ? <p className="gs-sub">{daysLine(guest.days)}</p> : <>
        <DayChips label="Work days" dates={dates} on={picked} locked={locked} onToggle={(date) => setPicked((now) => { const next = new Set(now); if (next.has(date)) next.delete(date); else next.add(date); return next; })} />
        <p className="ld-note">Tap a day to add or take it off. Days that have started can&apos;t be changed. New days use {hoursText(template)}.</p>
        <label className="gs-field">Period ends<input type="date" min={guest.period_from} max={addDays(guest.period_from, 92)} value={to} onChange={(event) => setTo(event.target.value)} /></label>
        <button type="button" className="gs-btn gs-btn--outline" disabled={busy || !changed} onClick={() => void save()}>Save work days</button>
      </>}
      <ul className="gs-check">{guest.days.map((day) => <li key={day.date}><span>{longDay(day.date)}</span><span className="gs-sub">{hoursText(day)}</span></li>)}</ul>
    </section>
    <section className="ld-card" aria-label="So far"><h2>So far</h2><ul className="gs-check">
      <li><span>Hours clocked</span><strong>{workedHours.toFixed(1)} h</strong></li>
      <li><span>Pay (before approval)</span><strong>{rate === null ? '—' : money(Math.round(workedHours * rate * 100) / 100)}</strong></li>
      <li><span>Rate</span><span className="gs-sub">{rate === null ? 'No rate' : `${money(rate)} / hour`}</span></li>
      <li><span>Email</span><span className="gs-sub">{guest.email}</span></li></ul>
      <p className="ld-note">Exact pay is on the Pay page once their hours are approved.</p></section>
    {guest.status !== 'ended' && <section className="ld-card" aria-label="End access"><h2>End access</h2>
      {!confirm ? <button type="button" className="gs-btn gs-btn--danger" disabled={busy} onClick={() => setConfirm(true)}>End access now</button>
        : <><p className="gs-lead">{guest.first_name} will be signed out on every device right away{guest.clocked_in ? ', and their open shift closes now' : ''}.</p>
          <button type="button" className="gs-btn gs-btn--danger" disabled={busy} onClick={() => void end()}>Yes, end access now</button>
          <button type="button" className="gs-btn gs-btn--outline" disabled={busy} onClick={() => setConfirm(false)}>Keep access</button></>}
      <p className="ld-note">After it ends they can&apos;t sign in and old invite links stop working. Their hours, pay, entries and photos stay. To bring them back later, add them again with the same email.</p></section>}
    {notice && <p role={notice.ok ? 'status' : 'alert'} className={notice.ok ? 'gs-ok' : 'gs-bad'}>{notice.text}</p>}
  </div>;
}
