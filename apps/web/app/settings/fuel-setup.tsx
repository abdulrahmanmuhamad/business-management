'use client';
import { KeptForm } from '../form-session';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';
import { useToast } from '../toast';
import { gallons, parseGallons, PRODUCT_LABEL, type FuelProduct, type MidMode } from '../../lib/fuel-ledger';

interface SetupData {
  readonly today: string;
  readonly can_manage: boolean;
  readonly settings: { readonly version: number; readonly diesel_enabled: boolean; readonly mid_mode: MidMode; readonly capacities: Readonly<Record<FuelProduct, number | null>> };
  readonly starts: readonly { readonly product: FuelProduct; readonly start_date: string; readonly opening: number }[];
}
const longDate = (date: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(`${date}T00:00:00Z`));

/**
 * Fuel setup in Location settings (owner, 13 Nov 2026): Regular and Premium always on, Diesel optional, Mid grade
 * not sold / own tank / sold without a tank (two thirds to Regular, one third to Premium), a size per tank, and the
 * starting inventory (set once on the Fuel page).
 */
export function FuelSetup({ locationId }: { readonly locationId: string }) {
  const root = `/api/v1/locations/${locationId}/fuel-ledger`;
  const toast = useToast();
  const [data, setData] = useState<SetupData | null>(null), [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try { setData(await apiGet<SetupData>(`${root}?through=2000-01-01`)); setFailed(false); } catch { setFailed(true); }
  }, [root]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load]);
  if (failed || data === null || !data.can_manage) return null;
  return <FuelSetupForm key={data.settings.version} root={root} data={data} onSaved={async () => { await load(); toast.success('Fuel setup saved.'); }} />;
}

function FuelSetupForm({ root, data, onSaved }: { readonly root: string; readonly data: SetupData; readonly onSaved: () => Promise<void> }) {
  const caps = data.settings.capacities;
  const [diesel, setDiesel] = useState(data.settings.diesel_enabled);
  const [mid, setMid] = useState<MidMode>(data.settings.mid_mode);
  const [sizes, setSizes] = useState<Record<FuelProduct, string>>({
    regular: caps.regular ? gallons(caps.regular) : '', premium: caps.premium ? gallons(caps.premium) : '',
    diesel: caps.diesel ? gallons(caps.diesel) : '', mid: caps.mid ? gallons(caps.mid) : ''
  });
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const capacities = Object.fromEntries((['regular', 'premium', 'diesel', 'mid'] as const).map((product) => [product, parseGallons(sizes[product])])) as Record<FuelProduct, number | null | undefined>;
    if (Object.values(capacities).some((value) => value === undefined || value === 0)) { setMessage('Tank sizes are whole gallons, for example 12,000.'); return; }
    setBusy(true); setMessage(null);
    try {
      await apiSend(`${root}/settings`, 'PUT', { expected_version: data.settings.version, diesel_enabled: diesel, mid_mode: mid, capacities }, idempotencyKey('fuel-setup'));
      await onSaved();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The fuel setup could not be saved.'); }
    finally { setBusy(false); }
  }
  const size = (product: FuelProduct, disabled = false) => <input aria-label={`${PRODUCT_LABEL[product]} tank size`} name={`size_${product}`} inputMode="numeric" autoComplete="off"
    className="fuel-setup__size" value={sizes[product]} disabled={disabled} onChange={(event) => setSizes((current) => ({ ...current, [product]: event.target.value }))} />;
  const started = (['regular', 'premium', 'diesel', 'mid'] as const).flatMap((product) => {
    const start = data.starts.find((item) => item.product === product);
    return start ? [`${PRODUCT_LABEL[product]} ${gallons(start.opening)} gal`] : [];
  });
  const firstStart = [...data.starts].sort((a, b) => a.start_date.localeCompare(b.start_date))[0];
  return <KeptForm kind="setup.fuel" locationId={/locations\/([0-9a-f-]{36})/u.exec(root)?.[1] ?? ''} label="Fuel setup" id="fuel-setup" className="fuel-setup module-stack" onSubmit={(event) => void save(event)}>
    <div className="fuel-setup__head"><h2>Fuel setup</h2><span className="field-note">Owner and managers only</span></div>
    <section className="module-card" aria-labelledby="fuel-setup-tanks">
      <h3 id="fuel-setup-tanks">Fuel types and tanks</h3>
      <p className="field-note">Regular and Premium are always on. Turn Diesel on if this station sells it. Tank size is used for the tank picture on the Fuel page.</p>
      <div className="fuel-setup__grid">
        <span className="fuel-setup__col">Fuel type</span><span className="fuel-setup__col">Tank size (gallons)</span><span />
        <span className="fuel-setup__type"><input type="checkbox" checked disabled aria-label="Regular (always on)" /> Regular</span>{size('regular')}<span className="field-note">Always on</span>
        <span className="fuel-setup__type"><input type="checkbox" checked disabled aria-label="Premium (always on)" /> Premium</span>{size('premium')}<span className="field-note">Always on</span>
        <label className="fuel-setup__type"><input type="checkbox" name="diesel" checked={diesel} onChange={(event) => setDiesel(event.target.checked)} /> Diesel</label>
        {size('diesel', !diesel)}<span className="field-note">Unticking hides Diesel from now on; its saved history stays.</span>
      </div>
    </section>
    <section className="module-card" aria-labelledby="fuel-setup-mid">
      <h3 id="fuel-setup-mid">Mid grade</h3>
      <fieldset className="fuel-setup__mid"><legend className="visually-hidden">Mid grade</legend>
        <label><input type="radio" name="mid" checked={mid === 'none'} onChange={() => setMid('none')} /> <span><strong>This station does not sell Mid grade</strong></span></label>
        <label><input type="radio" name="mid" checked={mid === 'split'} onChange={() => setMid('split')} />
          <span><strong>This station sells Mid grade but has no Mid grade tank</strong><br /><span className="field-note">Mid grade sales are entered on their own, then split into the tanks: two thirds go to Regular, one third to Premium.</span></span></label>
        <label><input type="radio" name="mid" checked={mid === 'tank'} onChange={() => setMid('tank')} />
          <span><strong>This station has its own Mid grade tank</strong><br /><span className="field-note">Mid grade gets its own tank picture, closing and monthly table.</span></span></label>
        {mid === 'tank' && <label className="fuel-setup__mid-size">Mid grade tank size (gallons){size('mid')}</label>}
      </fieldset>
      {mid === 'split' && <p className="fuel-ledger__split"><strong>Example:</strong> 300 gal of Mid grade sold → Regular +200 gal, Premium +100 gal.</p>}
    </section>
    <section className="module-card" aria-labelledby="fuel-setup-start">
      <h3 id="fuel-setup-start">Starting inventory</h3>
      <p className="field-note">Set once. Asked on the Fuel page the first time anyone records fuel. After that, every day&apos;s opening comes from the day before&apos;s closing.</p>
      <p>{firstStart ? `Started ${longDate(firstStart.start_date)} · ${started.join(' · ')}` : 'Not set yet. Open the Fuel page to set it.'}</p>
    </section>
    <div className="fuel-ledger__actions">
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => window.location.reload()}>Cancel</button>
      <button type="submit" className="module-button" disabled={busy}>Save fuel setup</button>
    </div>
    {message && <p className="module-message module-message--error" role="alert">{message}</p>}
  </KeptForm>;
}
