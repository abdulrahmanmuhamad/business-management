'use client';
import { useState, type FormEvent } from 'react';
import { SupportBootstrapClient } from '../pending/support-bootstrap-client';
import { useAuthorizedRead } from '../use-authorized-read';
import { apiGet, ApiRequestError } from '../module-client-utils';

interface Line { readonly id: string; readonly label: string; readonly state: 'healthy' | 'degraded' | 'unconfigured' | 'unknown'; readonly detail: string }
interface Report { readonly id: string; readonly created_at: string; readonly route: string | null; readonly observed_status: number | null; readonly app_version: string | null; readonly request_ids: readonly string[]; readonly description: string; readonly idempotency_key_sha256: string | null }
interface Attempt { readonly request_id: string; readonly recorded_at: string; readonly method: string; readonly route: string; readonly status: number; readonly outcome: string; readonly duration_ms: number }
const stateText: Record<Line['state'], string> = { healthy: 'Healthy', degraded: 'Needs attention', unconfigured: 'Not configured', unknown: 'Unknown' };
const stateTone: Record<Line['state'], string> = { healthy: 'status-pill--ok', degraded: 'status-pill--warning', unconfigured: '', unknown: '' };

export function PlatformClient() {
  const read = useAuthorizedRead<{ status: string; database: string }>('/api/v1/platform/health');
  const status = useAuthorizedRead<{ overall: Line['state']; evaluated_at: string; lines: readonly Line[] }>('/api/v1/platform/status');
  const reports = useAuthorizedRead<{ items: readonly Report[] }>('/api/v1/platform/problem-reports');
  return <><p className="module-eyebrow">Platform administration</p><h1>Technical dashboard</h1><p>Business information requires active owner-approved support access.</p>
    {read.loading && <p role="status">Checking technical health…</p>}{read.error && <p role="alert">{read.error}</p>}
    {read.data && <section className="module-card"><h2>System health</h2><p>Application: {read.data.status}. Database: {read.data.database}.</p></section>}
    <button className="module-button module-button--secondary" disabled={read.loading} onClick={() => { void read.refresh(); void status.refresh(); void reports.refresh(); }}>Retry technical health</button>
    {/* OP-04: measured service state. Not configured and unknown are never shown as healthy. */}
    {status.data && <section className="module-card" aria-labelledby="service-state-heading"><h2 id="service-state-heading">Service state: {stateText[status.data.overall]}</h2>
      <div className="table-scroll"><table className="owner-table"><thead><tr><th scope="col">Part</th><th scope="col">State</th><th scope="col">Detail</th></tr></thead>
        <tbody>{status.data.lines.map(line => <tr key={line.id}><th scope="row">{line.label}</th><td><span className={`status-pill ${stateTone[line.state]}`}>{stateText[line.state]}</span></td><td>{line.detail}</td></tr>)}</tbody></table></div>
      <p className="field-note">Checked {new Date(status.data.evaluated_at).toLocaleString()}.</p></section>}
    {status.error && !read.error && <p role="alert">Service state is unavailable: {status.error}</p>}
    {read.data && <TraceLookup />}
    {reports.data && <section className="module-card" aria-labelledby="reports-heading"><h2 id="reports-heading">Reported problems</h2>
      {reports.data.items.length === 0 ? <p className="empty-inline">No problems reported.</p> : <ul className="record-list">{reports.data.items.map(report => <li key={report.id} className="record-row record-row--static"><span>
        <strong>{report.id.slice(0, 8).toUpperCase()}</strong> · {new Date(report.created_at).toLocaleString()} · {report.route ?? 'no page'}{report.observed_status === null ? '' : ` · saw ${report.observed_status}`} · version {report.app_version ?? 'unknown'}
        <small>{report.description}</small>
        {report.request_ids.length > 0 && <small>Attempt references: {report.request_ids.map(id => id.slice(0, 8).toUpperCase()).join(', ')} (look up below)</small>}</span></li>)}</ul>}
      <p className="field-note">Reports contain the person&apos;s words and technical references only. Looking at business records needs an owner-approved support grant.</p></section>}
    {read.data && <SupportBootstrapClient />}</>;
}

function TraceLookup() {
  const [result, setResult] = useState<{ items: readonly Attempt[]; advice: string } | null>(null), [problem, setProblem] = useState('');
  async function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get('reference') ?? '').trim();
    const query = /^[0-9a-f-]{36}$/iu.test(value) ? `reference=${encodeURIComponent(value)}` : `key=${encodeURIComponent(value)}`;
    try { setResult(await apiGet(`/api/v1/platform/request-traces?${query}`)); setProblem(''); }
    catch (error) { setResult(null); setProblem(error instanceof ApiRequestError ? error.message : 'Lookup failed.'); }
  }
  return <section className="module-card" aria-labelledby="lookup-heading"><h2 id="lookup-heading">Find an attempt</h2>
    <form className="module-form" onSubmit={(event) => { void find(event); }}><label className="form-field">Full attempt reference, or the entry&apos;s key
      <input name="reference" required autoComplete="off" /></label><button className="module-button">Find</button></form>
    {problem && <p role="alert">{problem}</p>}
    {result && <><p><strong>Suggested next step:</strong> {result.advice}</p>
      {result.items.length > 0 && <div className="table-scroll"><table className="owner-table"><thead><tr><th scope="col">When</th><th scope="col">Attempt</th><th scope="col">Request</th><th scope="col">Answer</th></tr></thead>
        <tbody>{result.items.map(item => <tr key={`${item.request_id}:${item.recorded_at}`}><td>{new Date(item.recorded_at).toLocaleString()}</td><td>{item.request_id.slice(0, 8).toUpperCase()}</td>
          <td>{item.method} {item.route}</td><td>{item.outcome === 'aborted' ? 'No answer sent (connection closed)' : `${item.status} in ${item.duration_ms} ms`}</td></tr>)}</tbody></table></div>}</>}
  </section>;
}
