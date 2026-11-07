'use client';
import { useConfirm } from "../confirm-dialog";
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiRequestError, apiGet, apiSend, displayDateTime, idempotencyKey, quantityText, type ApiRecord, type PageResult } from '../module-client-utils';
import { authorityLost } from '../use-authorized-read';

export function FuelHistory() {
  const confirm = useConfirm();
  const [items, setItems] = useState<readonly ApiRecord[]>([]), [cursor, setCursor] = useState<string | null>(null);
  const [detail, setDetail] = useState<ApiRecord | null>(null), [history, setHistory] = useState<readonly ApiRecord[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const listEpoch = useRef(0), detailEpoch = useRef(0), pending = useRef(false);
  const root = '/api/v1/me/fuel/contributions';
  function failure(error: unknown) {
    if (authorityLost(error)) { listEpoch.current++; detailEpoch.current++; setItems([]); setCursor(null); setDetail(null); setHistory([]); setHistoryCursor(null); }
    setMessage(authorityLost(error) ? 'Fuel access denied or revoked. Protected information has been cleared.' : 'Fuel history is temporarily unavailable. Your draft and last successful view are retained. Retry to check current information.');
  }
  async function load(next: string | null = null) {
    const g = ++listEpoch.current;
    try { const page = await apiGet<PageResult>(`${root}?limit=25${next ? `&cursor=${encodeURIComponent(next)}` : ''}`);
      if (g !== listEpoch.current) return;
      setItems(previous => next ? [...previous, ...(page.items ?? [])] : page.items ?? []); setCursor(page.next_cursor ?? null); setMessage('');
    } catch (error) { if (g === listEpoch.current) failure(error); }
  }
  async function open(id: string, next: string | null = null) {
    const g = ++detailEpoch.current; setBusy(true);
    try { const [record, revisions] = await Promise.all([apiGet<ApiRecord>(`${root}/${id}`), apiGet<PageResult>(`${root}/${id}/revisions?limit=25${next ? `&cursor=${encodeURIComponent(next)}` : ''}`)]);
      if (g !== detailEpoch.current) return;
      setDetail(record); setHistory(previous => next ? [...previous, ...(revisions.items ?? [])] : revisions.items ?? []); setHistoryCursor(revisions.next_cursor ?? null); setMessage('');
    } catch (error) { if (g === detailEpoch.current) failure(error); } finally { if (g === detailEpoch.current) setBusy(false); }
  }
  useEffect(() => { const timer = window.setTimeout(() => { void load(); }, 0), list = listEpoch, selected = detailEpoch; return () => { clearTimeout(timer); list.current++; selected.current++; }; /* Initial personal identity is keyed by the page. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  async function mutate(event: FormEvent<HTMLFormElement>, cancel: boolean) {
    event.preventDefault(); if (!detail || pending.current) return;
    const form = new FormData(event.currentTarget), gallons = quantityText(String(form.get('gallons') ?? ''));
    if (!cancel && gallons === null) return setMessage('Enter an exact nonnegative gallon quantity, up to six decimal places.');
    if (cancel && !(await confirm({ title: 'Cancel this Fuel contribution?', message: 'Its history will be retained.', confirmLabel: 'Cancel contribution', cancelLabel: 'Keep it', tone: 'danger' })).confirmed) return;
    const g = detailEpoch.current, id = String(detail.id), location = detail.location as ApiRecord;
    pending.current = true; setBusy(true);
    try { await apiSend(`/api/v1/locations/${String(location.id)}/fuel/contributions/${id}/${cancel ? 'cancellation' : 'corrections'}`, 'POST', { expected_version: detail.version, reason: String(form.get('reason') ?? ''), ...(!cancel ? { gallons, occurred_at: detail.occurred_at } : {}) }, idempotencyKey('own-fuel'));
      if (g !== detailEpoch.current) return;
      await load(); if (g !== detailEpoch.current) return; await open(id); setMessage('Fuel contribution saved. Source history is retained.');
    } catch (error) {
      if (g !== detailEpoch.current) return;
      if (error instanceof ApiRequestError && error.status === 409) {
        try { const current = await apiGet<ApiRecord>(`${root}/${id}`); if (g === detailEpoch.current) { setDetail(current); setMessage('This contribution changed. Your proposed gallons and reason are retained. Review the current version before saving again.'); } }
        catch (refreshError) { if (g === detailEpoch.current) failure(refreshError); }
      } else failure(error);
    } finally { pending.current = false; setBusy(false); }
  }
  return <section className="module-card"><div className="section-heading-row"><h2>My Fuel contributions</h2><button className="module-button module-button--secondary" onClick={() => void load()}>Refresh my Fuel</button></div>
    <p className="field-note">Your retained contributions across current and former locations. This personal view does not reopen a shared worksheet.</p>{message && <p role="status">{message}</p>}
    {items.length === 0 && <p>No retained Fuel contributions.</p>}{items.map(item => <button className="record-row" key={String(item.id)} onClick={() => void open(String(item.id))}><span><strong>{String((item.location as ApiRecord)?.name)} · {String(item.kind)}</strong><small>{String(item.business_date)} · {String(item.status)}</small></span><span>{String(item.gallons)} gal</span></button>)}
    {cursor && <button className="module-button" onClick={() => void load(cursor)}>Load more of my Fuel</button>}
    {detail && <section className="record-detail" aria-label="My Fuel detail"><div className="section-heading-row"><h3>My Fuel detail</h3><button className="module-button module-button--secondary" onClick={() => { detailEpoch.current++; setDetail(null); setHistory([]); setBusy(false); }}>Close Fuel detail</button></div><p>{String((detail.location as ApiRecord)?.name)} · {String(detail.kind)} · {String(detail.gallons)} gal · {String(detail.status)}</p><p>Original correction deadline: {displayDateTime(detail.editable_until)}</p>
      {(detail.capabilities as ApiRecord)?.can_correct === true && <form key={String(detail.id)} className="module-form" onSubmit={event => void mutate(event, false)}><label className="form-field">Correct my Fuel gallons<input name="gallons" inputMode="decimal" required defaultValue={String(detail.gallons)} /></label><label className="form-field">Fuel correction reason<input name="reason" required /></label><button className="module-button" disabled={busy}>Save my Fuel correction</button></form>}
      {(detail.capabilities as ApiRecord)?.can_cancel === true && <form key={String(detail.id) + ':cancel'} className="module-form" onSubmit={event => void mutate(event, true)}><label className="form-field">Fuel cancellation reason<input name="reason" required /></label><button className="module-button module-button--danger" disabled={busy}>Cancel my Fuel contribution</button></form>}
      <h3>Fuel revision history</h3>{history.map(item => <p key={String(item.version)}>Revision {String(item.version)} · {String(item.gallons)} gal · {String(item.status)}</p>)}{historyCursor && <button className="module-button" disabled={busy} onClick={() => void open(String(detail.id), historyCursor)}>Load more Fuel revisions</button>}
      {(detail.capabilities as ApiRecord)?.can_correct !== true && (detail.capabilities as ApiRecord)?.can_cancel !== true && <p className="field-note">This retained contribution is read-only under your current capabilities.</p>}
    </section>}
  </section>;
}
