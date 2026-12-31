'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { apiGet, ApiRequestError } from '../module-client-utils';
import { refreshAll, useRefreshSignal } from '../refresh-signal';
import { authorityLost } from '../use-authorized-read';
import { MyWorkCard } from '../my-work';
import { OwnerConfirmationQueue } from '../owner-confirmation-queue';
import { prefetchSales, SalesChart } from './sales-chart';
import type { LandingLocation, LandingNeed } from '../../lib/landing';
import './landing.css';
import { AutoWeekCard } from '../virtual/auto-clock';
import { MessagesHomeCard } from '../messages/entry';

/**
 * Landing page for owners and managers (owner, 15 Nov 2026), built from the approved canvas: phone first, desktop
 * boards on wide screens. "All locations" is a short card per location; one location is the full breakdown.
 */
interface Data { readonly owner: boolean; readonly date: string; readonly locations: readonly LandingLocation[]; readonly unavailable: number }
interface Props {
  readonly selection: string; readonly locations: readonly { readonly id: string; readonly name: string }[];
  readonly initialDate: string; readonly owner: boolean; readonly userName: string; readonly canPickAll: boolean;
}

const DAY = 86_400_000;
const checkedClock = (at: number) => new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const longDay = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const shortDay = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short' });
const monthShort = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short' });
const plain = (cents: number | null) => cents === null ? '—' : (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dollars = (cents: number) => `${cents < 0 ? '−' : ''}$${Math.abs(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const roundDollars = (cents: number) => `$${Math.round(cents / 100).toLocaleString('en-US')}`;
const signed = (cents: number | null, money = true) => cents === null ? '—'
  : `${cents > 0 ? '+' : cents < 0 ? '−' : ''}${money ? '$' : ''}${Math.abs(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tone = (cents: number | null) => cents === null || cents === 0 ? undefined : cents > 0 ? 'ld-over' : 'ld-short';
const hours = (seconds: number) => Math.round(seconds / 3600).toLocaleString('en-US');
const gallons = (value: number) => value.toLocaleString('en-US');
function clock(instant: string | null, timezone: string, withMinutes = false) {
  if (instant === null) return '';
  const value = new Date(instant);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }).formatToParts(value);
  const hour = parts.find((part) => part.type === 'hour')?.value ?? '', minute = parts.find((part) => part.type === 'minute')?.value ?? '00';
  const period = parts.find((part) => part.type === 'dayPeriod')?.value ?? '';
  return withMinutes ? `${hour}:${minute}` : `${hour}${minute === '00' ? '' : `:${minute}`} ${period}`;
}
function greeting() { const hour = new Date().getHours(); return hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'; }
// Owner, 18 Nov 2026: the server's clock (UTC) and the phone's clock gave different greetings, so the phone threw away
// the server's page and drew it again (slow, and it lost the light/dark choice). The greeting now appears once the
// page is on the phone, from the phone's own clock.
const noChange = () => () => undefined;
function useGreeting(): string { return useSyncExternalStore(noChange, greeting, () => ''); }
function entryText(state: string, detail: string) {
  if (state === 'done') return detail === 'Done' ? '✓ Done' : `✓ ${detail}`;
  if (state === 'attention') return detail;
  if (state === 'missing') return 'Missing';
  return /\d/u.test(detail) || detail.startsWith('Needs') ? detail : 'Later today';
}

function NeedRow({ need, place, wordy }: { readonly need: LandingNeed; readonly place: string | null; readonly wordy: boolean }) {
  const action = need.tone === 'missing' ? 'Fix' : need.key.startsWith('advance') ? 'Decide' : need.key.startsWith('hours') ? 'Review' : 'Open';
  return <a className="ld-need" href={need.href}>
    <span className={`ld-need__dot${need.tone === 'decision' ? '' : ` ld-need__dot--${need.tone}`}`} aria-hidden="true" />
    <span className="ld-need__text"><strong>{need.label}</strong><span>{place === null ? need.detail : `${place} · ${need.detail}`}</span></span>
    {wordy ? <span className="ld-need__go ld-need__go--word">{action} ›</span> : <span className="ld-need__go" aria-hidden="true">›</span>}
  </a>;
}

type DayMode = 'today' | 'yesterday' | 'pick';
/**
 * Audit UXN-03: the day is an explicit choice. Today and Yesterday follow the server's business date for the
 * location (and move forward at the cutoff); a day the person picked stays picked.
 */
function Pickers({ props, date, today, mode, onDay }: { readonly props: Props; readonly date: string; readonly today: string; readonly mode: DayMode; readonly onDay: (mode: DayMode, date: string) => void }) {
  const router = useRouter();
  return <div className="ld-pickers">
    <label>Location
      <select aria-label="Show location" value={props.selection} onChange={(event) => router.push(`/?location=${event.target.value}`)}>
        {props.canPickAll && <option value="all">All locations</option>}
        {props.locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
      </select>
    </label>
    {mode === 'pick' ? <label>Day<input aria-label="Show day" type="date" value={date} max={today} onChange={(event) => { if (/^\d{4}-\d{2}-\d{2}$/u.test(event.target.value)) onDay('pick', event.target.value); }}
      onBlur={() => { if (date === today) onDay('today', today); }} /></label>
      : <label>Day
        <select aria-label="Show day" value={mode} onChange={(event) => {
          if (event.target.value === 'today') onDay('today', today); else if (event.target.value === 'yesterday') onDay('yesterday', shift(today, -1)); else onDay('pick', date);
        }}><option value="today">Today</option><option value="yesterday">Yesterday</option><option value="pick">Pick a date…</option></select>
      </label>}
  </div>;
}

function TodayEntries({ item }: { readonly item: LandingLocation }) {
  const allDone = item.done === item.total && item.total > 0;
  const pill = item.in_progress ? (allDone ? 'All done' : `In progress · ${item.done} of ${item.total}`) : allDone ? 'All done' : `${item.done} of ${item.total} done`;
  return <section id="today" className="ld-card ld-card--tight" aria-labelledby={`today-${item.location_id}`}>
    <div className="ld-card__head"><h2 id={`today-${item.location_id}`}>{item.in_progress ? "Today's entries" : `Entries · ${longDay(item.date)}`}</h2>
      <span className={`ld-pill ${allDone ? 'ld-pill--ok' : item.in_progress ? 'ld-pill--progress' : 'ld-pill--missing'}`}>{pill}</span></div>
    {item.entries.map((entry) => entry.state === 'soon'
      ? <div key={entry.key} className="ld-row ld-row--soon"><span>{entry.label}</span><span>Coming soon</span></div>
      : <a key={entry.key} className="ld-row" href={entry.href} style={{ textDecoration: 'none', color: 'inherit' }}><span>{entry.label}</span>
        <span className={`ld-state ld-state--${entry.state}`}>{entryText(entry.state, entry.detail)}</span></a>)}
  </section>;
}

function OverShort({ item }: { readonly item: LandingLocation }) {
  if (item.money === null) return null;
  const total = item.money.total_cents;
  return <section id="money" className="ld-card" aria-labelledby={`money-${item.location_id}`} style={{ gap: 8 }}>
    <div className="ld-card__head"><h2 id={`money-${item.location_id}`}>Over / short</h2><span>{item.money_date === shift(item.today, -1) ? 'Yesterday' : 'Day'} · {longDay(item.money_date)}</span></div>
    <div className="ld-money ld-money--head"><span>Line</span><span>Register</span><span>Actual</span><span>±</span></div>
    {item.money.rows.filter((row) => row.soon || row.register_cents !== null || row.actual_cents !== null || row.diff_cents !== null).map((row) => row.soon
      ? <div key={row.key} className="ld-money ld-money--soon"><span>{row.label}</span><span>Coming with the POS report</span></div>
      : <div key={row.key} className="ld-money"><span>{row.label}</span><span>{plain(row.register_cents)}</span><span>{plain(row.actual_cents)}</span>
        <strong className={tone(row.diff_cents)}>{signed(row.diff_cents, false)}</strong></div>)}
    <div className="ld-total"><span>Day over / short</span><strong className={total === null || total === 0 ? undefined : total > 0 ? 'ld-total--over' : 'ld-total--short'}>{signed(total)}</strong></div>
  </section>;
}

function Tanks({ item, anchor = false }: { readonly item: LandingLocation; readonly anchor?: boolean }) {
  if (item.fuel === null) return null;
  const fuel = item.fuel;
  return <section id={anchor ? 'fuel' : undefined} className="ld-card" aria-label="Tanks now">
    <div className="ld-card__head"><h2>Tanks now</h2><a href={`/operations?location=${item.location_id}&module=fuel`}>Fuel page ›</a></div>
    {fuel.tanks.length === 0 && <p className="ld-empty">Fuel setup or the starting inventory is not done yet.</p>}
    {fuel.tanks.map((tank) => <div key={tank.product} className="ld-tank">
      <div><strong>{tank.label}</strong><span>{tank.now === null ? 'Closing not entered' : `${gallons(tank.now)} gal${tank.percent === null ? '' : ` · ${tank.percent}%`}`}</span></div>
      <div className={`ld-bar${tank.low ? ' ld-bar--low' : ''}`} role="img" aria-label={`${tank.label} ${tank.percent ?? 0}% full`}><div style={{ width: `${Math.min(100, tank.percent ?? 0)}%` }} /></div>
      {tank.low && <small>Low{tank.days_left === null ? '' : ` · about ${tank.days_left} day${tank.days_left === 1 ? '' : 's'} left`}</small>}
    </div>)}
    <p className="ld-note" style={{ fontSize: 13 }}>{fuel.sold_gallons === null ? `No sales entered for ${longDay(fuel.sold_date)}` : `${fuel.sold_date === shift(item.today, -1) ? 'Yesterday' : longDay(fuel.sold_date)} sold ${gallons(fuel.sold_gallons)} gal`}
      {fuel.last_delivery !== null && ` · delivery received ${shortDay(fuel.last_delivery.date)} (${gallons(fuel.last_delivery.gallons)} gal)`}</p>
  </section>;
}

function People({ item, owner }: { readonly item: LandingLocation; readonly owner: boolean }) {
  const people = item.people;
  const status = { in: 'In since', later: 'Later', not_in: 'Not clocked in', done: 'Done', extra: 'Extra hours' } as const;
  return <section id="people" className="ld-card ld-card--tight" aria-labelledby={`people-${item.location_id}`}>
    <div className="ld-card__head"><h2 id={`people-${item.location_id}`}>{item.in_progress ? 'People today' : `People · ${longDay(item.date)}`}</h2><a href={`/workforce?location=${item.location_id}`}>Hours ›</a></div>
    {people === null ? <p className="ld-empty">Hours are unavailable.</p> : people.list.length === 0 ? <p className="ld-empty">Nobody is scheduled.</p>
      : people.list.map((person, index) => <div key={`${person.name}-${index}`} className="ld-row">
        <span><strong>{person.name}</strong>{person.start && ` · ${clock(person.start, item.timezone)}${person.end ? ` – ${clock(person.end, item.timezone)}` : ''}`}</span>
        <span className={person.status === 'in' ? 'ld-state ld-state--done' : person.status === 'not_in' ? 'ld-state ld-state--attention' : 'ld-state ld-state--soon'}>
          {person.status === 'in' ? `In since ${clock(person.since, item.timezone, true)}` : status[person.status]}</span>
      </div>)}
    <div className="ld-figures ld-sep" style={{ marginTop: 6 }}>
      <span>Hours this week<strong>{people === null ? '—' : `${hours(people.worked_seconds)} / ${hours(people.planned_seconds)}`}</strong></span>
      <span>Pay this period<strong>{item.pay === null ? '—' : roundDollars(item.pay.earned_cents)}</strong>{item.pay?.pay_day ? `pay day ${shortDay(item.pay.pay_day)}` : ''}</span>
      {owner && item.advances !== null && <a className="ld-advance" href="/pay"><span><strong>Advances</strong> · {item.advances.waiting} waiting · {roundDollars(item.advances.left_cents)} not paid back</span><b aria-hidden="true">›</b></a>}
    </div>
  </section>;
}

function MoneyOut({ item }: { readonly item: LandingLocation }) {
  const out = item.money_out;
  if (out === null) return null;
  return <section id="out" className="ld-card" aria-labelledby={`out-${item.location_id}`} style={{ gap: 6 }}>
    <div className="ld-card__head"><h2 id={`out-${item.location_id}`}>Money out</h2><a href={`/vendors?location=${item.location_id}`}>Vendors ›</a></div>
    <div className="ld-figures">
      <span>{item.in_progress ? 'Payouts today' : `Payouts ${longDay(item.date)}`}<strong>{dollars(out.today_cents)}</strong>cash {roundDollars(out.today_cash_cents)} · check {roundDollars(out.today_check_cents)}</span>
      <span>This month<strong>{dollars(out.month_cents)}</strong>{monthShort(shift(`${item.date.slice(0, 7)}-01`, -1))}: {dollars(out.last_month_cents)}</span>
    </div>
    {out.top.length > 0 && <><p className="ld-sub">Top vendors this month</p>
      {out.top.map((vendor) => <div key={vendor.name} className="ld-vendor"><span>{vendor.name}</span><strong>{dollars(vendor.cents)}</strong></div>)}</>}
  </section>;
}

function OneLocation({ item, owner, version }: { readonly item: LandingLocation; readonly owner: boolean; readonly version: number }) {
  const missing = item.needs.filter((need) => need.tone === 'missing'), others = item.needs.filter((need) => need.tone !== 'missing');
  const gas = item.type === 'gas_station';
  const missingBox = missing.length > 0 && <section className="ld-miss" aria-labelledby={`miss-${item.location_id}`}>
    <h2 id={`miss-${item.location_id}`}>Missing from before</h2>
    {missing.map((need) => <a key={need.key} href={need.href}><span><strong>{need.label}</strong><br /><span>{need.detail}</span></span><b>Fix ›</b></a>)}
  </section>;
  const otherBox = others.length > 0 && <section className="ld-card ld-card--tight" aria-labelledby={`needs-${item.location_id}`}>
    <h2 id={`needs-${item.location_id}`}>Needs you</h2>{others.map((need) => <NeedRow key={need.key} need={need} place={null} wordy={false} />)}</section>;
  const noOperations = operationsHidden(item);
  const sales = gas && !noOperations && <SalesChart location={item.location_id} anchor={item.date} single full={false} heading="Sales" version={version} />;
  return <>
    <nav className="ld-jump" aria-label="Jump to">
      {!noOperations && <a href="#today">Today</a>}{!noOperations && <a href="#money">Over / short</a>}{gas && !noOperations && <><a href="#fuel">Fuel</a><a href="#sales">Sales</a></>}<a href="#people">People</a>{item.money_out !== null && <a href="#out">Money out</a>}
    </nav>
    <div className="ld-columns">
      <div className="ld-col">{missingBox}{otherBox}{item.auto_week !== null && <AutoWeekCard key={item.auto_week.week} locationId={item.location_id} locationName={item.name} week={item.auto_week} />}{noOperations ? <p className="ld-card ld-note" role="status">Entries, fuel and sales are not shown, because Daily operations is not open to you at this store. The owner can switch it on in People &amp; access.</p> : <TodayEntries item={item} />}<div className="ld-desktop-only ld-col"><Tanks item={item} /></div></div>
      <div className="ld-col">{!noOperations && <OverShort item={item} />}<div className="ld-phone-only ld-col"><Tanks item={item} anchor /></div>{sales}</div>
      <div className="ld-col"><People item={item} owner={owner} /><MoneyOut item={item} /></div>
    </div>
  </>;
}

/** A station always has a fuel answer; none means this person's Daily operations are off there (or it could not be read). */
const operationsHidden = (item: LandingLocation) => item.type === 'gas_station' && item.fuel === null;
/** Adds up what this person may see. Nothing to add is null (a dash), never a made-up zero. */
const sumKnown = (values: readonly (number | null | undefined)[]): number | null => {
  const known = values.filter((value): value is number => value !== null && value !== undefined);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
};

function AllLocations({ data, owner, version }: { readonly data: Data; readonly owner: boolean; readonly version: number }) {
  const needs = data.locations.flatMap((item) => item.needs.map((need) => ({ need, item })));
  const ordered = [...needs].sort((a, b) => ({ missing: 0, warning: 1, decision: 2 }[a.need.tone] - { missing: 0, warning: 1, decision: 2 }[b.need.tone]) || b.need.days - a.need.days);
  const gasIds = data.locations.filter((item) => item.type === 'gas_station' && !operationsHidden(item)).map((item) => item.location_id);
  const people = data.locations.map((item) => item.people).filter((item) => item !== null);
  const advancesLeft = data.locations.reduce((sum, item) => sum + (item.advances?.left_cents ?? 0), 0);
  const pay = sumKnown(data.locations.map((item) => item.pay?.earned_cents)), monthOut = sumKnown(data.locations.map((item) => item.money_out?.month_cents));
  const notIn = data.locations.filter((item) => (item.people?.not_in ?? 0) > 0);
  const pill = (item: LandingLocation) => {
    const missing = item.needs.filter((need) => need.tone === 'missing');
    if (missing.length === 0 && operationsHidden(item)) return <span className="ld-note">Not shown to you</span>;
    if (missing.length === 0) return <span className="ld-pill ld-pill--ok">All caught up</span>;
    const longest = Math.max(...missing.map((need) => need.days));
    return <span className="ld-pill ld-pill--missing">{missing.length === 1 && longest > 1 ? `${longest} days missing` : `${missing.length} missing`}</span>;
  };
  const needsList = <section id="needs" className="ld-card ld-card--tight" aria-labelledby="needs-h">
    <div className="ld-card__head"><h2 id="needs-h">Needs you</h2><span>Most urgent first</span></div>
    {ordered.length === 0 && <p className="ld-empty">Nothing needs you right now.</p>}
    {ordered.map(({ need, item }) => <NeedRow key={`${item.location_id}-${need.key}`} need={need} place={item.name} wordy={false} />)}
    <p className="ld-note" style={{ marginTop: 4 }}>{data.locations.some((item) => item.in_progress) ? 'Today is still in progress, so nothing from today is listed as missing. Anything not done by the cutoff shows here tomorrow.' : 'Days before today with work not done.'}</p>
  </section>;
  return <>
    {data.locations.map((item) => item.auto_week === null ? null : <AutoWeekCard key={`${item.location_id}:${item.auto_week.week}`} locationId={item.location_id} locationName={item.name} week={item.auto_week} />)}
    <div className="ld-split">
      {needsList}
      {gasIds.length > 0 ? <SalesChart location="all" anchor={data.date} single={false} full={false} heading="Sales · all stations" version={version} /> : <div />}
    </div>
    <h2 className="ld-phone-only" style={{ marginTop: 6 }}>Locations</h2>
    <div className="ld-phone-only ld-col">
      {data.locations.map((item) => <Link key={item.location_id} className="ld-place" href={`/?location=${item.location_id}`}>
        <div className="ld-place__top"><strong>{item.name}</strong>{pill(item)}</div>
        <div className="ld-stats">
          <span>{item.in_progress ? 'Today' : longDay(item.date)}<strong>{item.total === 0 ? '—' : `${item.done} of ${item.total}`}</strong></span>
          <span>{item.money_date === shift(item.today, -1) ? 'Yesterday ±' : `${longDay(item.money_date)} ±`}<strong className={tone(item.money?.total_cents ?? null)}>{signed(item.money?.total_cents ?? null)}</strong></span>
          <span>{item.in_progress ? 'Payouts today' : 'Payouts'}<strong>{item.money_out === null ? '—' : dollars(item.money_out.today_cents)}</strong></span>
        </div>
        {item.type === 'restaurant' && <span className="ld-note">More for restaurants arrives with the restaurant pages.</span>}
        <span className="ld-place__go">Open {item.name} ›</span>
      </Link>)}
    </div>
    <section className="ld-card ld-desktop-only" aria-labelledby="places-h">
      <h2 id="places-h">Locations</h2>
      <div className="ld-table-wrap"><table className="ld-table">
        <thead><tr><th scope="col">Location</th><th scope="col">Today</th><th scope="col">Missing</th><th scope="col" className="ld-num">Yesterday ±</th><th scope="col" className="ld-num">Gallons yesterday</th>
          <th scope="col" className="ld-num">Payouts today</th><th scope="col" className="ld-num">Clocked in</th><th scope="col" className="ld-num">Hours this week</th><th scope="col"><span className="visually-hidden">Open</span></th></tr></thead>
        <tbody>{data.locations.map((item) => <tr key={item.location_id}>
          <th scope="row">{item.name}</th><td>{item.total === 0 ? '—' : `${item.done} of ${item.total}`}</td><td>{pill(item)}</td>
          <td className={`ld-num ${tone(item.money?.total_cents ?? null) ?? ''}`} style={{ fontWeight: 700 }}>{signed(item.money?.total_cents ?? null)}</td>
          <td className="ld-num">{item.fuel?.sold_gallons == null ? '—' : gallons(item.fuel.sold_gallons)}</td>
          <td className="ld-num">{item.money_out === null ? '—' : dollars(item.money_out.today_cents)}</td>
          <td className="ld-num">{item.people?.clocked_in ?? '—'}</td>
          <td className="ld-num">{item.people === null ? '—' : `${hours(item.people.worked_seconds)} / ${hours(item.people.planned_seconds)}`}</td>
          <td className="ld-num"><Link href={`/?location=${item.location_id}`} style={{ fontWeight: 600 }}>Open ›</Link></td>
        </tr>)}</tbody>
      </table></div>
    </section>
    <section className="ld-card ld-phone-only" aria-labelledby="team-h">
      <h2 id="team-h">People and money</h2>
      <div className="ld-figures ld-figures--big">
        <span>Clocked in now<strong>{people.length === 0 ? '—' : people.reduce((sum, item) => sum + item.clocked_in, 0)}</strong>{people.length === 0 ? '' : notIn.length > 0 ? `${notIn.reduce((sum, item) => sum + (item.people?.not_in ?? 0), 0)} not in (${notIn.map((item) => item.name).join(', ')})` : 'everyone on time'}</span>
        <span>Hours this week<strong>{people.length === 0 ? '—' : `${hours(people.reduce((sum, item) => sum + item.worked_seconds, 0))} / ${hours(people.reduce((sum, item) => sum + item.planned_seconds, 0))}`}</strong>recorded / scheduled</span>
        <span>Pay this period<strong>{pay === null ? '—' : roundDollars(pay)}</strong>{pay === null ? '' : 'so far'}</span>
        {owner && <span>Advances not paid back<strong>{roundDollars(advancesLeft)}</strong></span>}
        <span className="ld-figures__line"><span>Vendor payouts this month</span><strong>{monthOut === null ? '—' : dollars(monthOut)}</strong></span>
      </div>
    </section>
  </>;
}

export function LandingPage(props: Props) {
  const router = useRouter();
  const [date, setDate] = useState(props.initialDate), [data, setData] = useState<Data | null>(null), [problem, setProblem] = useState<string | null>(null);
  const [mode, setMode] = useState<DayMode>('today');
  const [attempt, setAttempt] = useState(0);
  /** Nothing this page shows is open to this manager here: said plainly, not as a fault to try again. */
  const [closed, setClosed] = useState(false);
  // Each finished overview load: the sales chart and the owner queue reload with it (audit UXN-03).
  const [version, setVersion] = useState(0), [checkedAt, setCheckedAt] = useState(0);
  // PR 8: ask for the chart now, alongside the overview (the chart picks it up when it appears).
  useEffect(() => { prefetchSales(props.selection, date, props.selection !== 'all'); }, [props.selection, date]);
  const lastLoad = useRef(0);
  useEffect(() => {
    let live = true;
    lastLoad.current = Date.now();
    void apiGet<Data>(`/api/v1/landing?${new URLSearchParams({ location: props.selection, date })}`)
      .then((value) => {
        // A response for an earlier choice of day or place is dropped (the effect for it was cleaned up).
        if (!live) return;
        const serverToday = value.locations[0]?.today;
        // Today and Yesterday move with the business date at the cutoff; a picked day stays.
        if (serverToday !== undefined && mode !== 'pick') {
          const wanted = mode === 'today' ? serverToday : shift(serverToday, -1);
          if (wanted !== date) { setDate(wanted); return; }
        }
        setData(value); setProblem(null); setClosed(false); setCheckedAt(Date.now()); setVersion((n) => n + 1);
      })
      .catch((error: unknown) => {
        if (!live) return;
        if (error instanceof ApiRequestError && error.code === 'NOTHING_OPEN') { setData(null); setCheckedAt(0); setProblem(null); setClosed(true); return; }
        // Post-#227 audit F10: access removed or the role changed (401/403/404): clear every figure and redraw the page
        // for the person's current access. Other failures keep the last figures with the time they were checked.
        if (authorityLost(error)) { setData(null); setCheckedAt(0); setProblem('Your access changed. The overview was cleared.'); router.refresh(); return; }
        setProblem('The overview is unavailable right now.');
      });
    return () => { live = false; };
    // mode is read when the load finishes; changing it always changes the date or keeps the same day.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.selection, date, attempt]);
  // Codex DASH-05 and audit UXN-03: the page's one refresh signal. A save (here or in another tab) and back/forward
  // reload at once; coming back to the tab reloads if the last load is 15 s old; the 30 s timer reloads every 2 minutes,
  // which also moves Today forward at the cutoff.
  const signal = useRefreshSignal();
  const seen = useRef(signal.tick);
  useEffect(() => {
    if (signal.tick === seen.current) return;
    seen.current = signal.tick;
    if (document.visibilityState !== 'visible') return;
    const age = Date.now() - lastLoad.current;
    const due = signal.reason === 'mutation' || signal.reason === 'history' || signal.reason === 'manual'
      || (signal.reason === 'return' && age >= 15_000) || (signal.reason === 'interval' && age >= 120_000);
    if (due) setAttempt((value) => value + 1);
  }, [signal]);
  const onDay = (next: DayMode, day: string) => { setMode(next); setDate(day); };
  const all = props.selection === 'all';
  const item = !all ? data?.locations[0] ?? null : null;
  const today = data?.locations[0]?.today ?? props.initialDate;
  const loaded = data !== null && data.date === date;
  const totalNeeds = data?.locations.reduce((sum, place) => sum + place.needs.length, 0) ?? 0;
  const moneyTotals = (data?.locations ?? []).map((place) => place.money?.total_cents ?? null).filter((value): value is number => value !== null);
  const dayTotal = moneyTotals.length === 0 ? null : moneyTotals.reduce((a, b) => a + b, 0);
  const done = data?.locations.reduce((sum, place) => sum + place.done, 0) ?? 0, total = data?.locations.reduce((sum, place) => sum + place.total, 0) ?? 0;
  const gallonsSold = (data?.locations ?? []).map((place) => place.fuel?.sold_gallons ?? null).filter((value): value is number => value !== null);
  const pay = sumKnown((data?.locations ?? []).map((place) => place.pay?.earned_cents));
  const firstName = props.userName.trim().split(/\s+/u)[0] ?? '';
  const hello = useGreeting();
  const moneyLabel = date >= today ? 'Yesterday ±' : `${longDay(date)} ±`;

  return <div className="ld">
    <div className="ld-top">
      <div className="ld-head">
        {!all && props.canPickAll && <Link className="ld-back" href="/?location=all">‹ All locations</Link>}
        <p className="ld-eyebrow">{longDay(date)}{hello ? ` · ${hello}${props.owner || !firstName ? '' : `, ${firstName}`}` : ''}</p>
        <h1>{all ? 'Your business today' : item?.name ?? props.locations.find((place) => place.id === props.selection)?.name ?? 'Your location'}</h1>
      </div>
      <Pickers props={props} date={date} today={today} mode={mode} onDay={onDay} />
    </div>
    <MessagesHomeCard selection={props.selection} />
    {problem !== null && <p className="module-message module-message--error" role="alert">{problem}{loaded && checkedAt > 0 ? ` Showing what was checked at ${checkedClock(checkedAt)}.` : ''} <button type="button" className="module-button module-button--secondary" onClick={() => setAttempt((value) => value + 1)}>Try again</button></p>}
    {closed && <p role="status" className="ld-card ld-note">Nothing on this page is open to you at this store. The owner can change that in People &amp; access.</p>}
    {!loaded && !closed && problem === null && <p role="status" className="ld-note">Loading your overview…</p>}
    {loaded && data.unavailable > 0 && <p className="ld-note" role="status">{data.unavailable} location{data.unavailable === 1 ? ' is' : 's are'} unavailable right now.</p>}
    {loaded && all && <>
      <div className="ld-tiles">
        <a className="ld-tile ld-tile--dark" href="#needs"><span>Needs you</span><strong>{totalNeeds}</strong></a>
        <div className="ld-tile"><span>{moneyLabel}</span><strong className={tone(dayTotal)}>{signed(dayTotal)}</strong></div>
        <div className="ld-tile"><span>{date >= today ? 'Today' : 'Entries'}</span><strong>{done} of {total}</strong>{date >= today && <small>in progress</small>}</div>
        <div className="ld-tile ld-tile--wide"><span>Gallons {date >= today ? 'yesterday' : 'that day'}</span><strong>{gallonsSold.length === 0 ? '—' : gallons(gallonsSold.reduce((a, b) => a + b, 0))}</strong><small>{gallonsSold.length} station{gallonsSold.length === 1 ? '' : 's'}</small></div>
        <div className="ld-tile ld-tile--wide"><span>Pay this period</span><strong>{pay === null ? '—' : roundDollars(pay)}</strong>{pay !== null && <small>so far</small>}</div>
      </div>
      <AllLocations data={data} owner={props.owner} version={version} />
    </>}
    {/* A manager on a shift sees their own tasks apart from the team's (Codex DASH-01). */}
    {!all && <MyWorkCard key={props.selection} locationId={props.selection} heading="My work · your shift" hideWhenEmpty />}
    {loaded && !all && item !== null && <OneLocation item={item} owner={props.owner} version={version} />}
    {props.owner && <OwnerConfirmationQueue version={version} />}
    {loaded && checkedAt > 0 && <p className="ld-note" role="status" aria-live="polite">Checked {checkedClock(checkedAt)} · updates after each save and when you come back. <button type="button" className="text-link" onClick={refreshAll}>Refresh now</button></p>}
  </div>;
}
