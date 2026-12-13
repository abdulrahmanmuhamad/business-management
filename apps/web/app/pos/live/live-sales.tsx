'use client';
import { useCallback, useEffect, useState } from 'react';
import type { RegisterDay } from '@bm/database';
import { apiGet } from '../../module-client-utils';

/** POS → Live sales (owner, 6 Dec 2026): totals, tenders, fuel, departments, cashiers and the latest sales. */

const money = (minor: number) => `${minor < 0 ? '-' : ''}$${(Math.abs(minor) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const clock = (iso: string, tz: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: tz });
const KIND: Readonly<Record<string, string>> = { sale: 'Sale', refund: 'Refund', void: 'Void', no_sale: 'No sale', pay_in: 'Pay in', pay_out: 'Pay out', safe_drop: 'Safe drop', other: 'Other', day_close: 'Day closed' };
const TENDER: Readonly<Record<string, string>> = { cash: 'Cash', credit: 'Credit', debit: 'Debit', ebt: 'EBT', check: 'Check', gift: 'Gift card', fleet: 'Fleet', mobile: 'Mobile pay', coupon: 'Coupon', other: 'Other' };
type Line = { type?: string; description?: string; department?: string; grade?: string; qty?: string; amount_minor?: number; voided?: boolean };

export function LiveSales({ locationId, locationName, initialDate }: { readonly locationId: string; readonly locationName: string; readonly initialDate: string | null }) {
  const [date, setDate] = useState<string | null>(initialDate);
  const [day, setDay] = useState<RegisterDay | null>(null), [failed, setFailed] = useState<string | null>(null);
  const load = useCallback(async (d: string | null) => {
    try {
      const value = await apiGet<RegisterDay>(`/api/v1/locations/${locationId}/register-sales${d === null ? '' : `?date=${d}`}`);
      setDay(value); setFailed(null); if (d === null) setDate(value.today);
    } catch (e) { setFailed(e instanceof Error ? e.message : 'Live sales are unavailable.'); }
  }, [locationId]);
  useEffect(() => {
    const first = window.setTimeout(() => void load(date), 0);
    const live = date === null || day === null || date === day.today;
    const every = live ? window.setInterval(() => { if (document.visibilityState === 'visible') void load(date); }, 15_000) : undefined;
    return () => { window.clearTimeout(first); if (every !== undefined) window.clearInterval(every); };
  }, [load, date, day?.today]); // eslint-disable-line react-hooks/exhaustive-deps

  const header = <header className="owner-heading"><p className="module-eyebrow">POS</p><h1>Live sales</h1><p>{locationName}</p></header>;
  if (day === null) return <div className="module-stack">{header}{failed ? <p role="alert">{failed}</p> : <p role="status">Loading sales…</p>}</div>;
  const t = day.totals, isToday = day.date === day.today;
  return <div className="module-stack register-live">
    {header}
    <div className="register-live__bar">
      <label className="form-field">Business date<input type="date" value={day.date} max={day.today} onChange={(e) => { if (e.target.value) { setDay(null); setDate(e.target.value); } }} /></label>
      <span role="status">{!day.connected ? 'No register is connected.' : isToday ? (day.devices_online > 0 ? '● Live · updates every 15 seconds' : 'Store computer offline') : 'Past day'}
        {day.last_received_at && ` · last sale received ${new Date(day.last_received_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: day.timezone })}`}</span>
      <a className="text-link" href={`/settings/register?location=${locationId}`}>Register connection</a>
    </div>
    {failed && <p role="alert">{failed}</p>}
    {!day.connected && <p className="module-card">Connect the register in <a className="text-link" href={`/settings/register?location=${locationId}`}>Settings → Register connection</a> to see sales here as they happen.</p>}
    <section className="module-card" aria-label="Day totals"><div className="register-live__totals">
      <div><small>Sales total (with tax, after refunds)</small><strong>{money(t.net_minor)}</strong></div>
      <div><small>Sales</small><strong>{t.sales}</strong></div>
      <div><small>Tax</small><strong>{money(t.tax_minor)}</strong></div>
      <div><small>Refunds</small><strong>{t.refunds} · {money(t.refunds_minor)}</strong></div>
      <div><small>Voids</small><strong>{t.voids}</strong></div>
      <div><small>No sales</small><strong>{t.no_sales}</strong></div>
      <div><small>Pay outs</small><strong>{money(t.pay_out_minor)}</strong></div>
      <div><small>Safe drops</small><strong>{money(t.safe_drop_minor)}</strong></div>
    </div>
    <p className="field-note">From the register’s own transactions. Compare with the register’s day report on the first days after connecting.</p></section>
    <div className="register-live__grid">
      <Table title="Payments" head={['Type', 'Amount']} rows={day.tenders.map((x) => [TENDER[x.type] ?? x.type, money(x.amount_minor)])} />
      <Table title="Fuel" head={['Grade', 'Gallons', 'Amount']} rows={day.fuel.map((x) => [x.grade, Number(x.volume).toLocaleString('en-US', { maximumFractionDigits: 3 }), money(x.amount_minor)])} />
      <Table title="Departments" head={['Department', 'Items', 'Amount']} rows={day.departments.map((x) => [x.department, String(x.count), money(x.amount_minor)])} />
      <Table title="Cashiers" head={['Cashier #', 'Sales', 'Net', 'Refunds', 'Voids', 'No sales']}
        rows={day.cashiers.map((x) => [x.cashier_id, String(x.sales), money(x.net_minor), String(x.refunds), String(x.voids), String(x.no_sales)])} />
    </div>
    <section className="module-card" aria-labelledby="live-latest"><h2 id="live-latest">Latest {day.latest.length === 50 ? '50 ' : ''}transactions</h2>
      {day.latest.length === 0 ? <p>No transactions on this day yet.</p> : <table><thead><tr><th>Time</th><th>Register</th><th>Cashier</th><th>Kind</th><th>Items</th><th className="num">Total</th></tr></thead>
        <tbody>{day.latest.map((x) => <tr key={x.id}>
          <td>{clock(x.at, day.timezone)}</td><td>{x.register_id ?? ''}</td><td>{x.cashier_id ?? ''}</td><td>{KIND[x.kind] ?? x.kind}</td>
          <td>{(x.lines as Line[]).filter((l) => !l.voided).slice(0, 4).map((l) => l.type === 'fuel' ? `${l.grade ?? l.description ?? 'Fuel'} ${l.qty ?? ''} gal` : `${l.qty && l.qty !== '1' ? `${l.qty} × ` : ''}${l.description ?? l.department ?? l.type ?? ''}`).join(', ')}
            {(x.lines as Line[]).filter((l) => !l.voided).length > 4 ? ' …' : ''}</td>
          <td className="num">{money(x.total_minor)}</td></tr>)}</tbody></table>}
    </section>
  </div>;
}

function Table({ title, head, rows }: { readonly title: string; readonly head: readonly string[]; readonly rows: readonly (readonly string[])[] }) {
  return <section className="module-card"><h2>{title}</h2>{rows.length === 0 ? <p>Nothing yet.</p>
    : <table><thead><tr>{head.map((h, i) => <th key={h} className={i > 0 ? 'num' : ''}>{h}</th>)}</tr></thead>
      <tbody>{rows.map((r, k) => <tr key={k}>{r.map((c, i) => <td key={i} className={i > 0 ? 'num' : ''}>{c}</td>)}</tr>)}</tbody></table>}</section>;
}
