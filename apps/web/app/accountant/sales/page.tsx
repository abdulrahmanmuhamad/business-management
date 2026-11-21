import { readAccountantSales } from "@bm/database";
import { policyPool } from "../../../lib/server-context";
import { accountantPage, type AccountantParams } from "../../../lib/accountant-page";
import { dayText, query, usd, whenChoices, whereChoices } from "../../../lib/accountant-view";
import { AccountantShell } from "../accountant-shell";
import { AccountantPicker } from "../accountant-picker";
import "../accountant.css";

export const dynamic = "force-dynamic";

const statusText = { counted: "", waiting: "Waiting for a check", missing: "No POS day report", later: "Not over yet", before: "Before POS reports" } as const;

/** Sales (owner, 20 Nov 2026): each day's checked POS day report at each location, in the style of the Fuel board. */
export default async function AccountantSalesPage({ searchParams }: { readonly searchParams: Promise<AccountantParams> }) {
  const params = await searchParams;
  const ctx = await accountantPage(params, "Sales", "sales");
  const { place, period } = ctx;
  const keep = query(place.value, period);
  const data = await readAccountantSales(policyPool(), { sessionId: ctx.sessionId, place: place.value, from: period.from, through: period.through }).catch(() => null);
  const names = new Map((data?.locations ?? []).map(l => [l.id, l.name]));
  const days = (data?.days ?? []).filter(d => d.status !== "before");
  const commission = days.some(d => d.commission !== null), gas = days.some(d => d.model === "buy_sell");
  const total = (d: (typeof days)[number]) => (d.inside ?? 0) + (d.gas ?? 0) + (d.commission ?? 0) + (d.taxes ?? 0);
  const sum = (f: (d: (typeof days)[number]) => number | null) => days.reduce((n, d) => n + (f(d) ?? 0), 0);
  const open = days.filter(d => d.status === "missing" || d.status === "waiting").length;
  return <AccountantShell active="sales" title="Sales" areas={ctx.me.areas ?? []} unseen={ctx.unseen} keep={keep}>
    <div className="acct-head">
      <h1>Sales</h1>
      <div className="acct-head__tools">
        <AccountantPicker path="/accountant/sales" where={place.value} when={period.when} from={period.from} through={period.through} labels={false}
          whereChoices={whereChoices(ctx.me)} whenChoices={whenChoices(ctx.today)} />
        <a className="acct-button" href={`/api/v1/accountant/download?${query(place.value, period, { file: "sales" })}`}>Download Excel</a>
      </div>
    </div>
    {data === null ? <p role="alert" className="acct-alert">Sales could not be loaded. Try again in a moment.</p> : <section className="acct-section" aria-labelledby="days">
      <div className="acct-section__head"><h2 id="days">Each day</h2><p>From the POS day report, counted once a person checked it (saved, or fixed by a manager).</p></div>
      <table className="acct-grid" style={{ minWidth: 820 }}>
        <thead><tr>
          <th scope="col">Date</th><th scope="col">Location</th><th scope="col" className="num">Inside sales</th>
          {gas ? <th scope="col" className="num">Gas sales</th> : null}{commission ? <th scope="col" className="num">Gas commission</th> : null}
          <th scope="col" className="num">Sales tax</th><th scope="col" className="num">Total</th><th scope="col">Status</th>
        </tr></thead>
        <tbody>
          {days.map(d => <tr key={`${d.date}:${d.location_id}`} className={d.status === "missing" || d.status === "waiting" ? "acct-warn-row" : undefined}>
            <td style={{ whiteSpace: "nowrap" }}>{dayText(d.date, false)}</td><td>{names.get(d.location_id)}</td>
            <td className="num">{d.inside === null ? "—" : usd(d.inside)}</td>
            {gas ? <td className="num">{d.gas === null ? "—" : usd(d.gas)}</td> : null}
            {commission ? <td className="num">{d.commission === null ? "—" : usd(d.commission)}</td> : null}
            <td className="num">{d.taxes === null ? "—" : usd(d.taxes)}</td>
            <td className="num" style={{ fontWeight: 600 }}>{d.status === "counted" ? usd(total(d)) : "—"}</td>
            <td>{d.status === "counted" ? null : <span className={d.status === "later" ? "acct-small" : "acct-pill"}>{statusText[d.status]}</span>}</td>
          </tr>)}
          <tr className="acct-sum"><th scope="row" colSpan={2}>Total</th><td className="num">{usd(sum(d => d.inside))}</td>
            {gas ? <td className="num">{usd(sum(d => d.gas))}</td> : null}{commission ? <td className="num">{usd(sum(d => d.commission))}</td> : null}
            <td className="num">{usd(sum(d => d.taxes))}</td><td className="num">{usd(days.reduce((n, d) => n + (d.status === "counted" ? total(d) : 0), 0))}{open > 0 ? "*" : ""}</td><td /></tr>
        </tbody>
      </table>
      <div className="acct-section__foot">{open > 0 ? `* ${open} day${open === 1 ? "" : "s"} without a checked POS day report are not counted. ` : ""}Commission stations: gallons × commission per grade, no gas sales $.</div>
    </section>}
  </AccountantShell>;
}
