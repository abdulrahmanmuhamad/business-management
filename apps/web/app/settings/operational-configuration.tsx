'use client';
import { useEffect, useRef, useState } from 'react';
import { apiSend, ApiRequestError, idempotencyKey } from '../module-client-utils';
import { authorityLost, useAuthorizedRead } from '../use-authorized-read';
import { useSupportAuthority } from '../support-context';
import { FuelSetup } from './fuel-setup';

// Retain the exact uncertain command; never guess whether a write committed.
export function useConfigurationCommand(refresh: () => Promise<unknown>, method: 'POST' | 'PUT' = 'POST') {
  const authority = useSupportAuthority();
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false), [denied, setDenied] = useState(false), [conflict, setConflict] = useState(false), [uncertain, setUncertain] = useState(false);
  const command = useRef<{ url: string; body: object; key: string } | null>(null), locked = useRef(false), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function save(url: string, body: object) {
    if (locked.current || denied || conflict) return;
    command.current ??= { url, body, key: idempotencyKey('configuration') };
    locked.current = true; setBusy(true);
    try {
      const c = command.current; await apiSend(c.url, method, c.body, c.key, authority);
      if (!alive.current) return;
      command.current = null; setUncertain(false); setMessage('Configuration saved. Existing history is retained.'); await refresh();
    } catch (error) {
      if (!alive.current) return;
      if (authorityLost(error)) { setDenied(true); command.current = null; setMessage('Configuration access was removed.'); }
      else if (error instanceof ApiRequestError && error.status < 500) { command.current = null; setUncertain(false); setConflict(error.status === 409); setMessage(error.status === 409 ? 'Configuration changed. Reload current configuration and review your proposal.' : 'Configuration was not accepted. Check the proposed values.'); }
      else { setUncertain(true); setMessage('Save outcome uncertain. Retry the same save before changing your proposal.'); }
    } finally { if (alive.current) { locked.current = false; setBusy(false); } }
  }
  async function reload() { if (locked.current || uncertain) return null; const data = await refresh(); if (data) { setConflict(false); setMessage('Current configuration loaded. Review your retained proposal.'); } return data; }
  return { message, busy, denied, conflict, uncertain, save, reload };
}
function ModuleSetting({ locationId, module, canManage }: { readonly locationId: string; readonly module: 'ebt' | 'lottery'; readonly canManage: boolean }) {
  const url = `/api/v1/locations/${locationId}/${module}/settings`;
  const read = useAuthorizedRead<{ enabled: boolean; version: number }>(url), command = useConfigurationCommand(read.refresh);
  const [proposal, setProposal] = useState<boolean | null>(null), [version, setVersion] = useState<number | null>(null);
  const label = module === 'ebt' ? 'EBT' : 'Lottery';
  return <section className="module-card"><h2>{label} module</h2>{read.loading && <p role="status">Loading {label} settings…</p>}{(read.error || command.message) && <p role="status">{read.error || command.message}</p>}
    <button className="module-button module-button--secondary" disabled={read.loading || command.busy || command.uncertain} onClick={() => { void command.reload().then(data => { if (data) setVersion((data as { version: number }).version); }); }}>Reload {label} configuration</button>
    {read.data && !read.denied && !command.denied && <><p>{read.data.enabled ? 'Enabled' : 'Disabled'} for this location.</p>{canManage && <form className="module-form" onSubmit={event => { event.preventDefault(); void command.save(url, { enabled: proposal ?? read.data?.enabled, expected_version: version ?? read.data?.version }); }}>
      <label className="toggle-field"><input type="checkbox" checked={proposal ?? read.data.enabled} disabled={command.busy || command.uncertain} onChange={e => { setVersion(previous => previous ?? read.data?.version ?? 0); setProposal(e.target.checked); }} /><span>Enable {label}</span></label>
      <button className="module-button" disabled={read.loading || Boolean(read.error) || command.busy || command.conflict}>{command.uncertain ? `Retry same ${label} save` : `Save ${label} module`}</button>
    </form>}</>}
  </section>;
}
export function OperationalConfiguration({ locationId, gas, canManage }: { readonly locationId: string; readonly gas: boolean; readonly canManage: boolean }) {
  return <><ModuleSetting locationId={locationId} module="ebt" canManage={canManage} />{gas && <><ModuleSetting locationId={locationId} module="lottery" canManage={canManage} /><FuelSetup locationId={locationId} /></>}</>;
}
