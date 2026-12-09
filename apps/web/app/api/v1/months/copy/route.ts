import { withCustomerExportBudget } from "../../../../../lib/customer-export-budget";
import { listMonthCopies, readAccountantMe, readMonthCopy, recordAccountantActivity, type MonthCopy } from "@bm/database";
import { accountantScopeKey, guardedZipBody } from "../../../../../lib/accountant-package";
import { provenanceLine } from "../../../../../lib/month-copy-wording";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";
import { copyFiles, fileNames, frozenFiles } from "../../../../../lib/accountant-files";
import { workbook } from "../../../../../lib/accountant-export";
import { checkCancelled, checkRows, exportRefusedResponse, withExportBudget } from "../../../../../lib/export-budget";
import { uniqueNames, zipChunks, type ZipEntry } from "../../../../../lib/zip-stream";
import { requireSameOriginRead } from "../../../../../lib/api-security";

export const runtime = "nodejs";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const headers = { "cache-control": "no-store, private", "x-content-type-options": "nosniff" };

/**
 * A month as it closed (migration 194, audit FIN-D). GET ?location&month lists the kept versions for the caller's view;
 * adding &version=N downloads that version: the Excel files rebuilt from the numbers kept when it closed, plus a
 * "Read me" with when it closed, its SHA-256 and anything that was missing. The owner gets every file; an accountant
 * gets the files of his own view.
 */
export async function GET(request: Request) {
  const fail = (status: number, message: string) => Response.json({ message, error: { code: `BM${status}`, message } }, { status, headers });
  if (!requireSameOriginRead(request)) return fail(403, "This download must be requested from the app.");
  const current = await authenticatedContext();
  if (current === null) return fail(401, "Sign in first.");
  const sessionId = current.session.session.id, p = new URL(request.url).searchParams;
  const location = p.get("location") ?? "", month = p.get("month") ?? "", version = p.get("version");
  if (!uuid.test(location) || !/^\d{4}-\d{2}-01$/u.test(month) || (version !== null && !/^[1-9]\d{0,3}$/u.test(version))) return fail(400, "Invalid request.");
  let copy: MonthCopy;
  // Post-#252 audit CP05: an accountant's download is made for the whole access it was asked with.
  const scopeNow = async () => accountantScopeKey(await readAccountantMe(policyPool(), sessionId).catch(() => ({ accountant: false as const })));
  const originalAccountant = await readAccountantMe(policyPool(), sessionId).catch(() => ({ accountant: false as const }));
  const scope = accountantScopeKey(originalAccountant);
  try {
    if (version === null) return Response.json(await listMonthCopies(policyPool(), sessionId, location, month), { headers });
    copy = await readMonthCopy(policyPool(), sessionId, location, month, Number(version));
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === "BM403" ? fail(403, "This month is not yours to see.") : code === "BM404" ? fail(404, "No copy of that version was kept.")
      : fail(503, "The copy could not be read. Try again in a moment.");
  }
  if (!copy.intact) return fail(409, "This copy failed its integrity check. Ask the owner to contact support.");
  const allowed = async () => (!copy.accountant || await scopeNow() === scope)
    && (await listMonthCopies(policyPool(), sessionId, location, month).catch(() => ({ items: [] }))).items.some((i) => i.version === copy.version);

  const expectedScope = copy.accountant
    ? originalAccountant.accountant && originalAccountant.access_id !== undefined
      ? { scope: "accountant" as const, expectedAccountantAccessId: originalAccountant.access_id } : null
    : current.policy.tenantId === undefined ? null : { expectedTenantId: current.policy.tenantId };
  if (expectedScope === null) return fail(403, "This month is not yours to see.");
  return withCustomerExportBudget(policyPool(), { sessionId, actorId: current.session.user.id, ...expectedScope, revalidate: allowed }, request.signal, async (budgetSignal, localPersonKey) => {
  const label = new Date(`${copy.month}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" });
  const files = frozenFiles(copy.files, label), unique = uniqueNames(), excel: ZipEntry[] = [];
  try {
    // Audit PERF-EXPORT-01: built inside the export budget.
    await withExportBudget(localPersonKey, budgetSignal, async () => {
      let rows = 0;
      for (const [key, made] of Object.entries(copyFiles)) {
        if (!(key in copy.files)) continue;
        for (const f of made) {
          checkCancelled(budgetSignal);
          const sheets = await files.sheets(f);
          // Post-#227 audit F07: the same row cap as every other export, before the workbook is built.
          rows += sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0);
          checkRows(rows);
          excel.push({ name: unique(`${fileNames[f]}.xlsx`), data: new Uint8Array(await workbook(sheets)) });
        }
      }
    });
  } catch (error) { return exportRefusedResponse(error) ?? fail(503, "The files could not be made. Try again in a moment."); }
  if (copy.accountant) await recordAccountantActivity(policyPool(), sessionId, "download", `Month as closed · ${label} · ${copy.location.name} · version ${copy.version}`).catch(() => undefined);

  const stamp = (at: string) => new Date(at).toLocaleString("en-US", { timeZone: copy.location.timezone, dateStyle: "medium", timeStyle: "short" });
  const missing = [
    copy.missing.pos_days && copy.missing.pos_days.length > 0 ? `POS day reports not sent or not checked: ${copy.missing.pos_days.join(", ")}` : "",
    copy.missing.fuel_costs ? `Fuel deliveries with no cost: ${copy.missing.fuel_costs}` : ""].filter(Boolean);
  const readMe = [`${copy.location.name} · ${label} · version ${copy.version}${copy.provisional ? " (provisional)" : ""}`, "",
    `Closed: ${stamp(copy.closed_at)}`, `Numbers kept: ${stamp(copy.frozen_at)}`, `SHA-256 of the kept numbers: ${copy.sha256}`, "",
    provenanceLine(copy, stamp),
    copy.provisional ? `It closed with missing inputs, so it is provisional:\n${missing.map(m => `  - ${m}`).join("\n")}\nA fix needs the owner to reopen the month; closing it again keeps a new version.` : "Nothing was missing when it closed.",
    "", "Files:", ...excel.map(e => `  - ${e.name}`), "",
    "Receipt and invoice photos are not part of this copy; download them with the month package."].join("\n");
  const base = `Month as closed ${label} ${copy.location.name} v${copy.version}`.replace(/[^A-Za-z0-9 #-]+/gu, " ").trim().replace(/\s+/gu, "-");
  async function* entries(): AsyncGenerator<ZipEntry> {
    for (const e of excel) yield e;
    yield { name: unique("Read me.txt"), data: new TextEncoder().encode(readMe) };
  }
  // Post-#252 audit CP05: every chunk is sent only while this version is still the caller's to download (it is still
  // listed for them) and, for an accountant, while their access is the one it was made for.
  if (!(await allowed())) return fail(403, "This month is not yours to see.");
  const body = guardedZipBody(zipChunks(entries()), allowed);
  return new Response(body, { status: 200, headers: { ...headers, "content-type": "application/zip", "content-disposition": `attachment; filename="${base}.zip"` } });
  });
}
