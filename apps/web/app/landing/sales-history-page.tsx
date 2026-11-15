'use client';

import { useCallback, useEffect, useState } from 'react';
import { ApiRequestError, apiGet, apiSend, idempotencyKey } from '../module-client-utils';
import './landing.css';

/**
 * Upload past sales (owner, 15 Nov 2026): get the template, upload and check, then add to history. Uploaded rows only
 * feed the sales chart; the system's own numbers win on the same day. A whole upload can be undone.
 */
interface Check { readonly rows: number; readonly problems: readonly { readonly row: number; readonly message: string }[]; readonly problem_count: number;
  readonly from: string | null; readonly through: string | null; readonly locations: number; readonly read: number }
interface Upload { readonly id: string; readonly filename: string; readonly rows: number; readonly by: string; readonly at: string; readonly from: string | null; readonly through: string | null }
const monthYear = (date: string | null) => date === null ? '' : new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', year: 'numeric' });
const when = (at: string) => new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const message = (error: unknown) => error instanceof ApiRequestError ? error.message : 'Something went wrong. Try again.';

export function SalesHistoryPage() {
  const [file, setFile] = useState<{ name: string; text: string } | null>(null), [check, setCheck] = useState<Check | null>(null);
  const [uploads, setUploads] = useState<readonly Upload[] | null>(null), [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null), [confirming, setConfirming] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setUploads((await apiGet<{ uploads: Upload[] }>('/api/v1/sales-history')).uploads); } catch { setUploads([]); }
  }, []);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);

  async function choose(list: FileList | null) {
    const picked = list?.[0]; setNotice(null); setCheck(null);
    if (!picked) return;
    if (picked.size > 3_000_000) { setNotice({ ok: false, text: 'The file is too large. Split it into files under 3 MB.' }); return; }
    const text = await picked.text(), next = { name: picked.name, text };
    setFile(next); setBusy(true);
    try { setCheck(await apiSend<Check>('/api/v1/sales-history/check', 'POST', { filename: next.name, text: next.text }, idempotencyKey('sales-history-check'))); }
    catch (error) { setNotice({ ok: false, text: message(error) }); }
    finally { setBusy(false); }
  }
  async function add() {
    if (file === null) return;
    setBusy(true); setNotice(null);
    try {
      const saved = await apiSend<{ rows: number; skipped: number }>('/api/v1/sales-history', 'POST', { filename: file.name, text: file.text }, idempotencyKey('sales-history'));
      setNotice({ ok: true, text: `Added ${saved.rows.toLocaleString('en-US')} rows to history.${saved.skipped ? ` ${saved.skipped} rows with a problem were skipped.` : ''}` });
      setFile(null); setCheck(null); await load();
    } catch (error) { setNotice({ ok: false, text: message(error) }); }
    finally { setBusy(false); }
  }
  async function undo(upload: Upload) {
    setBusy(true); setNotice(null);
    try { await apiSend(`/api/v1/sales-history/${upload.id}`, 'DELETE', null, idempotencyKey('sales-history-undo')); setNotice({ ok: true, text: `${upload.filename} was undone.` }); await load(); }
    catch (error) { setNotice({ ok: false, text: message(error) }); }
    finally { setBusy(false); }
  }
  function problemRows() {
    if (check === null) return;
    const lines = ['row,problem', ...check.problems.map((item) => `${item.row},"${item.message.replaceAll('"', '""')}"`)];
    const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    const link = document.createElement('a'); link.href = url; link.download = 'problem-rows.csv'; link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <div className="ld" style={{ maxWidth: 720 }}>
    <div className="ld-head">
      <a className="ld-back" href="/sales">‹ Sales</a>
      <p className="ld-eyebrow">Settings · owner only</p>
      <h1>Upload past sales</h1>
      <p style={{ marginTop: 4, fontSize: 14, color: 'var(--ld-soft-ink)' }}>Add sales from before you used the system, so “Compare with last year” works now instead of next year.</p>
    </div>
    {notice !== null && <p className={`module-message ${notice.ok ? 'module-message--success' : 'module-message--error'}`} role={notice.ok ? 'status' : 'alert'}>{notice.text}</p>}

    <section className="ld-card" aria-labelledby="sh-1">
      <h2 id="sh-1" style={{ fontSize: 16 }}>1 · Get the template</h2>
      <a href="/api/v1/sales-history/template" download style={{ minHeight: 48, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 12, border: '1px solid var(--ld-accent)', fontWeight: 700, textDecoration: 'none' }}>Download the CSV template</a>
      <p className="ld-note" style={{ fontSize: 13 }}>Open it in Excel or Google Sheets. One row per location per day. Save as CSV.</p>
      <div className="ld-table-wrap" style={{ border: '1px solid var(--ld-seg)', borderRadius: 10 }}>
        <table className="ld-table" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
          <thead><tr>{['date', 'location', 'inside_sales', 'gas_sales', 'gal_regular', 'gal_mid', 'gal_premium', 'gal_diesel', 'period'].map((column) => <th key={column} scope="col" style={{ textTransform: 'none' }}>{column}</th>)}</tr></thead>
          <tbody>
            <tr><td>2025-11-01</td><td>Station 1</td><td>3120.45</td><td>8410.20</td><td>1820</td><td>310</td><td>420</td><td>290</td><td>day</td></tr>
            <tr><td>2025-11-01</td><td>Station 2</td><td>1980.00</td><td /><td>1240</td><td /><td>260</td><td /><td>day</td></tr>
          </tbody>
        </table>
      </div>
      <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: 'var(--ld-soft-ink)', display: 'flex', flexDirection: 'column', gap: 4 }}>
        <li><strong>date</strong>: year-month-day, like 2025-11-01. Before the day you started using the system.</li>
        <li><strong>location</strong>: the name exactly as in the system.</li>
        <li><strong>Dollars</strong>: numbers only, no $ or commas (3120.45).</li>
        <li><strong>Gallons</strong>: whole numbers per grade.</li>
        <li>Leave a cell empty if you don&apos;t have it. Empty is not zero.</li>
        <li>Monthly totals only? Use the first day of the month and type <strong>month</strong> in the <strong>period</strong> column.</li>
      </ul>
    </section>

    <section className="ld-card" aria-labelledby="sh-2">
      <h2 id="sh-2" style={{ fontSize: 16 }}>2 · Upload and check</h2>
      <label style={{ minHeight: 96, border: '2px dashed var(--ld-dash)', borderRadius: 12, background: 'var(--ld-placeholder)', fontSize: 15, fontWeight: 700, color: 'var(--ld-accent)', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
        {file === null ? 'Choose CSV file' : `Choose another file (${file.name})`}
        <input type="file" accept=".csv,text/csv" className="visually-hidden" disabled={busy} onChange={(event) => { void choose(event.target.files); event.target.value = ''; }} />
      </label>
      {busy && check === null && file !== null && <p role="status" className="ld-note">Checking {file.name}…</p>}
      {check !== null && file !== null && <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 12, borderRadius: 10, background: 'var(--ld-bg)' }}>
        <strong style={{ fontSize: 14 }}>{file.name} · {check.read.toLocaleString('en-US')} rows</strong>
        {check.rows > 0 && <span className="ld-over" style={{ fontSize: 13 }}>✓ {check.rows.toLocaleString('en-US')} rows ready{check.from ? ` · ${monthYear(check.from)} – ${monthYear(check.through)}` : ''} · {check.locations} location{check.locations === 1 ? '' : 's'}</span>}
        {check.problem_count > 0 && <>
          <span className="ld-short" style={{ fontSize: 13 }}>{check.problem_count} row{check.problem_count === 1 ? ' has a problem and' : 's have a problem and'} will be skipped:</span>
          <span className="ld-note">{check.problems.slice(0, 3).map((item) => `Row ${item.row} · ${item.message}`).join(' · ')}{check.problem_count > 3 ? ` · +${check.problem_count - 3} more` : ''}</span>
          <button type="button" onClick={problemRows} style={{ alignSelf: 'flex-start', background: 'none', border: 0, padding: 0, font: 'inherit', fontSize: 13, fontWeight: 600, color: 'var(--ld-accent)', textDecoration: 'underline', cursor: 'pointer' }}>Download the problem rows</button>
        </>}
      </div>}
    </section>

    <section className="ld-card" aria-labelledby="sh-3">
      <h2 id="sh-3" style={{ fontSize: 16 }}>3 · Add to history</h2>
      <p style={{ fontSize: 13, color: 'var(--ld-soft-ink)' }}>Past sales show only in the sales chart. They never change over / short, fuel inventory or reports. Where the system already has a number for a day, the system&apos;s number wins.</p>
      <button type="button" disabled={busy || check === null || check.rows === 0} onClick={() => void add()}
        style={{ minHeight: 52, border: 0, borderRadius: 12, background: 'var(--ld-accent)', color: 'var(--ld-on-accent)', font: 'inherit', fontWeight: 800, fontSize: 16, opacity: busy || check === null || check.rows === 0 ? 0.55 : 1 }}>
        {check === null || check.rows === 0 ? 'Add rows' : `Add ${check.rows.toLocaleString('en-US')} rows`}</button>
      <p className="ld-note" style={{ textAlign: 'center' }}>You can undo a whole upload later from this page.</p>
    </section>

    <section className="ld-card ld-card--tight" aria-labelledby="sh-4">
      <h2 id="sh-4" style={{ fontSize: 16 }}>Past uploads</h2>
      {uploads === null ? <p role="status" className="ld-note">Loading…</p> : uploads.length === 0 ? <p className="ld-empty">No uploads yet.</p>
        : uploads.map((upload) => <div key={upload.id} className="ld-row" style={{ fontSize: 14 }}>
          <span><strong>{upload.filename}</strong><br /><span className="ld-note">{when(upload.at)} · {upload.rows.toLocaleString('en-US')} rows · {monthYear(upload.from)} – {monthYear(upload.through)} · by {upload.by}</span></span>
          <button type="button" disabled={busy} onClick={() => { if (confirming === upload.id) { setConfirming(null); void undo(upload); } else setConfirming(upload.id); }} style={{ minHeight: 40, padding: '0 12px', border: '1px solid var(--ld-border)', borderRadius: 10, background: 'var(--ld-card)', font: 'inherit', fontSize: 13, fontWeight: 600, color: 'var(--ld-short)' }}>{confirming === upload.id ? 'Undo this upload?' : 'Undo'}</button>
        </div>)}
    </section>
  </div>;
}
