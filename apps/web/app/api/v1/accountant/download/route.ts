import {
  noteAccountantDownload, readAccountantCash, readAccountantFuel, readAccountantLottery, readAccountantMe, readAccountantPay, readAccountantPayouts,
  readAccountantSales, readAccountantSummary, type AccountantArea, type AccountantFile
} from "@bm/database";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";
import { periodOf, placeOf, todayIn } from "../../../../../lib/accountant-view";
import { cashSheets, csv, fuelSheets, lotterySheets, paySheets, payoutsSheet, salesSheet, splitByLocation, summarySheet, vendorsSheet, workbook, type Sheet } from "../../../../../lib/accountant-export";

export const runtime = "nodejs";

const names: Readonly<Record<AccountantFile, string>> = { month: "All files", summary: "Summary", sales: "Daily sales", fuel: "Fuel", payouts: "Payouts",
  vendors: "Paid per vendor", pay: "Employee pay", cash: "Cash and bank", lottery: "Lottery and EBT" };
/** The switch each file needs (null: any accountant). */
const fileArea: Readonly<Record<AccountantFile, AccountantArea | null>> = { month: null, summary: null, sales: "sales", fuel: "fuel", payouts: "payouts",
  vendors: "payouts", pay: "pay", cash: "cash", lottery: "lottery_ebt" };

/**
 * GET ?file=month|summary|sales|fuel|payouts|vendors|pay|cash|lottery&where=…&when=…[&from&through][&sheets=location][&format=csv]
 * The accountant's Excel files (owner, 20 Nov 2026; canvas "Exports"). Each download is noted per location and month (for
 * "changed after your download") and in the owner's activity list.
 */
export async function GET(request: Request) {
  const fail = (status: number, message: string) => Response.json({ message }, { status, headers: { "cache-control": "no-store, private" } });
  const current = await authenticatedContext();
  if (current === null) return fail(401, "Sign in first.");
  const sessionId = current.session.session.id, url = new URL(request.url), p = url.searchParams;
  const file = p.get("file") as AccountantFile | null;
  if (file === null || !(file in names)) return fail(400, "Unknown file.");
  const me = await readAccountantMe(policyPool(), sessionId).catch(() => ({ accountant: false as const }));
  if (!me.accountant) return fail(403, "Accountant access is unavailable.");
  const areas = me.areas ?? [];
  const place = placeOf(p.get("where") ?? undefined, me);
  const period = periodOf(p.get("when") ?? undefined, p.get("from") ?? undefined, p.get("through") ?? undefined, todayIn(me.legal_entities?.[0]?.locations[0]?.timezone));
  const input = { sessionId, place: place.value, from: period.from, through: period.through };
  const allowed = (f: AccountantFile) => { const a = fileArea[f]; return a === null || areas.includes(a); };
  const wants = (f: AccountantFile) => (file === f || file === "month") && allowed(f);
  if (!allowed(file)) return fail(403, "This area is not switched on for you.");
  try {
    const sheets: Sheet[] = [];
    if (wants("summary")) sheets.push(summarySheet(await readAccountantSummary(policyPool(), input), period.label));
    if (wants("sales")) sheets.push(salesSheet(await readAccountantSales(policyPool(), input), period.label));
    if (wants("fuel")) sheets.push(...fuelSheets(await readAccountantFuel(policyPool(), input), period.label));
    if (wants("payouts") || wants("vendors")) {
      const payouts = await readAccountantPayouts(policyPool(), input);
      if (wants("payouts")) sheets.push(payoutsSheet(payouts, period.label));
      if (wants("vendors")) sheets.push(vendorsSheet(payouts));
    }
    if (wants("pay")) sheets.push(...paySheets(await readAccountantPay(policyPool(), input), period.label));
    if (wants("cash")) sheets.push(...cashSheets(await readAccountantCash(policyPool(), input), period.label));
    if (wants("lottery")) sheets.push(...lotterySheets(await readAccountantLottery(policyPool(), input), period.label));
    const final = p.get("sheets") === "location" ? splitByLocation(sheets) : sheets;
    await noteAccountantDownload(policyPool(), { ...input, file, label: `${names[file]} · ${period.label} · ${place.label}` });
    const base = `${names[file]} ${period.label} ${place.short}`.replace(/[^A-Za-z0-9 #-]+/gu, " ").trim().replace(/\s+/gu, "-");
    const headers = { "cache-control": "no-store, private", "x-content-type-options": "nosniff" };
    if (p.get("format") === "csv" && final.length === 1 && final[0]) {
      return new Response(csv(final[0]), { headers: { ...headers, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${base}.csv"` } });
    }
    return new Response(new Uint8Array(await workbook(final)), { headers: { ...headers,
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": `attachment; filename="${base}.xlsx"` } });
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === "BM403" ? fail(403, "Accountant access is unavailable.") : code === "BM404" ? fail(404, "That place is not yours to see.")
      : code === "BM422" ? fail(422, "Pick a period of at most 400 days.") : fail(503, "The file could not be made. Try again in a moment.");
  }
}
