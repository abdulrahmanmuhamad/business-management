import { readAccountantPayouts } from "@bm/database";
import { policyPool } from "../../../lib/server-context";
import { accountantPage, type AccountantParams } from "../../../lib/accountant-page";
import { query, whenChoices, whereChoices } from "../../../lib/accountant-view";
import { AccountantShell } from "../accountant-shell";
import { AccountantPicker } from "../accountant-picker";
import { PayoutsClient } from "./payouts-client";
import "../accountant.css";

export const dynamic = "force-dynamic";

/** Payouts (owner, 20 Nov 2026; canvas "Payouts"): every payout with its receipt, and what was paid per vendor this year. */
export default async function AccountantPayoutsPage({ searchParams }: { readonly searchParams: Promise<AccountantParams> }) {
  const params = await searchParams;
  const ctx = await accountantPage(params, "Payouts", "payouts");
  const { place, period } = ctx;
  const keep = query(place.value, period);
  const data = await readAccountantPayouts(policyPool(), { sessionId: ctx.sessionId, place: place.value, from: period.from, through: period.through }).catch(() => null);
  const kind = typeof params.kind === "string" && ["vendor", "pay", "owner"].includes(params.kind) ? params.kind as "vendor" | "pay" | "owner" : "all";
  const category = params.kind === "category" && typeof params.name === "string" ? params.name.slice(0, 80) : "";
  const record = typeof params.record === "string" ? params.record : null;
  return <AccountantShell active="payouts" title="Payouts" areas={ctx.me.areas ?? []} unseen={ctx.unseen} keep={keep}>
    <div className="acct-head">
      <h1>Payouts</h1>
      <div className="acct-head__tools">
        <AccountantPicker path="/accountant/payouts" where={place.value} when={period.when} from={period.from} through={period.through} labels={false}
          whereChoices={whereChoices(ctx.me)} whenChoices={whenChoices(ctx.today)} />
        <a className={ctx.me.areas?.includes("receipts") ? "acct-button acct-button--outline" : "acct-button"} href={`/api/v1/accountant/download?${query(place.value, period, { file: "payouts" })}`}>Download Excel</a>
        {ctx.me.areas?.includes("receipts") ? <a className="acct-button" href={`/api/v1/accountant/package?${query(place.value, period, { only: "payouts" })}`}>Download with receipts</a> : null}
      </div>
    </div>
    {data === null ? <p role="alert" className="acct-alert">Payouts could not be loaded. Try again in a moment.</p>
      : <PayoutsClient key={keep} data={data} initialKind={category !== "" ? `category:${category}` : kind} initialRecord={record} vendorsHref={`/api/v1/accountant/download?${query(place.value, period, { file: "vendors" })}`} />}
  </AccountantShell>;
}
