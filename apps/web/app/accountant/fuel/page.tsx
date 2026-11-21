import { readAccountantFuel, type AccountantDelivery, type AccountantFuel } from "@bm/database";
import { policyPool } from "../../../lib/server-context";
import { accountantPage, type AccountantParams } from "../../../lib/accountant-page";
import { count, dayText, gradeName, grades, query, rate4, usd, whenChoices, whereChoices } from "../../../lib/accountant-view";
import { AccountantShell } from "../accountant-shell";
import { AccountantPicker } from "../accountant-picker";
import "../accountant.css";

export const dynamic = "force-dynamic";

/** Fuel (owner, 20 Nov 2026; canvas "AcctFuel"): what was paid for fuel and sold, or gallons × commission. */
export default async function AccountantFuelPage({ searchParams }: { readonly searchParams: Promise<AccountantParams> }) {
  const params = await searchParams;
  const ctx = await accountantPage(params, "Fuel", "fuel");
  const { place, period } = ctx;
  const keep = query(place.value, period);
  const data = await readAccountantFuel(policyPool(), { sessionId: ctx.sessionId, place: place.value, from: period.from, through: period.through }).catch(() => null);
  return <AccountantShell active="fuel" title="Fuel" areas={ctx.me.areas ?? []} unseen={ctx.unseen} keep={keep}>
    <div className="acct-head">
      <h1>Fuel</h1>
      <div className="acct-head__tools">
        <AccountantPicker path="/accountant/fuel" where={place.value} when={period.when} from={period.from} through={period.through} labels={false}
          whereChoices={whereChoices(ctx.me)} whenChoices={whenChoices(ctx.today)} />
        <a className="acct-button" href={`/api/v1/accountant/download?${query(place.value, period, { file: "fuel" })}`}>Download Excel</a>
      </div>
    </div>
    {data === null ? <p role="alert" className="acct-alert">Fuel could not be loaded. Try again in a moment.</p> : <FuelBody f={data} />}
  </AccountantShell>;
}

function FuelBody({ f }: { readonly f: AccountantFuel }) {
  const name = new Map(f.locations.map(l => [l.id, l.name]));
  const buySell = f.stations.filter(s => s.models.includes("buy_sell"));
  const earning = f.stations.filter(s => s.commission.length > 0);
  const of = (loc: string) => f.deliveries.filter(d => d.location_id === loc);
  const money = (list: readonly AccountantDelivery[], k: "fuel_cents" | "tax_cents" | "total_cents") => list.reduce((n, d) => n + (d[k] ?? 0), 0);
  const missing = f.deliveries.filter(d => d.cost === "missing");
  return <>
    {buySell.length > 0 ? <section className="acct-section" aria-labelledby="bs">
      <div className="acct-section__head"><h2 id="bs">Stations where we buy and sell</h2><p>What we paid for fuel (delivery invoices, taxes included){f.sales_allowed ? " and what we sold" : ""}.</p></div>
      <table className="acct-grid" style={{ minWidth: 820 }}>
        <thead><tr>
          <th scope="col">Station</th><th scope="col" className="num">Gallons sold</th>{f.sales_allowed ? <th scope="col" className="num">Gas sales</th> : null}
          <th scope="col" className="num">Deliveries</th><th scope="col" className="num">Fuel</th><th scope="col" className="num">Fuel taxes</th><th scope="col" className="num">Fuel bought</th>
        </tr></thead>
        <tbody>
          {buySell.map(s => {
            const list = of(s.location_id), gap = list.filter(d => d.cost === "missing").length;
            return <tr key={s.location_id} className={gap > 0 ? "acct-warn-row" : undefined}>
              <th scope="row">{name.get(s.location_id)}</th><td className="num">{count(s.buy_sell_gallons)}</td>
              {f.sales_allowed ? <td className="num">{usd(s.gas_sales ?? 0)}</td> : null}
              <td className="num">{list.length}{gap > 0 ? <> <span className="acct-pill">{gap} cost missing</span></> : null}</td>
              <td className="num">{usd(money(list, "fuel_cents"))}</td><td className="num">{usd(money(list, "tax_cents"))}</td>
              <td className="num" style={{ fontWeight: 700 }}>{usd(money(list, "total_cents"))}{gap > 0 ? "*" : ""}</td>
            </tr>;
          })}
          {buySell.length > 1 ? <tr className="acct-sum"><th scope="row">Total</th><td className="num">{count(buySell.reduce((n, s) => n + s.buy_sell_gallons, 0))}</td>
            {f.sales_allowed ? <td className="num">{usd(buySell.reduce((n, s) => n + (s.gas_sales ?? 0), 0))}</td> : null}
            <td className="num">{f.deliveries.length}</td><td className="num">{usd(money(f.deliveries, "fuel_cents"))}</td><td className="num">{usd(money(f.deliveries, "tax_cents"))}</td>
            <td className="num">{usd(money(f.deliveries, "total_cents"))}{missing.length > 0 ? "*" : ""}</td></tr> : null}
        </tbody>
      </table>
      <div className="acct-section__foot">{missing.length > 0 ? `* ${missing.map(d => `${name.get(d.location_id)}'s delivery on ${dayText(d.date, false)}`).join(", ")} ${missing.length === 1 ? "has" : "have"} no invoice cost yet. ` : ""}Each delivery below opens its invoice {f.photos_allowed ? "photo and " : ""}lines (fuel per grade, MD motor fuel tax, federal excise tax).</div>
      {f.deliveries.length > 0 ? <div aria-label="Deliveries">{f.deliveries.map(d => <Delivery key={d.record_id} d={d} place={name.get(d.location_id) ?? ""} photos={f.photos_allowed} />)}</div> : null}
    </section> : null}

    {earning.length > 0 ? <section className="acct-section" aria-labelledby="cm">
      <div className="acct-section__head"><h2 id="cm">Stations where we earn a commission</h2><p>Each day: gallons sold × commission for each grade. No gas sales $ or fuel cost here.</p></div>
      {earning.map(s => {
        const several = new Map<string, number>();
        for (const k of s.commission) several.set(k.product, (several.get(k.product) ?? 0) + 1);
        return <table key={s.location_id} className="acct-grid" style={{ minWidth: 620 }}>
          <thead><tr><th scope="col">{name.get(s.location_id)} · grade</th><th scope="col" className="num">Gallons sold</th><th scope="col" className="num">Commission / gal</th><th scope="col" className="num">Net revenue</th></tr></thead>
          <tbody>
            {s.commission.map(k => <tr key={`${k.product}:${k.first_day}`}>
              <th scope="row" className="acct-plain">{gradeName[k.product]}{(several.get(k.product) ?? 0) > 1 ? <span className="acct-small"> · {dayText(k.first_day, false)} – {dayText(k.last_day, false)}</span> : null}</th>
              <td className="num">{count(k.gallons)}</td><td className="num">{k.rate_e4 === null ? <span className="acct-pill">No rate set</span> : rate4(k.rate_e4)}</td>
              <td className="num">{k.cents === null ? "—" : usd(k.cents)}</td>
            </tr>)}
            <tr className="acct-sum"><th scope="row">{name.get(s.location_id)} total</th><td className="num">{count(s.commission.reduce((n, k) => n + k.gallons, 0))}</td><td />
              <td className="num">{usd(s.commission.reduce((n, k) => n + (k.cents ?? 0), 0))}</td></tr>
          </tbody>
        </table>;
      })}
      <div className="acct-section__foot">If a rate changes mid-month, the days before the change use the old rate; the table then shows one line per rate.</div>
    </section> : null}
    {buySell.length === 0 && earning.length === 0 ? <p className="acct-note">No fuel was recorded for this period.</p> : null}
  </>;
}

function Delivery({ d, place, photos }: { readonly d: AccountantDelivery; readonly place: string; readonly photos: boolean }) {
  const gal = grades.filter(g => d.gallons[g] !== undefined).map(g => `${gradeName[g]} ${count(d.gallons[g] ?? 0)}`).join(" · ");
  return <details className="acct-delivery">
    <summary><span><strong>{dayText(d.date, false)} · {place}</strong> · {gal} gal</span>
      <span>{d.cost === "missing" ? <span className="acct-pill">Cost missing</span> : <>{d.supplier ?? "Supplier"}{d.invoice_number ? ` · invoice ${d.invoice_number}` : ""} · <strong className="num">{usd(d.total_cents ?? 0)}</strong></>}</span></summary>
    <div className="acct-delivery__body">
      {photos ? d.photos.length > 0
        ? <div className="acct-photos">{d.photos.map((p, i) => <a key={p} className="acct-photo" href={`/api/v1/accountant/photos/${p}`} target="_blank" rel="noreferrer" style={{ flex: "1 1 200px" }}>
          {/* eslint-disable-next-line @next/next/no-img-element -- private photo stream */}
          <img src={`/api/v1/accountant/photos/${p}?thumb=1`} alt={`Invoice photo ${i + 1}`} /></a>)}</div>
        : <div className="acct-photo acct-photo--none">No invoice photo</div> : null}
      {d.cost === "missing" ? <p className="acct-note">The station has not added this invoice&apos;s cost yet.</p> : <div>
        <table className="acct-lines">
          <thead><tr><th scope="col">Line</th><th scope="col" className="num">Gallons</th><th scope="col" className="num">Price / gal</th><th scope="col" className="num">Amount</th></tr></thead>
          <tbody>{(d.lines ?? []).map((l, i) => <tr key={i}>
            <td>{l.kind === "fuel" ? gradeName[l.product ?? "regular"] : l.label}</td>
            <td className="num">{l.gallons_e3 === undefined ? "—" : count(Math.round(l.gallons_e3) / 1000)}</td>
            <td className="num">{l.price_e6 === undefined ? "—" : `$${(l.price_e6 / 1_000_000).toFixed(4)}`}</td>
            <td className="num">{usd(l.amount_cents)}</td></tr>)}
            <tr className="acct-sum"><th scope="row" colSpan={3}>Total</th><td className="num">{usd(d.total_cents ?? 0)}</td></tr></tbody>
        </table>
        {d.due_date || d.note ? <p className="acct-small">{d.due_date ? `Due ${dayText(d.due_date)}. ` : ""}{d.note}</p> : null}
      </div>}
    </div>
  </details>;
}
