'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, displayDateTime } from './module-client-utils';
import { authorityLost } from './use-authorized-read';
import { dashboardModules, summaryLabels, type Dashboard } from './dashboard-model';

export function monthDates(month: string, today: string): string[] {
  if (!/^\d{4}-\d{2}$/u.test(month)) return [];
  const last = new Date(`${month}-01T00:00:00Z`); last.setUTCMonth(last.getUTCMonth() + 1); last.setUTCDate(0);
  return Array.from({ length: last.getUTCDate() }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`).filter(date => date <= today);
}
const needsAttention = (item: Dashboard) => dashboardModules(item).filter(({ key }) => ['missing', 'incomplete', 'stale', 'unavailable'].includes(item[key].state));

export function OwnerOverview({ selection, initialDate, locationIds }: { readonly selection: string; readonly initialDate: string; readonly locationIds: readonly string[] }) {
  const [month, setMonth] = useState(initialDate.slice(0, 7)), [items, setItems] = useState<readonly Dashboard[] | null>(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState('');
  const generation = useRef(0);
  const budgets = useRef(new Map<string, { start: number; count: number }>());
  const [progress, setProgress] = useState('');
  const dates = monthDates(month, initialDate);
  const refresh = useCallback(async () => {
    const epoch = ++generation.current; setLoading(true); setError('');
    try {
      const results: Dashboard[] = [];
      // The server shell supplies the complete authorized location inventory.
      // Exact-location reads avoid exhausting the shared managed-list bucket.
      for (const date of monthDates(month, initialDate)) {
        if (epoch !== generation.current) return;
        const ids = selection === 'all' ? locationIds : [selection];
        for (let offset = 0; offset < ids.length; offset += 3) {
          const batch = await Promise.all(ids.slice(offset, offset + 3).map(async id => {
            const previous = budgets.current.get(id);
            if (previous && previous.count >= 30 && Date.now() - previous.start < 60_000) {
              setProgress('Waiting for the existing read window before continuing. No partial totals are displayed.');
              await new Promise(resolve => window.setTimeout(resolve, 60_000 - (Date.now() - previous.start)));
            }
            if (epoch !== generation.current) return null;
            const current = budgets.current.get(id);
            budgets.current.set(id, current && Date.now() - current.start < 60_000 ? { ...current, count: current.count + 1 } : { start: Date.now(), count: 1 });
            const result = await apiGet<Dashboard>(`/api/v1/locations/${id}/dashboard?business_date=${date}`);
            // Start the client window after the first response so the next
            // window cannot begin before the server's corresponding window.
            const budget = budgets.current.get(id);
            if (budget?.count === 1) budgets.current.set(id, { ...budget, start: Date.now() });
            return result;
          }));
          if (epoch !== generation.current) return;
          results.push(...batch.filter((item): item is Dashboard => item !== null));
        }
        setProgress(`Checked through ${date}. Loading the complete selected period…`);
      }
      if (epoch === generation.current) setItems(results);
    } catch (failure) {
      if (epoch !== generation.current) return;
      if (authorityLost(failure)) setItems(null);
      setError(authorityLost(failure) ? 'Access denied or revoked. Protected information has been cleared.' : 'Month overview temporarily unavailable. Previous results may be stale; refresh to retry. No partial totals are displayed.');
    } finally { if (epoch === generation.current) setLoading(false); }
  }, [month, initialDate, selection, locationIds]);
  useEffect(() => { const timer = window.setTimeout(() => void refresh(), 0); const epoch = generation; return () => { epoch.current++; window.clearTimeout(timer); }; }, [refresh]);
  const locations = [...new Set(items?.map(item => item.location_id))];
  const attention = items?.filter(item => needsAttention(item).length > 0) ?? [];
  return <div className="module-stack owner-overview">
    <div className="section-heading-row"><label className="form-field">Period<select value={month === initialDate.slice(0, 7) ? 'current' : month} onChange={event => { setItems(null); setMonth(event.target.value === 'current' ? initialDate.slice(0, 7) : event.target.value); }}><option value="current">Current month</option>{Array.from({ length: 5 }, (_, index) => { const date = new Date(`${initialDate.slice(0, 7)}-01T00:00:00Z`); date.setUTCMonth(date.getUTCMonth() - index - 1); const value = date.toISOString().slice(0, 7); return <option key={value}>{value}</option>; })}</select></label><div className="button-cluster"><a className="module-button module-button--secondary" href={`/administration?location=${selection}&view=people#invitations`}>Invite user</a><a className="module-button" href={`/reports?location=${selection}`}>View reports</a></div></div>
    <header className="owner-heading"><h1>The whole business. One clear view.</h1><p>{dates[0]} – {dates.at(-1)} · Location business dates · {month === initialDate.slice(0, 7) ? 'Current month through today' : 'Completed calendar month'}.</p><p className="field-note">Each location retains its timezone and business-day cutoff. PNC uses its separate local reporting window. Checks are read sequentially and may have different source update times.</p></header>
    {error && <p role="alert">{error}</p>}<button className="module-button module-button--secondary" disabled={loading} onClick={() => void refresh()}>{loading ? 'Loading complete month context…' : 'Refresh overview'}</button>{loading && <p role="status">{progress || 'Reading authorized source status…'}</p>}
    {items !== null && <><div className="owner-stats">{[['Managed locations', locations.length, 'Returned by authorized dashboard reads'], ['Location-day checks', items.length, 'All location pages loaded for each date'], ['Complete location-days', items.filter(item => item.completeness === 'complete').length, 'Required source status, not financial close'], ['Needs attention', attention.length, 'Location-days with missing, stale or unavailable sources']].map(([label, value, note]) => <article className="module-card" key={label}><h2>{label}</h2><strong className="owner-stat">{value}</strong><p className="field-note">{note}</p></article>)}</div>
    <div className="owner-overview-grid"><section className="module-card"><h2>Location comparison</h2><div className="owner-table-wrap"><table className="owner-table"><thead><tr><th>Location</th><th>Days checked</th><th>Complete</th><th>Needs attention</th><th>Workspace</th></tr></thead><tbody>{locations.map(id => { const rows = items.filter(item => item.location_id === id), latest = rows.at(-1); if (!latest) return null; return <tr key={id}><th scope="row">{latest.name}<small>{latest.type === 'restaurant' ? 'Restaurant' : 'Gas station'}</small></th><td>{rows.length}</td><td>{rows.filter(item => item.completeness === 'complete').length}</td><td>{rows.filter(item => needsAttention(item).length).length}</td><td><a href={`/operations?location=${id}&date=${latest.business_date}`}>Open workspace →</a></td></tr>; })}</tbody></table></div>{locations.length === 0 && <p>No authorized location summaries for this period.</p>}<p className="field-note">These are operational source checks. Missing and unavailable information is never treated as a monetary zero.</p></section>
    <section className="module-card"><h2>Needs attention</h2><div className="owner-attention">{attention.map(item => <details key={`${item.location_id}:${item.business_date}`}><summary>{item.name} · {item.business_date}<small>{needsAttention(item).length} source checks</small></summary>{needsAttention(item).map(({ key, label, module }) => <p key={key}><a href={`/operations?location=${item.location_id}&date=${item.business_date}&module=${module}`}>{label} · {summaryLabels[item[key].state]} →</a></p>)}<small>Checked {displayDateTime(item.as_of)}</small></details>)}</div>{attention.length === 0 && <p>No attention flags in the returned source checks.</p>}</section>
    <section className="module-card"><h2>Pending owner decisions</h2><p>Review private advance decisions in Pay and owner approvals in Support access. These queues have separate authority and are not combined into a dashboard count.</p><div className="button-cluster"><a href={`/pay?location=${selection}`}>Workforce & Pay →</a><a href={`/administration?location=${selection}&view=support`}>Support access →</a></div></section>
    <section className="module-card"><h2>Business trends <span className="owner-coming">Coming soon</span></h2><p>Monthly sales and payout aggregates are not supplied by the dashboard. Use the existing operational reports for exact authorized values and revisions.</p></section></div></>}
  </div>;
}
