'use client';
import { OutlineIcon } from '@bm/ui';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { KeptNotice, useKeptState } from '../form-session';
import type { CalendarConflict, CalendarList, CalendarListDay, CalendarListShift, CalendarSpot, PublishCalendarResult } from '@bm/database';
import { apiGet, apiSend, idempotencyKey, type ApiRecord } from '../module-client-utils';
import { useDiscovery } from '../discovery-client';
import { calendarLabel, moveDate } from '../../lib/employee-presentation';
import { copyPlan, draftSpots, dutiesText, isMissing, missingCount, shiftMonth, shiftSpan, visibleRange, type CalendarViewMode } from '../../lib/shift-calendar-view';

type View = CalendarViewMode;
interface Selection { readonly date: string; readonly position: number; readonly spot: number }
type Notice = { readonly tone: 'idle' | 'success' | 'error'; readonly message: string };

const conflictText: Record<CalendarConflict['kind'], string> = {
  other_shift: 'already works another shift that overlaps',
  other_location: 'already works at another location at the same time',
  coverage: 'is already covering this time',
  same_publication: 'is placed twice in this publication'
};

export function ShiftCalendar({ locationId, timezone, initialDate, locationName, onCoverShift }: {
  readonly locationId: string; readonly timezone: string; readonly initialDate: string; readonly locationName: string;
  /** Opens the temporary coverage form for a shift's exact local interval ("YYYY-MM-DDTHH:mm"). */
  readonly onCoverShift?: (interval: { readonly start: string; readonly end: string }) => void;
}) {
  const endpoint = `/api/v1/locations/${locationId}`;
  const [view, setView] = useState<View>('week');
  const [anchor, setAnchor] = useState(initialDate);
  const [data, setData] = useState<CalendarList | null>(null);
  const [notice, setNotice] = useState<Notice>({ tone: 'idle', message: '' });
  const [busy, setBusy] = useState(false);
  const [autocopy, setAutocopy] = useState<{ readonly enabled: boolean; readonly last: { readonly week_start: string; readonly copied: number } | null } | null>(null);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [choice, setChoice] = useState('');
  const [needed, setNeeded] = useState('');
  const [needReason, setNeedReason] = useState('');
  const [review, setReview] = useState<{ readonly conflicts: readonly CalendarConflict[]; readonly items: readonly Selection[] | null } | null>(null);
  const people = useDiscovery(`${endpoint}/discovery`, 'schedule_person', 50);
  const range = useMemo(() => visibleRange(view, anchor), [view, anchor]);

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
    return () => { current = false; };
  }, [endpoint, range.from, range.through, tick]);

  const canEditNow = data?.can_edit === true;
  useEffect(() => {
    if (!canEditNow) return;
    let current = true;
    apiGet<{ enabled: boolean; last: { week_start: string; copied: number } | null }>(`${endpoint}/calendar-autocopy`)
      .then((result) => { if (current) setAutocopy(result); }).catch(() => undefined);
    return () => { current = false; };
  }, [endpoint, canEditNow]);
  const toggleAutocopy = (enabled: boolean) => run(async () => {
    await apiSend(`${endpoint}/calendar-autocopy`, 'PUT', { enabled }, idempotencyKey('calendar-autocopy'));
    setAutocopy((value) => ({ enabled, last: value?.last ?? null }));
    return enabled ? 'Automatic copy is on.' : 'Automatic copy is off.';
  });

  const label = useCallback((assignmentId: string | null | undefined, fallback?: string | null) => {
    if (!assignmentId) return '';
    const person = people.items.find((item: ApiRecord) => item.employee_location_id === assignmentId);
    // A spot whose work record has ended is not in the active people list: the server sends the name (owner, 13 Nov 2026).
    return typeof person?.label === 'string' ? person.label : fallback ?? `Employee ${assignmentId.slice(0, 8)}`;
  }, [people.items]);

  const canEdit = data?.can_edit === true;
  const canPublish = data?.can_publish === true;
  const today = data?.today ?? '';
  const slot = useMemo(() => {
    if (!data || !selected) return null;
    const day = data.days.find((item) => item.local_date === selected.date);
    const shift = day?.shifts.find((item) => item.position === selected.position);
    const spot = shift?.spots.find((item) => item.spot === selected.spot);
    return day && shift && spot ? { day, shift, spot } : null;
  }, [data, selected]);
  const readOnly = !canEdit || slot === null || slot.shift.locked || slot.day.local_date < today;
  // FX-06: the chosen spot, the person picked for it and the day's people-needed change are kept per location in this app
  // session until saved (a saved draft or need clears them; a refresh that matches them forgets them); Discard puts back what
  // is saved.
  const savedSpot = { anchor, view, selected, choice: slot ? slot.spot.draft?.employee_location_assignment_id ?? slot.spot.published?.employee_location_assignment_id ?? '' : '',
    needed: slot ? String(slot.shift.staff_needed) : '', needReason: slot ? slot.shift.override_reason ?? '' : '' };
  const keptSpot = useKeptState({ kind: 'schedule.spot', path: endpoint, label: 'Schedule spot', ready: data !== null && canEdit,
    value: { anchor, view, selected, choice: selected ? choice : '', needed: selected ? needed : '', needReason: selected ? needReason : '' }, initial: savedSpot,
    restore: (value) => { setAnchor(value.anchor); setView(value.view); setSelected(value.selected); setChoice(value.choice); setNeeded(value.needed); setNeedReason(value.needReason); } });

  function choose(next: Selection) {
    setSelected(next);
    const spot = data?.days.find((d) => d.local_date === next.date)?.shifts.find((s) => s.position === next.position)?.spots.find((s) => s.spot === next.spot);
    setChoice(spot?.draft?.employee_location_assignment_id ?? spot?.published?.employee_location_assignment_id ?? '');
    const shift = data?.days.find((d) => d.local_date === next.date)?.shifts.find((s) => s.position === next.position);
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
    setChoice('');
    return 'Draft removed.';
  });

  async function publish(items: readonly Selection[] | null, acknowledge: boolean) {
    setBusy(true);
    try {
      const body = { items: items === null ? null : items.map(({ date, position, spot }) => ({ date, position, spot })), acknowledge_overlaps: acknowledge };
      const result = await apiSend<PublishCalendarResult>(`${endpoint}/calendar-publish`, 'POST', body, idempotencyKey('calendar-publish'));
      if (result.status === 'review_required') { setReview({ conflicts: result.conflicts, items }); return; }
      setReview(null);
      setNotice({ tone: 'success', message: `Published: ${result.assigned} placed, ${result.cleared} removed, ${result.carried} unchanged.` });
      await load();
    } catch (error) {
      setNotice({ tone: 'error', message: error instanceof Error ? error.message : 'Publishing failed.' });
    } finally { setBusy(false); }
  }

  const copySummary = (result: { readonly copied: number; readonly kept_existing: number; readonly skipped: number }) =>
    `${result.copied} spot${result.copied === 1 ? '' : 's'} copied as drafts` +
    `${result.kept_existing > 0 ? `, ${result.kept_existing} already filled` : ''}` +
    `${result.skipped > 0 ? `, ${result.skipped} could not be copied (no such shift, already started, or person not available)` : ''}. Publish to make them live.`;

  const bulkCopy = (kind: 'week' | 'month') => run(async () => {
    const plan = copyPlan(kind, anchor);
    if (plan === null) return 'Nothing to fill: this is the last week of the month.';
    const result = await apiSend<{ copied: number; kept_existing: number; skipped: number }>(`${endpoint}/calendar-copy`, 'POST', plan, idempotencyKey('calendar-copy'));
    return copySummary(result);
  });

  const clearDrafts = () => run(async () => {
    const result = await apiSend<{ discarded: number }>(`${endpoint}/calendar-drafts-discard`, 'POST', { from: range.from, through: range.through, position: null, spot: null }, idempotencyKey('calendar-discard'));
    return result.discarded === 0 ? 'There were no drafts to clear in this view.' : `${result.discarded} draft${result.discarded === 1 ? '' : 's'} cleared.`;
  });

  const changeNeed = (staffNeeded: number | null) => selected && run(async () => {
    await apiSend(`${endpoint}/calendar-day-needs`, 'PUT', { date: selected.date, position: selected.position, staff_needed: staffNeeded, reason: staffNeeded === null || needReason.trim() === '' ? null : needReason.trim() }, idempotencyKey('calendar-need'));
    keptSpot.confirmSaved();
    return staffNeeded === null ? 'Back to the usual number of people for this shift.' : `This shift needs ${staffNeeded} ${staffNeeded === 1 ? 'person' : 'people'} on that day.`;
  });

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
    await publish([selected], false);
  }

  const title = view === 'week'
    ? `${calendarLabel(range.from)} – ${calendarLabel(range.through)}`
    : new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(new Date(`${anchor.slice(0, 7)}-01T00:00:00Z`));
  const move = (delta: number) => setAnchor(view === 'week' ? moveDate(anchor, 7 * delta) : shiftMonth(anchor, delta));
  const draftCount = data?.draft_count ?? 0;

  function spotButton(day: CalendarListDay, shift: CalendarListShift, spot: CalendarSpot) {
    const name = spot.draft?.action === 'assign' ? label(spot.draft.employee_location_assignment_id) : spot.draft?.action === 'clear' ? '' : label(spot.published?.employee_location_assignment_id, spot.published?.person);
    const active = selected?.date === day.local_date && selected.position === shift.position && selected.spot === spot.spot;
    const classes = ['shift-spot', spot.draft ? 'shift-spot--draft' : '', isMissing(spot) ? 'shift-spot--missing' : '', active ? 'shift-spot--active' : ''].filter(Boolean).join(' ');
    return <button key={spot.spot} type="button" className={classes} aria-pressed={active}
      aria-label={`${calendarLabel(day.local_date, true)}, ${shift.label}, spot ${spot.spot}: ${name || 'missing'}${spot.draft ? ', draft' : ''}`}
      onClick={() => choose({ date: day.local_date, position: shift.position, spot: spot.spot })}>
      {name !== '' ? <span>{name}</span> : <span className="shift-badge shift-badge--missing">{spot.draft?.action === 'clear' ? 'Removing' : 'Missing'}</span>}
      {spot.draft ? <span className="shift-badge">Draft</span> : null}
    </button>;
  }

  return <section className="module-card shift-calendar" aria-labelledby="shift-calendar-heading">
    <div className="section-heading-row">
      <div><h2 id="shift-calendar-heading">Shift calendar</h2><p>{locationName} · {timezone}</p></div>
      {canEdit ? <a className="text-link shift-pattern-link" href={`/administration?location=${locationId}&view=modules&screen=pattern`}><OutlineIcon name="setup" />Shift pattern</a> : null}
    </div>
    <div className="shift-toolbar">
      <div className="shift-toolbar__nav">
        <button type="button" className="module-button module-button--secondary" aria-label="Previous" onClick={() => move(-1)}>‹</button>
        <strong aria-live="polite">{title}</strong>
        <button type="button" className="module-button module-button--secondary" aria-label="Next" onClick={() => move(1)}>›</button>
        <button type="button" className="module-button module-button--secondary" onClick={() => setAnchor(today || initialDate)}>Today</button>
      </div>
      <div className="shift-toolbar__actions">
        <button type="button" className="module-button module-button--secondary" onClick={() => setView(view === 'week' ? 'month' : 'week')}>{view === 'week' ? 'Month view' : 'Week view'}</button>
        {canPublish ? <button type="button" className="module-button" disabled={busy || draftCount === 0} onClick={() => void publish(null, false)}>Publish all{draftCount > 0 ? ` (${draftCount})` : ''}</button> : null}
      </div>
    </div>
    <div className="shift-toolbar shift-toolbar--secondary">
      <ul className="shift-legend" aria-label="Calendar key"><li className="status-pill">Published</li><li className="status-pill status-pill--draft">Draft · not live</li><li className="status-pill status-pill--warning">Missing spot</li></ul>
      {canEdit ? <div className="button-cluster shift-bulk" role="group" aria-label="Bulk tools">
        <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void bulkCopy('week')}>Copy last week</button>
        <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void bulkCopy('month')}>Fill month from this week</button>
        <button type="button" className="module-button module-button--quiet" disabled={busy || draftCount === 0} onClick={() => void clearDrafts()}>Clear drafts in view</button>
      </div> : null}
    </div>
    {canEdit && autocopy !== null ? <div className="shift-autocopy">
      <label className="shift-autocopy__row">
        <input type="checkbox" checked={autocopy.enabled} disabled={busy} onChange={(event) => void toggleAutocopy(event.target.checked)} />
        <span><strong>Copy last week automatically</strong></span>
      </label>
      <p className="field-note">If next week is still empty 3 days before it starts (Friday), last week is copied into it and published. People no longer at this location are skipped and their spot stays empty.
        {autocopy.last ? ` Last automatic copy: week of ${autocopy.last.week_start}, ${autocopy.last.copied} spot${autocopy.last.copied === 1 ? '' : 's'}.` : ''}</p>
    </div> : null}
    {notice.message !== '' ? <p className={`module-message module-message--${notice.tone}`} role="status">{notice.message}</p> : null}
    {data === null ? <p>Loading the calendar…</p> : data.days.every((day) => day.shifts.length === 0)
      ? <p>No shifts are set up for this range. <a className="text-link" href={`/administration?location=${locationId}&view=modules`}>Set the shift pattern in Administration →</a></p>
      : <div className="shift-calendar-layout">
        <div className={`shift-calendar-grid shift-calendar-grid--${view}`} role="region" aria-label={`${view === 'week' ? 'Weekly' : 'Monthly'} shift calendar`}>
          {data.days.map((day) => {
            const missing = missingCount(day);
            const past = day.local_date < today;
            return <section key={day.local_date} className={`shift-day${past ? ' shift-day--past' : ''}${day.local_date === today ? ' shift-day--today' : ''}${view === 'month' && day.local_date.slice(0, 7) !== anchor.slice(0, 7) ? ' shift-day--outside' : ''}`} aria-label={calendarLabel(day.local_date, true)}>
              <header><h3>{calendarLabel(day.local_date, true)}</h3>{missing > 0 && !past ? <span className="shift-badge shift-badge--missing">{missing} missing</span> : null}
                {view === 'week' && canPublish && draftSpots(day).length > 0 ? <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void publish(draftSpots(day), false)}>Publish day</button> : null}</header>
              {view === 'month'
                ? <button type="button" className="shift-day-open" onClick={() => { setAnchor(day.local_date); setView('week'); }}>
                  {day.shifts.map((shift) => <span key={shift.position}>{shift.label} {shift.spots.filter((s) => !isMissing(s) && !s.beyond_needed).length}/{shift.staff_needed}</span>)}
                  <span className="field-note">Open week</span>
                </button>
                : <>
                  {day.shifts.map((shift) => <div key={shift.position} className="shift-block">
                    <h4>{shift.label} <small>{shiftSpan(shift)}{shift.end_day_offset === 1 ? ' (+1)' : ''}</small>{shift.duties.length > 0 ? <small>{dutiesText(shift.duties)}</small> : null}</h4>
                    {shift.spots.map((spot) => spotButton(day, shift, spot))}
                  </div>)}
                  {day.unmanaged.length > 0 ? <p className="field-note">{day.unmanaged.length} other published shift{day.unmanaged.length === 1 ? '' : 's'} (outside the calendar): {day.unmanaged.map((item) => label(item.employee_location_assignment_id, item.person)).join(', ')}</p> : null}
                </>}
            </section>;
          })}
        </div>
        <aside className="shift-panel" aria-label="Selected spot">
          {slot === null ? <p>Select a spot to put someone on a shift.</p> : <>
            <h3>{slot.shift.label} · {calendarLabel(slot.day.local_date, true)}</h3>
            <KeptNotice session={keptSpot} />
            <p>{shiftSpan(slot.shift)} · spot {slot.spot.spot}</p>
            <p>Report duties: {dutiesText(slot.shift.duties)}</p>
            <p>Live: {slot.spot.published ? label(slot.spot.published.employee_location_assignment_id, slot.spot.published.person) : 'nobody'}</p>
            {slot.spot.draft ? <p>Draft: {slot.spot.draft.action === 'clear' ? 'remove this person' : label(slot.spot.draft.employee_location_assignment_id)}</p> : null}
            {onCoverShift ? <button type="button" className="module-button module-button--secondary" onClick={() => onCoverShift({
              start: `${slot.day.local_date}T${slot.shift.start}`, end: `${moveDate(slot.day.local_date, slot.shift.end_day_offset)}T${slot.shift.end}`
            })}>Cover this shift</button> : null}
            {readOnly
              ? <p className="field-note">{!canEdit ? 'You can view this calendar but not change it.' : 'This shift has started or passed, so it can no longer be changed here.'}</p>
              : <>
                <label className="field"><span>Employee</span>
                  <select value={choice} onChange={(event) => setChoice(event.target.value)}>
                    <option value="">Choose someone…</option>
                    {people.items.map((item: ApiRecord) => <option key={String(item.id)} value={String(item.employee_location_id)}>{String(item.label ?? 'Employee')}</option>)}
                  </select>
                </label>
                {people.hasMore ? <button type="button" className="text-link" onClick={people.loadMore}>Load more people</button> : null}
                <div className="button-cluster">
                  <button type="button" className="module-button" disabled={busy || choice === ''} onClick={() => void saveDraft(choice)}>Save draft</button>
                  {canPublish ? <button type="button" className="module-button" disabled={busy || choice === ''} onClick={() => void publishSpot()}>Publish</button> : null}
                  {(slot.spot.published || slot.spot.draft?.action === 'assign') ? <button type="button" className="module-button module-button--danger" disabled={busy} onClick={() => void saveDraft(null)}>Remove</button> : null}
                  {slot.spot.draft ? <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void discardSpot()}>Discard draft</button> : null}
                </div>
                <fieldset className="shift-need">
                  <legend>People needed this day</legend>
                  {slot.shift.overridden ? <p className="field-note">Changed from {slot.shift.default_staff_needed}{slot.shift.override_reason ? ` · ${slot.shift.override_reason}` : ''}.</p> : null}
                  <label className="field"><span>People needed</span><input type="number" min={0} max={20} inputMode="numeric" value={needed} onChange={(event) => setNeeded(event.target.value)} /></label>
                  <label className="field"><span>Reason (optional)</span><input type="text" maxLength={200} value={needReason} onChange={(event) => setNeedReason(event.target.value)} /></label>
                  <div className="button-cluster">
                    <button type="button" className="module-button module-button--secondary" disabled={busy || !/^\d{1,2}$/u.test(needed) || Number(needed) > 20 || Number(needed) === slot.shift.staff_needed} onClick={() => void changeNeed(Number(needed))}>Change for this day</button>
                    {slot.shift.overridden ? <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void changeNeed(null)}>Use the usual number</button> : null}
                  </div>
                </fieldset>
                <p className="field-note">Drafts are private until published. Published shifts show planned hours and do not verify attendance.</p>
              </>}
          </>}
        </aside>
      </div>}
    {review !== null ? <div className="shift-review" role="dialog" aria-modal="true" aria-labelledby="shift-review-heading">
      <h3 id="shift-review-heading">Double-booking found</h3>
      <p>Nothing has been published. A person can&apos;t work two shifts at the same time, at this or another location. Change these spots, then publish again:</p>
      <ul>{review.conflicts.map((conflict, index) => <li key={index}>{label(conflict.employee_location_assignment_id)} {conflictText[conflict.kind]} on {calendarLabel(conflict.local_date, true)} (shift {conflict.position}, spot {conflict.spot}).</li>)}</ul>
      <div className="button-cluster">
        <button type="button" className="module-button" onClick={() => setReview(null)}>Go back and change</button>
      </div>
    </div> : null}
  </section>;
}
