'use client';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { attemptId, recentProblems } from './module-client-utils';
import { KeptForm, forgetKept } from './form-session';
import { shortReference } from './api-errors';

/**
 * OP-04 / UX-07: "Report a problem" sends the person's short description with technical references only: the page
 * (identifiers removed on the server), the references of recent failed attempts on this page, the observed status and
 * the location being viewed. No form contents, amounts or screenshots are attached.
 */
export function ReportProblem() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false), [sent, setSent] = useState(''), [problem, setProblem] = useState(''), [busy, setBusy] = useState(false);
  const [attach, setAttach] = useState<typeof recentProblems>([]);
  const titleId = useId();
  useEffect(() => { if (open && dialog.current && !dialog.current.open) dialog.current.showModal(); }, [open]);
  function show() { setSent(''); setProblem(''); setAttach([...recentProblems]); setOpen(true); }
  function close() { dialog.current?.close(); setOpen(false); }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget), latest = attach[0];
    const include = form.get('include') === 'on' && latest !== undefined;
    setBusy(true); setProblem('');
    try {
      const response = await fetch('/api/v1/me/problem-reports', { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', 'x-bm-request-id': attemptId() },
        body: JSON.stringify({ description: String(form.get('description') ?? ''), page: window.location.pathname,
          ...(/^[0-9a-f-]{36}$/u.test(new URLSearchParams(window.location.search).get('location') ?? '') ? { location_id: new URLSearchParams(window.location.search).get('location') } : {}),
          ...(include ? { references: [...new Set(attach.map(item => item.reference))], observed_status: latest.status, ...(latest.idempotencyKey ? { idempotency_key: latest.idempotencyKey } : {}) } : {}) }) });
      const payload = await response.json().catch(() => ({})) as { reference?: string; message?: string };
      if (!response.ok) { setProblem(payload.message ?? 'The report could not be sent. Try again.'); return; }
      forgetKept('problem.report:new', { locationId: '' }, false); // FX-06: the sent note is forgotten; Escape keeps an unsent one
      setSent(payload.reference ?? '');
    } catch { setProblem('The report could not be sent because the connection dropped. Try again.'); }
    finally { setBusy(false); }
  }
  return <>
    <button type="button" className="account-menu__link" onClick={show}>Report a problem</button>
    {open && <dialog ref={dialog} className="confirm-dialog" aria-labelledby={titleId} onCancel={(event) => { event.preventDefault(); close(); }}
      onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); /* Escape closes this dialog, not the account menu around it */ }}>
      <div className="confirm-dialog__body">
        <h2 id={titleId}>Report a problem</h2>
        {sent ? <><p role="status">Sent. Your report reference is <strong>{sent}</strong>.</p><div className="confirm-dialog__actions"><button type="button" className="module-button" onClick={close}>Close</button></div></> :
          <KeptForm kind="problem.report" locationId="" label="Problem report" className="module-form" onSubmit={(event) => { void submit(event); }}>
            <label className="form-field">What happened? (3–500 characters)<textarea name="description" required minLength={3} maxLength={500} rows={4} /></label>
            {attach[0] !== undefined && <label className="toggle-field"><input type="checkbox" name="include" defaultChecked /><span>Include the reference of the last problem on this page ({shortReference(attach[0].reference)})</span></label>}
            <p className="field-note">Only this note, the page, the location you are viewing and technical references are sent: no amounts, entries or photos.</p>
            {problem && <p role="alert">{problem}</p>}
            <div className="confirm-dialog__actions"><button type="button" className="module-button module-button--secondary" onClick={() => { forgetKept('problem.report:new', { locationId: '' }, false); close(); }}>Cancel</button><button className="module-button" disabled={busy}>{busy ? 'Sending…' : 'Send report'}</button></div>
          </KeptForm>}
      </div>
    </dialog>}
  </>;
}
