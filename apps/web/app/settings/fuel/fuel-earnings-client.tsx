'use client';
import { KeptForm } from '../../form-session';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { FuelEarningModel, FuelEarnings } from '@bm/database';
import { apiGet, apiSend, idempotencyKey } from '../../module-client-utils';
import { useToast } from '../../toast';

type Product = FuelEarnings['products'][number];
// Names as the canvas writes them: full in the table, short in the history line.
const GRADE: Readonly<Record<Product, string>> = { regular: 'Regular (87)', mid: 'Mid-grade (89)', premium: 'Premium (93)', diesel: 'Diesel' };
const SHORT: Readonly<Record<Product, string>> = { regular: 'Regular', mid: 'Mid', premium: 'Premium', diesel: 'Diesel' };
const MODEL: Readonly<Record<FuelEarningModel, string>> = { buy_sell: 'We buy and sell the fuel', commission: 'We earn a commission per gallon' };
const utc = (date: string) => new Date(`${date}T00:00:00Z`);
const longDate = (date: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' }).format(utc(date));
const shortDate = (date: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(utc(date));
const dayBefore = (date: string) => { const d = utc(date); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };
const rateText = (rate: number) => `$${(rate / 10000).toFixed(4)}`;
/** "$0.08", "0.085" or ".0800" → 800 (dollars × 10,000); null when it is not a rate. */
function parseRate(text: string): number | null {
  const value = text.trim().replace(/^\$/u, '');
  if (!/^(\d{0,1}\.\d{1,4}|\d)$/u.test(value)) return null;
  const [whole = '0', part = ''] = value.split('.');
  return Number(whole) * 10000 + Number(part.padEnd(4, '0'));
}

/** Rate periods per grade: each lasts until the next one for that grade starts. */
function periods(data: FuelEarnings) {
  return data.products.map((product) => {
    const list = data.rates.filter((rate) => rate.product === product);
    return { product, list: list.map((rate, index) => ({ ...rate, ends_on: list[index + 1] ? dayBefore(list[index + 1]?.starts_on ?? '') : null })) };
  });
}

export function FuelEarningsClient({ locationId }: { readonly locationId: string }) {
  const url = `/api/v1/locations/${locationId}/fuel-earnings`;
  const toast = useToast();
  const [data, setData] = useState<FuelEarnings | null>(null), [failed, setFailed] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setData(await apiGet<FuelEarnings>(url)); setFailed(null); }
    catch (error) { setFailed(error instanceof Error ? error.message : 'Fuel setup is unavailable.'); }
  }, [url]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load]);
  // The app's Back link above every page ("Back to Location settings") stands for the canvas's "‹ Back to Settings".
  if (data === null) return <div className="fuel-earn">{failed ? <p role="alert">{failed}</p> : <p role="status">Loading fuel setup…</p>}</div>;
  return <FuelEarningsForm key={JSON.stringify(data)} url={url} data={data} onSaved={async (saved) => { setData(saved); toast.success('Fuel setup saved.'); }} />;
}

function FuelEarningsForm({ url, data, onSaved }: {
  readonly url: string; readonly data: FuelEarnings; readonly onSaved: (saved: FuelEarnings) => Promise<void>;
}) {
  const thisMonth = `${data.today.slice(0, 7)}-01`;
  const [model, setModel] = useState<FuelEarningModel>(data.model);
  const [starting, setStarting] = useState('');
  const [rates, setRates] = useState<Record<string, string>>({});
  const [ratesStart, setRatesStart] = useState('');
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const editable = data.can_manage && !busy;
  const upcoming = data.month_options.filter((month) => month >= thisMonth), earlier = data.month_options.filter((month) => month < thisMonth);

  function choose(next: FuelEarningModel) {
    setModel(next); setMessage(null);
    // A different model needs a start: the next month unless one is picked.
    if (next !== data.model && starting === '') setStarting(upcoming.find((month) => month > thisMonth) ?? upcoming[0] ?? '');
    if (next === data.model && starting !== '' && !data.scheduled.some((item) => item.starts_on === starting)) setStarting('');
  }
  async function send(change: { model: FuelEarningModel; model_starts_on: string | null; rates: { product: Product; rate_e4: number }[]; rates_start_on: string | null }) {
    setBusy(true); setMessage(null);
    try { await onSaved(await apiSend<FuelEarnings>(url, 'PUT', change, idempotencyKey('fuel-earnings'))); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'The fuel setup could not be saved.'); }
    finally { setBusy(false); }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const typed = data.products.flatMap((product) => (rates[product] ?? '').trim() === '' ? [] : [{ product, text: rates[product] ?? '' }]);
    const parsed = typed.map((item) => ({ product: item.product, rate_e4: parseRate(item.text) }));
    if (parsed.some((item) => item.rate_e4 === null)) { setMessage('A commission is dollars per gallon with up to 4 decimals, for example $0.0800.'); return; }
    if (parsed.length > 0 && ratesStart === '') { setMessage('Pick when the new rates start.'); return; }
    if (model !== data.model && starting === '') { setMessage('Pick the month the change starts.'); return; }
    if (starting === '' && parsed.length === 0) { setMessage('Nothing changed.'); return; }
    await send({ model, model_starts_on: starting === '' ? null : starting,
      rates: parsed.map((item) => ({ product: item.product, rate_e4: item.rate_e4 ?? 0 })), rates_start_on: parsed.length > 0 ? ratesStart : null });
  }

  const history = periods(data);
  const current = (product: Product) => [...(history.find((item) => item.product === product)?.list ?? [])].reverse().find((rate) => rate.starts_on <= data.today);
  const next = (product: Product) => history.find((item) => item.product === product)?.list.find((rate) => rate.starts_on > data.today);
  // Earlier rates: periods that ended before today, one line per period across the grades.
  const earlierLines = new Map<string, string[]>();
  for (const { product, list } of history) for (const rate of list) {
    if (rate.ends_on === null || rate.ends_on >= data.today) continue;
    const key = `${rate.starts_on}|${rate.ends_on}`;
    earlierLines.set(key, [...(earlierLines.get(key) ?? []), `${SHORT[product]} ${rateText(rate.rate_e4)}`]);
  }
  const showCommission = model === 'commission' || data.model === 'commission' || data.scheduled.some((item) => item.model === 'commission');
  const since = data.model_since === null ? 'Since the start (now)' : `Since ${longDate(data.model_since)} (now)`;
  const monthLabel = (month: string) => month === thisMonth ? `${longDate(month)} (this month)` : longDate(month);

  return <KeptForm kind="setup.fuel-earnings" locationId={/locations\/([0-9a-f-]{36})/u.exec(url)?.[1] ?? ''} label="Fuel earnings" className="fuel-earn" onSubmit={(event) => void save(event)}>
    <div>
      <h1>Fuel · {data.location_name}</h1>
      <p className="fuel-earn__lead">How this station earns from gas. The owner or a manager of this station can change it.</p>
    </div>

    <section className="fuel-earn__card" aria-labelledby="fuel-earn-how">
      <h2 id="fuel-earn-how">How we earn from gas</h2>
      <fieldset className="fuel-earn__models"><legend className="visually-hidden">How we earn from gas</legend>
        {(['buy_sell', 'commission'] as const).map((value) => <label key={value} className={`fuel-earn__model${model === value ? ' fuel-earn__model--on' : ''}`}>
          <input type="radio" name="model" checked={model === value} disabled={!editable} onChange={() => choose(value)} />
          <span><strong>{MODEL[value]}</strong><small>{value === 'buy_sell'
            ? 'Each delivery gets its invoice cost (fuel + taxes). Revenue is gas sales $ from the POS day report.'
            : 'No delivery cost. Revenue each day = gallons sold × commission for each grade.'}</small></span>
        </label>)}
      </fieldset>
      <label className="fuel-earn__starting">Starting
        <select name="starting" value={starting} disabled={!editable} onChange={(event) => { setStarting(event.target.value); setMessage(null); }}>
          <option value="">{since}</option>
          {upcoming.map((month) => <option key={month} value={month}>{monthLabel(month)}</option>)}
          {earlier.length > 0 && <optgroup label="Earlier months (not closed)">{earlier.map((month) => <option key={month} value={month}>{longDate(month)}</option>)}</optgroup>}
        </select>
        <span className="fuel-earn__note">A change always starts on the 1st of a month. Past months keep their model.</span></label>
      {data.scheduled.map((item) => <p key={item.starts_on} className="fuel-earn__planned">
        <span>Planned: from {longDate(item.starts_on)}, {MODEL[item.model].charAt(0).toLowerCase() + MODEL[item.model].slice(1)}.</span>
        {data.can_manage && <button type="button" className="fuel-earn__link" disabled={busy}
          onClick={() => void send({ model: item.model === 'buy_sell' ? 'commission' : 'buy_sell', model_starts_on: item.starts_on, rates: [], rates_start_on: null })}>Cancel this change</button>}
      </p>)}
    </section>

    {showCommission && <section className="fuel-earn__card" aria-labelledby="fuel-earn-comm">
      <h2 id="fuel-earn-comm">Commission per gallon <span>· only for commission stations</span></h2>
      <div className="fuel-earn__scroll">
        <table>
          <thead><tr><th scope="col">Grade</th><th scope="col" className="num">Now</th><th scope="col">Since</th><th scope="col">New rate</th></tr></thead>
          <tbody>{data.products.map((product) => {
            const now = current(product), later = next(product);
            return <tr key={product}>
              <th scope="row">{GRADE[product]}</th>
              <td className="num">{now ? rateText(now.rate_e4) : '—'}{later && <small>{rateText(later.rate_e4)} from {shortDate(later.starts_on)}</small>}</td>
              <td>{now ? shortDate(now.starts_on) : 'Not set'}</td>
              <td><input className="fuel-earn__rate" name={`rate_${product}`} aria-label={`New ${GRADE[product].replace(/ \(\d+\)$/u, '')} rate`} inputMode="decimal" placeholder="$0.0000"
                autoComplete="off" disabled={!editable} value={rates[product] ?? ''}
                onChange={(event) => { setRates((all) => ({ ...all, [product]: event.target.value })); setMessage(null); }} /></td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      <div className="fuel-earn__starts">
        <label>New rates start <input type="date" name="rates_start" className="fuel-earn__date" aria-label="New rates start" disabled={!editable} value={ratesStart}
          onChange={(event) => { setRatesStart(event.target.value); setMessage(null); }} /></label>
        <span className="fuel-earn__note">Days before the start date keep the old rate.</span>
      </div>
      {earlierLines.size > 0 && <details><summary>Earlier rates</summary>
        {[...earlierLines.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([key, parts]) => {
          const [from = '', to = ''] = key.split('|');
          return <div key={key}>{parts.join(' · ')} — {shortDate(from)} to {shortDate(to)}</div>;
        })}</details>}
    </section>}

    {message && <p className="fuel-earn__message" role="alert">{message}</p>}
    {data.can_manage ? <div className="fuel-earn__actions">
      <button type="button" className="fuel-earn__button fuel-earn__button--secondary" disabled={busy}
        onClick={() => { setModel(data.model); setStarting(''); setRates({}); setRatesStart(''); setMessage(null); }}>Cancel</button>
      <button type="submit" className="fuel-earn__button" disabled={busy}>Save fuel setup</button>
    </div> : <p className="fuel-earn__note" role="status">You can see the fuel setup. Only the owner or a manager of this station with Fuel access can change it.</p>}
  </KeptForm>;
}
