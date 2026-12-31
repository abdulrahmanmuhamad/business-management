'use client';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { KeptForm, KeptNotice, forgetKept, finalizationUnconfirmed, useKeptState, usePendingFinalization } from '../form-session';
import type { CalendarConflict, CalendarList, CalendarListDay, CalendarListShift, CalendarSpot, PublishCalendarResult, ShiftSplit } from '@bm/database';
import { apiGet, apiSend, idempotencyKey, type ApiRecord } from '../module-client-utils';
import '../virtual/virtual.css';
import { useDiscovery } from '../discovery-client';
import { calendarLabel, moveDate } from '../../lib/employee-presentation';
import {
  clockLabel, copyPlan, draftSpots, dutiesText, hoursLabel, initials, isMissing, minutesBetween, missingCount, shiftBounds, shiftMonth, shiftSpan,
  shortSpan, timeInShift, visibleRange, type CalendarViewMode
} from '../../lib/shift-calendar-view';
import './schedule.css';

type View = CalendarViewMode;
type Mode = 'shift' | 'person';
interface Selection { readonly date: string; readonly position: number; readonly spot: number }
type Notice = { readonly tone: 'idle' | 'success' | 'error'; readonly message: string };
interface GuestDay { readonly pass_id: string; readonly name: string; readonly date: string; readonly start: string | null; readonly end: string | null }

const conflictText: Record<CalendarConflict['kind'], string> = {
  other_shift: 'already works another shift that overlaps',
  other_location: 'already works at another location at the same time',
  coverage: 'is already covering this time',
  same_publication: 'is placed twice in this publication'
};
const longDay = (date: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(`${date}T12:00:00Z`));
const weekday = (date: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' }).format(new Date(`${date}T12:00:00Z`));
const dayNumber = (date: string) => String(Number(date.slice(8, 10)));
const clock12 = (time: string | null) => time === null ? '' : clockLabel(time.slice(0, 5));

/** Initial Day view on a phone, Week view on a wider screen (owner, 18 Dec 2026: the canvas). */
function startView(): View {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 47.99rem)').matches ? 'day' : 'week';
}

export function ShiftCalendar({ locationId, timezone, initialDate, locationName, onCoverShift, onChangeShift }: {
  readonly locationId: string; readonly timezone: string; readonly initialDate: string; readonly locationName: string;
  /** Opens "Add extra help" for a shift's exact local interval ("YYYY-MM-DDTHH:mm"). */
  readonly onCoverShift?: (interval: { readonly start: string; readonly end: string }) => void;
  /** Opens "Change this shift" for a shift that has started. */
  readonly onChangeShift?: (assignmentId: string, date: string) => void;
}) {
  const endpoint = `/api/v1/locations/${locationId}`;
  const [view, setView] = useState<View>('week');
  const [mode, setMode] = useState<Mode>('shift');
  const [anchor, setAnchor] = useState(initialDate);
  const [data, setData] = useState<CalendarList | null>(null);
  const [guests, setGuests] = useState<readonly GuestDay[]>([]);
  const [notice, setNotice] = useState<Notice>({ tone: 'idle', message: '' });
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [choice, setChoice] = useState('');
  const [needed, setNeeded] = useState('');
  const [needReason, setNeedReason] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);
  const [splitting, setSplitting] = useState(false);
  const [review, setReview] = useState<{ readonly conflicts: readonly CalendarConflict[]; readonly items: readonly Selection[] | null } | null>(null);
  const people = useDiscovery(`${endpoint}/discovery`, 'schedule_person', 50);
  const range = useMemo(() => visibleRange(view, anchor), [view, anchor]);
  useEffect(() => { const first = window.setTimeout(() => setView(startView()), 0); return () => window.clearTimeout(first); }, []);

  const [tick, setTick] = useState(0);
  const load = useCallback(async () => { setTick((value) => value + 1); }, []);
  useEffect(() => {
    let current = true;
    apiGet<CalendarList>(`${endpoint}/calendar?from=${range.from}&through=${range.through}`)
      .then((result) => { if (current) setData(result); })
      .catch((error: unknown) => {
        if (!current) return;
        setData(null);
        setNotice({ tone: 'error', message: error instanceof Error ? error.message : 'The calendar could not be loaded.' });
      });
    apiGet<{ items: GuestDay[] }>(`${endpoint}/guests/schedule?from=${range.from}&through=${range.through}`)
      .then((value) => { if (current) setGuests(value.items); }).catch(() => { if (current) setGuests([]); });
    return () => { current = false; };
  }, [endpoint, range.from, range.through, tick]);

  const label = useCallback((assignmentId: string | null | undefined, fallback?: string | null) => {
    if (!assignmentId) return '';
    const person = people.items.find((item: ApiRecord) => item.employee_location_id === assignmentId);
    // A spot whose work record has ended is not in the active people list: the server sends the name (owner, 13 Nov 2026).
    return typeof person?.label === 'string' ? person.label : fallback ?? `Employee ${assignmentId.slice(0, 8)}`;
  }, [people.items]);

  /** Works without using the app (owner, 31 Dec 2026). */
  const isVirtual = (assignmentId: string | null | undefined) => assignmentId != null && assignmentId !== '' && people.items.some((item: ApiRecord) => item.employee_location_id === assignmentId && item.virtual === true);
  const inSpot = (spot: CalendarSpot) => spot.draft?.action === 'assign' ? spot.draft.employee_location_assignment_id : spot.draft?.action === 'clear' ? null : spot.published?.employee_location_assignment_id;
  const canEdit = data?.can_edit === true;
  const canPublish = data?.can_publish === true;
  const today = data?.today ?? '';
  // Shifts that have started cannot be removed; the server refuses them too.
  const [nowLocal] = useState(() => new Date().toLocaleString('sv-SE', { timeZone: timezone, hour12: false }).replace(' ', 'T').slice(0, 16));
  const slot = useMemo(() => {
    if (!data || !selected) return null;
    const day = data.days.find((item) => item.local_date === selected.date);
    const shift = day?.shifts.find((item) => item.position === selected.position);
    const spot = shift?.spots.find((item) => item.spot === selected.spot);
    return day && shift && spot ? { day, shift, spot } : null;
  }, [data, selected]);
  const readOnly = !canEdit || slot === null || slot.shift.locked || slot.day.local_date < today;
  const split: ShiftSplit | null = slot?.spot.published?.split ?? null;
  // FX-06: the chosen spot, the person picked for it and the day's people-needed change are kept per location in this app
  // session until saved (a saved draft or need clears them; a refresh that matches them forgets them); Discard puts back what
  // is saved.
  const savedSpot = { anchor, view, selected, choice: slot ? slot.spot.draft?.employee_location_assignment_id ?? slot.spot.published?.employee_location_assignment_id ?? '' : '',
    needed: slot ? String(slot.shift.staff_needed) : '', needReason: slot ? slot.shift.override_reason ?? '' : '' };
  const keptSpot = useKeptState({ kind: 'schedule.spot', path: endpoint, label: 'Schedule spot', ready: data !== null && canEdit,
    value: { anchor, view, selected, choice: selected ? choice : '', needed: selected ? needed : '', needReason: selected ? needReason : '' }, initial: savedSpot,
    restore: (value) => { setAnchor(value.anchor); setView(value.view); setSelected(value.selected); setChoice(value.choice); setNeeded(value.needed); setNeedReason(value.needReason); } });

  function choose(next: Selection | null) {
    setSelected(next); setRemoving(null); setSplitting(false);
    if (next === null) return;
    const shift = data?.days.find((d) => d.local_date === next.date)?.shifts.find((s) => s.position === next.position);
    const spot = shift?.spots.find((s) => s.spot === next.spot);
    setChoice(spot?.draft?.employee_location_assignment_id ?? spot?.published?.employee_location_assignment_id ?? '');
    setNeeded(String(shift?.staff_needed ?? ''));
    setNeedReason(shift?.override_reason ?? '');
    setNotice({ tone: 'idle', message: '' });
  }

  async function run(action: () => Promise<string>) {
    setBusy(true);
    try { const message = await action(); if (message !== '') setNotice({ tone: 'success', message }); await load(); }
    catch (error) { setNotice({ tone: 'error', message: error instanceof Error ? error.message : 'That did not work.' }); }
    finally { setBusy(false); }
  }

  const draftBody = (assignmentId: string | null) => selected && ({ date: selected.date, position: selected.position, spot: selected.spot, employee_location_assignment_id: assignmentId });
  const saveDraft = (assignmentId: string | null) => run(async () => {
    await apiSend(`${endpoint}/calendar-drafts`, 'PUT', draftBody(assignmentId), idempotencyKey('calendar-draft'));
    keptSpot.confirmSaved();
    return assignmentId === null ? 'Spot cleared as a draft. Publish to make it live.' : 'Draft saved. Publish to make it live.';
  });
  const discardSpot = () => selected && run(async () => {
    await apiSend(`${endpoint}/calendar-drafts-discard`, 'POST', { from: selected.date, through: selected.date, position: selected.position, spot: selected.spot }, idempotencyKey('calendar-discard'));
    setChoice(slot?.spot.published?.employee_location_assignment_id ?? '');
    return 'Draft removed.';
  });

  async function publish(items: readonly Selection[] | null, acknowledge: boolean) {
    setBusy(true);
    try {
      const body = { items: items === null ? null : items.map(({ date, position, spot }) => ({ date, position, spot })), acknowledge_overlaps: acknowledge };
      const result = await apiSend<PublishCalendarResult>(`${endpoint}/calendar-publish`, 'POST', body, idempotencyKey('calendar-publish'));
      if (result.status === 'review_required') { setReview({ conflicts: result.conflicts, items }); return; }
      setReview(null);
      setNotice({ tone: 'success', message: `Published: ${result.assigned} placed, ${result.cleared} removed, ${result.carried} unchanged.${result.dropped > 0
        ? ` ${result.dropped} old draft${result.dropped === 1 ? '' : 's'} cleared: the shift has passed or the person is no longer active here.` : ''}` });
      await load();
    } catch (error) {
      setNotice({ tone: 'error', message: error instanceof Error ? error.message : 'Publishing failed.' });
    } finally { setBusy(false); }
  }
  async function publishSpot() {
    if (!selected) return;
    setBusy(true);
    try {
      await apiSend(`${endpoint}/calendar-drafts`, 'PUT', draftBody(choice), idempotencyKey('calendar-draft'));
    } catch (error) {
      setNotice({ tone: 'error', message: error instanceof Error ? error.message : 'The draft could not be saved.' });
      setBusy(false);
      return;
    }
    setBusy(false);
    keptSpot.confirmSaved();
    await publish([selected], false);
  }

  const changeNeed = (staffNeeded: number | null) => selected && run(async () => {
    await apiSend(`${endpoint}/calendar-day-needs`, 'PUT', { date: selected.date, position: selected.position, staff_needed: staffNeeded, reason: staffNeeded === null || needReason.trim() === '' ? null : needReason.trim() }, idempotencyKey('calendar-need'));
    keptSpot.confirmSaved();
    return staffNeeded === null ? 'Back to the usual number of people for this shift.' : `This shift needs ${staffNeeded} ${staffNeeded === 1 ? 'person' : 'people'} on that day.`;
  });

  const undoSplit = (target: ShiftSplit) => run(async () => {
    await apiSend(`${endpoint}/shift-split-undo`, 'POST', { split_id: target.split_id, expected_version: target.version }, idempotencyKey('shift-split-undo'));
    return 'Split undone. The shift is one shift again.';
  });

  const title = view === 'month'
    ? new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(new Date(`${anchor.slice(0, 7)}-01T00:00:00Z`))
    : view === 'day' ? longDay(anchor) : `${calendarLabel(range.from)} – ${calendarLabel(range.through)}`;
  const move = (delta: number) => setAnchor(view === 'week' ? moveDate(anchor, 7 * delta) : view === 'day' ? moveDate(anchor, delta) : shiftMonth(anchor, delta));
  const draftCount = data?.draft_count ?? 0;
  const anchorDay = data?.days.find((day) => day.local_date === anchor) ?? null;
  const weekDays = useMemo(() => data?.days.filter((day) => day.local_date >= range.from && day.local_date <= range.through) ?? [], [data, range.from, range.through]);

  const spotName = (spot: CalendarSpot) => spot.draft?.action === 'assign' ? label(spot.draft.employee_location_assignment_id)
    : spot.draft?.action === 'clear' ? '' : label(spot.published?.employee_location_assignment_id, spot.published?.person);
  const cover = (target: ShiftSplit | null | undefined) => target?.parts.find((part) => part.role === 'cover') ?? null;
  const splitLine = (target: ShiftSplit) => { const c = cover(target); return c ? `${c.person ?? 'Someone'} covers ${clockLabel(c.local_start)} – ${clockLabel(c.local_end)}` : 'Split'; };

  function chip(day: CalendarListDay, shift: CalendarListShift, spot: CalendarSpot) {
    const name = spotName(spot);
    const active = selected?.date === day.local_date && selected.position === shift.position && selected.spot === spot.spot;
    const past = day.local_date < today;
    const state = spot.draft ? 'draft' : isMissing(spot) ? 'missing' : spot.published?.split ? 'split' : past ? 'past' : 'live';
    const sub = spot.draft ? 'Draft' : spot.published?.split ? splitLine(spot.published.split).replace(' covers ', ' ') : '';
    return <button key={spot.spot} type="button" className={`shift-spot shift-spot--${state}${active ? ' shift-spot--active' : ''}${spot.draft ? ' shift-spot--draft' : ''}${isMissing(spot) ? ' shift-spot--missing' : ''}`}
      aria-pressed={active} aria-label={`${calendarLabel(day.local_date, true)}, ${shift.label}, spot ${spot.spot}: ${name || 'missing'}${spot.draft ? ', draft' : ''}`}
      onClick={() => choose({ date: day.local_date, position: shift.position, spot: spot.spot })}>
      <span>{name !== '' ? name : spot.draft?.action === 'clear' ? 'Removing' : 'Open spot'}</span>
      {isVirtual(inSpot(spot)) ? <span className="ve-tag" style={{ alignSelf: 'flex-start' }}>Virtual</span> : null}
      {sub !== '' ? <small>{sub}</small> : null}
    </button>;
  }

  function dayRow(day: CalendarListDay, shift: CalendarListShift, spot: CalendarSpot) {
    const name = spotName(spot);
    const missing = isMissing(spot);
    return <button key={spot.spot} type="button" className={`sched-row${missing ? ' sched-row--open' : ''}`}
      aria-label={`${calendarLabel(day.local_date, true)}, ${shift.label}, spot ${spot.spot}: ${name || 'missing'}${spot.draft ? ', draft' : ''}`}
      onClick={() => choose({ date: day.local_date, position: shift.position, spot: spot.spot })}>
      {missing ? <span className="sched-avatar sched-avatar--open" aria-hidden="true">+</span> : <span className="sched-avatar" aria-hidden="true">{initials(name)}</span>}
      <span className="sched-row__text"><strong>{missing ? (spot.draft?.action === 'clear' ? 'Removing' : 'Open spot') : name}</strong>
        {spot.published?.split && !spot.draft ? <small>Split · {splitLine(spot.published.split)}</small> : null}</span>
      {isVirtual(inSpot(spot)) ? <span className="ve-tag">Virtual</span> : null}
      {spot.draft ? <span className="sched-badge sched-badge--draft">Draft</span> : spot.published?.split ? <span className="sched-badge sched-badge--split">Split</span> : null}
    </button>;
  }

  const filled = (shift: CalendarListShift) => shift.spots.filter((spot) => !isMissing(spot) && !spot.beyond_needed).length;
  const dayGuests = (date: string) => guests.filter((guest) => guest.date === date);

  /** People by week day, from the calendar itself (published spots and split parts). */
  const byPerson = useMemo(() => {
    const rows = new Map<string, { name: string; minutes: number; cells: Map<string, PersonCell[]> }>();
    function add(relation: string, name: string, date: string, text: string, kind: string, minutes = 0, removable?: PersonCell['removable']) {
      const row = rows.get(relation);
      const cells = new Map(row?.cells ?? []);
      cells.set(date, [...(cells.get(date) ?? []), { text, kind, ...(removable ? { removable } : {}) }]);
      rows.set(relation, { name: row?.name ?? name, minutes: (row?.minutes ?? 0) + (kind === 'draft' ? 0 : minutes), cells });
    }
    for (const day of weekDays) for (const shift of day.shifts) for (const spot of shift.spots) {
      const published = spot.published;
      if (spot.draft?.action === 'assign' && spot.draft.employee_location_assignment_id) add(spot.draft.employee_location_assignment_id, label(spot.draft.employee_location_assignment_id), day.local_date, `${shift.label} · draft`, 'draft');
      else if (published?.split) for (const part of published.split.parts) add(part.employee_location_assignment_id, part.person ?? label(part.employee_location_assignment_id),
        day.local_date, part.role === 'cover' ? `Covers ${clockLabel(part.local_start)}–${clockLabel(part.local_end)}` : `${clockLabel(part.local_start)}–${clockLabel(part.local_end)}`, part.role === 'cover' ? 'cover' : 'split', minutesBetween(part.local_start, part.local_end));
      else if (published && spot.draft?.action !== 'clear') add(published.employee_location_assignment_id, label(published.employee_location_assignment_id, published.person), day.local_date, `${shift.label} ${shortSpan(shift)}`, shift.label.toLowerCase().includes('night') ? 'night' : 'day', minutesBetween(shiftBounds(day.local_date, shift).start, shiftBounds(day.local_date, shift).end),
        { assignmentId: published.assignment_id, version: published.version ?? 1, locked: shift.locked === true });
    }
    for (const day of weekDays) for (const item of day.unmanaged) add(item.employee_location_assignment_id, label(item.employee_location_assignment_id, item.person), day.local_date,
      `${clockLabel(item.local_start)}–${clockLabel(item.local_end)}${item.local_end.slice(0, 10) > item.local_start.slice(0, 10) ? ' · Overnight' : ''}`, 'outside', minutesBetween(item.local_start, item.local_end),
      { assignmentId: item.assignment_id, version: item.version ?? 1, locked: item.local_start.slice(0, 16) <= nowLocal });
    for (const guest of guests) if (guest.date >= range.from && guest.date <= range.through)
      add(`guest:${guest.pass_id}`, `${guest.name} · guest`, guest.date, guest.start && guest.end ? `${clock12(guest.start)}–${clock12(guest.end)}` : 'Whole day', 'cover', guest.start && guest.end ? minutesBetween(`${guest.date}T${guest.start.slice(0, 5)}`, `${guest.date}T${guest.end.slice(0, 5)}`) : 0);
    return [...rows.entries()].map(([id, row]) => ({ id, ...row })).sort((a, b) => a.name.localeCompare(b.name));
  }, [weekDays, guests, label, range.from, range.through, nowLocal]);

  const panel = slot === null ? null : <div className="sched-panel-body">
    <div className="sched-panel__head">
      <div><p className="sched-muted">{longDay(slot.day.local_date)} · {slot.shift.label} · spot {slot.spot.spot}</p>
        <h2>{shiftSpan(slot.shift)}</h2>
        <p className="sched-muted">Report duties: {dutiesText(slot.shift.duties)}</p></div>
      <button type="button" className="sched-icon-button" aria-label="Close" onClick={() => choose(null)}>✕</button>
    </div>
    <KeptNotice session={keptSpot} />
    {isMissing(slot.spot) && !slot.spot.draft ? <p className="sched-callout sched-callout--warning">Open spot. Pick who works it.</p> : null}
    {split ? <div className="sched-split-box">
      <div className="sched-split-bar" aria-hidden="true">{split.parts.map((part) => <span key={part.assignment_id} className={`sched-split-bar__${part.role}`}
        style={{ flexGrow: minutesBetween(part.local_start, part.local_end) }}>{part.person ?? ''}</span>)}</div>
      <ul className="sched-split-list">{split.parts.map((part) => <li key={part.assignment_id} className={part.role === 'cover' ? 'sched-split-list__cover' : ''}>
        <span>{part.person ?? 'Someone'}{part.role === 'cover' ? ' covers' : ''}</span><span>{clockLabel(part.local_start)} – {clockLabel(part.local_end)} · {hoursLabel(minutesBetween(part.local_start, part.local_end))}</span></li>)}</ul>
      <p className="sched-muted">“{split.reason}”</p>
      {canPublish && !readOnly ? <button type="button" className="sched-button sched-button--danger" disabled={busy} onClick={() => void undoSplit(split)}>Undo split</button> : null}
    </div> : null}
    {readOnly
      ? <>
        <p className="sched-muted">Live: {slot.spot.published ? label(slot.spot.published.employee_location_assignment_id, slot.spot.published.person) : 'nobody'}</p>
        <p className="sched-callout">{!canEdit ? 'You can view this calendar but not change it.' : 'This shift has started or passed, so it can no longer be changed here.'}</p>
        {canEdit && slot.spot.published && onChangeShift && slot.day.local_date >= moveDate(today, -1)
          ? <button type="button" className="sched-button" onClick={() => onChangeShift(slot.spot.published?.assignment_id ?? '', slot.day.local_date)}>Change this shift</button> : null}
      </>
      : !split ? <>
        <div className="sched-live-box">
          <div className="sched-live-box__head"><span className="sched-muted">Live now</span>
            {slot.spot.published ? <span className="sched-badge sched-badge--ok">Published</span> : <span className="sched-badge sched-badge--open">Nobody yet</span>}</div>
          {slot.spot.draft ? <p className="sched-muted">Draft: {slot.spot.draft.action === 'clear' ? 'remove this person' : label(slot.spot.draft.employee_location_assignment_id)}</p> : null}
          <label className="sched-field"><span>Who works this spot</span>
            <select value={choice} onChange={(event) => setChoice(event.target.value)}>
              <option value="">Choose someone…</option>
              {people.items.map((item: ApiRecord) => <option key={String(item.id)} value={String(item.employee_location_id)}>{String(item.label ?? 'Employee')}{item.virtual === true ? ' (Virtual)' : ''}</option>)}
            </select></label>
          {isVirtual(choice) ? <p className="ve-info">No clock-in needed. The whole shift is counted when it ends.</p> : null}
          {people.hasMore ? <button type="button" className="sched-link" onClick={people.loadMore}>Load more people</button> : null}
          <div className="sched-two">
            <button type="button" className="sched-button sched-button--secondary" disabled={busy || choice === ''} onClick={() => void saveDraft(choice)}>Save as draft</button>
            {canPublish ? <button type="button" className="sched-button" disabled={busy || choice === ''} onClick={() => void publishSpot()}>Publish now</button> : null}
          </div>
          {slot.spot.draft ? <button type="button" className="sched-link" disabled={busy} onClick={() => void discardSpot()}>Discard draft</button> : null}
        </div>
        <div className="sched-actions">
          {canPublish && slot.spot.published && !slot.spot.draft ? <button type="button" className="sched-action" onClick={() => setSplitting(true)}>
            <strong>Split this shift</strong><small>Someone covers the start, middle or end</small></button> : null}
          {onCoverShift ? <button type="button" className="sched-action" onClick={() => onCoverShift(shiftBounds(slot.day.local_date, slot.shift))}>
            <strong>Add extra help</strong><small>One more person for part of the day, nobody replaced</small></button> : null}
          {slot.spot.published && !slot.spot.draft && canPublish ? <RemoveShift key={slot.spot.published.assignment_id} locationId={locationId} assignmentId={slot.spot.published.assignment_id}
            version={slot.spot.published.version ?? 1} open={removing === slot.spot.published.assignment_id} onOpen={(open) => setRemoving(open ? slot.spot.published?.assignment_id ?? null : null)}
            onRemoved={async () => { setRemoving(null); setNotice({ tone: 'success', message: 'Removed. The spot is open.' }); await load(); }} /> : null}
        </div>
      </> : null}
    {!readOnly ? <div className="sched-need">
      <div><strong>People needed this day</strong><small>{slot.shift.overridden ? `Changed from ${slot.shift.default_staff_needed} for this day` : `Usual for ${slot.shift.label}: ${slot.shift.default_staff_needed}`}</small></div>
      <div className="sched-stepper">
        <button type="button" aria-label="One fewer" disabled={busy || Number(needed) <= 0} onClick={() => setNeeded(String(Math.max(0, Number(needed) - 1)))}>−</button>
        <label className="sched-visually-hidden" htmlFor={`need-${slot.day.local_date}-${slot.shift.position}`}>People needed</label>
        <input id={`need-${slot.day.local_date}-${slot.shift.position}`} type="number" min={0} max={20} inputMode="numeric" value={needed} onChange={(event) => setNeeded(event.target.value)} />
        <button type="button" aria-label="One more" disabled={busy || Number(needed) >= 20} onClick={() => setNeeded(String(Math.min(20, Number(needed) + 1)))}>+</button>
      </div>
    </div> : null}
    {!readOnly && (needed !== String(slot.shift.staff_needed) || slot.shift.overridden) ? <label className="sched-field"><span>Reason (optional)</span>
      <input type="text" maxLength={200} value={needReason} onChange={(event) => setNeedReason(event.target.value)} placeholder="Inventory day" /></label> : null}
    {!readOnly && (needed !== String(slot.shift.staff_needed) || slot.shift.overridden) ? <div className="sched-two">
      <button type="button" className="sched-button sched-button--secondary" disabled={busy || !/^\d{1,2}$/u.test(needed) || Number(needed) > 20 || Number(needed) === slot.shift.staff_needed} onClick={() => void changeNeed(Number(needed))}>Change for this day</button>
      {slot.shift.overridden ? <button type="button" className="sched-button sched-button--secondary" disabled={busy} onClick={() => void changeNeed(null)}>Use the usual number</button> : null}
    </div> : null}
    {!readOnly && !split ? <p className="sched-callout sched-callout--note">Once a shift has started, this shows <strong>Change this shift</strong> instead, for a different person or new times.</p> : null}
  </div>;

  return <section className="sched-calendar" aria-labelledby="shift-calendar-heading">
    <h2 id="shift-calendar-heading" className="sched-visually-hidden">Shift calendar</h2>
    <p className="sched-visually-hidden">{locationName} · {timezone}</p>
    <div className="sched-toolbar">
      <div className="sched-toolbar__nav">
        <button type="button" className="sched-square" aria-label={view === 'day' ? 'Previous day' : view === 'week' ? 'Previous week' : 'Previous month'} onClick={() => move(-1)}>‹</button>
        <strong aria-live="polite">{title}</strong>
        <button type="button" className="sched-square" aria-label={view === 'day' ? 'Next day' : view === 'week' ? 'Next week' : 'Next month'} onClick={() => move(1)}>›</button>
        <button type="button" className="sched-chip-button" onClick={() => setAnchor(today || initialDate)}>Today</button>
      </div>
      <div className="sched-segment" role="group" aria-label="Calendar view">
        {(['day', 'week', 'month'] as const).map((item) => <button key={item} type="button" aria-pressed={view === item} onClick={() => { setView(item); if (item === 'month') { setMode('shift'); choose(null); } }}>
          {item === 'day' ? 'Day' : item === 'week' ? 'Week' : 'Month'}</button>)}
      </div>
      {view === 'week' ? <div className="sched-segment" role="group" aria-label="Show">
        <button type="button" aria-pressed={mode === 'shift'} onClick={() => setMode('shift')}>By shift</button>
        <button type="button" aria-pressed={mode === 'person'} onClick={() => { setMode('person'); choose(null); }}>By person</button>
      </div> : null}
      {canPublish ? <button type="button" className="sched-button sched-toolbar__publish" disabled={busy || draftCount === 0} onClick={() => void publish(null, false)}>
        {draftCount > 0 ? `Publish ${draftCount} change${draftCount === 1 ? '' : 's'}` : 'Nothing to publish'}</button> : null}
    </div>
    {notice.message !== '' ? <p className={`module-message module-message--${notice.tone}`} role="status">{notice.message}</p> : null}
    {onChangeShift && canEdit && view !== 'month' ? <p className="sched-muted sched-change-link">A shift that has started? <button type="button" className="sched-link" onClick={() => onChangeShift('', anchor)}>Change a shift</button></p> : null}
    {data === null ? <p>Loading the calendar…</p> : data.days.every((day) => day.shifts.length === 0) && !(view === 'week' && mode === 'person')
      ? <><p>No shifts are set up for this range. <a className="text-link" href={`/administration?location=${locationId}&view=modules&screen=pattern`}>Set the shift pattern in Setup →</a></p>
        {data.days.some((day) => day.unmanaged.length > 0) ? <ul className="sched-outside-list" aria-label="Shifts outside the calendar this week">{data.days.flatMap((day) => day.unmanaged.map((item) =>
          <li key={item.assignment_id} className="sched-outside-item">{label(item.employee_location_assignment_id, item.person)} · {longDay(day.local_date)} · {clockLabel(item.local_start)} – {clockLabel(item.local_end)}{item.local_end.slice(0, 10) > item.local_start.slice(0, 10) ? ' · Overnight' : ''} · outside the calendar</li>))}</ul> : null}</>
      : <div className={`sched-layout${slot !== null ? ' sched-layout--open' : ''}`}>
        <div className="sched-main">
          {view === 'day' ? <>
            <div className="sched-strip" role="group" aria-label="Days this week">
              {weekDays.map((day) => <button key={day.local_date} type="button" aria-pressed={day.local_date === anchor} onClick={() => setAnchor(day.local_date)}
                className={`${day.local_date === today ? 'sched-strip--today ' : ''}`}>
                <span>{weekday(day.local_date)}</span><strong>{dayNumber(day.local_date)}</strong>
                <i aria-hidden="true" className={missingCount(day) > 0 && day.local_date >= today ? 'sched-dot sched-dot--open' : 'sched-dot'} />
              </button>)}
            </div>
            <div className="sched-day" role="region" aria-label="Daily shift calendar">
              {anchorDay === null ? <p>No shifts on this day.</p> : anchorDay.shifts.map((shift) => <article key={shift.position} className="sched-shift-card">
                <header><div><strong>{shift.label}</strong> <span className="sched-muted">{shiftSpan(shift)}{shift.end_day_offset === 1 ? ' (+1)' : ''}{shift.duties.length > 0 ? ` · ${dutiesText(shift.duties)}` : ''}</span></div>
                  <span className={filled(shift) < shift.staff_needed ? 'sched-count sched-count--open' : 'sched-count'}>{filled(shift)}/{shift.staff_needed}{filled(shift) < shift.staff_needed ? ` · ${shift.staff_needed - filled(shift)} missing` : ''}</span></header>
                {shift.spots.map((spot) => dayRow(anchorDay, shift, spot))}
              </article>)}
              {anchorDay && dayGuests(anchorDay.local_date).length > 0 ? <p className="sched-muted">{dayGuests(anchorDay.local_date).length} guest{dayGuests(anchorDay.local_date).length === 1 ? '' : 's'} on this day · {dayGuests(anchorDay.local_date).map((guest) => `${guest.name}${guest.start && guest.end ? `, ${clock12(guest.start)} – ${clock12(guest.end)}` : ''}`).join(' · ')}</p> : null}
              {anchorDay && anchorDay.unmanaged.length > 0 ? <p className="sched-muted">{anchorDay.unmanaged.length} other published shift{anchorDay.unmanaged.length === 1 ? '' : 's'} (outside the calendar): {anchorDay.unmanaged.map((item) => label(item.employee_location_assignment_id, item.person)).join(', ')}</p> : null}
            </div>
          </> : view === 'week' && mode === 'person' ? <div className="sched-people" role="region" aria-label="Weekly employee calendar" tabIndex={0}>
            <table>
              <thead><tr><th scope="col">Person</th>{weekDays.map((day) => <th key={day.local_date} scope="col" className={day.local_date === today ? 'sched-today' : ''}>{weekday(day.local_date)} {dayNumber(day.local_date)}</th>)}<th scope="col" className="sched-hours">Hours</th></tr></thead>
              <tbody>{byPerson.length === 0 ? <tr><td colSpan={9}>No published shifts this week.</td></tr> : byPerson.map((row) => <tr key={row.id}>
                <th scope="row">{row.name}</th>
                {weekDays.map((day) => <td key={day.local_date}>{(row.cells.get(day.local_date) ?? []).map((cell, index) => cell.removable && canPublish && !cell.removable.locked
                  ? <details key={index} className={`sched-person-shift sched-cell sched-cell--${cell.kind}`}>
                    <summary aria-label={`${row.name}, ${calendarLabel(day.local_date, true)}, ${cell.text}`}>{cell.text}</summary>
                    <RemoveShift locationId={locationId} assignmentId={cell.removable.assignmentId} version={cell.removable.version}
                      onRemoved={async () => { setRemoving(null); setNotice({ tone: 'success', message: 'Removed from that shift.' }); await load(); }} />
                  </details>
                  : <span key={index} className={`sched-cell sched-cell--${cell.kind}`}>{cell.text}</span>)}
                  {(row.cells.get(day.local_date) ?? []).length === 0 ? <span className="sched-cell sched-cell--off">Off</span> : null}</td>)}
                <td className="sched-hours">{hoursLabel(row.minutes)}</td>
              </tr>)}</tbody>
            </table>
          </div> : view === 'week' ? <div className="sched-week shift-calendar-grid shift-calendar-grid--week" role="region" aria-label="Weekly shift calendar">
            {weekDays.map((day) => {
              const missing = missingCount(day), past = day.local_date < today, drafts = draftSpots(day);
              return <section key={day.local_date} className={`shift-day sched-week__day${past ? ' shift-day--past' : ''}${day.local_date === today ? ' shift-day--today' : ''}`} aria-label={calendarLabel(day.local_date, true)}>
                <header><h3>{weekday(day.local_date)} {dayNumber(day.local_date)}</h3>
                  {missing > 0 && !past ? <span className="shift-badge shift-badge--missing">{missing} open</span> : drafts.length > 0 ? <span className="sched-status sched-status--draft">{drafts.length} draft{drafts.length === 1 ? '' : 's'}</span> : <span className="sched-status">{past ? 'Done' : 'Full'}</span>}
                  {canPublish && drafts.length > 0 ? <button type="button" className="sched-link" disabled={busy} onClick={() => void publish(drafts, false)}>Publish day</button> : null}</header>
                {day.shifts.map((shift) => <div key={shift.position} className="shift-block">
                  <h4>{shift.label} · {shortSpan(shift)}</h4>
                  {shift.spots.map((spot) => chip(day, shift, spot))}
                </div>)}
                {day.unmanaged.length > 0 ? <p className="sched-muted">{day.unmanaged.length} outside the calendar</p> : null}
              </section>;
            })}
          </div> : <div className="sched-month shift-calendar-grid shift-calendar-grid--month" role="region" aria-label="Monthly shift calendar">
            {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((name) => <span key={name} className="sched-month__head">{name}</span>)}
            {data.days.map((day) => {
              const inMonth = day.local_date.slice(0, 7) === anchor.slice(0, 7), past = day.local_date < today, missing = missingCount(day);
              const drafts = draftSpots(day).length, splits = day.shifts.some((shift) => shift.spots.some((spot) => spot.published?.split));
              const tag = !inMonth ? null : day.shifts.length === 0 ? ['Not planned', 'none'] : missing > 0 && !past ? [`${missing} open`, 'open'] : drafts > 0 ? ['Drafts', 'draft'] : splits ? ['Split', 'split'] : [past ? 'Done' : 'Full', 'ok'];
              return <button key={day.local_date} type="button" className={`sched-month__day shift-day-open${day.local_date === today ? ' sched-month__day--today' : ''}${inMonth ? '' : ' sched-month__day--outside'}${past && inMonth ? ' sched-month__day--past' : ''}`}
                onClick={() => { setAnchor(day.local_date); setView('day'); }}>
                <strong>{dayNumber(day.local_date)}</strong>
                {inMonth ? <small>{day.shifts.map((shift) => `${shift.label} ${filled(shift)}/${shift.staff_needed}`).join(' · ')}</small> : null}
                {tag ? <span className={`sched-tag sched-tag--${tag[1]}`}>{tag[0]}</span> : null}
                <i aria-hidden="true" className={tag && tag[1] === 'open' ? 'sched-dot sched-dot--open' : tag && tag[1] === 'draft' ? 'sched-dot sched-dot--draft' : tag && tag[1] !== 'none' ? 'sched-dot sched-dot--ok' : 'sched-dot'} />
              </button>;
            })}
          </div>}
          {view === 'week' && mode === 'shift' ? <ul className="sched-legend" aria-label="Calendar key"><li>Published = live</li><li className="sched-legend__draft">Dashed blue = draft, not live</li><li className="sched-legend__open">Orange = open spot</li><li className="sched-legend__split">Teal stripe = split shift</li></ul> : null}
          {view === 'month' ? <ul className="sched-legend" aria-label="Calendar key"><li className="sched-legend__ok">All filled</li><li className="sched-legend__open">Spots missing</li><li className="sched-legend__draft">Has drafts</li></ul> : null}
          {view === 'month' && canEdit ? <button type="button" className="sched-button sched-button--secondary" disabled={busy} onClick={() => void run(async () => {
            const plan = copyPlan('month', anchor);
            if (plan === null) return 'Nothing to fill: this is the last week of the month.';
            const result = await apiSend<{ copied: number; kept_existing: number; skipped: number }>(`${endpoint}/calendar-copy`, 'POST', plan, idempotencyKey('calendar-copy'));
            return `${result.copied} spot${result.copied === 1 ? '' : 's'} copied as drafts. Publish to make them live.`;
          })}>Fill the month from this week</button> : null}
        </div>
        {slot !== null ? <aside className="shift-panel sched-panel" aria-label="Selected spot">
          <button type="button" className="sched-sheet-backdrop" aria-label="Close" tabIndex={-1} onClick={() => choose(null)} />
          <div className="sched-sheet">{panel}</div>
        </aside> : null}
      </div>}
    {draftCount > 0 && canPublish ? <div className="sched-draft-bar" role="region" aria-label="Changes not live yet">
      <span><strong>{draftCount} change{draftCount === 1 ? '' : 's'}</strong> not live yet</span>
      <div>{view === 'day' && anchorDay && draftSpots(anchorDay).length > 0 ? <button type="button" className="sched-bar-button" disabled={busy} onClick={() => void publish(draftSpots(anchorDay), false)}>Publish day</button> : null}
        <button type="button" className="sched-bar-button sched-bar-button--main" disabled={busy} onClick={() => void publish(null, false)}>Publish all</button></div>
    </div> : null}
    {splitting && slot !== null && slot.spot.published ? <SplitDialog endpoint={endpoint} day={slot.day} shift={slot.shift} spot={slot.spot}
      mainName={label(slot.spot.published.employee_location_assignment_id, slot.spot.published.person)} people={people.items}
      onClose={() => setSplitting(false)} onDone={async (message) => { setSplitting(false); setNotice({ tone: 'success', message }); await load(); }} /> : null}
    {review !== null ? <div className="shift-review sched-dialog" role="dialog" aria-modal="true" aria-labelledby="shift-review-heading"><div className="sched-dialog__box">
      <h3 id="shift-review-heading">Double-booking found</h3>
      <p>Nothing has been published. A person can&apos;t work two shifts at the same time, at this or another location. Change these spots, then publish again:</p>
      <ul>{review.conflicts.map((conflict, index) => <li key={index}>{label(conflict.employee_location_assignment_id)} {conflictText[conflict.kind]} on {calendarLabel(conflict.local_date, true)} (shift {conflict.position}, spot {conflict.spot}).</li>)}</ul>
      <button type="button" className="sched-button" onClick={() => setReview(null)}>Go back and change</button>
    </div></div> : null}
  </section>;
}

type Part = 'start' | 'middle' | 'end';

/** Split a shift: someone covers its start, middle or end (owner, 18 Dec 2026; migration 271). */
function SplitDialog({ endpoint, day, shift, spot, mainName, people, onClose, onDone }: {
  readonly endpoint: string; readonly day: CalendarListDay; readonly shift: CalendarListShift; readonly spot: CalendarSpot; readonly mainName: string;
  readonly people: readonly ApiRecord[]; readonly onClose: () => void; readonly onDone: (message: string) => Promise<void>;
}) {
  const bounds = shiftBounds(day.local_date, shift);
  const total = minutesBetween(bounds.start, bounds.end);
  const at = (minutes: number) => new Date(Date.parse(`${bounds.start}:00Z`) + minutes * 60_000).toISOString().slice(11, 16);
  const preset = (part: Part): [string, string] => part === 'start' ? [shift.start, at(Math.min(240, total - 60))]
    : part === 'end' ? [at(Math.max(60, total - 240)), shift.end] : [at(Math.round(total / 3 / 60) * 60), at(Math.round(total / 3 / 60) * 60 + 180)];
  const [part, setPart] = useState<Part>('middle');
  const [[from, until], setTimes] = useState<[string, string]>(() => preset('middle'));
  const [who, setWho] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const main = spot.published?.employee_location_assignment_id ?? '';
  const coverStart = part === 'start' ? bounds.start : timeInShift(bounds, from);
  const coverEnd = part === 'end' ? bounds.end : timeInShift(bounds, until);
  const valid = coverStart >= bounds.start && coverEnd <= bounds.end && coverEnd > coverStart && !(coverStart === bounds.start && coverEnd === bounds.end);
  const parts = !valid ? [] : [
    ...(coverStart > bounds.start ? [{ who: mainName, role: 'main', from: bounds.start, to: coverStart }] : []),
    { who: who === '' ? 'Someone' : people.find((item) => item.employee_location_id === who)?.label as string | undefined ?? 'Someone', role: 'cover', from: coverStart, to: coverEnd },
    ...(coverEnd < bounds.end ? [{ who: mainName, role: 'main', from: coverEnd, to: bounds.end }] : [])];
  const pick = (next: Part) => { setPart(next); setTimes(preset(next)); };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (who === '') { setMessage('Pick who covers.'); return; }
    if (!valid) { setMessage('The covered part must be inside the shift and shorter than the whole shift.'); return; }
    if (reason.trim() === '') { setMessage('Give a short reason.'); return; }
    const published = spot.published; if (!published) return;
    setBusy(true); setMessage('');
    try {
      await apiSend(`${endpoint}/shift-split`, 'POST', { assignment_id: published.assignment_id, expected_version: published.version ?? 1,
        cover_employee_location_id: who, cover_start: coverStart, cover_end: coverEnd, reason: reason.trim() }, idempotencyKey('shift-split'));
      await onDone(`Shift split. ${parts.map((item) => `${item.who} ${clockLabel(item.from)} – ${clockLabel(item.to)}`).join(', ')}.`);
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The shift was not split.'); }
    finally { setBusy(false); }
  }

  return <div className="sched-dialog" role="dialog" aria-modal="true" aria-labelledby="split-title">
    <form className="sched-dialog__box sched-split" onSubmit={(event) => void submit(event)}>
      <div className="sched-split__head">
        <div><h2 id="split-title">Split this shift</h2><p className="sched-muted">{longDay(day.local_date)} · {shift.label} · {shiftSpan(shift)} · {mainName}</p></div>
        <button type="button" className="sched-icon-button" aria-label="Close" onClick={onClose}>✕</button>
      </div>
      <fieldset className="sched-split__parts">
        <legend>Which part is covered?</legend>
        {([['start', 'Start', 'Comes in later'], ['middle', 'Middle', 'Leaves and comes back'], ['end', 'End', 'Leaves early']] as const).map(([value, name, hint]) =>
          <label key={value} className={part === value ? 'sched-split__part sched-split__part--on' : 'sched-split__part'}>
            <span><input type="radio" name="part" checked={part === value} onChange={() => pick(value)} />{name}</span>
            <i aria-hidden="true" className={`sched-mini sched-mini--${value}`}><b /><b /><b /></i>
            <small>{hint}</small>
          </label>)}
      </fieldset>
      <p className="sched-muted sched-split__hint">{part === 'start' ? `${mainName} comes in later.` : part === 'end' ? `${mainName} leaves early.` : `${mainName} leaves, someone covers, then ${mainName} comes back.`}</p>
      <div className="sched-split__fields">
        <label className="sched-field"><span>Who covers?</span>
          <select value={who} onChange={(event) => setWho(event.target.value)}>
            <option value="">Choose someone…</option>
            {people.filter((item) => item.employee_location_id !== main).map((item) => <option key={String(item.id)} value={String(item.employee_location_id)}>{String(item.label ?? 'Employee')}</option>)}
          </select></label>
        {part !== 'start' ? <label className="sched-field"><span>{part === 'end' ? 'Cover from' : 'From'}</span><input type="time" value={from} onChange={(event) => setTimes([event.target.value, until])} /></label> : null}
        {part !== 'end' ? <label className="sched-field"><span>{part === 'start' ? `${mainName} takes over at` : 'Until'}</span><input type="time" value={until} onChange={(event) => setTimes([from, event.target.value])} /></label> : null}
      </div>
      <div className="sched-split__preview">
        <strong>The shift after the split</strong>
        {valid ? <>
          <div className="sched-split-bar" aria-hidden="true">{parts.map((item, index) => <span key={index} className={`sched-split-bar__${item.role}`} style={{ flexGrow: minutesBetween(item.from, item.to) }}>{item.who} · {hoursLabel(minutesBetween(item.from, item.to))}</span>)}</div>
          <div className="sched-split__ticks" aria-hidden="true">{[...parts.map((item) => item.from), bounds.end].map((value) => <span key={value}>{clockLabel(value)}</span>)}</div>
          <ul className="sched-split-list">{parts.map((item, index) => <li key={index} className={item.role === 'cover' ? 'sched-split-list__cover' : ''}><span>{item.who}{item.role === 'cover' ? ' covers' : ''}</span><span>{clockLabel(item.from)} – {clockLabel(item.to)} · {hoursLabel(minutesBetween(item.from, item.to))}</span></li>)}</ul>
        </> : <p className="sched-muted">Pick a part inside the shift, shorter than the whole shift.</p>}
        <p className="sched-muted">Each person clocks in for their own part. Nobody is marked late, and each is paid for their own part. Both get a schedule notice.</p>
      </div>
      <label className="sched-field"><span>Reason</span><input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} placeholder="Doctor visit" /></label>
      {message !== '' ? <p className="module-message module-message--error" role="alert">{message}</p> : null}
      <div className="sched-split__foot">
        <button type="button" className="sched-button sched-button--secondary" onClick={onClose}>Cancel</button>
        <button type="submit" className="sched-button" disabled={busy}>Split and publish</button>
      </div>
    </form>
  </div>;
}

interface PersonCell { readonly text: string; readonly kind: string; readonly removable?: { readonly assignmentId: string; readonly version: number; readonly locked: boolean } }

/** Takes the person off one published shift, with a reason kept per shift until sent (FX-06). The server refuses when time, entries or reports are recorded on it. */
function RemoveShift(props: {
  readonly locationId: string; readonly assignmentId: string; readonly version: number; readonly open?: boolean;
  readonly onOpen?: (open: boolean) => void; readonly onRemoved: () => Promise<void>;
}) {
  // In the By person view each shift keeps its own form open, so several removals can be started side by side.
  const [ownOpen, setOwnOpen] = useState(false);
  const open = props.open ?? ownOpen;
  const onOpen = props.onOpen ?? setOwnOpen;
  const { locationId, assignmentId, version, onRemoved } = props;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const finalization = usePendingFinalization('schedule.shift-removal', locationId, assignmentId);
  const blocked = busy || finalization.pending;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reason = String(new FormData(event.currentTarget).get('reason') ?? '').trim();
    if (reason === '') { setMessage('Give a short reason.'); return; }
    const pendingToken = finalization.begin(); if (pendingToken === null) return;
    setBusy(true); setMessage('');
    try {
      await apiSend(`/api/v1/locations/${locationId}/shift-removal`, 'POST', { assignment_id: assignmentId, expected_version: version, reason }, idempotencyKey('shift-removal'));
      await onRemoved();
    } catch (error) { finalization.fail(pendingToken); setMessage(error instanceof Error ? error.message : 'The shift was not removed.'); }
    finally { finalization.end(pendingToken); setBusy(false); }
  }
  if (!open) return <button type="button" className="sched-action sched-action--danger" aria-label="Remove from this shift" aria-describedby={`remove-note-${assignmentId}`} onClick={() => { onOpen(true); setMessage(''); }}>
    <strong>Remove from this shift</strong><small id={`remove-note-${assignmentId}`}>Asks for a reason · the spot shows as open</small></button>;
  return <KeptForm kind="schedule.shift-removal" locationId={locationId} label="Shift removal" record={assignmentId} className="sched-remove" onSubmit={(event) => void submit(event)} aria-label="Remove from this shift">
    <label className="sched-field"><span>Reason</span><input name="reason" readOnly={blocked} maxLength={500} required placeholder="Added twice by mistake" /></label>
    <p className="sched-muted">Only possible while nothing is recorded on the shift. The shift stays in the history.</p>
    {finalization.failed && message === '' && <p className="module-message module-message--error" role="alert">{finalizationUnconfirmed}</p>}
    {message !== '' && <p className="module-message module-message--error" role="alert">{message}</p>}
    <div className="sched-two"><button type="button" className="sched-button sched-button--secondary" disabled={blocked} onClick={() => { forgetKept(`schedule.shift-removal:${assignmentId}`, { locationId }, false); onOpen(false); }}>Cancel</button>
      <button type="submit" className="sched-button sched-button--danger" disabled={blocked}>Remove</button></div>
  </KeptForm>;
}
