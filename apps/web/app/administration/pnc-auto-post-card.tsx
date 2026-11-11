'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';

interface AutoPost { readonly enabled: boolean; readonly version: number; readonly can_edit: boolean }

/** Owner/partner (D-47): let the system post a PNC report when its total equals the PNC Safe Drops for the window. */
export function PncAutoPostCard({ locationId, locationName }: { readonly locationId: string; readonly locationName: string }) {
  const [setting, setSetting] = useState<AutoPost | null>(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setSetting(await apiGet<AutoPost>(`/api/v1/locations/${locationId}/pnc-auto-post`)); } catch { setSetting(null); }
  }, [locationId]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (setting === null) return;
    const form = new FormData(event.currentTarget);
    setBusy(true); setMessage('');
    try {
      await apiSend(`/api/v1/locations/${locationId}/pnc-auto-post`, 'PUT',
        { enabled: form.get('enabled') === 'on', expected_version: setting.version }, idempotencyKey('pnc-auto-post'));
      await load(); setMessage('PNC auto-post saved.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'PNC auto-post was not saved. Refresh and try again.'); }
    finally { setBusy(false); }
  }
  if (setting === null || !setting.can_edit) return null;
  return <form className="module-card module-form" onSubmit={event => void save(event)} aria-label={`PNC auto-post · ${locationName}`}>
    <h2>PNC auto-post · {locationName}</h2>
    <p className="field-note">When this is on, a PNC report photo is posted without a manager review only if every check passes (report number, site name and safe, the 10 pm to 10 pm window, readable total above zero) and its total equals the PNC Safe Drop total for that window. Anything else waits for a manager, and a total that does not match alerts managers and owners.</p>
    <label className="toggle-field"><input type="checkbox" name="enabled" defaultChecked={setting.enabled} key={`on-${setting.version}`} /> Post PNC reports automatically when the totals match</label>
    <p className="field-note">Turning it on checks the reports already waiting from the last 40 days.</p>
    <div className="setup-actions"><button className="module-button" disabled={busy}>Save PNC auto-post</button><button type="button" className="module-button module-button--secondary" onClick={() => { const d = document.getElementById('pnc-source-setup') as HTMLDetailsElement | null; if (d) { d.open = true; d.scrollIntoView({ block: 'start' }); } }}>Review PNC source setup</button></div>
    {message !== '' && <p role="status">{message}</p>}
  </form>;
}
