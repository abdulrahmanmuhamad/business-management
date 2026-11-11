'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { apiSend, ApiRequestError, idempotencyKey, type ApiRecord } from '../module-client-utils';
import { authorityLost, useAuthorizedRead } from '../use-authorized-read';
import { useSupportAuthority } from '../support-context';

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
function FuelConfiguration({ locationId, canManage }: { readonly locationId: string; readonly canManage: boolean }) {
  const root = `/api/v1/locations/${locationId}/fuel`;
  const read = useAuthorizedRead<{ items: readonly ApiRecord[] }>(`${root}/grades`), command = useConfigurationCommand(read.refresh);
  const [selected, setSelected] = useState('new-grade'), [label, setLabel] = useState(''), [active, setActive] = useState(true), [grade, setGrade] = useState('');
  const [version, setVersion] = useState(0);
  const items = read.data?.items ?? [], record = items.find(item => item.id === selected);
  function choose(value: string) { const item = items.find(candidate => candidate.id === value); setSelected(value); setLabel(String(item?.label ?? '')); setActive(item?.active !== false); setGrade(String(item?.grade_id ?? '')); setVersion(Number(item?.version ?? 0)); }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const kind = selected === 'new-grade' ? 'grade' : selected === 'new-tank' ? 'tank' : record?.kind;
    if (!kind) return;
    await command.save(`${root}/${kind === 'grade' ? 'grades' : 'tanks'}`, { label, active, expected_version: version, ...(record ? { record_id: selected } : {}), ...(kind === 'tank' && !record ? { grade_id: grade } : {}) });
  }
  return <section className="module-card" id="fuel-setup"><h2>Fuel configuration</h2><p>Grades and tanks retain versioned history. Deactivation does not remove prior worksheets.</p>{read.loading && <p role="status">Loading Fuel configuration…</p>}{(read.error || command.message) && <p role="status">{read.error || command.message}</p>}
    <button className="module-button module-button--secondary" disabled={command.busy || command.uncertain || read.loading} onClick={() => { void command.reload().then(data => { if (data) setVersion(Number((data as { items: readonly ApiRecord[] }).items.find(item => item.id === selected)?.version ?? 0)); }); }}>Reload Fuel configuration</button>
    {read.data && !read.denied && !command.denied && <><ul>{items.map(item => <li key={String(item.id)}>{String(item.label)} · {item.kind === 'tank' ? 'Tank' : 'Grade'} · {item.active ? 'Active' : 'Inactive'}</li>)}</ul>{items.length === 0 && <p>No Fuel grades or tanks configured.</p>}
      {canManage && <form className="module-form" onSubmit={event => void save(event)}><fieldset disabled={command.busy || command.uncertain}><legend>Configure a grade or tank</legend>
        <label className="form-field">Fuel item<select value={selected} onChange={e => choose(e.target.value)}><option value="new-grade">New grade</option><option value="new-tank">New tank</option>{items.map(item => <option key={String(item.id)} value={String(item.id)}>{String(item.label)} ({String(item.kind)})</option>)}</select></label>
        <label className="form-field">Fuel label<input required maxLength={100} value={label} onChange={e => setLabel(e.target.value)} /></label>
        {selected === 'new-tank' && <label className="form-field">Tank grade<select required value={grade} onChange={e => setGrade(e.target.value)}><option value="">Choose grade</option>{items.filter(item => item.kind === 'grade' && item.active).map(item => <option key={String(item.id)} value={String(item.id)}>{String(item.label)}</option>)}</select></label>}
        <label className="toggle-field"><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} /><span>Active Fuel item</span></label>
      </fieldset><button className="module-button" disabled={read.loading || Boolean(read.error) || command.busy || command.conflict}>{command.uncertain ? 'Retry same Fuel save' : 'Save Fuel configuration'}</button></form>}</>}
  </section>;
}
export function OperationalConfiguration({ locationId, gas, canManage }: { readonly locationId: string; readonly gas: boolean; readonly canManage: boolean }) {
  return <><ModuleSetting locationId={locationId} module="ebt" canManage={canManage} />{gas && <><ModuleSetting locationId={locationId} module="lottery" canManage={canManage} /><FuelConfiguration locationId={locationId} canManage={canManage} /></>}</>;
}
