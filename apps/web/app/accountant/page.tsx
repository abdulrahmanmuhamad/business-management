import Link from "next/link";
import { readAccountantSummary, type AccountantSummary } from "@bm/database";
import { policyPool } from "../../lib/server-context";
import { accountantPage, type AccountantParams } from "../../lib/accountant-page";
import { addedPayouts, moneyOut, cellText, changeTitle, count, dayText, query, summaryGroups, summaryTiles, usd, whenChoices, whereChoices, signed } from "../../lib/accountant-view";
import { AccountantShell } from "./accountant-shell";
import { AccountantPicker } from "./accountant-picker";
import "./accountant.css";

export const dynamic = "force-dynamic";

const at = (iso: string, timezone: string) => new Date(iso).toLocaleString("en-GB", { timeZone: timezone, day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true })
  .replace(/\b(am|pm)\b/u, m => m.toUpperCase());

/** Summary (owner, 20 Nov 2026; canvas "Main" and "Phone"): his locations side by side and all of them added up. */
export default async function AccountantSummaryPage({ searchParams }: { readonly searchParams: Promise<AccountantParams> }) {
  const params = await searchParams;
  const ctx = await accountantPage(params, "Summary", null);
  const { place, period } = ctx;
  const keep = query(place.value, period);
  const summary = await readAccountantSummary(policyPool(), { sessionId: ctx.sessionId, place: place.value, from: period.from, through: period.through }).catch(() => null);
  const areas = ctx.me.areas ?? [];
  const download = `/api/v1/accountant/download?${query(place.value, period, { file: "month" })}`;
  const pickers = { path: "/accountant", where: place.value, when: period.when, from: period.from, through: period.through };
  const choices = { where: whereChoices(ctx.me), when: whenChoices(ctx.today) };
  return <AccountantShell active="summary" title="Summary" areas={areas} unseen={ctx.unseen} keep={keep}>
    <div className="acct-head">
      <h1>Summary</h1>
      <div className="acct-head__tools acct-desktop">
        <AccountantPicker {...pickers} whereChoices={choices.where} whenChoices={choices.when} />
        <a className="acct-button acct-button--end" href={download}>Download {period.month ? "month" : "period"}</a>
      </div>
      <div className="acct-phone-pickers acct-phone">
        <AccountantPicker {...pickers} labels={false} whereChoices={choices.where.map(c => ({ ...c, label: c.short }))} whenChoices={choices.when.map(c => ({ ...c, label: c.short }))} />
      </div>
    </div>
    {summary === null ? <p role="alert" className="acct-alert">The summary could not be loaded. Try again in a moment.</p> : <SummaryBody s={summary} keep={keep} label={period.label} download={download} month={period.month} />}
  </AccountantShell>;
}

function SummaryBody({ s, keep, label, download, month }: { readonly s: AccountantSummary; readonly keep: string; readonly label: string; readonly download: string; readonly month: boolean }) {
  const groups = summaryGroups(s), tiles = summaryTiles(s);
  const tz = s.month?.timezone ?? "America/New_York", name = label.split(" ")[0] ?? label;
  const changes = s.month?.after_download ?? [];
  const first = changes[0];
  const places = [...new Set(changes.map(c => c.location))];
  const cell = (href: string | null, locId: string) => href === null ? null : `/accountant/${href}${href.includes("?") ? "&" : "?"}${keep.replace(/where=[^&]*/u, `where=loc%3A${locId}`)}`;
  const sales = s.areas.includes("sales"), fuel = s.areas.includes("fuel");
  const notes: string[] = [];
  if (groups.some(g => g.rows.some(r => r.href !== null))) notes.push("Every number opens the rows behind it.");
  for (const l of s.locations) {
    const x = s.by_location[l.id];
    if (x?.models?.includes("commission") && (sales || fuel)) notes.push(`${l.name} ${x.models.includes("buy_sell") ? "earned a commission part of this period" : "is a commission station"}: gallons × commission per grade, no gas sales $ or fuel cost.`);
    if (sales && (x?.sales?.incomplete ?? 0) > 0) {
      const days = x?.sales?.missing_days ?? [];
      notes.push(`${l.name} is missing the checked POS day report for ${days.length} day${days.length === 1 ? "" : "s"}${days.length <= 3 ? ` (${days.map(d => dayText(d, false)).join(", ")})` : ""}: its sales are marked incomplete (*).`);
    }
    if (fuel && (x?.fuel?.missing ?? 0) > 0) notes.push(`${l.name} has ${x?.fuel?.missing} deliver${x?.fuel?.missing === 1 ? "y" : "ies"} with no invoice cost yet.`);
  }
  const add = (f: (x: AccountantSummary["by_location"][string]) => number) => s.locations.reduce((n, l) => n + f(s.by_location[l.id] ?? {}), 0);
  const gallons = (g: "regular" | "mid" | "premium" | "diesel") => add(x => x.gallons?.[g] ?? 0);
  const cards: { title: string; total: string; lines: [string, string][] }[] = [];
  if (sales) cards.push({ title: "Total sales", total: tiles[0]?.value ?? "", lines: [["Inside sales", usd(add(x => x.sales?.inside ?? 0))], ["Gas sales", usd(add(x => x.sales?.gas ?? 0))],
    ...(add(x => x.sales?.commission ?? 0) > 0 ? [["Gas commission", usd(add(x => x.sales?.commission ?? 0))] as [string, string]] : []), ["Sales tax", usd(add(x => x.sales?.taxes ?? 0))]] });
  if (fuel) {
    cards.push({ title: "Fuel bought", total: usd(add(x => x.fuel?.bought ?? 0)), lines: [["Deliveries", count(add(x => x.fuel?.deliveries ?? 0))], ["Missing a cost", count(add(x => x.fuel?.missing ?? 0))]] });
    cards.push({ title: "Gallons", total: count(gallons("regular") + gallons("mid") + gallons("premium") + gallons("diesel")),
      lines: [["Regular", count(gallons("regular"))], ["Mid / Premium", `${count(gallons("mid"))} / ${count(gallons("premium"))}`], ["Diesel", count(gallons("diesel"))]] });
  }
  if (s.areas.includes("payouts")) cards.push({ title: "Money out", total: usd(add(x => moneyOut(x.payouts))),
    lines: [["Vendors", usd(add(x => x.payouts?.vendors ?? 0))],
      ...(s.areas.includes("pay") ? [["Employee pay", usd(add(x => x.payouts?.pay ?? 0))] as [string, string]] : []), ["Owner expenses", usd(add(x => x.payouts?.owner ?? 0))],
      ...addedPayouts(s.locations.map(l => s.by_location[l.id]?.payouts)).map(x => [x.name, usd(x.cells.reduce((n, c) => n + c, 0))] as [string, string])] });
  if (s.areas.includes("cash")) cards.push({ title: "Cash", total: usd(add(x => x.cash?.safe_drops ?? 0)),
    lines: [["Safe drops", usd(add(x => x.cash?.safe_drops ?? 0))], ["Over / short", signed(add(x => x.cash?.short_over ?? 0))]] });
  if (s.areas.includes("lottery_ebt")) cards.push({ title: "EBT", total: usd(add(x => x.ebt ?? 0)), lines: [] });

  const closed = s.month?.closed === true, closes = s.month ? at(s.month.closes_at, tz) : "";
  return <>
    {s.month ? <div className="acct-chips">
      {closed ? <span className="acct-chip acct-chip--closed"><span className="acct-desktop-inline">{name} is closed · since {closes}</span><span className="acct-phone-inline">{name} closed · {closes.split(",")[0]}</span></span>
        : s.month.started ? <span className="acct-chip">{name} closes {closes}</span> : <span className="acct-chip">{name} is not closed: months close from the business&apos;s closing start</span>}
      {s.month.downloaded_at ? <span className="acct-chip acct-desktop-inline">You downloaded it {at(s.month.downloaded_at, tz).split(",")[0]}</span> : null}
    </div> : null}
    {first ? <>
      <div role="status" className="acct-banner acct-desktop">
        <div><strong>{name} changed after your download.</strong> {changes.length === 1
          ? `1 change at ${first.location} on ${first.when.split(",")[0]}: ${changeTitle(first.label).toLowerCase().replace(/^vendor payout to .*/u, "a vendor payout")} went from ${first.before} to ${first.after}.`
          : `${changes.length} changes at ${places.join(", ")} since your download.`}</div>
        <Link href="/accountant/changes">See the change{changes.length === 1 ? "" : "s"}</Link>
      </div>
      <Link className="acct-phone-banner acct-phone" href="/accountant/changes"><strong>{changes.length} change{changes.length === 1 ? "" : "s"} after your download</strong><br />{first.location} · {changeTitle(first.label).split(" to ")[0]?.toLowerCase()} · {first.when.split(",")[0]} ›</Link>
    </> : null}

    <div className="acct-tiles acct-desktop">{tiles.map(t => <div key={t.label} className="acct-tile"><div className="acct-tile__label">{t.label}</div><div className="acct-tile__value num">{t.value}</div></div>)}</div>

    <div className="acct-table-card acct-desktop">
      <table className="acct-summary">
        <thead><tr>
          <th scope="col">{label}</th>
          {s.locations.map(l => <th key={l.id} scope="col" className="num">{l.name}</th>)}
          <th scope="col" className="num acct-total">Total</th>
        </tr></thead>
        <tbody>{groups.map(g => [
          <tr key={g.title}><th scope="rowgroup" colSpan={s.locations.length + 2} className="acct-group">{g.title}</th></tr>,
          ...g.rows.map(r => <tr key={`${g.title}:${r.label}`} className={r.bold ? "acct-row--total" : undefined}>
            <th scope="row">{r.label}</th>
            {r.cells.map((v, i) => {
              const href = v === null ? null : cell(r.href, s.locations[i]?.id ?? "");
              const text = cellText(r.kind, v) + (v !== null && r.marks[i] ? "*" : "");
              return <td key={s.locations[i]?.id} className="num">{href ? <Link href={href}>{text}</Link> : text}</td>;
            })}
            <td className="num acct-total">{cellText(r.kind, r.total)}</td>
          </tr>)])}</tbody>
      </table>
    </div>

    <div className="acct-cards acct-phone">{cards.map(c => <section key={c.title} className="acct-card">
      <div className="acct-card__head"><h2>{c.title}</h2><span className="num">{c.total}</span></div>
      {c.lines.map(([k, v]) => <div key={k} className="acct-card__line"><span>{k}</span><span className="num">{v}</span></div>)}
    </section>)}
      <a className="acct-button acct-button--big" href={download}>Download {month ? "month" : "period"}</a>
    </div>
    {groups.length === 0 ? <p className="acct-note">The owner has not switched on any area for you yet.</p> : null}
    {notes.length > 0 ? <div className="acct-note">{notes.join(" ")}</div> : null}
  </>;
}
