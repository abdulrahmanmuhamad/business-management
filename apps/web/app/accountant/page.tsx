import { redirect } from "next/navigation";
import { readAccountantMe, recordAccountantActivity, type AccountantArea } from "@bm/database";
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
  const first = current.session.user.name.trim().split(/\s+/u)[0];
  const endsOn = me.ends_on ? new Date(`${me.ends_on}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }) : null;
  return <AccountantShell active="home" business={me.business ?? "Business"} areas={areas}>
    <header className="accountant-heading">
      <h1>Welcome{first && first !== "Pending" ? `, ${first}` : ""}</h1>
      <p>You can look at and download {me.business ?? "the business"}’s numbers. You can’t add, change or cancel anything.</p>
    </header>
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
