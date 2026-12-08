'use client';
import { useCallback, useEffect, useState } from 'react';
import { useRefreshSignal } from './refresh-signal';
import { ApiRequestError, apiGet, apiSend, displayDateTime, idempotencyKey } from './module-client-utils';
import { KeptNotice, useKeptState } from './form-session';

interface Item { readonly id: string; readonly kind: string; readonly location_id?: string; readonly created_at: string }
const labels: Record<string, { readonly title: string; readonly undo: string; readonly canReverse: boolean }> = {
  own_unscheduled_hours: { title: 'A manager approved their own unscheduled hours', undo: 'Reversing cancels those hours.', canReverse: true },
  own_pay_rate: { title: 'Someone set their own pay rate', undo: 'A saved rate cannot be changed or ended here; confirm it, or ask support to correct it.', canReverse: false },
  own_advance: { title: 'Someone approved their own advance', undo: 'Reversing cancels the advance (not possible once repayments exist).', canReverse: true },
  payroll_payout: { title: 'A payroll payout was recorded by a manager or partner', undo: 'Reversing cancels the payout (not possible once it has been allocated).', canReverse: true },
  payroll_allocation: { title: 'A payment was allocated to an employee by a manager or partner', undo: 'Allocations cannot be undone here; confirm it, or ask support to correct it.', canReverse: false }
};

/** Owner-only list of saved-but-unconfirmed items. Hides itself when the account has no access or nothing is waiting. */
/** `version` is Home's overview load count: the list reloads with the overview (audit UXN-03). */
export function OwnerConfirmationQueue({ version = 0 }: { readonly version?: number } = {}) {
  const [items, setItems] = useState<readonly Item[]>([]), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const [reversing, setReversing] = useState<string | null>(null), [reason, setReason] = useState('');
  // FX-06: a typed reversal reason is kept per entry in this app session until the reversal is saved; Cancel clears it.
  const kept = useKeptState({ kind: 'owner.reverse', path: '', label: 'Reversal reason', value: { reversing, reason }, initial: { reversing, reason: '' },
    restore: (value) => { setReversing(value.reversing); setReason(value.reason); } });
  // A failed load is not "nothing waiting" (Codex DASH-05): keep what was shown and say it could not be checked.
  // Only "no access" (403/404) hides the list.
  const [loadFailed, setLoadFailed] = useState(false);
  const load = useCallback(async () => {
    try { setItems((await apiGet<{ items: Item[] }>('/api/v1/owner-confirmations')).items); setLoadFailed(false); }
    catch (error) {
      if (error instanceof ApiRequestError && (error.status === 403 || error.status === 404)) { setItems([]); setLoadFailed(false); }
      else setLoadFailed(true);
    }
  }, []);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load, version]);
  async function decide(id: string, body: { decision: 'confirmed' } | { decision: 'reversed'; reason: string }) {
    setBusy(true); setMessage(''); if (body.decision === 'reversed') kept.markSubmitted();
    try {
      await apiSend(`/api/v1/owner-confirmations/${id}`, 'POST', body, idempotencyKey('owner-confirmation'));
      if (body.decision === 'reversed') kept.confirmSaved();
      setReversing(null); setReason('');
      await load();
    } catch (error) {
      setMessage(error instanceof ApiRequestError && error.status === 409
        ? 'That item can no longer be undone (it may already be paid out, allocated or repaid). Confirm it or correct it from its own page.'
        : error instanceof Error ? error.message : 'That decision was not saved.');
    }
    finally { setBusy(false); }
  }
  if (items.length === 0 && message === '' && !loadFailed) return null;
  return <section className="module-card" aria-labelledby="owner-queue-heading">
    <h2 id="owner-queue-heading">Waiting for your confirmation{loadFailed && items.length === 0 ? '' : ` (${items.length})`}</h2>
    {loadFailed && <p role="alert">The list couldn’t be loaded, so something may still be waiting. <button type="button" className="module-button module-button--secondary" onClick={() => void load()}>Try again</button></p>}
    <p className="field-note">These were saved right away. Confirm them, or reverse them with a reason; reversing undoes the entry for you.</p>
    {message !== '' && <p role="alert">{message}</p>}
    <ul>{items.map(item => {
      const label = labels[item.kind] ?? { title: item.kind, undo: '', canReverse: false };
      return <li key={item.id}><strong>{label.title}</strong> · {displayDateTime(item.created_at)}{' '}
        <button className="module-button" disabled={busy} onClick={() => void decide(item.id, { decision: 'confirmed' })}>Confirm</button>{' '}
        {label.canReverse && reversing !== item.id && <button className="module-button module-button--secondary" disabled={busy} onClick={() => { setReversing(item.id); setReason(''); }}>Reverse…</button>}
        <small> {label.undo}</small>
        {reversing === item.id && <form className="module-form" onSubmit={event => { event.preventDefault(); if (reason.trim() !== '') void decide(item.id, { decision: 'reversed', reason: reason.trim() }); }}>
          <KeptNotice session={kept} />
          <label className="form-field">Reason for reversing<input value={reason} maxLength={500} required onChange={event => setReason(event.target.value)} /></label>
          <button className="module-button" disabled={busy || reason.trim() === ''}>Reverse this entry</button>{' '}
          <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => { kept.cancel(); setReversing(null); setReason(''); }}>Cancel</button>
        </form>}
      </li>;
    })}</ul>
  </section>;
}

/** Shown to the person who made a queued entry: it is saved, and the owner still has to confirm it. */
export function AwaitingOwnerApproval() {
  const [count, setCount] = useState(0);
  // Follows the page's refresh signal, so it goes away once the owner has decided (audit UXN-03).
  const signal = useRefreshSignal();
  useEffect(() => {
    if (signal.tick > 0 && document.visibilityState !== 'visible') return;
    const timer = window.setTimeout(() => {
      apiGet<{ items: Item[] }>('/api/v1/me/owner-confirmations').then(result => setCount(result.items.length), () => { /* keep the last count */ });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [signal.tick]);
  if (count === 0) return null;
  return <p className="module-message module-message--idle" role="status">
    {count === 1 ? '1 item you saved is' : `${count} items you saved are`} awaiting owner approval. It is saved and counts now; the owner may still reverse it.
  </p>;
}
