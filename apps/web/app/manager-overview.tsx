'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { dashboardModules, summaryLabels, type Dashboard } from './dashboard-model';
import { apiGet, displayDateTime, displayMoney, type ApiRecord, type PageResult } from './module-client-utils';
import { authorityLost, useAuthorizedRead } from './use-authorized-read';
import { loadAllCursorPages } from '../lib/schedule-builder';
import { localDate } from '../lib/employee-presentation';

function windowEndpoint(value: unknown) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return 'Unavailable';
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(value));
}

function useTeamPublished(locationId: string) {
  const [items, setItems] = useState<readonly ApiRecord[]>([]), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const epoch = ++generation.current; setLoading(true); setError('');
    try {
      let snapshot: string | undefined;
      const result = await loadAllCursorPages<ApiRecord>({ fetchPage: async cursor => {
        const page = await apiGet<PageResult & { snapshot: unknown }>(`/api/v1/locations/${locationId}/assignments?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        const next = JSON.stringify(page.snapshot);
        if (snapshot !== undefined && snapshot !== next) throw Error('Published schedule changed while loading. Refresh to read a consistent version.');
        snapshot = next; return page;
      } });
      if (epoch === generation.current) setItems(result.items);
    } catch (failure) {
      if (epoch !== generation.current) return;
      if (authorityLost(failure)) setItems([]);
      setError(authorityLost(failure) ? 'Schedule access denied or revoked. Protected shifts have been cleared.' : 'Schedule temporarily unavailable. The last successful view may be stale. Refresh to retry.');
    } finally { if (epoch === generation.current) setLoading(false); }
  }, [locationId]);
  useEffect(() => {
    const initial = window.setTimeout(() => { void refresh(); }, 0); const epoch = generation;
    const focus = () => { void refresh(); }; window.addEventListener('focus', focus); const timer = window.setInterval(focus, 30_000);
    return () => { epoch.current++; window.clearTimeout(initial); window.removeEventListener('focus', focus); window.clearInterval(timer); };
  }, [refresh]);
  return { items, loading, error, refresh };
}

function PublishedToday({ locationId, date }: { readonly locationId: string; readonly date: string }) {
  const read = useTeamPublished(locationId);
  const assignments = read.items.filter(item => item.state === 'published' && localDate(String(item.starts_at), String(item.timezone)) <= date && localDate(new Date(Date.parse(String(item.ends_at)) - 1), String(item.timezone)) >= date).toSorted((a, b) => Date.parse(String(a.starts_at)) - Date.parse(String(b.starts_at)));
  const time = (item: ApiRecord) => new Intl.DateTimeFormat('en-US', { timeZone: String(item.timezone), month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).formatRange(new Date(String(item.starts_at)), new Date(String(item.ends_at)));
  return <section className="module-card"><div className="section-heading-row"><h2>Published team schedule</h2><a className="text-link" href={`/schedule?location=${locationId}&date=${date}`}>View schedule →</a></div><p className="field-note">{date} · Published hours, including overnight continuations.</p>
    {read.loading && <p role="status">Loading published shifts…</p>}{read.error && <p role="alert">{read.error}</p>}
    {assignments.map(item => <article className="manager-attention-row" key={String(item.id)}><div><strong>Employee {String(item.subject_membership_id).slice(0, 8)}</strong><p>{time(item)}</p><small>{String(item.timezone)} · Published · Revision {String(item.version)}</small></div></article>)}
    {!read.loading && !read.error && assignments.length === 0 && <p>No published shifts on this date.</p>}
    <button className="module-button module-button--secondary" disabled={read.loading} onClick={() => void read.refresh()}>Refresh schedule</button>
  </section>;
}
function LocationOverview({ item }: { readonly item: Dashboard }) {
  const modules = dashboardModules(item);
  const attention = modules.filter(({ key }) => ['missing', 'incomplete', 'stale', 'unavailable'].includes(item[key].state));
  const href = (module: string) => `/operations?location=${item.location_id}&date=${item.business_date}&module=${module}`;
  return <section className="module-stack" aria-label={`${item.name} overview`}><div className="section-heading-row manager-overview-scope"><h2>{item.name}</h2><small>Checked {displayDateTime(item.as_of)}</small></div><div className="manager-overview-grid">
    <section className="module-card"><h2>Needs your attention</h2>{attention.length === 0 ? <p>No missing work or exceptions reported by these sources.</p> : attention.map(({ key, label, module }) => <article className="manager-attention-row" key={key}><div><strong>{label}</strong><p>{summaryLabels[item[key].state]}</p></div><a className="button-link" href={href(module)}>Review</a></article>)}<p className="field-note">Source status is separate from work review. <a href={`/workforce?location=${item.location_id}&date=${item.business_date}`}>Open hours & work review →</a></p></section>
    <PublishedToday key={`${item.location_id}:${item.business_date}`} locationId={item.location_id} date={item.business_date} />
    <section className="module-card"><h2>Daily submissions</h2><table className="manager-source-table"><thead><tr><th scope="col">Source</th><th scope="col">Status</th><th scope="col">Review</th></tr></thead><tbody>{modules.map(({ key, label, module }) => <tr key={key}><th scope="row">{label}</th><td>{summaryLabels[item[key].state]}</td><td>{!['disabled', 'not_applicable'].includes(item[key].state) && <a href={href(module)}>Open →</a>}</td></tr>)}</tbody></table><p className="field-note">Receipt, completeness, review and reconciliation remain separate.</p></section>
    {item.type !== 'restaurant' && <section className="module-card"><h2>PNC comparison</h2><p>{summaryLabels[item.pnc.state]}</p><p>Local start date: {item.pnc_local_start_date}. This window is separate from the business day.</p>{item.pnc.starts_at && <p>{windowEndpoint(item.pnc.starts_at)} – {windowEndpoint(item.pnc.ends_at)}</p>}{item.pnc.difference && <dl className="metric-list"><div><dt>Report − recorded drops</dt><dd>{displayMoney(item.pnc.difference)}</dd></div></dl>}<a className="text-link" href={href('pnc')}>Review authoritative source and totals →</a></section>}
  </div></section>;
}
export function ManagerOverview({ selection, initialDate }: { readonly selection: string; readonly initialDate: string }) {
  const [date, setDate] = useState(initialDate), [cursor, setCursor] = useState('');
  const query = new URLSearchParams({ business_date: date, ...(selection === 'all' ? { limit: '5', ...(cursor ? { cursor } : {}) } : {}) });
  const read = useAuthorizedRead<Dashboard | { items: readonly Dashboard[]; next_cursor: string | null }>(selection === 'all' ? `/api/v1/dashboards/managed?${query}` : `/api/v1/locations/${selection}/dashboard?${query}`);
  const items = read.data ? 'items' in read.data ? read.data.items : [read.data] : [];
  return <div className="module-stack"><div className="manager-overview-title"><header className="manager-heading"><p className="module-eyebrow">Manager overview</p><h1>Your location, at a glance</h1><p>Review missing submissions and published team work.</p></header>
    <div className="module-toolbar"><label className="form-field">Business date<input type="date" required value={date} onChange={event => { if (/^\d{4}-\d{2}-\d{2}$/u.test(event.target.value)) { setDate(event.target.value); setCursor(''); } }} /></label><button className="module-button module-button--secondary" disabled={read.loading} onClick={() => void read.refresh()}>Refresh overview</button></div></div>
    {read.loading && <p role="status">Loading operational sources…</p>}{read.error && <p role="alert">{read.error}</p>}{items.map(item => <LocationOverview key={item.location_id} item={item} />)}{read.data && items.length === 0 && <p>No locations available under current dashboard permissions.</p>}
    <div className="button-cluster">{cursor && <button className="module-button module-button--secondary" onClick={() => setCursor('')}>First locations</button>}{read.data && 'items' in read.data && read.data.next_cursor && <button className="module-button module-button--secondary" onClick={() => setCursor(read.data && 'items' in read.data ? read.data.next_cursor ?? '' : '')}>Next locations</button>}</div>
  </div>;
}
