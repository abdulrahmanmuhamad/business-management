'use client';

import { displayMoney } from '../module-client-utils';
import { useAuthorizedRead } from '../use-authorized-read';

interface Money { readonly currency: string; readonly minor_units: string }
interface TeamPayItem {
  readonly employee_location_id: string;
  readonly employee_label: string;
  readonly period_start: string;
  readonly period_end: string;
  readonly status: 'estimated' | 'configuration_required';
  readonly worked_seconds: string;
  readonly earned: Money | null;
  readonly paid: Money;
  readonly due: Money | null;
  readonly next_pay_date: string | null;
  readonly pending_exception_count: number;
}

function hours(seconds: string): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0)), whole = Math.floor(total / 3600), minutes = Math.floor((total % 3600) / 60);
  return whole === 0 && minutes === 0 ? '0h' : `${whole}h${minutes ? ` ${minutes}m` : ''}`;
}

function total(items: readonly TeamPayItem[], pick: (item: TeamPayItem) => Money | null): Money | null {
  const values = items.map(pick).filter((value): value is Money => value !== null);
  const currency = values[0]?.currency;
  if (currency === undefined || values.some(value => value.currency !== currency)) return null;
  return { currency, minor_units: values.reduce((sum, value) => sum + BigInt(value.minor_units), 0n).toString() };
}

/** Owner/manager team pay for the current week: the server only answers people with Payroll view here. */
export function TeamPaySummary({ locationId }: { readonly locationId: string }) {
  const read = useAuthorizedRead<{ readonly items?: readonly TeamPayItem[]; readonly next_cursor?: string | null }>(`/api/v1/locations/${locationId}/team-pay?limit=100`);
  if (read.denied) return null;
  const items = [...(read.data?.items ?? [])].sort((a, b) => a.employee_label.localeCompare(b.employee_label));
  const estimated = items.filter(item => item.status === 'estimated');
  const missing = items.length - estimated.length;
  const earned = total(estimated, item => item.earned), paid = total(items, item => item.paid), due = total(estimated, item => item.due);
  const period = items[0] ? `${items[0].period_start} – ${items[0].period_end}` : '';
  const more = Boolean(read.data?.next_cursor);
  return <>
    <section className="metric-grid team-pay-metrics" aria-label="Team pay totals">
      <div className="metric-card"><div className="metric-card__label">Estimated earned</div><strong>{read.loading && !read.data ? '…' : earned ? displayMoney(earned) : '—'}</strong><small>{estimated.length} of {items.length}{more ? '+' : ''} people with pay set up</small></div>
      <div className="metric-card"><div className="metric-card__label">Recorded paid</div><strong>{read.loading && !read.data ? '…' : paid ? displayMoney(paid) : '—'}</strong><small>Payments applied to this pay period</small></div>
      <div className="metric-card"><div className="metric-card__label">Still due</div><strong>{read.loading && !read.data ? '…' : due ? displayMoney(due) : '—'}</strong><small>{missing > 0 ? `${missing} ${missing === 1 ? 'person needs' : 'people need'} pay setup` : 'Estimated from recorded time'}</small></div>
    </section>
    <section className="module-card" aria-labelledby="team-pay-heading">
      <div className="section-heading-row"><div><h2 id="team-pay-heading">Team pay this week</h2>{period && <p>{period} · estimated from recorded time and current rates</p>}</div>
        <button type="button" className="module-button module-button--secondary" onClick={() => void read.refresh()}>Refresh</button></div>
      {read.error && <p role="alert">{read.error}</p>}
      {read.data && items.length === 0 && <p className="field-note">No active team members at this location.</p>}
      {items.length > 0 && <div className="owner-table-wrap"><table className="owner-table team-pay-table">
        <thead><tr><th scope="col">Person</th><th scope="col">Recorded hours</th><th scope="col">Earned</th><th scope="col">Paid</th><th scope="col">Still due</th><th scope="col">Status</th></tr></thead>
        <tbody>{items.map(item => <tr key={item.employee_location_id}>
          <th scope="row">{item.employee_label}</th>
          <td>{hours(item.worked_seconds)}</td>
          <td>{item.earned ? displayMoney(item.earned) : '—'}</td>
          <td>{displayMoney(item.paid)}</td>
          <td>{item.due ? displayMoney(item.due) : '—'}</td>
          <td><span className={`status-pill${item.status === 'estimated' ? '' : ' status-pill--warning'}`}>{item.status === 'estimated' ? (item.pending_exception_count > 0 ? `${item.pending_exception_count} to review` : 'Estimated') : 'Needs pay setup'}</span>{item.next_pay_date && <small className="field-note"> Payday {item.next_pay_date}</small>}</td>
        </tr>)}</tbody>
      </table></div>}
      {more && <p className="field-note">Showing the first 100 people.</p>}
    </section>
  </>;
}
