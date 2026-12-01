import { listMonthCopies, readAccountantSummary, type AccountantArea } from "@bm/database";
import { policyPool } from "../../../lib/server-context";
import { accountantPage, type AccountantParams } from "../../../lib/accountant-page";
import { query, whenChoices, whereChoices } from "../../../lib/accountant-view";
import { AccountantShell } from "../accountant-shell";
import { AccountantPicker } from "../accountant-picker";
import { DownloadList } from "./download-list";
import { capturedAfterClose } from "../../../lib/month-copy-wording";
import "../accountant.css";

export const dynamic = "force-dynamic";

const files: readonly { readonly file: string | null; readonly name: string; readonly what: string; readonly area: AccountantArea | null }[] = [
  { file: "summary", name: "Summary", what: "The summary table, locations side by side", area: null },
  { file: "sales", name: "Daily sales", what: "Each day: inside, gas, sales tax, total", area: "sales" },
  { file: "fuel", name: "Fuel", what: "Gallons by grade; delivery invoices with taxes, or gallons × commission", area: "fuel" },
  { file: "payouts", name: "Payouts", what: "Every payout with invoice and check numbers", area: "payouts" },
  { file: "vendors", name: "Paid per vendor", what: "Totals per vendor, for 1099s", area: "payouts" },
  { file: "pay", name: "Employee pay", what: "Totals per person (rates if allowed)", area: "pay" },
  { file: "cash", name: "Cash & bank", what: "Safe drops, deposits, over/short, transfers", area: "cash" },
  { file: "lottery", name: "Lottery & EBT", what: "Lottery sales, payouts, scratch-offs, EBT", area: "lottery_ebt" }
];

/** Downloads (owner, 20 Nov 2026; canvas "Exports"): Excel files for a month, quarter, year or any dates. */
export default async function AccountantDownloadsPage({ searchParams }: { readonly searchParams: Promise<AccountantParams> }) {
  const params = await searchParams;
  const ctx = await accountantPage(params, "Downloads", null);
  const { place, period } = ctx;
  const areas = ctx.me.areas ?? [];
  const keep = query(place.value, period);
  const summary = period.month ? await readAccountantSummary(policyPool(), { sessionId: ctx.sessionId, place: place.value, from: period.from, through: period.through }).catch(() => null) : null;
  // Audit FIN-D (migration 194): each closed month keeps a frozen copy of these files, one per version.
  const copies = summary?.month?.closed === true ? (await Promise.all(summary.locations.map(async (l) =>
    ((await listMonthCopies(policyPool(), ctx.sessionId, l.id, period.from).catch(() => ({ items: [] }))).items).map(c => ({
      key: `${l.id}:${c.version}`, place: l.name, version: c.version, provisional: c.provisional,
      // Plan R11 (migration 205): a month that closed before copies were kept says when its copy was captured.
      // Post-#252 audit CP30: a copy made from such a copy says so too.
      captured: ((at) => at === null ? null : new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }))(capturedAfterClose(c)),
      href: `/api/v1/months/copy?location=${l.id}&month=${period.from}&version=${c.version}` }))))).flat() : [];
  return <AccountantShell active="downloads" title="Downloads" areas={areas} unseen={ctx.unseen} keep={keep}>
    <div>
      <h1>Downloads</h1>
      <p className="acct-lead">Excel files for one month, quarter or year. Pick where and when, then download.</p>
    </div>
    <DownloadList base={keep} label={period.label} month={period.month} closed={summary?.month?.closed === true} receipts={areas.includes("receipts")} copies={copies} places={place.value === "all" || place.value.startsWith("llc:")}
      files={files.filter(f => f.area === null || areas.includes(f.area)).map(({ file, name, what }) => ({ file, name, what }))}>
      <AccountantPicker path="/accountant/downloads" where={place.value} when={period.when} from={period.from} through={period.through} labels={false}
        whereChoices={whereChoices(ctx.me)} whenChoices={whenChoices(ctx.today)} />
    </DownloadList>
    <p className="acct-note">Every download is noted in the owner&apos;s activity list. QuickBooks files: see the <a href="/accountant/quickbooks">QuickBooks page</a>.</p>
  </AccountantShell>;
}
