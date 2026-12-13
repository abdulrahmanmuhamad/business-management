'use client';
import { useEffect, useState } from 'react';
import type { TankCompliancePage, TankComplianceStatus, TankLeakTest } from '@bm/database';
import { apiGet } from '../module-client-utils';

/** Tank compliance (owner, 13 Dec 2026): a month passes only when every leak test in it passed and every tank was tested. */
const STATUS: Readonly<Record<TankComplianceStatus, { readonly text: string; readonly tone: string }>> = {
  passed: { text: 'Passed', tone: 'ok' }, failed: { text: 'Failed', tone: 'bad' }, missing: { text: 'Missing a test', tone: 'bad' },
  in_progress: { text: 'In progress', tone: 'warn' }, no_tanks: { text: 'No tanks yet', tone: 'idle' }
};
const GRADE: Readonly<Record<string, string>> = { regular: 'Regular', mid: 'Mid-grade', premium: 'Premium', diesel: 'Diesel' };
const monthName = (m: string) => new Date(`${m}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
const num = (n: number | null, digits = 1) => n === null ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const testType = (t: TankLeakTest) => `${t.test_type === 'unknown' ? '' : t.test_type === 'gross' ? 'Gross ' : `${t.test_type} GPH `}${t.method === 'csld' ? 'CSLD' : t.method === 'standard' ? 'Standard' : 'Leak test'}`.trim();

export function TankComplianceClient({ locationId }: { readonly locationId: string }) {
  const [page, setPage] = useState<TankCompliancePage | null>(null), [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    apiGet<TankCompliancePage>(`/api/v1/locations/${locationId}/tank-compliance`).then((p) => { if (live) setPage(p); })
      .catch((e: unknown) => { if (live) setFailed(e instanceof Error ? e.message : 'Tank compliance is unavailable.'); });
    return () => { live = false; };
  }, [locationId]);
  if (page === null) return <div className="module-stack">{failed ? <p role="alert">{failed}</p> : <p role="status">Loading tank compliance…</p>}</div>;
  const when = (iso: string) => new Date(iso).toLocaleString('en-US', { timeZone: page.timezone, month: 'numeric', day: 'numeric', year: '2-digit', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  return <div className="module-stack tank-compliance">
    <header className="owner-heading"><p className="module-eyebrow">Fuel</p><h1>Tank compliance</h1>
      <p>{page.location_name}. Every leak test (CSLD) the tank gauge reports, kept by month. A month passes only when every test passed and every tank was tested.</p>
      <div className="tank-compliance__tools no-print">
        <a className="module-button module-button--secondary" href={`/settings/tank-gauge?location=${locationId}`}>Tank gauge settings</a>
        <button type="button" className="module-button" onClick={() => window.print()}>Print or save as PDF</button>
      </div></header>
    {page.months.map((m) => {
      const s = STATUS[m.status];
      return <section key={m.month} className="module-card tank-compliance__month" aria-labelledby={`tc-${m.month}`}>
        <div className="register-connection__head"><h2 id={`tc-${m.month}`}>{monthName(m.month)}</h2>
          <span className={`register-pill register-pill--${s.tone}`}>{s.text}</span></div>
        {m.tanks.length === 0 ? <p className="field-note">The tank gauge has not reported its tanks yet.</p>
          : <table className="tank-compliance__table"><thead><tr><th scope="col">Tank</th><th scope="col">Test date</th><th scope="col">Test type</th>
            <th scope="col" className="num">Vol</th><th scope="col" className="num">Vol %</th><th scope="col">Result</th></tr></thead>
            <tbody>{m.tanks.flatMap((t) => {
              const name = `${t.tank}-${t.label ?? (t.product ? GRADE[t.product] : 'Tank')}`;
              if (t.tests.length === 0) return [<tr key={`${t.tank}-none`} className="is-missing"><th scope="row">{name}</th><td colSpan={4}>{m.current ? 'No test yet this month' : 'No test this month'}</td>
                <td>{m.current ? '—' : 'MISSING'}</td></tr>];
              return t.tests.map((x, i) => <tr key={x.id} className={x.result === 'failed' ? 'is-failed' : undefined}>
                <th scope="row">{i === 0 ? name : ''}</th><td>{when(x.started_at)}</td><td>{testType(x)}{x.detail && x.source !== 'history' ? ` · ${x.detail}` : ''}</td>
                <td className="num">{num(x.volume)}</td><td className="num">{num(x.percent)}</td>
                <td className={x.result === 'passed' ? 'tank-compliance__pass' : 'tank-compliance__fail'}>{x.result === 'passed' ? 'PASSED' : 'FAILED'}</td></tr>);
            })}</tbody></table>}
      </section>;
    })}
  </div>;
}
