import { readAccountantPay, type AccountantPay } from "@bm/database";
import { policyPool } from "../../../lib/server-context";
import { accountantPage, type AccountantParams } from "../../../lib/accountant-page";
import { dayText, hoursText, paymentFor, query, usd, whenChoices, whereChoices } from "../../../lib/accountant-view";
import { AccountantShell } from "../accountant-shell";
import { AccountantPicker } from "../accountant-picker";
import "../accountant.css";

export const dynamic = "force-dynamic";

/**
 * Employee pay (owner, 20 Nov 2026; canvas OwnerAccess "Employee pay: pay totals per person and period", Exports
 * "Totals per person (rates if allowed)"), in the style of the Sales and Payouts boards.
 */
export default async function AccountantPayPage({ searchParams }: { readonly searchParams: Promise<AccountantParams> }) {
  const params = await searchParams;
  const ctx = await accountantPage(params, "Employee pay", "pay");
  const { place, period } = ctx;
  const keep = query(place.value, period);
  const data = await readAccountantPay(policyPool(), { sessionId: ctx.sessionId, place: place.value, from: period.from, through: period.through }).catch(() => null);
  return <AccountantShell active="pay" title="Employee pay" areas={ctx.me.areas ?? []} unseen={ctx.unseen} keep={keep}>
    <div className="acct-head">
      <h1>Employee pay</h1>
      <div className="acct-head__tools">
        <AccountantPicker path="/accountant/pay" where={place.value} when={period.when} from={period.from} through={period.through} labels={false}
          whereChoices={whereChoices(ctx.me)} whenChoices={whenChoices(ctx.today)} />
        <a className="acct-button" href={`/api/v1/accountant/download?${query(place.value, period, { file: "pay" })}`}>Download Excel</a>
      </div>
    </div>
    {data === null ? <p role="alert" className="acct-alert">Employee pay could not be loaded. Try again in a moment.</p> : <PayBody p={data} />}
  </AccountantShell>;
}

function PayBody({ p }: { readonly p: AccountantPay }) {
  const name = new Map(p.locations.map(l => [l.id, l.name]));
  const several = p.locations.length > 1;
  const sum = (f: (x: AccountantPay["people"][number]) => number) => p.people.reduce((n, x) => n + f(x), 0);
  const noRate = p.people.filter(x => x.rate_missing);
  const left = (x: AccountantPay["people"][number]) => x.earned - x.paid;
  return <>
    <div className="acct-tiles">
      <div className="acct-tile"><div className="acct-tile__label">People paid or working</div><div className="acct-tile__value num">{p.people.length}</div></div>
      <div className="acct-tile"><div className="acct-tile__label">Paid hours</div><div className="acct-tile__value num">{hoursText(sum(x => x.paid_seconds))}</div></div>
      <div className="acct-tile"><div className="acct-tile__label">Amount due</div><div className="acct-tile__value num">{usd(sum(x => x.earned))}</div></div>
      <div className="acct-tile"><div className="acct-tile__label">Paid</div><div className="acct-tile__value num">{usd(sum(x => x.paid))}</div></div>
      <div className="acct-tile"><div className="acct-tile__label">Remaining</div><div className="acct-tile__value num">{usd(sum(left))}</div></div>
    </div>

    <section className="acct-section" aria-labelledby="people">
      <div className="acct-section__head"><h2 id="people">Each person</h2><p>Totals for the dates you picked{several ? ", per location" : ""}.</p></div>
      {p.people.length === 0 ? <p className="acct-note">No hours or pay were recorded for this period.</p> : <table className="acct-grid" style={{ minWidth: 880 }}>
        <thead><tr>
          <th scope="col">Person</th>{several ? <th scope="col">Location</th> : null}<th scope="col" className="num">Paid hours</th><th scope="col" className="num">Overtime</th>
          {p.show_rates ? <th scope="col" className="num">Rate / hour</th> : null}<th scope="col" className="num">Amount due</th><th scope="col" className="num">Paid</th><th scope="col" className="num">Remaining</th>
        </tr></thead>
        <tbody>
          {p.people.map(x => <tr key={`${x.location_id}:${x.name}`} className={x.rate_missing ? "acct-warn-row" : undefined}>
            <th scope="row">{x.name}</th>{several ? <td>{name.get(x.location_id)}</td> : null}
            <td className="num">{hoursText(x.paid_seconds)}</td><td className="num">{x.overtime_seconds > 0 ? hoursText(x.overtime_seconds) : "—"}</td>
            {p.show_rates ? <td className="num">{x.rate === null ? <span className="acct-pill">No rate set</span> : usd(Math.round(Number(x.rate) * 100))}</td> : null}
            <td className="num">{usd(x.earned)}{x.rate_missing ? "*" : ""}</td><td className="num">{usd(x.paid)}</td>
            <td className="num" style={{ fontWeight: 600 }}>{usd(left(x))}</td>
          </tr>)}
          <tr className="acct-sum"><th scope="row" colSpan={several ? 2 : 1}>Total</th><td className="num">{hoursText(sum(x => x.paid_seconds))}</td>
            <td className="num">{sum(x => x.overtime_seconds) > 0 ? hoursText(sum(x => x.overtime_seconds)) : "—"}</td>{p.show_rates ? <td /> : null}
            <td className="num">{usd(sum(x => x.earned))}{noRate.length > 0 ? "*" : ""}</td><td className="num">{usd(sum(x => x.paid))}</td><td className="num">{usd(sum(left))}</td></tr>
        </tbody>
      </table>}
      <div className="acct-section__foot">{noRate.length > 0 ? `* ${noRate.map(x => x.name).join(", ")} worked days with no pay rate set; those hours earn $0.00 here. ` : ""}Amount due = paid hours × the person&apos;s hourly rate, with overtime where the location pays it. Paid = Employee pay payouts on these days, as on the Summary. Remaining = Amount due − Paid; a minus means more was paid on these days than these hours earned (an advance, or pay for earlier hours).{p.show_rates ? "" : " Pay rates are not shown to you."}</div>
    </section>

    <section className="acct-section" aria-labelledby="payments">
      <div className="acct-section__head"><h2 id="payments">Payments</h2><p>Every Employee pay payout, with the pay period it covered.</p></div>
      {p.payments.length === 0 ? <p className="acct-note">No Employee pay payouts in this period.</p> : <table className="acct-grid" style={{ minWidth: 760 }}>
        <thead><tr><th scope="col">Date</th>{several ? <th scope="col">Location</th> : null}<th scope="col">Person</th><th scope="col">For</th><th scope="col">Paid by</th><th scope="col" className="num">Amount</th></tr></thead>
        <tbody>
          {p.payments.map(x => <tr key={x.record_id}>
            <td style={{ whiteSpace: "nowrap" }}>{dayText(x.date, false)}</td>{several ? <td>{name.get(x.location_id)}</td> : null}
            <td>{x.name}</td><td>{paymentFor(x)}</td><td>{x.method === "Check" ? `Check${x.check_number ? ` #${x.check_number}` : ""}` : "Cash"}</td>
            <td className="num">{usd(x.amount)}</td>
          </tr>)}
          <tr className="acct-sum"><th scope="row" colSpan={several ? 5 : 4}>Total</th><td className="num">{usd(p.payments.reduce((n, x) => n + x.amount, 0))}</td></tr>
        </tbody>
      </table>}
    </section>
  </>;
}
