'use client';
import { useState, type FormEvent, type ReactNode } from 'react';
import { apiGet } from '../module-client-utils';
import { gallonsText, shortOver, usd, type PosSalesReport, type PosTillsReport } from '../../lib/pos-report';

/**
 * POS reports for a chosen period (owner, 18 Nov 2026; canvas screen 7): "POS sales" from the checked day reports and
 * "Tills · short / over" from the till reports, chosen in the same "Choose what to report" box as Daily operations,
 * with Excel and PDF downloads.
 */
export type PosReportKind = 'sales' | 'tills';
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : 'The report is unavailable right now. Try again.';
const firstOfMonth = (date: string) => `${date.slice(0, 7)}-01`;
const dayLabel = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function PosReportCard({ locationId, locationName, today, canExport, kind, chooser }: {
  readonly locationId: string; readonly locationName: string; readonly today: string; readonly canExport: boolean; readonly kind: PosReportKind; readonly chooser: ReactNode;
}) {
  const [from, setFrom] = useState(firstOfMonth(today)), [through, setThrough] = useState(today);
  const [report, setReport] = useState<{ kind: PosReportKind; from: string; through: string; data: PosSalesReport | PosTillsReport } | null>(null);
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
  const shown = report !== null && report.kind === kind ? report : null;
  const fileHref = (format: 'xlsx' | 'pdf') => shown === null ? '#' : `${base}/export?${new URLSearchParams({ kind: shown.kind, from: shown.from, through: shown.through, format, place: locationName })}`;
  return <div className="reports-layout pos-report">
    <section className="report-controls" aria-label="Report selection">
      <h2>Choose what to report</h2>
      {chooser}
      <form className="pos-report__form" onSubmit={(event) => void generate(event)}>
        <label className="form-field">From<input type="date" value={from} max={today} onChange={(event) => setFrom(event.target.value)} required /></label>
        <label className="form-field">Through<input type="date" value={through} max={today} onChange={(event) => setThrough(event.target.value)} required /></label>
        <label className="form-field pos-report__wide">Locations<input type="text" readOnly value={locationName} /></label>
        <button className="module-button pos-report__wide" disabled={busy}>{busy ? 'Generating…' : 'Generate report'}</button>
      </form>
      {message !== '' && <p role="alert" className="module-message module-message--error">{message}</p>}
    </section>
    {shown !== null && <section className="module-card pos-report__result" aria-label={shown.kind === 'sales' ? 'POS sales report' : 'Tills short and over report'}>
      {shown.kind === 'sales' ? <Sales report={shown.data as PosSalesReport} place={locationName} /> : <Tills report={shown.data as PosTillsReport} place={locationName} />}
      {canExport && <div className="pos-actions">
        <a className="module-button module-button--secondary" href={fileHref('xlsx')} download>Download Excel</a>
        <a className="module-button module-button--secondary" href={fileHref('pdf')} download>Download PDF</a>
      </div>}
    </section>}
    <p className="field-note pos-report__wide">“Tills · short / over” lists every till in the period by person, shift and register, with the period’s total short and over. Only checked numbers count (saved, or fixed by a manager or owner). Employees can open only their own, on the POS reports page.</p>
  </div>;
}

function Pair({ label, value }: { readonly label: string; readonly value: string }) {
  return <><span>{label}</span><b>{value}</b></>;
}

function Sales({ report, place }: { readonly report: PosSalesReport; readonly place: string }) {
  return <>
    <header className="pos-report__head"><h3>POS sales · {place}</h3><p className="field-note">{dayLabel(report.from)} – {dayLabel(report.through)} · {report.counted} of {report.days_in_period} day reports{report.fixed ? ` · ${report.fixed} fixed` : ''}{report.waiting ? ` · ${report.waiting} waiting for a fix` : ''}</p></header>
    <div className="pos-report__pairs">
      <Pair label="Total sales" value={usd(report.totals.total_sales)} /><Pair label="Fuel sales" value={usd(report.totals.fuel_sales)} />
      <Pair label="Non-fuel (merch)" value={usd(report.totals.merch_sales)} /><Pair label="Taxes" value={usd(report.totals.taxes)} />
      {report.pay_ok && <Pair label="Payment out" value={usd(report.totals.payment_out)} />}
      {report.grades.map((grade) => <Pair key={grade.grade} label={grade.grade} value={`${gallonsText(grade.gallons)} · ${usd(grade.cents)}`} />)}
    </div>
    {report.rows.length > 0 && <div className="report-table-scroll"><table className="report-table pos-report__table">
      <thead><tr><th scope="col">Day</th><th scope="col">Total</th><th scope="col">Merch</th></tr></thead>
      <tbody>{report.rows.map((row) => <tr key={row.date}><td data-label="Day">{dayLabel(row.date)}{row.status === 'Saved' ? '' : ` · ${row.status}`}</td>
        <td data-label="Total">{usd(row.total_sales)}</td><td data-label="Merch">{usd(row.merch_sales)}</td></tr>)}</tbody>
    </table></div>}
  </>;
}

function Tills({ report, place }: { readonly report: PosTillsReport; readonly place: string }) {
  return <>
    <header className="pos-report__head"><h3>Tills · short / over · {place}</h3><p className="field-note">{dayLabel(report.from)} – {dayLabel(report.through)} · {report.counted} tills{report.waiting ? ` · ${report.waiting} waiting for a fix` : ''}</p></header>
    <div className="pos-report__pairs">
      <Pair label="Total short" value={usd(report.short_cents)} /><Pair label="Total over" value={usd(report.over_cents)} /><Pair label="Net" value={shortOver(report.net_cents)} />
      {report.people.map((person) => <Pair key={person.person} label={`${person.person} · ${person.tills} tills`} value={`short ${usd(person.short_cents)} · over ${usd(person.over_cents)}`} />)}
    </div>
    {report.rows.length > 0 && <div className="report-table-scroll"><table className="report-table pos-report__table">
      <thead><tr><th scope="col">Day</th><th scope="col">Shift · register</th><th scope="col">Person</th><th scope="col">Short / over</th></tr></thead>
      <tbody>{report.rows.map((row, index) => <tr key={`${row.date}-${index}`}><td data-label="Day">{dayLabel(row.date)}</td><td data-label="Shift · register">{row.shift} · {row.register}</td>
        <td data-label="Person">{row.person}</td><td data-label="Short / over">{row.status === 'Saved' || row.status === 'Fixed' ? shortOver(row.short_over) : row.status}</td></tr>)}</tbody>
    </table></div>}
  </>;
}
