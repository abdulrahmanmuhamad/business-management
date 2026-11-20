import { redirect } from "next/navigation";
import { readAccountantChanges, readAccountantMe, recordAccountantActivity, type AccountantArea } from "@bm/database";
import { authenticatedContext, policyPool } from "../../lib/server-context";
import { AccountantShell } from "./accountant-shell";
import "./accountant.css";

const areaText: Readonly<Record<AccountantArea, string>> = {
  sales: "Sales: inside sales, gas sales and sales tax", fuel: "Fuel: gallons by grade and deliveries",
  payouts: "Payouts: vendors, maintenance, owner expenses", receipts: "Receipt and invoice photos",
  pay: "Employee pay", cash: "Cash & bank: safe drops, deposits, over/short, transfers", lottery_ebt: "Lottery & EBT"
};

export const dynamic = "force-dynamic";

export default async function AccountantHome() {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  if (!current.policy.pending) redirect("/");
  const me = await readAccountantMe(policyPool(), current.session.session.id).catch(() => ({ accountant: false as const }));
  if (!me.accountant) redirect("/pending");
  await recordAccountantActivity(policyPool(), current.session.session.id, "view", "Home").catch(() => undefined);
  const areas = me.areas ?? [];
  const changes = (await readAccountantChanges(policyPool(), current.session.session.id, 10).catch(() => ({ items: [] }))).items;
  const label: Readonly<Record<string, string>> = { operation_record_revisions: "Payout or safe drop", cash_movements: "Cash movement", ebt_entries: "EBT",
    fuel_ledger_days: "Fuel day", fuel_ledger_deliveries: "Fuel delivery", fuel_ledger_edits: "Fuel table edit", lottery_closings: "Lottery closing",
    lottery_days: "Lottery day", pos_docs: "POS report", pnc_receipts: "PNC receipt", time_log_revisions: "Hours", unscheduled_work_revisions: "Unscheduled work" };
  const day = (value: string) => new Date(`${value}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
  const first = current.session.user.name.trim().split(/\s+/u)[0];
  const endsOn = me.ends_on ? new Date(`${me.ends_on}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }) : null;
  return <AccountantShell active="home" business={me.business ?? "Business"} areas={areas}>
    <header className="accountant-heading">
      <h1>Welcome{first && first !== "Pending" ? `, ${first}` : ""}</h1>
      <p>You can look at and download {me.business ?? "the business"}’s numbers. You can’t add, change or cancel anything.</p>
    </header>
    {changes.length > 0 ? <section className="accountant-changes" aria-labelledby="changes" role="status">
      <h2 id="changes">Changes in closed months</h2>
      <ul>{changes.map(item => <li key={item.id}><strong>{label[item.record_type] ?? "Record"} · {item.location} · {day(item.business_date)}</strong>
        <span>{item.operation === "INSERT" ? "Added" : item.operation === "DELETE" ? "Removed" : "Changed"} by {item.who ?? "someone"}{item.why ? ` · “${item.why}”` : ""} · {new Date(item.changed_at).toLocaleString("en-US", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}</span></li>)}</ul>
      <p className="muted">Download the month again to get the new numbers.</p>
    </section> : null}
    <section className="section-card accountant-card" aria-labelledby="where">
      <h2 id="where">Where you can look</h2>
      {(me.legal_entities ?? []).map(entity => <div className="accountant-entity" key={entity.id}>
        <h3>{entity.name}</h3>
        <ul>{entity.locations.map(location => <li key={location.id}>{location.name}</li>)}</ul>
      </div>)}
    </section>
    <section className="section-card accountant-card" aria-labelledby="what">
      <h2 id="what">What you can open</h2>
      <ul className="accountant-areas">{areas.map(area => <li key={area}>{areaText[area]}{area === "pay" ? (me.show_pay_rates ? " (totals and pay rates)" : " (totals)") : ""}</li>)}</ul>
      {endsOn ? <p className="muted">Your access ends after {endsOn}.</p> : null}
    </section>
    <p className="muted">The summary, the detail pages and the downloads are on their way. They will appear in the menu.</p>
  </AccountantShell>;
}
