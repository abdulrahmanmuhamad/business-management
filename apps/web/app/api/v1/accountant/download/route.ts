import { withCustomerExportBudget } from "../../../../../lib/customer-export-budget";
import { noteAccountantDownload, readAccountantMe, type AccountantFile } from "@bm/database";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";
import { periodOf, placeOf, todayIn } from "../../../../../lib/accountant-view";
import { csv, splitByLocation, workbook, type Sheet } from "../../../../../lib/accountant-export";
import { checkCancelled, checkRows, exportRefusedResponse, withExportBudget } from "../../../../../lib/export-budget";
import { accountantFailure, accountantFiles, fileAreas, fileNames, singleFiles } from "../../../../../lib/accountant-files";
import { accountantScopeKey } from "../../../../../lib/accountant-package";
import { requireSameOriginRead } from "../../../../../lib/api-security";

export const runtime = "nodejs";

/**
 * GET ?file=month|summary|sales|fuel|payouts|vendors|pay|cash|lottery&where=…&when=…[&from&through][&sheets=location][&format=csv]
 * The accountant's Excel files (owner, 20 Nov 2026; canvas "Exports"). Each download is noted per location and month (for
 * "changed after your download") and in the owner's activity list.
 */
export async function GET(request: Request) {
  const fail = (status: number, message: string) => Response.json({ message, error: { code: `BM${status}`, message } }, { status, headers: { "cache-control": "no-store, private" } });
  if (!requireSameOriginRead(request)) return fail(403, "This download must be requested from the app.");
  const current = await authenticatedContext();
  if (current === null) return fail(401, "Sign in first.");
  const sessionId = current.session.session.id, url = new URL(request.url), p = url.searchParams;
  const file = p.get("file") as AccountantFile | null;
  if (file === null || !(file in fileNames)) return fail(400, "Unknown file.");
  const me = await readAccountantMe(policyPool(), sessionId).catch(() => ({ accountant: false as const }));
  if (!me.accountant || me.access_id === undefined) return fail(403, "Accountant access is unavailable.");
  const areas = me.areas ?? [];
  const scope = accountantScopeKey(me);
  const stillAllowed = async () => scope !== null && accountantScopeKey(await readAccountantMe(policyPool(), sessionId).catch(() => ({ accountant: false as const }))) === scope;
  const place = placeOf(p.get("where") ?? undefined, me);
  const period = periodOf(p.get("when") ?? undefined, p.get("from") ?? undefined, p.get("through") ?? undefined, todayIn(me.legal_entities?.[0]?.locations[0]?.timezone));
  const input = { sessionId, place: place.value, from: period.from, through: period.through };
  const allowed = (f: AccountantFile) => { const a = fileAreas[f]; return a === null || areas.includes(a); };
  if (!allowed(file)) return fail(403, "This area is not switched on for you.");
  return withCustomerExportBudget(policyPool(), { sessionId, actorId: current.session.user.id, scope: "accountant", expectedAccountantAccessId: me.access_id, revalidate: stillAllowed }, request.signal, async (budgetSignal, localPersonKey) => {
  // Audit PERF-EXPORT-01: one file per person at a time, a few at once in all, refused when too large or cancelled.
  try { return await withExportBudget(localPersonKey, budgetSignal, async () => {
    const files = accountantFiles(policyPool(), input, period.label);
    const sheets: Sheet[] = [];
    for (const f of singleFiles) if ((file === f || file === "month") && allowed(f)) { checkCancelled(budgetSignal); sheets.push(...await files.sheets(f)); }
    checkRows(sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0));
    checkCancelled(budgetSignal);
    const final = p.get("sheets") === "location" ? splitByLocation(sheets) : sheets;
    await noteAccountantDownload(policyPool(), { ...input, file, label: `${fileNames[file]} · ${period.label} · ${place.label}` });
    const base = `${fileNames[file]} ${period.label} ${place.short}`.replace(/[^A-Za-z0-9 #-]+/gu, " ").trim().replace(/\s+/gu, "-");
    const headers = { "cache-control": "no-store, private", "x-content-type-options": "nosniff" };
    if (p.get("format") === "csv" && final.length === 1 && final[0]) {
      if (!(await stillAllowed())) return fail(403, "Your access changed while the download was being made. Download it again.");
      return new Response(csv(final[0]), { headers: { ...headers, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${base}.csv"` } });
    }
    const rendered = await workbook(final);
    if (!(await stillAllowed())) return fail(403, "Your access changed while the download was being made. Download it again.");
    checkCancelled(budgetSignal);
    return new Response(new Uint8Array(rendered), { headers: { ...headers,
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": `attachment; filename="${base}.xlsx"` } });
  }); } catch (error) {
    const refused = exportRefusedResponse(error);
    if (refused !== null) return refused;
    const f = accountantFailure(error);
    return fail(f.status, f.message);
  }
  });
}
