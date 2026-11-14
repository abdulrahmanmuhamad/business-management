'use client';
import { Skeleton } from "./skeleton";
import { useState } from 'react';
import { dashboardModules, summaryLabels, type Dashboard } from './dashboard-model';
import { displayDateTime, displayMoney } from './module-client-utils';
import { useAuthorizedRead } from './use-authorized-read';

const signedGallons = (value: number | null) => value === null ? '—' : `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toLocaleString('en-US')}`;
const checkText = { ok: 'Within limit', over_limit: 'Over the limit', shortage_run: '7 shortages in a row' } as const;
/** Fuel on the Dashboard: the same numbers as the Fuel page's monthly table. */
function FuelCard({ component }: { readonly component: Dashboard['fuel'] }) {
  if (!component.items || component.items.length === 0) return <p>{component.reason ?? 'No fuel numbers yet.'}</p>;
  const day = new Date(`${component.date ?? component.items[0]?.date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
  return <table className="dashboard-fuel"><caption className="visually-hidden">Fuel gain or loss by tank</caption>
    <thead><tr><th scope="col">Tank</th><th scope="col">Gain/loss {day}</th><th scope="col">Month (K)</th><th scope="col">Allowed (L)</th><th scope="col">Check</th></tr></thead>
    <tbody>{component.items.map(tank => <tr key={tank.product}><th scope="row">{tank.label}</th>
      <td>{tank.closing_entered ? signedGallons(tank.daily) : 'Closing not entered'}</td><td>{signedGallons(tank.k)}</td><td>{tank.l.toLocaleString('en-US')}</td>
      <td className={tank.check === 'ok' ? undefined : 'dashboard-fuel__bad'}>{checkText[tank.check]}</td></tr>)}</tbody></table>;
}
function LocationSummary({ item }: { readonly item: Dashboard }) {
  return <section className="module-card dashboard-location" aria-label={`${item.name} overview`}>
    <div className="section-heading-row"><div><p className="module-eyebrow">{item.type === 'restaurant' ? 'Restaurant' : 'Gas station'} · {item.business_date}</p><h2>{item.name}</h2></div><a className="text-link" href={`/operations?location=${item.location_id}&date=${item.business_date}`}>Open daily work →</a></div>
    <p>{item.completeness === 'complete' ? 'Required operational sources are complete.' : item.completeness === 'unavailable' ? 'Some sources are unavailable. Completion cannot be confirmed.' : 'Review missing work and exceptions below.'}</p>
    <div className="dashboard-modules">{dashboardModules(item).map(({ key, label, module }) => {
      const component = item[key];
      return <article className="dashboard-module" key={key} data-state={component.state}><h3>{label}</h3><strong>{summaryLabels[component.state]}</strong>
        {key === 'pos' && component.receipt && <p>Receipt: {component.receipt}. Review: {component.review ?? 'Unavailable'}. Receipt does not confirm reconciliation.</p>}
        {key === 'pnc' && <><p>PNC local start date: {item.pnc_local_start_date}. This reporting window is separate from the business day.</p>{component.starts_at && <p>{displayDateTime(component.starts_at)} to {displayDateTime(component.ends_at)}</p>}{component.difference && <p>Report − recorded drops: {displayMoney(component.difference)}</p>}</>}
        {key === 'ebt' && <>{component.subtotal && <p>EBT{component.date ? ` · ${component.date}` : ''}: {displayMoney(component.subtotal)}</p>}{component.reason ? <p>{component.reason} · counted in payouts</p> : <p>Payment breakdown; not additional sales.</p>}</>}
        {key === 'fuel' && <FuelCard component={component} />}
        {key === 'lottery' && component.rows && Object.entries(component.rows).map(([name, row]) => <p key={name}>{({ lottery_sales: 'Lottery sales', lottery_payouts: 'Lottery payouts', scratch_off_sales: 'Scratch-Off sales' } as Record<string, string>)[name]}: {row.difference ? displayMoney(row.difference) : 'Missing input'} · Actual − Registered</p>)}
        {component.updated_at && <small>Source updated {displayDateTime(component.updated_at)}</small>}
        {!['disabled', 'not_applicable', 'unavailable'].includes(component.state) && <a className="text-link" href={`/operations?location=${item.location_id}&date=${item.business_date}&module=${module}`}>{component.state === 'complete' ? 'View source' : 'Review work'} →</a>}
      </article>;
    })}</div><p className="field-note">Checked {displayDateTime(item.as_of)}. Each source keeps its own receipt, review and reconciliation status.</p>
  </section>;
}
function SummaryRead({ selection, date, cursor, onNext }: { readonly selection: string; readonly date: string; readonly cursor: string; readonly onNext: (cursor: string) => void }) {
  const all = selection === 'all';
  const query = new URLSearchParams({ business_date: date, ...(all ? { limit: '5', ...(cursor ? { cursor } : {}) } : {}) });
  const read = useAuthorizedRead<Dashboard | { items: readonly Dashboard[]; next_cursor: string | null }>(all ? `/api/v1/dashboards/managed?${query}` : `/api/v1/locations/${selection}/dashboard?${query}`);
  const data = read.data;
  const items = data === null ? [] : 'items' in data ? data.items : [data];
  return <div className="module-stack" aria-busy={read.loading}>
    {read.loading && <><p className="ui-status ui-status--loading" role="status">Loading current operational sources…</p><Skeleton block /></>}
    {read.error && <p role="alert">{read.error}</p>}
    <div><button className="module-button module-button--secondary" disabled={read.loading} onClick={() => void read.refresh()}>{read.error ? 'Retry dashboard' : 'Refresh dashboard'}</button></div>
    {data !== null && items.length === 0 && <p role="status">No locations are available under your current dashboard permissions.</p>}
    {items.map(item => <LocationSummary key={item.location_id} item={item} />)}
    {data && 'items' in data && data.next_cursor && <button className="module-button" disabled={read.loading} onClick={() => onNext(data.next_cursor ?? '')}>Next locations</button>}
  </div>;
}
export function DashboardClient({ selection, initialDate, employee }: { readonly selection: string; readonly initialDate: string; readonly employee: boolean }) {
  const [date, setDate] = useState(initialDate), [cursor, setCursor] = useState('');
  return <div className="module-stack"><section className="module-hero"><p className="module-eyebrow">Daily priorities</p><h1>{employee ? 'Your daily work' : 'Operational overview'}</h1><p>Start with missing work and items needing review.</p>
    {employee && <div className="button-cluster"><a className="button-link" href="/my-entries">My entries and corrections</a><a className="button-link button-link--secondary" href="/schedule">My schedule</a><a className="button-link button-link--secondary" href="/pay">My pay</a></div>}
  </section><label className="form-field">Business date<input type="date" required value={date} onChange={event => { if (/^\d{4}-\d{2}-\d{2}$/u.test(event.target.value)) { setDate(event.target.value); setCursor(''); } }} /></label>
    {cursor && <button className="module-button module-button--secondary" onClick={() => setCursor('')}>First locations</button>}
    <SummaryRead key={`${selection}:${date}:${cursor}`} selection={selection} date={date} cursor={cursor} onNext={setCursor} />
  </div>;
}
