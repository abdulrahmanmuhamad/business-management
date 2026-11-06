'use client';
import { useEffect, useState } from 'react';
import type { CalendarList } from '@bm/database';
import { apiGet } from './module-client-utils';
import { dashboardModules, type Dashboard, type SummaryState } from './dashboard-model';
import { isMissing } from '../lib/shift-calendar-view';
import { moveDate } from '../lib/employee-presentation';

/** Plain status for a daily source: done, needs attention, or not used here. */
export function checklistTone(state: SummaryState): 'done' | 'attention' | 'off' {
  if (state === 'complete') return 'done';
  if (state === 'disabled' || state === 'not_applicable') return 'off';
  return 'attention';
}

const toneLabel = { done: 'Done', attention: 'Needs attention', off: 'Not used' } as const;

export function StatusBadge({ state }: { readonly state: SummaryState }) {
  const tone = checklistTone(state);
  return <span className={`status-badge status-badge--${tone}`}>{toneLabel[tone]}</span>;
}

type ShiftCheck = { readonly kind: 'loading' } | { readonly kind: 'none' } | { readonly kind: 'no_pattern' } | { readonly kind: 'counted'; readonly missing: number };

/** Spots nobody fills in the next seven days, from the shift calendar (managers and owners who can view schedules). */
function useMissingShifts(locationId: string, today: string): ShiftCheck {
  const [check, setCheck] = useState<ShiftCheck>({ kind: 'loading' });
  useEffect(() => {
    let live = true;
    apiGet<CalendarList>(`/api/v1/locations/${locationId}/calendar?from=${today}&through=${moveDate(today, 6)}`)
      .then(result => {
        if (!live) return;
        if (result.days.every(day => day.shifts.length === 0)) { setCheck({ kind: 'no_pattern' }); return; }
        const missing = result.days.filter(day => day.local_date >= result.today)
          .reduce((total, day) => total + day.shifts.filter(shift => !shift.locked).reduce((n, shift) => n + shift.spots.filter(isMissing).length, 0), 0);
        setCheck({ kind: 'counted', missing });
      })
      .catch(() => { if (live) setCheck({ kind: 'none' }); });
    return () => { live = false; };
  }, [locationId, today]);
  return check;
}

export function TodayChecklist({ item }: { readonly item: Dashboard }) {
  const modules = dashboardModules(item).filter(({ key }) => checklistTone(item[key].state) !== 'off');
  const shifts = useMissingShifts(item.location_id, item.business_date);
  const href = (module: string) => `/operations?location=${item.location_id}&date=${item.business_date}&module=${module}`;
  const schedule = `/schedule?location=${item.location_id}`;
  return <section className="module-card today-checklist" aria-labelledby={`checklist-${item.location_id}`}>
    <h2 id={`checklist-${item.location_id}`}>Today’s checklist</h2>
    <ul className="checklist">
      {modules.map(({ key, label, module }) => <li key={key} className={`checklist-item checklist-item--${checklistTone(item[key].state)}`}>
        <span>{label}</span><StatusBadge state={item[key].state} />
        {checklistTone(item[key].state) === 'attention' ? <a className="text-link" href={href(module)}>Review</a> : null}
      </li>)}
      {shifts.kind === 'counted' ? <li className={`checklist-item checklist-item--${shifts.missing === 0 ? 'done' : 'attention'}`}>
        <span>Shifts next 7 days</span>
        <span className={`status-badge status-badge--${shifts.missing === 0 ? 'done' : 'attention'}`}>{shifts.missing === 0 ? 'All covered' : `${shifts.missing} missing`}</span>
        {shifts.missing > 0 ? <a className="text-link" href={schedule}>Fill shifts</a> : null}
      </li> : null}
      {shifts.kind === 'no_pattern' ? <li className="checklist-item checklist-item--attention">
        <span>Shift pattern</span><span className="status-badge status-badge--attention">Not set up</span>
        <a className="text-link" href={`/administration?location=${item.location_id}&view=modules`}>Set it up</a>
      </li> : null}
    </ul>
    {modules.every(({ key }) => checklistTone(item[key].state) === 'done') && (shifts.kind !== 'counted' || shifts.missing === 0) && shifts.kind !== 'no_pattern'
      ? <p className="field-note">Everything for today is in.</p> : null}
  </section>;
}
