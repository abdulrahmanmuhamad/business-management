import { readAccountantCash, type AccountantCash } from "@bm/database";
import { policyPool } from "../../../lib/server-context";
import { accountantPage, type AccountantParams } from "../../../lib/accountant-page";
import { cashMoveName, cashNet, dayText, query, signed, usd, whenChoices, whereChoices } from "../../../lib/accountant-view";
import { AccountantShell } from "../accountant-shell";
import { AccountantPicker } from "../accountant-picker";
import "../accountant.css";

export const dynamic = "force-dynamic";

/**
 * Cash & bank (owner, 20 Nov 2026; canvas OwnerAccess "Safe drops, deposits, over/short, transfers"), in the style of the
 * Sales and Fuel boards. A location or bank account he may not see shows only as "Another location" / "Bank account".
 */
export default async function AccountantCashPage({ searchParams }: { readonly searchParams: Promise<AccountantParams> }) {
  const params = await searchParams;
  const ctx = await accountantPage(params, "Cash & bank", "cash");
  const { place, period } = ctx;
  const keep = query(place.value, period);
  const data = await readAccountantCash(policyPool(), { sessionId: ctx.sessionId, place: place.value, from: period.from, through: period.through }).catch(() => null);
  return <AccountantShell active="cash" title="Cash & bank" areas={ctx.me.areas ?? []} unseen={ctx.unseen} keep={keep}>
    <div className="acct-head">
      <h1>Cash &amp; bank</h1>
      <div className="acct-head__tools">
        <AccountantPicker path="/accountant/cash" where={place.value} when={period.when} from={period.from} through={period.through} labels={false}
          whereChoices={whereChoices(ctx.me)} whenChoices={whenChoices(ctx.today)} />
        <a className="acct-button" href={`/api/v1/accountant/download?${query(place.value, period, { file: "cash" })}`}>Download Excel</a>
      </div>
    </div>
    {data === null ? <p role="alert" className="acct-alert">Cash &amp; bank could not be loaded. Try again in a moment.</p> : <CashBody c={data} />}
  </AccountantShell>;
}

function CashBody({ c }: { readonly c: AccountantCash }) {
  const name = new Map(c.locations.map(l => [l.id, l.name]));
  const several = c.locations.length > 1;
  const drops = c.drops.reduce((n, d) => n + d.cents, 0);
  const deposits = c.pnc_days.reduce((n, d) => n + (d.deposit ?? 0), 0);
  const shortOver = Object.values(c.short_over).reduce((n, v) => n + v, 0);
  const noReceipt = c.pnc_days.filter(d => d.deposit === null && !d.open).length;
  return <>
    <div className="acct-tiles">
      <div className="acct-tile"><div className="acct-tile__label">Safe drops</div><div className="acct-tile__value num">{usd(drops)}</div></div>
      <div className="acct-tile"><div className="acct-tile__label">PNC deposits</div><div className="acct-tile__value num">{usd(deposits)}</div></div>
      <div className="acct-tile"><div className="acct-tile__label">Remaining (not deposited)</div><div className="acct-tile__value num">{usd(drops - deposits)}</div></div>
      <div className="acct-tile"><div className="acct-tile__label">Cash over / short</div><div className="acct-tile__value num">{signed(shortOver)}</div></div>
      <div className="acct-tile"><div className="acct-tile__label">Transfers in / out</div><div className="acct-tile__value num">{signed(cashNet(c))}</div></div>
    </div>

    <section className="acct-section" aria-labelledby="drops">
      <div className="acct-section__head"><h2 id="drops">Safe drops</h2><p>Every safe drop on these business days, by kind.</p></div>
      {c.drops.length === 0 ? <p className="acct-note">No safe drops in this period.</p> : <table className="acct-grid" style={{ minWidth: 560 }}>
        <thead><tr>{several ? <th scope="col">Location</th> : null}<th scope="col">Kind</th><th scope="col" className="num">Drops</th><th scope="col" className="num">Amount</th></tr></thead>
        <tbody>
          {c.drops.map(d => <tr key={`${d.location_id}:${d.kind}`}>{several ? <th scope="row">{name.get(d.location_id)}</th> : null}
            <td>{d.kind}</td><td className="num">{d.count}</td><td className="num">{usd(d.cents)}</td></tr>)}
          <tr className="acct-sum"><th scope="row" colSpan={several ? 2 : 1}>Total</th><td className="num">{c.drops.reduce((n, d) => n + d.count, 0)}</td><td className="num">{usd(drops)}</td></tr>
        </tbody>
      </table>}
    </section>

    <section className="acct-section" aria-labelledby="pnc">
      <div className="acct-section__head"><h2 id="pnc">PNC: safe drops and deposits</h2><p>Each PNC day (10:00 PM to 10:00 PM): money that went into the PNC safe against the PNC device receipt.</p></div>
      {c.pnc_days.length === 0 ? <p className="acct-note">No PNC days in this period.</p> : <table className="acct-grid" style={{ minWidth: 760 }}>
        <thead><tr><th scope="col">PNC day</th>{several ? <th scope="col">Location</th> : null}<th scope="col" className="num">Into the PNC safe</th>
          <th scope="col" className="num">Deposit (receipt)</th><th scope="col" className="num">Difference</th><th scope="col">Note</th></tr></thead>
        <tbody>
          {c.pnc_days.map(d => <tr key={`${d.location_id}:${d.date}`} className={(d.deposit === null && !d.open) || (d.difference ?? 0) !== 0 ? "acct-warn-row" : undefined}>
            <td style={{ whiteSpace: "nowrap" }}>{dayText(d.date, false)}</td>{several ? <td>{name.get(d.location_id)}</td> : null}
            <td className="num">{usd(d.drops)}</td>
            <td className="num">{d.deposit === null ? d.open ? <span className="acct-small">Day not over</span> : <span className="acct-pill">No receipt</span> : <>{usd(d.deposit)}{d.report_number ? <span className="acct-small"> · #{d.report_number}</span> : null}</>}</td>
            <td className="num">{d.difference === null ? "—" : signed(d.difference)}</td><td>{d.reason ?? ""}</td>
          </tr>)}
          <tr className="acct-sum"><th scope="row" colSpan={several ? 2 : 1}>Total</th><td className="num">{usd(c.pnc_days.reduce((n, d) => n + d.drops, 0))}</td>
            <td className="num">{usd(deposits)}</td><td className="num">{signed(c.pnc_days.reduce((n, d) => n + (d.difference ?? 0), 0))}</td><td /></tr>
        </tbody>
      </table>}
      <div className="acct-section__foot">{noReceipt > 0 ? `${noReceipt} PNC day${noReceipt === 1 ? " has" : "s have"} no receipt saved yet. ` : ""}Difference = deposit − money into the PNC safe. Remaining (top) = all safe drops − PNC deposits: money dropped but not deposited at PNC, such as cash kept in the safe or a PNC day with no receipt yet. Weekend money and transfers that joined PNC count with that day&apos;s drops.</div>
    </section>

    <section className="acct-section" aria-labelledby="tills">
      <div className="acct-section__head"><h2 id="tills">Tills short or over</h2><p>Checked till reports (saved, or fixed by a manager) that did not balance.</p></div>
      {c.tills.length === 0 ? <p className="acct-note">Every checked till balanced.</p> : <table className="acct-grid" style={{ minWidth: 620 }}>
        <thead><tr><th scope="col">Date</th>{several ? <th scope="col">Location</th> : null}<th scope="col">Shift</th><th scope="col">Register</th><th scope="col">Sent by</th><th scope="col" className="num">Over / short</th></tr></thead>
        <tbody>
          {c.tills.map((t, i) => <tr key={i}><td style={{ whiteSpace: "nowrap" }}>{dayText(t.date, false)}</td>{several ? <td>{name.get(t.location_id)}</td> : null}
            <td>{t.shift ?? "—"}</td><td>{t.register ?? "—"}</td><td>{t.cashier}</td><td className="num">{signed(t.short_over)}</td></tr>)}
          <tr className="acct-sum"><th scope="row" colSpan={several ? 5 : 4}>Total over / short</th><td className="num">{signed(shortOver)}</td></tr>
        </tbody>
      </table>}
    </section>

    <section className="acct-section" aria-labelledby="moved">
      <div className="acct-section__head"><h2 id="moved">Money moved</h2><p>Pickups, weekend money joining PNC, and transfers with other locations, the owner and bank accounts.</p></div>
      {c.movements.length === 0 ? <p className="acct-note">No money was moved in this period.</p> : <table className="acct-grid" style={{ minWidth: 1040 }}>
        <thead><tr><th scope="col">Date</th><th scope="col">What</th><th scope="col">From</th><th scope="col">To</th><th scope="col">By</th><th scope="col" className="num">Amount</th><th scope="col">Notes</th></tr></thead>
        <tbody>
          {c.movements.map(m => <tr key={m.id} className={m.state === "undone" ? "acct-muted" : undefined}>
            <td style={{ whiteSpace: "nowrap" }}>{dayText(m.date, false)}</td>
            <td>{cashMoveName(m)}{m.state === "undone" ? <> <span className="acct-pill">Undone{m.undo_reason ? `: ${m.undo_reason}` : ""}</span></> : null}</td>
            <td>{m.from.text}</td><td>{m.to.text}</td><td>{m.by}</td>
            <td className="num">{m.side === "inside" ? usd(m.cents) : signed(m.side === "in" ? m.cents : -m.cents)}</td>
            <td style={{ minWidth: 160, whiteSpace: "pre-wrap" }}>{m.note ?? "—"}</td>
          </tr>)}
        </tbody>
      </table>}
      <div className="acct-section__foot">Amounts are + when money came into {several ? "these locations" : "this location"} and − when it left. A place you do not have access to shows as &ldquo;Another location&rdquo;.</div>
    </section>
  </>;
}
