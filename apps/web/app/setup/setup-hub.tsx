'use client';
import type { LocationReadiness, LocationSettings } from '@bm/database';
import { useAuthorizedRead } from '../use-authorized-read';
import { readinessAction, readinessLabel } from '../administration/owner-locations';

/** A business-day example in plain words: which calendar day a sale just after midnight counts for. */
export function businessDayExample(cutoff: string): string {
  const [hours = 0, minutes = 0] = cutoff.split(':').map(Number);
  if (hours === 0 && minutes === 0) return 'The business day runs midnight to midnight: a sale at 12:30 AM on Tuesday counts for Tuesday.';
  const label = new Date(Date.UTC(2026, 0, 1, hours, minutes)).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
  return `The business day starts at ${label}: a sale at 12:30 AM on Tuesday counts for Monday; one at ${label} on Tuesday counts for Tuesday.`;
}
/** The PNC report window in plain words; it never changes the business day. */
export function pncWindowExample(cutoff: string, timezone: string): string {
  const [hours = 22, minutes = 0] = cutoff.split(':').map(Number);
  const label = new Date(Date.UTC(2026, 0, 1, hours, minutes)).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
  return `Each PNC report covers ${label} on one day up to (not including) ${label} the next day, ${timezone} local time, also across daylight-saving changes. It does not change which business day an entry belongs to. Difference = report total − recorded PNC drops in that window.`;
}

interface Step { readonly id: string; readonly title: string; readonly codes: readonly string[]; readonly href: string; readonly what: string; readonly gasOnly?: boolean; readonly ownerOnly?: boolean }
const steps = (locationId: string): readonly Step[] => [
  { id: 'identity', title: 'Identity and calendar', codes: ['legal_identity', 'calendar'], href: `/settings?location=${locationId}`, what: 'Name, legal entity, time zone and business day.' },
  { id: 'modules', title: 'Modules', codes: [], href: `/administration?location=${locationId}&view=modules`, what: 'Turn on only what this location uses (Lottery, EBT, cash settings). Optional modules never block setup.' },
  { id: 'sources', title: 'PNC safe and report source', codes: ['pnc_safe', 'pnc_site_name'], href: `/settings?location=${locationId}#pnc-source`, what: 'Exactly one PNC safe and the Site Name printed on its reports.', gasOnly: true },
  { id: 'people', title: 'People and access', codes: ['staff'], href: `/administration?location=${locationId}&view=people`, what: 'Invite the people who work here and give each the right access.' },
  { id: 'pay', title: 'Shifts and pay', codes: ['pay_schedule', 'pay_rates'], href: `/pay?location=${locationId}`, what: 'The pay schedule and a rate for each person. Shifts are planned on Schedule.', ownerOnly: true }
];

export function SetupHub({ locationId, locationName, owner }: { readonly locationId: string; readonly locationName: string; readonly owner: boolean }) {
  const readiness = useAuthorizedRead<{ items: LocationReadiness[] }>(`/api/v1/setup-readiness?location=${locationId}`);
  const settings = useAuthorizedRead<LocationSettings>(`/api/v1/locations/${locationId}/settings`);
  const item = readiness.data?.items[0], data = settings.data;
  const status = readiness.loading && readiness.data === null ? 'loading' : item?.status ?? 'unavailable';
  const label = readinessLabel(status);
  const gas = (item?.location_type ?? data?.type) === 'gas_station';
  const stateOf = (step: Step): 'done' | 'todo' | 'owner' | 'optional' | 'unknown' => {
    if (step.codes.length === 0) return 'optional';
    const checks = item?.checks.filter(check => step.codes.includes(check.code)) ?? [];
    if (item === undefined) return 'unknown';
    if (checks.length === 0) return step.id === 'pay' ? 'optional' : 'unknown';
    if (checks.some(check => check.state === 'redacted')) return 'owner';
    return checks.every(check => check.state === 'ok') ? 'done' : 'todo';
  };
  const shown = steps(locationId).filter(step => !step.gasOnly || gas);
  const stateText = { done: 'Done', todo: 'To do', owner: 'The owner does this', optional: 'Optional', unknown: 'Not checked' } as const;
  return <div className="module-stack">
    <header className="owner-heading"><p className="module-eyebrow">Location setup</p><h1>{locationName}</h1>
      <p><span className={`status-pill ${label.tone}`}>{label.text}</span> {status === 'ready' ? 'Everything required is set up.' : status === 'unavailable' ? 'Setup status could not be checked. Retry before relying on it.' : 'Work through the steps; each opens the place where it is saved.'}</p>
      {readiness.error !== '' && <button type="button" className="module-button module-button--secondary" onClick={() => { void readiness.refresh(); }}>Retry</button>}</header>
    <ol className="setup-steps">{shown.map((step, index) => {
      const state = stateOf(step);
      return <li key={step.id} className={`setup-step setup-step--${state}`}>
        <h2><span className="setup-step__number" aria-hidden="true">{index + 1}</span>{step.title} <span className={`status-pill ${state === 'done' ? 'status-pill--ok' : state === 'todo' ? 'status-pill--warning' : ''}`}>{stateText[state]}</span></h2>
        <p>{step.what}</p>
        {state === 'owner' || (step.ownerOnly === true && !owner) ? <p className="field-note">The owner sets this up; details stay private to them.</p>
          : <a className="module-button module-button--secondary" href={step.href}>{state === 'done' ? 'Review' : 'Open'}<span className="visually-hidden"> {step.title}</span></a>}
        {state === 'todo' && <ul className="readiness-missing">{item?.checks.filter(check => step.codes.includes(check.code) && check.state !== 'ok').map(check =>
          <li key={check.code}><a className="text-link" href={readinessAction(check.code, locationId)}>{check.state === 'ambiguous' ? 'More than one PNC safe is active: keep exactly one' : check.code.replaceAll('_', ' ')}</a></li>)}</ul>}
      </li>;
    })}</ol>
    {/* Final context summary: what the setup applies to, with worked examples. */}
    <section className="module-card" aria-labelledby="setup-summary-heading"><h2 id="setup-summary-heading">Review</h2>
      {data ? <dl className="metric-list">
        <div><dt>Location</dt><dd>{data.name} · {data.type === 'restaurant' ? 'Restaurant' : 'Gas station'}</dd></div>
        <div><dt>Time zone</dt><dd>{data.timezone}</dd></div>
        <div><dt>Business day</dt><dd>{businessDayExample(data.business_day_cutoff)}</dd></div>
        {gas && data.pnc_cutoff ? <div><dt>PNC reports</dt><dd>{pncWindowExample(data.pnc_cutoff, data.timezone)}</dd></div> : null}
      </dl> : <p className="field-note">{settings.loading ? 'Loading this location’s settings…' : 'Settings are not available under your current access.'}</p>}
      <p className="field-note">Readiness is worked out from what is saved now (checked {item ? new Date(item.evaluated_at).toLocaleTimeString() : '—'}), so a later change shows here at once. Nothing on this page saves, switches on an integration or grants access.</p>
    </section>
  </div>;
}
