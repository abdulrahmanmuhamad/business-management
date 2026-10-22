'use client';
import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiSend, idempotencyKey, displayDateTime, type ApiRecord } from '../module-client-utils';
import { useAuthorizedRead } from '../use-authorized-read';
export function SupportBootstrapClient() {
  const read = useAuthorizedRead<{ items: readonly ApiRecord[] }>('/api/v1/me/support-grants');
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false); const lock = useRef(false), router = useRouter();
  async function activate(item: ApiRecord) {
    if (lock.current) return; lock.current = true; setBusy(true);
    try { await apiSend('/api/v1/session/support-grant', 'POST', { grantId: String(item.id) }, idempotencyKey('support-activate')); router.push('/'); router.refresh(); }
    catch { setMessage('Access could not be activated. Reload the approvals and check the current window.'); void read.refresh(); }
    finally { lock.current = false; setBusy(false); }
  }
  return <section className="record-panel"><h2>Support Requests</h2>{read.loading && <p role="status">Loading owner approvals…</p>}{read.error && <p role="status">Support approvals are unavailable in the current session. Existing business scope must be cleared by signing out before selecting another grant.</p>}{message && <p role="alert">{message}</p>}
    <button className="module-button module-button--secondary" disabled={read.loading || busy} onClick={() => void read.refresh()}>Reload support approvals</button>
    {read.data?.items.length === 0 && <p>No owner-approved support requests are available.</p>}
    {read.data?.items.map(item => <div className="record-row record-row--static" key={String(item.id)}><span><strong>{String(item.state)} · {item.mode === 'READ_ONLY' ? 'Read only' : 'Full approved scope'}</strong><small>{Array.isArray(item.location_ids) ? item.location_ids.length : 0} approved location(s). {displayDateTime(item.starts_at)} to {displayDateTime(item.ends_at)}</small><small>Owner approval is required for extension. You cannot extend your own access.</small></span>{item.state === 'approved' && <button className="module-button" disabled={busy || read.loading} onClick={() => void activate(item)}>Activate Approved Access</button>}</div>)}
  </section>;
}
