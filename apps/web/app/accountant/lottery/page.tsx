import { readAccountantLottery, type AccountantLottery } from "@bm/database";
import { policyPool } from "../../../lib/server-context";
import { accountantPage, type AccountantParams } from "../../../lib/accountant-page";
import { count, dayText, overShort, query, signed, usd, whenChoices, whereChoices } from "../../../lib/accountant-view";
import { AccountantShell } from "../accountant-shell";
import { AccountantPicker } from "../accountant-picker";
import "../accountant.css";

export const dynamic = "force-dynamic";

const cell = (v: number | null) => v === null ? "—" : usd(v);
const diff = (v: number | null) => v === null ? "—" : signed(v);

/**
 * Lottery & EBT (owner, 20 Nov 2026; canvas OwnerAccess "Lottery sales and payouts, EBT", Exports "Lottery sales,
 * payouts, scratch-offs, EBT"), in the style of the Sales board. Over / short = Actual − Register, as on the Lottery page.
 */
export default async function AccountantLotteryPage({ searchParams }: { readonly searchParams: Promise<AccountantParams> }) {
  const params = await searchParams;
  const ctx = await accountantPage(params, "Lottery & EBT", "lottery_ebt");
  const { place, period } = ctx;
  const keep = query(place.value, period);
  const data = await readAccountantLottery(policyPool(), { sessionId: ctx.sessionId, place: place.value, from: period.from, through: period.through }).catch(() => null);
  return <AccountantShell active="lottery" title="Lottery & EBT" areas={ctx.me.areas ?? []} unseen={ctx.unseen} keep={keep}>
    <div className="acct-head">
      <h1>Lottery &amp; EBT</h1>
      <div className="acct-head__tools">
        <AccountantPicker path="/accountant/lottery" where={place.value} when={period.when} from={period.from} through={period.through} labels={false}
          whereChoices={whereChoices(ctx.me)} whenChoices={whenChoices(ctx.today)} />
        <a className="acct-button" href={`/api/v1/accountant/download?${query(place.value, period, { file: "lottery" })}`}>Download Excel</a>
      </div>
    </div>
    {data === null ? <p role="alert" className="acct-alert">Lottery &amp; EBT could not be loaded. Try again in a moment.</p> : <LotteryBody l={data} />}
  </AccountantShell>;
}

function LotteryBody({ l }: { readonly l: AccountantLottery }) {
  const name = new Map(l.locations.map(x => [x.id, x.name]));
  const several = l.locations.length > 1;
  const sum = (f: (d: AccountantLottery["days"][number]) => number | null) => l.days.reduce((n, d) => n + (f(d) ?? 0), 0);
  const open = l.days.filter(d => !d.entered || d.scratch_missing > 0).length;
  return <>
    <div className="acct-tiles">
      <div className="acct-tile"><div className="acct-tile__label">Lotto sales</div><div className="acct-tile__value num">{usd(sum(d => d.lotto_actual))}</div></div>
      <div className="acct-tile"><div className="acct-tile__label">Scratch-off sales</div><div className="acct-tile__value num">{usd(sum(d => d.scratch_actual))}</div></div>
      <div className="acct-tile"><div className="acct-tile__label">Lottery paid out</div><div className="acct-tile__value num">{usd(sum(d => d.payout_actual))}</div></div>
      <div className="acct-tile"><div className="acct-tile__label">EBT</div><div className="acct-tile__value num">{usd(sum(d => d.ebt))}</div></div>
    </div>

    <section className="acct-section" aria-labelledby="days">
      <div className="acct-section__head"><h2 id="days">Each day</h2><p>Register = punched on the selling register. Actual = the lottery machine report; for scratch-offs, the scratch-off table.</p></div>
      {l.days.length === 0 ? <p className="acct-note">No lottery days or EBT in this period.</p> : <table className="acct-grid acct-grid--dense" style={{ minWidth: 960 }}>
        <thead>
          <tr><th scope="col" rowSpan={2}>Date</th>{several ? <th scope="col" rowSpan={2}>Location</th> : null}
            <th scope="colgroup" colSpan={3} className="acct-group">Lotto sales</th><th scope="colgroup" colSpan={3} className="acct-group">Scratch-off sales</th>
            <th scope="colgroup" colSpan={3} className="acct-group">Lottery paid out</th><th scope="col" rowSpan={2} className="num">EBT</th></tr>
          <tr>{["Register", "Actual", "Over / short", "Register", "Actual", "Over / short", "Register", "Actual", "Over / short"].map((h, i) =>
            <th key={i} scope="col" className={i % 3 === 0 ? "num acct-group-start" : "num"}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {l.days.map(d => <tr key={`${d.location_id}:${d.date}`} className={!d.entered || d.scratch_missing > 0 ? "acct-warn-row" : undefined}>
            <td style={{ whiteSpace: "nowrap" }}>{dayText(d.date, false)}{!d.entered ? <div><span className="acct-pill">Not entered</span></div> : null}</td>
            {several ? <td>{name.get(d.location_id)}</td> : null}
            <td className="num acct-group-start">{cell(d.lotto_register)}</td><td className="num">{cell(d.lotto_actual)}</td><td className="num">{diff(overShort(d.lotto_register, d.lotto_actual))}</td>
            <td className="num acct-group-start">{cell(d.scratch_register)}</td>
            <td className="num">{cell(d.scratch_actual)}{d.scratch_missing > 0 ? <div><span className="acct-pill">{d.scratch_missing} closing{d.scratch_missing === 1 ? "" : "s"} missing</span></div> : null}</td>
            <td className="num">{diff(overShort(d.scratch_register, d.scratch_actual))}</td>
            <td className="num acct-group-start">{cell(d.payout_register)}</td><td className="num">{cell(d.payout_actual)}</td><td className="num">{diff(overShort(d.payout_register, d.payout_actual))}</td>
            <td className="num">{d.ebt > 0 ? usd(d.ebt) : "—"}</td>
          </tr>)}
          <tr className="acct-sum"><th scope="row" colSpan={several ? 2 : 1}>Total</th>
            <td className="num acct-group-start">{usd(sum(d => d.lotto_register))}</td><td className="num">{usd(sum(d => d.lotto_actual))}</td><td className="num">{signed(sum(d => overShort(d.lotto_register, d.lotto_actual)))}</td>
            <td className="num acct-group-start">{usd(sum(d => d.scratch_register))}</td><td className="num">{usd(sum(d => d.scratch_actual))}</td><td className="num">{signed(sum(d => overShort(d.scratch_register, d.scratch_actual)))}</td>
            <td className="num acct-group-start">{usd(sum(d => d.payout_register))}</td><td className="num">{usd(sum(d => d.payout_actual))}</td><td className="num">{signed(sum(d => overShort(d.payout_register, d.payout_actual)))}</td>
            <td className="num">{usd(sum(d => d.ebt))}</td></tr>
        </tbody>
      </table>}
      <div className="acct-section__foot">{open > 0 ? `${open} day${open === 1 ? " is" : "s are"} not complete yet (not entered, or a scratch-off closing missing). ` : ""}Over / short = Actual − Register; a day with a value not typed is left out of that line&apos;s over / short. EBT is how customers paid, not extra sales.</div>
    </section>

    <section className="acct-section" aria-labelledby="games">
      <div className="acct-section__head"><h2 id="games">Scratch-offs sold by game</h2><p>Tickets sold (the gap between each day&apos;s opening and closing number) × ticket value.</p></div>
      {l.games.length === 0 ? <p className="acct-note">No scratch-offs were sold in this period.</p> : <table className="acct-grid" style={{ minWidth: 620 }}>
        <thead><tr>{several ? <th scope="col">Location</th> : null}<th scope="col">Game</th><th scope="col" className="num">Ticket</th><th scope="col" className="num">Tickets sold</th><th scope="col" className="num">Amount</th></tr></thead>
        <tbody>
          {l.games.map(g => <tr key={`${g.location_id}:${g.game}:${g.ticket}`}>{several ? <td>{name.get(g.location_id)}</td> : null}
            <th scope="row">{g.game}</th><td className="num">{usd(g.ticket)}</td><td className="num">{count(g.tickets)}</td><td className="num">{usd(g.cents)}</td></tr>)}
          <tr className="acct-sum"><th scope="row" colSpan={several ? 3 : 2}>Total</th><td className="num">{count(l.games.reduce((n, g) => n + g.tickets, 0))}</td>
            <td className="num">{usd(l.games.reduce((n, g) => n + g.cents, 0))}</td></tr>
        </tbody>
      </table>}
    </section>
  </>;
}
