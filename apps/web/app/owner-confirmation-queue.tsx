'use client';
import { useCallback, useEffect, useState } from 'react';
import { apiGet, apiSend, displayDateTime, idempotencyKey } from './module-client-utils';

interface Item { readonly id: string; readonly kind: string; readonly location_id?: string; readonly created_at: string }
const labels: Record<string, { readonly title: string; readonly undo: string }> = {
  own_unscheduled_hours: { title: 'A manager approved their own unscheduled hours', undo: '/workforce' },
  own_pay_rate: { title: 'Someone set their own pay rate', undo: '/workforce' },
  own_advance: { title: 'Someone approved their own advance', undo: '/pay' },
  payroll_payout: { title: 'A payroll payout was recorded by a manager or partner', undo: '/operations' }
};

/** Owner-only list of saved-but-unconfirmed items. Hides itself when the account has no access or nothing is waiting. */
export function OwnerConfirmationQueue() {
  const [items, setItems] = useState<readonly Item[]>([]), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const load = useCallback(async () => {
    try { setItems((await apiGet<{ items: Item[] }>('/api/v1/owner-confirmations')).items); } catch { setItems([]); }
  }, []);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  async function decide(id: string, decision: 'confirmed' | 'reversed') {
    setBusy(true); setMessage('');
    try {
      await apiSend(`/api/v1/owner-confirmations/${id}`, 'POST', { decision }, idempotencyKey('owner-confirmation'));
      await load();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'That decision was not saved.'); }
    finally { setBusy(false); }
  }
  if (items.length === 0 && message === '') return null;
  return <section className="module-card" aria-labelledby="owner-queue-heading">
    <h2 id="owner-queue-heading">Waiting for your confirmation ({items.length})</h2>
    <p className="field-note">These were saved right away. Confirm them, or undo them on the page shown and then mark them reversed.</p>
    {message !== '' && <p role="alert">{message}</p>}
    <ul>{items.map(item => {
      const label = labels[item.kind] ?? { title: item.kind, undo: '/' };
      const href = item.location_id ? `${label.undo}?location=${item.location_id}` : label.undo;
      return <li key={item.id}><strong>{label.title}</strong> · {displayDateTime(item.created_at)}{' '}
        <button className="module-button" disabled={busy} onClick={() => void decide(item.id, 'confirmed')}>Confirm</button>{' '}
        <a href={href}>Open to undo</a>{' '}
        <button className="module-button module-button--secondary" disabled={busy} onClick={() => void decide(item.id, 'reversed')}>Mark reversed</button>
      </li>;
    })}</ul>
  </section>;
}

/** Shown to the person who made a queued entry: it is saved, and the owner still has to confirm it. */
export function AwaitingOwnerApproval() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      apiGet<{ items: Item[] }>('/api/v1/me/owner-confirmations').then(result => setCount(result.items.length), () => setCount(0));
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  if (count === 0) return null;
  return <p className="module-message module-message--idle" role="status">
    {count === 1 ? '1 item you saved is' : `${count} items you saved are`} awaiting owner approval. It is saved and counts now; the owner may still reverse it.
  </p>;
}
