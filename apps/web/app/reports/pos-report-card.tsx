'use client';
import { useState, type FormEvent } from 'react';
import { apiGet } from '../module-client-utils';
import { gallonsText, shortOver, usd, type PosSalesReport, type PosTillsReport } from '../../lib/pos-report';

/**
 * POS reports for a chosen period (owner, 18 Nov 2026): "POS sales" from the checked day reports and
 * "Tills · short / over" from the till reports, with Excel and PDF downloads.
 */
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : 'The report is unavailable right now. Try again.';
const firstOfMonth = (date: string) => `${date.slice(0, 7)}-01`;

export function PosReportCard({ locationId, locationName, today, canExport }: { readonly locationId: string; readonly locationName: string; readonly today: string; readonly canExport: boolean }) {
  const [kind, setKind] = useState<'sales' | 'tills'>('sales');
  const [from, setFrom] = useState(firstOfMonth(today)), [through, setThrough] = useState(today);
  const [report, setReport] = useState<{ kind: 'sales' | 'tills'; from: string; through: string; data: PosSalesReport | PosTillsReport } | null>(null);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const base = `/api/v1/locations/${locationId}/pos/report`;
  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (from > through) { setMessage('“From” must be on or before “Through”.'); return; }
    setBusy(true); setMessage('');
    try { setReport({ kind, from, through, data: await apiGet<PosSalesReport | PosTillsReport>(`${base}?${new URLSearchParams({ kind, from, through })}`) }); }
    catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  const fileHref = (format: 'xlsx' | 'pdf') => report === null ? '#' : `${base}/export?${new URLSearchParams({ kind: report.kind, from: report.from, through: report.through, format, place: locationName })}`;
  return <section className="module-card pos-report" aria-labelledby="pos-report-h">
    <h2 id="pos-report-h">POS reports</h2>
    <form className="pos-report__form" onSubmit={(event) => void generate(event)}>
      <div className="ld-seg" role="group" aria-label="POS report">
        <button type="button" aria-pressed={kind === 'sales'} onClick={() => setKind('sales')}>POS sales</button>
        <button type="button" aria-pressed={kind === 'tills'} onClick={() => setKind('tills')}>Tills · short / over</button>
      </div>
      <label className="form-field">POS from<input type="date" value={from} max={today} onChange={(event) => setFrom(event.target.value)} required /></label>
      <label className="form-field">POS through<input type="date" value={through} max={today} onChange={(event) => setThrough(event.target.value)} required /></label>
      <button className="module-button" disabled={busy}>{busy ? 'Generating…' : 'Generate POS report'}</button>
    </form>
    {message !== '' && <p role="alert" className="module-message module-message--error">{message}</p>}
    {report !== null && (report.kind === 'sales' ? <Sales report={report.data as PosSalesReport} place={locationName} /> : <Tills report={report.data as PosTillsReport} place={locationName} />)}
    {report !== null && canExport && <div className="pos-actions">
      <a className="module-button module-button--secondary" href={fileHref('xlsx')} download>Download Excel</a>
      <a className="module-button module-button--secondary" href={fileHref('pdf')} download>Download PDF</a>
    </div>}
    <p className="field-note">Only checked numbers count (saved, or fixed by a manager or owner). Flagged reports wait for a fix. Employees see their own tills on the POS reports page.</p>
  </section>;
}

function Row({ label, value }: { readonly label: string; readonly value: string }) {
  return <div className="pos-row"><span>{label}</span><b>{value}</b></div>;
}

function Sales({ report, place }: { readonly report: PosSalesReport; readonly place: string }) {
  return <div className="module-stack" role="region" aria-label="POS sales report">
    <div><h3>POS sales · {place}</h3><p className="field-note">{report.from} – {report.through} · {report.counted} of {report.days_in_period} day reports{report.fixed ? ` · ${report.fixed} fixed` : ''}{report.waiting ? ` · ${report.waiting} waiting for a fix` : ''}</p></div>
    <div className="pos-numbers">
      <Row label="Total sales" value={usd(report.totals.total_sales)} /><Row label="Fuel sales" value={usd(report.totals.fuel_sales)} />
      <Row label="Non-fuel (merch)" value={usd(report.totals.merch_sales)} /><Row label="Taxes" value={usd(report.totals.taxes)} />
      <Row label="Payment out" value={usd(report.totals.payment_out)} />
      {report.grades.map((grade) => <Row key={grade.grade} label={grade.grade} value={`${gallonsText(grade.gallons)} · ${usd(grade.cents)}`} />)}
    </div>
    {report.rows.length > 0 && <div className="report-table-scroll"><table className="report-table">
      <thead><tr><th scope="col">Day</th><th scope="col">Status</th><th scope="col">Total</th><th scope="col">Fuel</th><th scope="col">Merch</th><th scope="col">Taxes</th></tr></thead>
      <tbody>{report.rows.map((row) => <tr key={row.date}><td data-label="Day">{row.date}</td><td data-label="Status">{row.status}</td><td data-label="Total">{usd(row.total_sales)}</td>
        <td data-label="Fuel">{usd(row.fuel_sales)}</td><td data-label="Merch">{usd(row.merch_sales)}</td><td data-label="Taxes">{usd(row.taxes)}</td></tr>)}</tbody>
    </table></div>}
  </div>;
}

function Tills({ report, place }: { readonly report: PosTillsReport; readonly place: string }) {
  return <div className="module-stack" role="region" aria-label="Tills short and over report">
    <div><h3>Tills · short / over · {place}</h3><p className="field-note">{report.from} – {report.through} · {report.counted} tills{report.waiting ? ` · ${report.waiting} waiting for a fix` : ''}</p></div>
    <div className="pos-numbers">
      <Row label="Total short" value={usd(report.short_cents)} /><Row label="Total over" value={usd(report.over_cents)} /><Row label="Net" value={shortOver(report.net_cents)} />
      {report.people.map((person) => <Row key={person.person} label={`${person.person} · ${person.tills} tills`} value={`short ${usd(person.short_cents)} · over ${usd(person.over_cents)}`} />)}
    </div>
    {report.rows.length > 0 && <div className="report-table-scroll"><table className="report-table">
      <thead><tr><th scope="col">Day</th><th scope="col">Shift</th><th scope="col">Register</th><th scope="col">Person</th><th scope="col">Short / over</th></tr></thead>
      <tbody>{report.rows.map((row, index) => <tr key={`${row.date}-${index}`}><td data-label="Day">{row.date}</td><td data-label="Shift">{row.shift}</td><td data-label="Register">{row.register}</td>
        <td data-label="Person">{row.person}</td><td data-label="Short / over">{row.status === 'Saved' || row.status === 'Fixed' ? shortOver(row.short_over) : row.status}</td></tr>)}</tbody>
    </table></div>}
  </div>;
}
