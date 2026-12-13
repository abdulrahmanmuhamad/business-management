'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { TankGaugeConnection, TankGaugePage, TankProduct } from '@bm/database';
import { apiGet, apiSend, idempotencyKey } from '../../module-client-utils';
import { useConfirm } from '../../confirm-dialog';
import { KeptForm } from '../../form-session';
import { useToast } from '../../toast';
import { defaultValues } from '../../../lib/register-catalog';
import { checkTankGaugeSettings, gaugeById, methodOf, modelOf, type GaugeDef, type MethodDef } from '../../../lib/tank-gauge-catalog';
import { Copy, Fields, PairingBox, type Pairing } from '../register/register-client';

/** Settings → Tank gauge (owner, 12 Dec 2026): connect the station's tank gauge in one of four ways. */

type Tunnel = { readonly publicKey: string; readonly endpoint: string; readonly server_address: string; readonly network: string } | null;
type Page = TankGaugePage & { readonly catalog: readonly GaugeDef[]; readonly tunnel: Tunnel };
const time = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : time(iso);
};
const ACTIVITY: Readonly<Record<string, string>> = {
  created: 'Connection created', changed: 'Details changed', paused: 'Paused', resumed: 'Turned on', turned_off: 'Turned off', code: 'Pairing code made',
  paired: 'Store computer connected', removed: 'Store computer removed', problem: 'Problem', recovered: 'Working again', first_reading: 'First reading',
  tanks: 'Tank grades saved', read_now: 'Read now asked'
};
const PRODUCTS: readonly { readonly value: TankProduct | ''; readonly label: string }[] = [
  { value: '', label: 'Not set' }, { value: 'regular', label: 'Regular (87)' }, { value: 'mid', label: 'Mid-grade (89)' },
  { value: 'premium', label: 'Premium (93)' }, { value: 'diesel', label: 'Diesel' }];
const gallons = (n: number | null) => n === null ? '—' : `${Math.round(n).toLocaleString('en-US')} gal`;

/** What the owner sees at a glance. */
export function gaugeStatus(c: TankGaugeConnection, method: MethodDef | undefined): { tone: 'ok' | 'warn' | 'bad' | 'idle'; text: string } {
  if (c.state === 'off') return { tone: 'idle', text: 'Off' };
  if (method?.status === 'planned') return { tone: 'idle', text: 'Saved. Coming soon' };
  if (c.state === 'paused') return { tone: 'warn', text: 'Paused' };
  if (method?.reader === 'store_computer') {
    const active = c.devices.filter((d) => d.removed_at === null);
    if (active.length === 0) return { tone: 'warn', text: 'Waiting for the store computer' };
    if (!active.some((d) => d.online)) return { tone: 'bad', text: 'Store computer offline' };
  }
  if (c.last_problem !== null) return { tone: 'bad', text: method?.id === 'tunnel' ? 'Cannot read the gauge through the tunnel' : 'Problem reading the gauge' };
  if (c.last_read_at === null) return { tone: 'warn', text: method?.id === 'tunnel' ? 'Waiting for the first reading through the tunnel' : 'Connected, waiting for the first reading' };
  return { tone: 'ok', text: 'Live' };
}

export function TankGaugeClient({ locationId }: { readonly locationId: string }) {
  const url = `/api/v1/locations/${locationId}/tank-gauge`;
  const [page, setPage] = useState<Page | null>(null), [failed, setFailed] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setPage(await apiGet<Page>(url)); setFailed(null); }
    catch (e) { setFailed(e instanceof Error ? e.message : 'The tank gauge connection is unavailable.'); }
  }, [url]);
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    const every = window.setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 20_000);
    return () => { window.clearTimeout(first); window.clearInterval(every); };
  }, [load]);
  if (page === null) return <div className="module-stack">{failed ? <p role="alert">{failed}</p> : <p role="status">Loading the tank gauge connection…</p>}</div>;
  const active = page.connections.filter((c) => c.state !== 'off'), off = page.connections.filter((c) => c.state === 'off');
  return <div className="module-stack register-setup tank-gauge-setup">
    <header className="owner-heading"><p className="module-eyebrow">Settings</p><h1>Tank gauge</h1>
      <p>{page.location_name}. Live tank levels, the deliveries the gauge detects and its alarms, on the Fuel page. The app only reads the gauge. It never changes its setup.</p></header>
    {failed && <p role="alert">{failed}</p>}
    {active.map((c) => <ConnectionCard key={`${c.id}:${c.version}`} url={url} page={page} connection={c} locationId={locationId} onChange={setPage} />)}
    {active.length === 0 && <NewConnection url={url} catalog={page.catalog} onDone={setPage} />}
    {off.length > 0 && <details className="module-card"><summary>Turned off ({off.length})</summary>
      {off.map((c) => <ConnectionCard key={`${c.id}:${c.version}`} url={url} page={page} connection={c} locationId={locationId} onChange={setPage} />)}</details>}
  </div>;
}

function MethodChoice({ gauge, value, onChange, name }: { readonly gauge: GaugeDef; readonly value: string; readonly onChange: (id: string) => void; readonly name: string }) {
  return <fieldset className="register-collectors"><legend>How the app reaches the gauge</legend>
    {gauge.methods.map((m) => <label key={m.id} className="register-collector"><input type="radio" name={name} checked={value === m.id} onChange={() => onChange(m.id)} />
      <span><strong>{m.label}</strong>{m.status === 'planned' && <span className="register-pill register-pill--idle"> Coming soon</span>}<small>{m.summary}</small></span></label>)}
  </fieldset>;
}
/** Full instructions for the chosen way (owner, 13 Dec 2026), with what to know about the chosen model. */
function Steps({ method, gauge, modelId }: { readonly method: MethodDef; readonly gauge?: GaugeDef | undefined; readonly modelId?: string | undefined }) {
  const model = gauge?.models.find((m) => m.id === modelId);
  const modelNote = model?.notes?.[method.id];
  const unsupported = model?.unsupported?.includes(method.id) ?? false;
  return <div className="register-checklist tank-gauge-guide"><h3>How to set it up: {method.label}</h3>
    {model && modelNote && <p className={unsupported ? 'field-error' : 'tank-gauge-guide__model'}><strong>{model.name}:</strong> {modelNote}</p>}
    {method.guide.map((section, i) => <details key={section.title} open={i < 2}><summary>{section.title}</summary>
      <ol>{section.items.map((item) => <li key={item}>{item}</li>)}</ol></details>)}
    {method.note && <p className="field-note">{method.note}</p>}</div>;
}

function NewConnection({ url, catalog, onDone }: { readonly url: string; readonly catalog: readonly GaugeDef[]; readonly onDone: (p: Page) => void }) {
  const toast = useToast();
  const [gaugeId, setGaugeId] = useState<string | null>(null), [modelId, setModelId] = useState(''), [methodId, setMethodId] = useState('');
  const [label, setLabel] = useState('Tank gauge'), [values, setValues] = useState<Record<string, string>>({});
  const [bad, setBad] = useState<string[]>([]), [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const gauge = gaugeId === null ? undefined : gaugeById(gaugeId);
  const method = gauge === undefined ? undefined : methodOf(gauge, methodId);
  function pickGauge(g: GaugeDef) {
    const first = g.methods[0] as MethodDef;
    setGaugeId(g.id); setModelId(g.models[0]?.id ?? 'other'); setMethodId(first.id); setValues(defaultValues(first)); setLabel(`${g.name} tank gauge`); setBad([]); setMessage(null);
  }
  function pickMethod(id: string) { if (!gauge) return; const m = methodOf(gauge, id); if (m) { setMethodId(id); setValues(defaultValues(m)); setBad([]); } }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!gauge || !method) return;
    const local = checkTankGaugeSettings(method, values);
    const wrong = [...(label.trim() === '' ? ['label'] : []), ...(local.ok ? [] : local.fields)];
    if (wrong.length > 0) { setBad(wrong); setMessage('Check the highlighted fields.'); return; }
    setBusy(true); setMessage(null);
    try {
      const p = await apiSend<Page>(url, 'POST', { gauge: gauge.id, model: modelId, method: method.id, label: label.trim(), values }, idempotencyKey('tank-gauge-create'));
      toast.success('Tank gauge connection saved.'); onDone(p);
    } catch (e) {
      const fields = (e as { fieldErrors?: Readonly<Record<string, string>> }).fieldErrors;
      if (fields) setBad(Object.keys(fields));
      setMessage(e instanceof Error ? e.message : 'Could not save.');
    } finally { setBusy(false); }
  }
  return <section className="module-card" aria-labelledby="tank-gauge-new"><h2 id="tank-gauge-new">Connect the tank gauge</h2>
    <p>Which tank gauge does this station have? The model name is printed on the front of the console.</p>
    <div className="register-systems" role="radiogroup" aria-label="Tank gauge">{catalog.map((g) =>
      <button type="button" role="radio" aria-checked={gaugeId === g.id} key={g.id} className={`register-system${gaugeId === g.id ? ' is-selected' : ''}`} onClick={() => pickGauge(g)}>
        <strong>{g.name}</strong><small>{g.summary}</small></button>)}</div>
    {gauge && method && <KeptForm kind="setup.tank_gauge" locationId={/locations\/([0-9a-f-]{36})/u.exec(url)?.[1] ?? ''} record={`new-${gauge.id}`} label="Tank gauge connection"
      className="module-form settings-form" onSubmit={(e) => void save(e)} noValidate>
      <div className="form-field"><label htmlFor="tank-gauge-model">Model</label>
        <select id="tank-gauge-model" name="model" value={modelId} onChange={(e) => setModelId(e.target.value)}>
          {gauge.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></div>
      <MethodChoice gauge={gauge} value={methodId} onChange={pickMethod} name="tank-gauge-method" />
      <Steps method={method} gauge={gauge} modelId={modelId} />
      <div className="form-field"><label htmlFor="tank-gauge-label">Name</label>
        <input id="tank-gauge-label" name="label" value={label} maxLength={60} aria-invalid={bad.includes('label') || undefined} onChange={(e) => setLabel(e.target.value)} /></div>
      <Fields collector={method} values={values} onChange={(k, v) => setValues((x) => ({ ...x, [k]: v }))} savedSecrets={[]} bad={bad} disabled={busy} />
      {message && <p role="alert">{message}</p>}
      <div className="settings-form__actions"><button className="module-button" disabled={busy}>{busy ? 'Saving…' : 'Save and continue'}</button></div>
    </KeptForm>}
  </section>;
}

const valuesOf = (c: TankGaugeConnection): Record<string, string> => Object.fromEntries(Object.entries(c.settings).map(([k, v]) => [k, String(v)]));

function ConnectionCard({ url, page, connection: c, locationId, onChange }: {
  readonly url: string; readonly page: Page; readonly connection: TankGaugeConnection; readonly locationId: string; readonly onChange: (p: Page) => void;
}) {
  const toast = useToast(), confirm = useConfirm();
  const gauge = page.catalog.find((g) => g.id === c.gauge);
  const method = gauge === undefined ? undefined : methodOf(gauge, c.method);
  const model = gauge === undefined ? undefined : modelOf(gauge, c.model);
  const status = gaugeStatus(c, method);
  const [editing, setEditing] = useState(false), [busy, setBusy] = useState(false), [pairing, setPairing] = useState<Pairing | null>(null);
  const active = c.devices.filter((d) => d.removed_at === null);
  const computer = method?.reader === 'store_computer';
  const steps = [
    { done: true, text: 'Details saved' },
    ...(computer ? [{ done: active.length > 0, text: 'Store computer connected' }] : []),
    { done: c.last_read_at !== null, text: 'First reading received' },
    { done: c.tanks.length > 0 && c.tanks.every((t) => t.product !== null), text: 'Tank grades set' }
  ];
  async function setState(state: 'on' | 'paused' | 'off') {
    if (state === 'off' && !(await confirm({ title: 'Turn off the tank gauge connection?', message: 'The app stops reading the gauge. Readings already received stay.', confirmLabel: 'Turn off', tone: 'danger' })).confirmed) return;
    setBusy(true);
    try {
      onChange(await apiSend<Page>(`${url}/${c.id}`, 'PUT', { expected_version: c.version, model: c.model, method: c.method, label: c.label, values: valuesOf(c), state }, idempotencyKey('tank-gauge-state')));
      toast.success(state === 'paused' ? 'Paused.' : state === 'off' ? 'Turned off.' : 'Turned on.');
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not change it.'); } finally { setBusy(false); }
  }
  async function readNow() {
    setBusy(true);
    try { onChange(await apiSend<Page>(`${url}/${c.id}/read-now`, 'POST', {}, idempotencyKey('tank-gauge-read'))); toast.success(computer ? 'The store computer reads the gauge within a minute.' : 'The server reads the gauge within a minute.'); }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Could not ask for a reading.'); } finally { setBusy(false); }
  }
  async function code() {
    setBusy(true);
    try { setPairing(await apiSend<Pairing>(`${url}/${c.id}/pairing-code`, 'POST', {}, idempotencyKey('tank-gauge-code'))); }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Could not make a code.'); } finally { setBusy(false); }
  }
  async function remove(deviceId: string, name: string) {
    if (!(await confirm({ title: `Remove ${name}?`, message: 'It stops reading the gauge right away. To use it again, pair it with a new code.', confirmLabel: 'Remove', tone: 'danger' })).confirmed) return;
    setBusy(true);
    try { onChange(await apiSend<Page>(`${url}/${c.id}/devices/${deviceId}/remove`, 'POST', {}, idempotencyKey('tank-gauge-remove'))); toast.success('Store computer removed.'); }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Could not remove it.'); } finally { setBusy(false); }
  }
  return <section className="module-card register-connection" aria-labelledby={`tank-gauge-${c.id}`}>
    <div className="register-connection__head">
      <div><h2 id={`tank-gauge-${c.id}`}>{c.label}</h2><p>{gauge?.name ?? c.gauge} {model?.name ?? c.model} · {method?.label ?? c.method}</p></div>
      <span className={`register-pill register-pill--${status.tone}`} role="status">{status.text}</span>
    </div>
    {c.state !== 'off' && method?.status === 'ready' && <ol className="register-progress">{steps.map((s) => <li key={s.text} className={s.done ? 'is-done' : ''}>{s.done ? '✓ ' : ''}{s.text}</li>)}</ol>}
    {c.state !== 'off' && method?.status === 'ready' && <p className="register-facts">
      {c.last_read_at ? <>Last reading {ago(c.last_read_at)} · </> : null}
      {c.last_problem && <span className="field-error">{c.last_problem} </span>}
      <a className="text-link" href={`/operations?location=${locationId}&module=fuel`}>Open the Fuel page</a></p>}
    {method?.status === 'planned' && c.state !== 'off' && <p className="field-note">{method.note}</p>}

    {c.state !== 'off' && computer && <div className="register-block"><h3>Store computer</h3>
      {active.length === 0 && <p>No store computer is connected yet. It can be the same computer that sends register sales.</p>}
      {active.length > 0 && <ul className="register-devices">{active.map((d) => <li key={d.id}>
        <span className={`register-dot${d.online ? ' is-on' : ''}`} aria-hidden="true" />
        <span><strong>{d.name}</strong> <small>{d.online ? 'Online' : `Last seen ${ago(d.last_seen_at)}`} · version {d.agent_version} · {d.platform}</small>
          {d.last_error && <small className="field-error">{d.last_error}</small>}</span>
        <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void remove(d.id, d.name)}>Remove</button></li>)}</ul>}
      {pairing ? <PairingBox pairing={pairing} onClose={() => setPairing(null)} />
        : <button type="button" className="module-button" disabled={busy || c.state === 'paused'} onClick={() => void code()}>{active.length === 0 ? 'Get a pairing code' : 'Connect another computer'}</button>}
      {c.pairing_code_expires_at && !pairing && <p className="field-note">A code made earlier works until {time(c.pairing_code_expires_at)}. Making a new one cancels it.</p>}
    </div>}

    {c.state !== 'off' && c.method === 'tunnel' && <TunnelSetup connection={c} tunnel={page.tunnel} />}

    {c.state !== 'off' && c.tanks.length > 0 && <TankGrades url={url} connection={c} onChange={onChange} />}
    {c.state !== 'off' && method?.status === 'ready' && <FillSwitch url={url} connection={c} locationId={locationId} onChange={onChange} />}

    {editing ? <EditConnection url={url} connection={c} gauge={gauge} onDone={(p) => { onChange(p); setEditing(false); }} onCancel={() => setEditing(false)} />
      : <div className="settings-form__actions">
        {c.state === 'on' && method?.status === 'ready' && <button type="button" className="module-button" disabled={busy} onClick={() => void readNow()}>Read now</button>}
        {c.state !== 'off' && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => setEditing(true)}>Change details</button>}
        {c.state === 'on' && method?.status === 'ready' && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void setState('paused')}>Pause</button>}
        {c.state !== 'on' && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void setState('on')}>Turn on</button>}
        {c.state !== 'off' && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void setState('off')}>Turn off</button>}
      </div>}

    {method && c.state !== 'off' && <details><summary>How to set it up</summary><Steps method={method} gauge={gauge} modelId={c.model} /></details>}
    <details><summary>Activity</summary><ul className="register-activity">{c.activity.map((a) => <li key={`${a.at}:${a.kind}`}>
      <time dateTime={a.at}>{time(a.at)}</time> {ACTIVITY[a.kind] ?? a.kind}{a.detail ? `: ${a.detail}` : ''}{a.by ? ` · ${a.by}` : ''}</li>)}</ul></details>
  </section>;
}

/** The WireGuard details for the station's router. */
function TunnelSetup({ connection: c, tunnel }: { readonly connection: TankGaugeConnection; readonly tunnel: Tunnel }) {
  const port = String(c.settings.port ?? '10001');
  if (tunnel === null) return <div className="register-block"><h3>Secure tunnel</h3>
    <p role="status">The server side of the tunnel is not set up yet. Your administrator turns it on once (see the tank gauge runbook). This page then shows the details for the router.</p>
    <p className="field-note">This station’s tunnel address is <strong>{c.tunnel_address}</strong>.</p></div>;
  const config = [
    '[Interface]', `Address = ${c.tunnel_address ?? ''}/32`, 'PrivateKey = (the router makes this and keeps it)', '',
    '[Peer]', `PublicKey = ${tunnel.publicKey}`, `Endpoint = ${tunnel.endpoint}`, `AllowedIPs = ${tunnel.server_address}/32`, 'PersistentKeepalive = 25'
  ].join('\n');
  return <div className="register-block tank-gauge-tunnel"><h3>Secure tunnel: details for the router</h3>
    <ol>
      <li>On the router, create a WireGuard tunnel with these details:</li>
    </ol>
    <pre className="tank-gauge-config">{config}</pre><Copy text={config} />
    <ol start={2}>
      <li>Forward traffic that reaches <strong>{c.tunnel_address}</strong> port <strong>{port}</strong> on the tunnel to the console’s IP address and port on the station network. Allow it only from {tunnel.server_address}.</li>
      <li>Copy the router’s WireGuard public key into “Change details” below. It is already saved if you entered it.</li>
      <li>Press <strong>Read now</strong>. The first reading appears here within a minute.</li>
    </ol>
    <p className="field-note">The gauge stays private: only our server, through this tunnel, can reach it.</p>
  </div>;
}

/**
 * Owner, 13 Dec 2026: fill the fuel table after each business day closes. Closing and deliveries come from the gauge,
 * gallons sold only from the register; the day closes at the register's day close, else at the business-day cutoff.
 */
function FillSwitch({ url, connection: c, locationId, onChange }: { readonly url: string; readonly connection: TankGaugeConnection; readonly locationId: string; readonly onChange: (p: Page) => void }) {
  const toast = useToast(), confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const unmapped = c.tanks.filter((t) => t.product === null).length;
  async function toggle(enabled: boolean) {
    if (enabled && !(await confirm({ title: 'Fill the fuel table automatically?', confirmLabel: 'Turn on',
      message: 'From today, after each business day closes the app fills that day: closing and deliveries from the tank gauge, gallons sold from the register. Numbers people entered are never replaced. Only owners and managers can change the filled numbers.' })).confirmed) return;
    setBusy(true);
    try { onChange(await apiSend<Page>(`${url}/${c.id}/fill`, 'PUT', { enabled }, idempotencyKey('tank-gauge-fill'))); toast.success(enabled ? 'The fuel table will be filled after each business day.' : 'Stopped filling the fuel table.'); }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Could not change it.'); } finally { setBusy(false); }
  }
  return <div className="register-block" role="group" aria-labelledby={`tank-fill-${c.id}`}>
    <h3 id={`tank-fill-${c.id}`}>Fuel table</h3>
    <label className="tank-gauge-switch"><input type="checkbox" role="switch" checked={c.fill_table} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
      <span><strong>Fill the fuel table from the tank gauge and the register</strong>
        <small>After each business day closes (at the register&apos;s day close, or at the business-day cutoff when the register has none): E closing and B deliveries
          from the tank gauge, C gallons sold from the register only. Empty cells only; owners and managers can correct them.</small></span></label>
    {c.fill_table && c.fill_from && <p className="field-note">On since {new Date(`${c.fill_from}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' })}.
      Gallons sold need the <a className="text-link" href={`/settings/register?location=${locationId}`}>register connection</a>.</p>}
    {c.fill_table && unmapped > 0 && <p className="field-error">{unmapped} tank(s) have no grade yet. Their closing cannot be filled.</p>}
    <p className="field-note"><a className="text-link" href={`/fuel-compliance?location=${locationId}`}>Tank compliance (CSLD leak tests by month)</a></p>
  </div>;
}

function TankGrades({ url, connection: c, onChange }: { readonly url: string; readonly connection: TankGaugeConnection; readonly onChange: (p: Page) => void }) {
  const toast = useToast();
  const [rows, setRows] = useState(() => c.tanks.map((t) => ({ tank: t.tank, product: t.product ?? '', label: t.label ?? '' })));
  const [busy, setBusy] = useState(false);
  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      onChange(await apiSend<Page>(`${url}/${c.id}/tanks`, 'PUT', { tanks: rows.map((r) => ({ tank: r.tank, product: r.product === '' ? null : r.product, label: r.label.trim() === '' ? null : r.label.trim() })) },
        idempotencyKey('tank-gauge-tanks')));
      toast.success('Tank grades saved.');
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save.'); } finally { setBusy(false); }
  }
  return <form className="register-block" onSubmit={(e) => void save(e)} aria-labelledby={`tank-grades-${c.id}`}>
    <h3 id={`tank-grades-${c.id}`}>Tanks</h3>
    <p className="field-note">The gauge numbers its tanks. Pick the grade each one holds so the Fuel page shows them in the right place.</p>
    <div className="tank-gauge-tanks"><table><thead><tr><th scope="col">Tank</th><th scope="col">Grade</th><th scope="col">Name (optional)</th><th scope="col" className="num">Now</th><th scope="col" className="num">Water</th></tr></thead>
      <tbody>{c.tanks.map((t, i) => <tr key={t.tank}>
        <th scope="row">Tank {t.tank}</th>
        <td><select aria-label={`Tank ${t.tank} grade`} value={rows[i]?.product ?? ''} disabled={busy}
          onChange={(e) => setRows((x) => x.map((r, k) => k === i ? { ...r, product: e.target.value as TankProduct | '' } : r))}>
          {PRODUCTS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}</select></td>
        <td><input aria-label={`Tank ${t.tank} name`} maxLength={40} value={rows[i]?.label ?? ''} disabled={busy}
          onChange={(e) => setRows((x) => x.map((r, k) => k === i ? { ...r, label: e.target.value } : r))} /></td>
        <td className="num">{gallons(t.volume)}</td><td className="num">{t.water === null ? '—' : `${t.water.toFixed(2)} in`}</td>
      </tr>)}</tbody></table></div>
    <div className="settings-form__actions"><button className="module-button" disabled={busy}>{busy ? 'Saving…' : 'Save tank grades'}</button></div>
  </form>;
}

function EditConnection({ url, connection: c, gauge, onDone, onCancel }: {
  readonly url: string; readonly connection: TankGaugeConnection; readonly gauge: GaugeDef | undefined; readonly onDone: (p: Page) => void; readonly onCancel: () => void;
}) {
  const toast = useToast();
  const [methodId, setMethodId] = useState<string>(c.method), [modelId, setModelId] = useState(c.model), [label, setLabel] = useState(c.label);
  const [values, setValues] = useState<Record<string, string>>(valuesOf(c)), [bad, setBad] = useState<string[]>([]), [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const method = gauge === undefined ? undefined : methodOf(gauge, methodId);
  if (!gauge || !method) return <p role="alert">This tank gauge is no longer offered.</p>;
  const saved = methodId === c.method ? c.secret_names : [];
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!method) return;
    const local = checkTankGaugeSettings(method, values, saved);
    const wrong = [...(label.trim() === '' ? ['label'] : []), ...(local.ok ? [] : local.fields)];
    if (wrong.length > 0) { setBad(wrong); setMessage('Check the highlighted fields.'); return; }
    setBusy(true); setMessage(null);
    try {
      const p = await apiSend<Page>(`${url}/${c.id}`, 'PUT', { expected_version: c.version, model: modelId, method: methodId, label: label.trim(), values, state: c.state },
        idempotencyKey('tank-gauge-save'));
      toast.success('Saved.'); onDone(p);
    } catch (e) {
      const fields = (e as { fieldErrors?: Readonly<Record<string, string>> }).fieldErrors;
      if (fields) setBad(Object.keys(fields));
      setMessage(e instanceof Error ? e.message : 'Could not save.');
    } finally { setBusy(false); }
  }
  return <KeptForm kind="setup.tank_gauge" locationId={/locations\/([0-9a-f-]{36})/u.exec(url)?.[1] ?? ''} record={c.id} label="Tank gauge connection"
    className="module-form settings-form" onSubmit={(e) => void save(e)} noValidate>
    <div className="form-field"><label htmlFor={`tank-gauge-model-${c.id}`}>Model</label>
      <select id={`tank-gauge-model-${c.id}`} value={modelId} onChange={(e) => setModelId(e.target.value)}>{gauge.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></div>
    <MethodChoice gauge={gauge} value={methodId} name={`tank-gauge-method-${c.id}`}
      onChange={(id) => { const m = methodOf(gauge, id); if (m) { setMethodId(id); setValues(id === c.method ? valuesOf(c) : defaultValues(m)); setBad([]); } }} />
    {methodId !== c.method && <p className="field-note">Changing how the app reaches the gauge removes the paired store computers. Pair again if the new way uses one.</p>}
    <div className="form-field"><label htmlFor={`tank-gauge-label-${c.id}`}>Name</label>
      <input id={`tank-gauge-label-${c.id}`} value={label} maxLength={60} aria-invalid={bad.includes('label') || undefined} onChange={(e) => setLabel(e.target.value)} /></div>
    <Fields collector={method} values={values} onChange={(k, v) => setValues((x) => ({ ...x, [k]: v }))} savedSecrets={saved} bad={bad} disabled={busy} />
    {message && <p role="alert">{message}</p>}
    <div className="settings-form__actions">
      <button className="module-button" disabled={busy}>{busy ? 'Saving…' : 'Save details'}</button>
      <button type="button" className="module-button module-button--secondary" onClick={onCancel} disabled={busy}>Cancel</button>
    </div>
  </KeptForm>;
}
