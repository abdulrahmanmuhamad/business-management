'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { RegisterConnection, RegisterPage } from '@bm/database';
import { apiGet, apiSend, idempotencyKey } from '../../module-client-utils';
import { useConfirm } from '../../confirm-dialog';
import { KeptForm } from '../../form-session';
import { useToast } from '../../toast';
import { CAPABILITY_LABELS, MATURITY_LABELS, PLANNED_SOURCE_PROFILES, REGISTER_CAPABILITIES, checkSettings, collectorOf, compatibilityFor, defaultValues, systemById, type CollectorDef, type CompatibilityDef, type SystemDef } from '../../../lib/register-catalog';

/** Settings → Register connection (owner, 6 Dec 2026): connect a store's register so its sales arrive live. */

type Page = RegisterPage & { readonly catalog: readonly SystemDef[] };
type Pairing = { readonly code: string; readonly expires_at: string; readonly install: { readonly linux: string; readonly windows: string; readonly download: string } };
const time = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : time(iso);
};
const ACTIVITY: Readonly<Record<string, string>> = {
  created: 'Connection created', changed: 'Details changed', paused: 'Paused', resumed: 'Turned on', turned_off: 'Turned off', code: 'Pairing code made',
  paired: 'Store computer connected', removed: 'Store computer removed', problem: 'Problem', recovered: 'Working again', unreadable: 'File could not be read'
};

/** What the owner sees at a glance. */
export function connectionStatus(c: RegisterConnection, system: SystemDef | undefined): { tone: 'ok' | 'warn' | 'bad' | 'idle'; text: string } {
  if (c.state === 'off') return { tone: 'idle', text: 'Off' };
  if (system?.status === 'planned') return { tone: 'idle', text: 'Saved. Coming soon' };
  if (c.state === 'paused') return { tone: 'warn', text: 'Paused' };
  const active = c.devices.filter((d) => d.removed_at === null);
  if (active.length === 0) return { tone: 'warn', text: 'Waiting for the store computer' };
  const online = active.filter((d) => d.online);
  if (online.length === 0) return { tone: 'bad', text: 'Store computer offline' };
  if (online.some((d) => d.last_error !== null)) return { tone: 'bad', text: 'Problem reading the register' };
  if (c.last_received_at === null) return { tone: 'warn', text: 'Connected, waiting for the first sale' };
  return { tone: 'ok', text: 'Connected' };
}

export function RegisterClient({ locationId }: { readonly locationId: string }) {
  const url = `/api/v1/locations/${locationId}/register-connections`;
  const [page, setPage] = useState<Page | null>(null), [failed, setFailed] = useState<string | null>(null), [adding, setAdding] = useState(false);
  const load = useCallback(async () => {
    try { setPage(await apiGet<Page>(url)); setFailed(null); }
    catch (e) { setFailed(e instanceof Error ? e.message : 'The register connection is unavailable.'); }
  }, [url]);
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    // Status refreshes on its own while the page is open.
    const every = window.setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 20_000);
    return () => { window.clearTimeout(first); window.clearInterval(every); };
  }, [load]);
  if (page === null) return <div className="module-stack">{failed ? <p role="alert">{failed}</p> : <p role="status">Loading the register connection…</p>}</div>;
  const active = page.connections.filter((c) => c.state !== 'off'), off = page.connections.filter((c) => c.state === 'off');
  return <div className="module-stack register-setup">
    <header className="owner-heading"><p className="module-eyebrow">Settings</p><h1>Register connection</h1>
      <p>{page.location_name}. Connect an authorized transaction source through a computer at the store. Available fields and timing depend on the verified register setup.</p></header>
    {failed && <p role="alert">{failed}</p>}
    <HowItWorks />
    {active.map((c) => <ConnectionCard key={`${c.id}:${c.version}`} url={url} connection={c} catalog={page.catalog} locationId={locationId} onChange={setPage} />)}
    {(active.length === 0 || adding)
      ? <NewConnection url={url} catalog={page.catalog} onDone={(p) => { setPage(p); setAdding(false); }} onCancel={active.length > 0 ? () => setAdding(false) : undefined} />
      : active.length < 3 && <button type="button" className="module-button module-button--secondary" onClick={() => setAdding(true)}>Connect another register</button>}
    {off.length > 0 && <details className="module-card"><summary>Turned off ({off.length})</summary>
      {off.map((c) => <ConnectionCard key={`${c.id}:${c.version}`} url={url} connection={c} catalog={page.catalog} locationId={locationId} onChange={setPage} />)}</details>}
    <PlannedSources />
  </div>;
}

function HowItWorks() {
  return <section className="module-card register-steps" aria-labelledby="register-how"><h2 id="register-how">How it works</h2>
    <ol>
      <li><strong>Check compatibility.</strong> Confirm the register version, authorized back-office access and available fields before changing its setup.</li>
      <li><strong>Prepare the register.</strong> Follow the dealer-approved back-office export steps for that version.</li>
      <li><strong>Enter the details here.</strong> The register’s address and the login the help desk gives you. Passwords are stored encrypted and never shown again.</li>
      <li><strong>Set up the store computer.</strong> A small always-on computer on the register’s network. Get a one-time code here and run one command on it.</li>
      <li><strong>Check the captured transactions.</strong> Compare sale details and the same period’s register close. Totals remain provisional until reconciled.</li>
    </ol>
    <p className="field-note">The store computer only reads the register’s files. It never changes or deletes anything on the register. Card numbers and customer details are removed before anything leaves the store.</p>
  </section>;
}

function Compatibility({ profile }: { readonly profile: CompatibilityDef | undefined }) {
  if (!profile) return <p className="field-note">Compatibility information is unavailable. Confirm the register version and fields before relying on its totals.</p>;
  return <div className="register-checklist">
    <p><strong>{MATURITY_LABELS[profile.maturity]}</strong>{profile.validation === 'synthetic_fixtures' ? ' · Synthetic test files only' : ' · No validation evidence'}</p>
    <p className="field-note">Verified software versions: {profile.verified_versions.length > 0 ? profile.verified_versions.join(', ') : 'None field-verified'}. Field installations verified: {profile.field_installations}.</p>
    {profile.limitations.map((text) => <p key={text} className="field-note">{text}</p>)}
    <details><summary>Available fields and limitations</summary>
      <table className="module-table"><caption>Adapter capabilities</caption><thead><tr><th scope="col">Field or event</th><th scope="col">Availability</th></tr></thead>
        <tbody>{REGISTER_CAPABILITIES.map((c) => <tr key={c.id}><th scope="row">{c.label}</th><td>{CAPABILITY_LABELS[profile.capabilities[c.id] ?? 'unknown']}</td></tr>)}</tbody>
      </table>
    </details>
  </div>;
}

function PlannedSources() {
  return <section className="module-card" aria-labelledby="planned-sources"><h2 id="planned-sources">Other source connections</h2>
    <p>These sources are planned. They cannot be paired or activated here. Continue using the existing report upload or manual entry while the supported interface is verified.</p>
    {PLANNED_SOURCE_PROFILES.map((profile) => <details key={profile.id}><summary>{profile.name} — Planned</summary>
      <p>{profile.summary}</p><Compatibility profile={profile.compatibility} />
    </details>)}
  </section>;
}

function Fields({ collector, values, onChange, savedSecrets, bad, disabled }: {
  readonly collector: CollectorDef; readonly values: Record<string, string>; readonly onChange: (key: string, value: string) => void;
  readonly savedSecrets: readonly string[]; readonly bad: readonly string[]; readonly disabled: boolean;
}) {
  return <div className="settings-form__grid">{collector.fields.map((f) => {
    const id = `register-${f.key}`, invalid = bad.includes(f.key);
    const common = { id, name: f.key, disabled, 'aria-invalid': invalid || undefined, 'aria-describedby': f.help ? `${id}-help` : undefined };
    return <div className="form-field" key={f.key}>
      <label htmlFor={id}>{f.label}{f.required ? '' : ' (optional)'}</label>
      {f.kind === 'select'
        ? <select {...common} value={values[f.key] ?? ''} onChange={(e) => onChange(f.key, e.target.value)}>{f.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
        : <input {...common} type={f.kind === 'password' ? 'password' : f.kind === 'number' ? 'number' : 'text'} autoComplete={f.kind === 'password' ? 'new-password' : 'off'}
            value={values[f.key] ?? ''} placeholder={f.kind === 'password' && savedSecrets.includes(f.key) ? 'Saved. Leave empty to keep it' : f.placeholder}
            {...(f.min === undefined ? {} : { min: f.min })} {...(f.max === undefined ? {} : { max: f.max })} {...(f.maxLength === undefined ? {} : { maxLength: f.maxLength })}
            onChange={(e) => onChange(f.key, e.target.value)} />}
      {f.help && <small id={`${id}-help`} className="field-note">{f.help}</small>}
      {invalid && <small className="field-error" role="alert">Check this field.</small>}
    </div>;
  })}</div>;
}

function RegisterSteps({ system }: { readonly system: SystemDef }) {
  return <div className="register-checklist"><h3>On the {system.name} first</h3><ol>{system.registerSteps.map((s) => <li key={s}>{s}</li>)}</ol>
    {system.note && <p className="field-note">{system.note}</p>}</div>;
}

function NewConnection({ url, catalog, onDone, onCancel }: {
  readonly url: string; readonly catalog: readonly SystemDef[]; readonly onDone: (p: Page) => void; readonly onCancel: (() => void) | undefined;
}) {
  const toast = useToast();
  const [systemId, setSystemId] = useState<string | null>(null), [collectorId, setCollectorId] = useState<string>('');
  const [label, setLabel] = useState('Register'), [values, setValues] = useState<Record<string, string>>({});
  const [bad, setBad] = useState<string[]>([]), [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const system = systemId === null ? undefined : systemById(systemId);
  const collector = system === undefined ? undefined : collectorOf(system, collectorId);
  function pickSystem(s: SystemDef) {
    const first = s.collectors[0] as CollectorDef;
    setSystemId(s.id); setCollectorId(first.id); setValues(defaultValues(first)); setLabel(s.name); setBad([]); setMessage(null);
  }
  function pickCollector(id: string) { if (!system) return; const c = collectorOf(system, id); if (c) { setCollectorId(id); setValues(defaultValues(c)); setBad([]); } }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!system || !collector) return;
    const local = checkSettings(collector, values);
    const wrong = [...(label.trim() === '' ? ['label'] : []), ...(local.ok ? [] : local.fields)];
    if (wrong.length > 0) { setBad(wrong); setMessage('Check the highlighted fields.'); return; }
    setBusy(true); setMessage(null);
    try {
      const p = await apiSend<Page>(url, 'POST', { system: system.id, collector: collector.id, label: label.trim(), values }, idempotencyKey('register-create'));
      toast.success('Register connection saved.'); onDone(p);
    } catch (e) {
      const fields = (e as { fieldErrors?: Readonly<Record<string, string>> }).fieldErrors;
      if (fields) setBad(Object.keys(fields));
      setMessage(e instanceof Error ? e.message : 'Could not save.');
    } finally { setBusy(false); }
  }
  return <section className="module-card" aria-labelledby="register-new"><h2 id="register-new">Connect a register</h2>
    <p>Which register does this store use?</p>
    <div className="register-systems" role="radiogroup" aria-label="Register system">{catalog.map((s) =>
      <button type="button" role="radio" aria-checked={systemId === s.id} key={s.id} className={`register-system${systemId === s.id ? ' is-selected' : ''}`} onClick={() => pickSystem(s)}>
        <strong>{s.name}</strong><small>{s.summary}</small><span className="register-pill register-pill--idle">{s.status === 'planned' ? 'Planned' : 'Field validation pending'}</span>
      </button>)}</div>
    {system && <Compatibility profile={compatibilityFor(system.id)} />}
    {system && collector && <KeptForm kind="setup.register" locationId={/locations\/([0-9a-f-]{36})/u.exec(url)?.[1] ?? ''} record={`new-${system.id}`} label="Register connection" className="module-form settings-form" onSubmit={(e) => void save(e)} noValidate>
      <RegisterSteps system={system} />
      {system.collectors.length > 1 && <fieldset className="register-collectors"><legend>How the store computer reaches the files</legend>
        {system.collectors.map((c) => <label key={c.id} className="register-collector"><input type="radio" name="collector" checked={collectorId === c.id} onChange={() => pickCollector(c.id)} />
          <span><strong>{c.label}</strong><small>{c.summary}</small></span></label>)}</fieldset>}
      <div className="form-field"><label htmlFor="register-label">Name</label>
        <input id="register-label" name="label" value={label} maxLength={60} aria-invalid={bad.includes('label') || undefined} onChange={(e) => setLabel(e.target.value)} />
        <small className="field-note">For you, e.g. “Front register”.</small></div>
      <Fields collector={collector} values={values} onChange={(k, v) => setValues((x) => ({ ...x, [k]: v }))} savedSecrets={[]} bad={bad} disabled={busy} />
      {message && <p role="alert">{message}</p>}
      <div className="settings-form__actions">
        <button className="module-button" disabled={busy}>{busy ? 'Saving…' : 'Save and continue'}</button>
        {onCancel && <button type="button" className="module-button module-button--secondary" onClick={onCancel} disabled={busy}>Cancel</button>}
      </div>
    </KeptForm>}
  </section>;
}

function ConnectionCard({ url, connection: c, catalog, locationId, onChange }: {
  readonly url: string; readonly connection: RegisterConnection; readonly catalog: readonly SystemDef[]; readonly locationId: string; readonly onChange: (p: Page) => void;
}) {
  const toast = useToast(), confirm = useConfirm();
  const system = catalog.find((s) => s.id === c.system);
  const status = connectionStatus(c, system);
  const [editing, setEditing] = useState(false), [busy, setBusy] = useState(false), [pairing, setPairing] = useState<Pairing | null>(null);
  const active = c.devices.filter((d) => d.removed_at === null);
  const steps = [
    { done: true, text: 'Details saved' },
    { done: active.length > 0, text: 'Store computer connected' },
    { done: c.last_received_at !== null, text: 'First sale received' }
  ];
  async function setState(state: 'on' | 'paused' | 'off') {
    if (state === 'off' && !(await confirm({ title: 'Turn off this connection?', message: 'The store computer is removed and stops sending sales. Sales already received stay.', confirmLabel: 'Turn off', tone: 'danger' })).confirmed) return;
    setBusy(true);
    try {
      onChange(await apiSend<Page>(`${url}/${c.id}`, 'PUT', { expected_version: c.version, label: c.label, collector: c.collector, values: valuesOf(c), state }, idempotencyKey('register-state')));
      toast.success(state === 'paused' ? 'Paused. The store computer keeps the sales and sends them when you turn it back on.' : state === 'off' ? 'Turned off.' : 'Turned on.');
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not change it.'); } finally { setBusy(false); }
  }
  async function code() {
    setBusy(true);
    try { setPairing(await apiSend<Pairing>(`${url}/${c.id}/pairing-code`, 'POST', {}, idempotencyKey('register-code'))); }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Could not make a code.'); } finally { setBusy(false); }
  }
  async function remove(deviceId: string, name: string) {
    if (!(await confirm({ title: `Remove ${name}?`, message: 'It stops sending sales right away. To use it again, pair it with a new code.', confirmLabel: 'Remove', tone: 'danger' })).confirmed) return;
    setBusy(true);
    try { onChange(await apiSend<Page>(`${url}/${c.id}/devices/${deviceId}/remove`, 'POST', {}, idempotencyKey('register-remove'))); toast.success('Store computer removed.'); }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Could not remove it.'); } finally { setBusy(false); }
  }
  return <section className="module-card register-connection" aria-labelledby={`register-${c.id}`}>
    <div className="register-connection__head">
      <div><h2 id={`register-${c.id}`}>{c.label}</h2><p>{system?.name ?? c.system} · {collectorOf(system ?? ({ collectors: [] } as unknown as SystemDef), c.collector)?.label ?? c.collector}</p></div>
      <span className={`register-pill register-pill--${status.tone}`} role="status">{status.text}</span>
    </div>
    {system && <Compatibility profile={compatibilityFor(system.id)} />}
    {c.state !== 'off' && system?.status === 'ready' && <ol className="register-progress">{steps.map((s) => <li key={s.text} className={s.done ? 'is-done' : ''}>{s.done ? '✓ ' : ''}{s.text}</li>)}</ol>}
    {c.state !== 'off' && <p className="register-facts">
      {c.last_received_at ? <>Last sale received {ago(c.last_received_at)} · {c.today_count} today · </> : null}
      <a className="text-link" href={`/pos/live?location=${locationId}`}>Open live sales</a></p>}
    {system && system.status === 'planned' && c.state !== 'off' && <p className="field-note">{system.note}</p>}

    {c.state !== 'off' && system?.status === 'ready' && <div className="register-block"><h3>Store computer</h3>
      {active.length === 0 && <p>No store computer is connected yet.</p>}
      {active.length > 0 && <ul className="register-devices">{active.map((d) => <li key={d.id}>
        <span className={`register-dot${d.online ? ' is-on' : ''}`} aria-hidden="true" />
        <span><strong>{d.name}</strong> <small>{d.online ? 'Online' : `Last seen ${ago(d.last_seen_at)}`} · version {d.agent_version} · {d.platform}</small>
          {d.last_error && <small className="field-error">{d.last_error}</small>}</span>
        <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void remove(d.id, d.name)}>Remove</button></li>)}</ul>}
      {pairing ? <PairingBox pairing={pairing} onClose={() => setPairing(null)} />
        : <button type="button" className="module-button" disabled={busy || c.state === 'paused'} onClick={() => void code()}>{active.length === 0 ? 'Get a pairing code' : 'Connect another computer'}</button>}
      {c.pairing_code_expires_at && !pairing && <p className="field-note">A code made earlier works until {time(c.pairing_code_expires_at)}. Making a new one cancels it.</p>}
    </div>}

    {editing ? <EditConnection url={url} connection={c} system={system} onDone={(p) => { onChange(p); setEditing(false); }} onCancel={() => setEditing(false)} />
      : <div className="settings-form__actions">
        {c.state !== 'off' && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => setEditing(true)}>Change details</button>}
        {c.state === 'on' && system?.status === 'ready' && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void setState('paused')}>Pause</button>}
        {c.state !== 'on' && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void setState('on')}>Turn on</button>}
        {c.state !== 'off' && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void setState('off')}>Turn off</button>}
      </div>}

    {system && c.state !== 'off' && <details><summary>Steps on the register</summary><RegisterSteps system={system} /></details>}
    <details><summary>Activity</summary><ul className="register-activity">{c.activity.map((a) => <li key={`${a.at}:${a.kind}`}>
      <time dateTime={a.at}>{time(a.at)}</time> {ACTIVITY[a.kind] ?? a.kind}{a.detail ? `: ${a.detail}` : ''}{a.by ? ` · ${a.by}` : ''}</li>)}</ul></details>
  </section>;
}

const valuesOf = (c: RegisterConnection): Record<string, string> => Object.fromEntries(Object.entries(c.settings).map(([k, v]) => [k, String(v)]));

function EditConnection({ url, connection: c, system, onDone, onCancel }: {
  readonly url: string; readonly connection: RegisterConnection; readonly system: SystemDef | undefined; readonly onDone: (p: Page) => void; readonly onCancel: () => void;
}) {
  const toast = useToast();
  const [collectorId, setCollectorId] = useState(c.collector), [label, setLabel] = useState(c.label);
  const [values, setValues] = useState<Record<string, string>>(valuesOf(c)), [bad, setBad] = useState<string[]>([]), [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const collector = system === undefined ? undefined : collectorOf(system, collectorId);
  if (!system || !collector) return <p role="alert">This register type is no longer offered.</p>;
  const saved = collectorId === c.collector ? c.secret_names : [];
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!collector) return;
    const local = checkSettings(collector, values, saved);
    const wrong = [...(label.trim() === '' ? ['label'] : []), ...(local.ok ? [] : local.fields)];
    if (wrong.length > 0) { setBad(wrong); setMessage('Check the highlighted fields.'); return; }
    setBusy(true); setMessage(null);
    try {
      const p = await apiSend<Page>(`${url}/${c.id}`, 'PUT', { expected_version: c.version, label: label.trim(), collector: collectorId, values, state: c.state }, idempotencyKey('register-save'));
      toast.success('Saved. The store computer picks up the change within 5 minutes.'); onDone(p);
    } catch (e) {
      const fields = (e as { fieldErrors?: Readonly<Record<string, string>> }).fieldErrors;
      if (fields) setBad(Object.keys(fields));
      setMessage(e instanceof Error ? e.message : 'Could not save.');
    } finally { setBusy(false); }
  }
  return <KeptForm kind="setup.register" locationId={/locations\/([0-9a-f-]{36})/u.exec(url)?.[1] ?? ''} record={c.id} label="Register connection" className="module-form settings-form" onSubmit={(e) => void save(e)} noValidate>
    {system.collectors.length > 1 && <fieldset className="register-collectors"><legend>How the store computer reaches the files</legend>
      {system.collectors.map((x) => <label key={x.id} className="register-collector"><input type="radio" name={`collector-${c.id}`} checked={collectorId === x.id}
        onChange={() => { setCollectorId(x.id); setValues(x.id === c.collector ? valuesOf(c) : defaultValues(x)); setBad([]); }} />
        <span><strong>{x.label}</strong><small>{x.summary}</small></span></label>)}</fieldset>}
    <div className="form-field"><label htmlFor={`register-label-${c.id}`}>Name</label>
      <input id={`register-label-${c.id}`} name="label" value={label} maxLength={60} aria-invalid={bad.includes('label') || undefined} onChange={(e) => setLabel(e.target.value)} /></div>
    <Fields collector={collector} values={values} onChange={(k, v) => setValues((x) => ({ ...x, [k]: v }))} savedSecrets={saved} bad={bad} disabled={busy} />
    {message && <p role="alert">{message}</p>}
    <div className="settings-form__actions">
      <button className="module-button" disabled={busy}>{busy ? 'Saving…' : 'Save details'}</button>
      <button type="button" className="module-button module-button--secondary" onClick={onCancel} disabled={busy}>Cancel</button>
    </div>
  </KeptForm>;
}

function Copy({ text }: { readonly text: string }) {
  const [done, setDone] = useState(false);
  return <button type="button" className="module-button module-button--secondary" onClick={() => { void navigator.clipboard?.writeText(text).then(() => { setDone(true); window.setTimeout(() => setDone(false), 2000); }); }}>{done ? 'Copied' : 'Copy'}</button>;
}

function PairingBox({ pairing, onClose }: { readonly pairing: Pairing; readonly onClose: () => void }) {
  return <div className="register-pairing" role="region" aria-label="Pairing code">
    <p>One-time code, valid until {time(pairing.expires_at)}:</p>
    <p className="register-code" aria-live="polite">{pairing.code}</p>
    <h3>Linux store computer (recommended)</h3>
    <p>Open a terminal on the store computer and run:</p>
    <div className="register-command"><code>{pairing.install.linux}</code><Copy text={pairing.install.linux} /></div>
    <p className="field-note">It installs Node.js if needed, connects with this code, and starts the connector as a service that runs when the computer starts.</p>
    <h3>Windows store computer</h3>
    <ol>
      <li>Install Node.js (LTS) from nodejs.org.</li>
      <li>Download <a className="text-link" href={pairing.install.download} download>bm-connector.mjs</a> to <code>C:\bm-connector</code>.</li>
      <li>In that folder, run: <div className="register-command"><code>{pairing.install.windows}</code><Copy text={pairing.install.windows} /></div></li>
      <li>Then <code>node bm-connector.mjs check</code>, and set <code>node bm-connector.mjs run</code> to start with Windows (Task Scheduler, “At startup”).</li>
    </ol>
    <p className="field-note">This page shows the code once. If it expires, make a new one.</p>
    <button type="button" className="module-button module-button--secondary" onClick={onClose}>Done</button>
  </div>;
}
