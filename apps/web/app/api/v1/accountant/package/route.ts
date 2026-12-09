import { withCustomerExportBudget } from "../../../../../lib/customer-export-budget";
import { noteAccountantDownload, readAccountantMe, readAccountantPhoto, type AccountantFuel, type AccountantPayouts, type AccountantPhoto } from "@bm/database";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";
import { periodOf, placeOf, todayIn } from "../../../../../lib/accountant-view";
import { splitByLocation, workbook } from "../../../../../lib/accountant-export";
import { accountantFailure, accountantFiles, fileAreas, fileNames, singleFiles } from "../../../../../lib/accountant-files";
import { checkCancelled, checkRows, exportRefusedResponse, withExportBudget } from "../../../../../lib/export-budget";
import { accountantScopeKey, guardedChunks, guardedZipBody, photoExtension, photoPlan, readMe, skippedLabel, type PlannedPhoto } from "../../../../../lib/accountant-package";
import { uniqueNames, zipChunks, zipLimits, type ZipEntry } from "../../../../../lib/zip-stream";
import { privateEvidenceStorage } from "../../evidence/_shared";
import { requireSameOriginRead } from "../../../../../lib/api-security";

export const runtime = "nodejs";

/**
 * GET ?where=…&when=…[&from&through][&sheets=location][&only=payouts]
 * The month package (owner, 21 Nov 2026; canvas "Exports"): every Excel file he may see, one .xlsx each, plus every receipt
 * and invoice photo in folders by location and date, as one .zip. With only=payouts it is "Download with receipts" on
 * Payouts: the Payouts file and the payout receipts. Photos come only with the Receipts switch; each one is checked again
 * just before it is added. The .zip is streamed, never stored.
 */
export async function GET(request: Request) {
  const fail = (status: number, message: string) => Response.json({ message, error: { code: `BM${status}`, message } }, { status, headers: { "cache-control": "no-store, private" } });
  if (!requireSameOriginRead(request)) return fail(403, "This download must be requested from the app.");
  const current = await authenticatedContext();
  if (current === null) return fail(401, "Sign in first.");
  const sessionId = current.session.session.id, p = new URL(request.url).searchParams;
  const only = p.get("only");
  if (only !== null && only !== "payouts") return fail(400, "Unknown package.");
  const me = await readAccountantMe(policyPool(), sessionId).catch(() => ({ accountant: false as const }));
  if (!me.accountant || me.access_id === undefined) return fail(403, "Accountant access is unavailable.");
  const areas = me.areas ?? [];
  // Post-#252 audit CP05: the whole access this download is made for.
  const scope = accountantScopeKey(me);
  const sameScope = async () => accountantScopeKey(await readAccountantMe(policyPool(), sessionId).catch(() => ({ accountant: false as const }))) === scope;
  if (only === "payouts" && !areas.includes("payouts")) return fail(403, "This area is not switched on for you.");
  const place = placeOf(p.get("where") ?? undefined, me);
  const period = periodOf(p.get("when") ?? undefined, p.get("from") ?? undefined, p.get("through") ?? undefined, todayIn(me.legal_entities?.[0]?.locations[0]?.timezone));
  const input = { sessionId, place: place.value, from: period.from, through: period.through };
  const split = p.get("sheets") === "location";
  const photosAllowed = areas.includes("receipts");

  return withCustomerExportBudget(policyPool(), { sessionId, actorId: current.session.user.id, scope: "accountant", expectedAccountantAccessId: me.access_id, revalidate: sameScope }, request.signal, async (budgetSignal, localPersonKey) => {
  // Everything that can fail with a clear message happens before the first byte is sent.
  const excel: ZipEntry[] = [];
  let plan: PlannedPhoto[] = [];
  const meta = new Map<string, AccountantPhoto>();
  try {
    // Audit PERF-EXPORT-01: the workbooks are built inside the export budget; the photos are streamed afterwards.
    const files = accountantFiles(policyPool(), input, period.label);
    await withExportBudget(localPersonKey, budgetSignal, async () => {
      const wanted = only === "payouts" ? ["payouts" as const] : singleFiles.filter(f => { const a = fileAreas[f]; return a === null || areas.includes(a); });
      let rows = 0;
      for (const f of wanted) {
        checkCancelled(budgetSignal);
        const sheets = await files.sheets(f);
        rows += sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0);
        checkRows(rows);
        excel.push({ name: `${fileNames[f]}.xlsx`, data: new Uint8Array(await workbook(split ? splitByLocation(sheets) : sheets)) });
      }
    });
    if (photosAllowed) {
      const payouts: AccountantPayouts | null = areas.includes("payouts") ? await files.payouts() : null;
      const fuel: AccountantFuel | null = only === null && areas.includes("fuel") ? await files.fuel() : null;
      plan = photoPlan(payouts, fuel);
      if (plan.length > zipLimits.files - 100) return fail(413, "Too many photos for one download. Pick a shorter period or one location.");
      for (let i = 0; i < plan.length; i += 8) {
        const batch = await Promise.all(plan.slice(i, i + 8).map(x => readAccountantPhoto(policyPool(), sessionId, x.id).catch(() => null)));
        batch.forEach((m, j) => { const x = plan[i + j]; if (m !== null && x) meta.set(x.id, m); });
      }
      const bytes = [...meta.values()].reduce((sum, m) => sum + Number(m.byte_size ?? 0), 0);
      if (bytes > zipLimits.bytes - 256 * 1024 * 1024) return fail(413, "The photos are too large for one download. Pick a shorter period or one location.");
    }
    await noteAccountantDownload(policyPool(), { ...input, file: only === "payouts" ? "payouts" : "month",
      label: `${only === "payouts" ? "Payouts with receipts" : "Month package"} · ${period.label} · ${place.label}` });
  } catch (error) {
    const refused = exportRefusedResponse(error);
    if (refused !== null) return refused;
    const f = accountantFailure(error);
    return fail(f.status, f.message);
  }

  const title = only === "payouts" ? `Payouts with receipts · ${period.label}` : `Month package · ${period.label}`;
  const base = `${only === "payouts" ? "Payouts with receipts" : "Month package"} ${period.label} ${place.short}`
    .replace(/[^A-Za-z0-9 #-]+/gu, " ").trim().replace(/\s+/gu, "-");
  const skipped: { what: string; why: string }[] = [];
  const unique = uniqueNames();
  let added = 0;

  // Post-#240 audit CP05, post-#252 CP05: the package follows the accountant's whole access while it streams (areas,
  // locations, pay rates, end date). Any change stops it: every ZIP chunk is checked before it is sent (guardedZipBody),
  // each entry before it starts, and each photo while its bytes stream.
  const stillAreas = async (needed: readonly string[]) => needed.every((area) => areas.includes(area as never)) && await sameScope();
  if (!(await sameScope())) return fail(403, "Your access changed while the download was being made. Download it again.");
  const areaOfWorkbook = new Map(singleFiles.map((f) => [`${fileNames[f]}.xlsx`, fileAreas[f]]));
  async function* entries(): AsyncGenerator<ZipEntry> {
    for (const e of excel) {
      const area = areaOfWorkbook.get(e.name) ?? (only === "payouts" ? "payouts" : null);
      if (!(await stillAreas(area === null || area === undefined ? [] : [area]))) throw new Error("Accountant access changed during the download.");
      yield { ...e, name: unique(e.name) };
    }
    const storage = photosAllowed && plan.length > 0 ? privateEvidenceStorage() : null;
    for (const x of plan) {
      const first = meta.get(x.id);
      if (!(await stillAreas(["receipts"]))) throw new Error("Accountant access changed during the download.");
      const latest = first ? await readAccountantPhoto(policyPool(), sessionId, x.id).catch(() => null) : null;
      const what = skippedLabel(x, latest !== null);
      if (latest === null || !ready(latest) || latest.object_version !== first?.object_version) { skipped.push({ what, why: latest === null ? "no longer available to you" : "not ready (still being checked)" }); continue; }
      if (storage === null) break;
      let opened: Awaited<ReturnType<typeof storage.open>>;
      try {
        opened = await storage.open({ tenantId: latest.tenant_id, evidenceId: latest.id, objectVersion: latest.object_version as number,
          key: latest.storage_key as Parameters<typeof storage.open>[0]["key"], ...(latest.provider_object_version === null ? {} : { providerObjectVersion: latest.provider_object_version }) });
      } catch { skipped.push({ what, why: "could not be opened" }); continue; }
      if (opened.byteSize !== BigInt(latest.byte_size as string) || opened.sha256 !== latest.sha256) { skipped.push({ what, why: "could not be checked" }); continue; }
      added += 1;
      const recheck = async () => { const again = await readAccountantPhoto(policyPool(), sessionId, x.id).catch(() => null);
        return again !== null && again.object_version === latest.object_version && await stillAreas(["receipts"]); };
      yield { name: unique(`${x.folder}/${x.stem}${photoExtension(latest.filename, latest.media_type)}`), data: guardedChunks(opened.body, recheck) };
    }
    if (!(await stillAreas([]))) throw new Error("Accountant access changed during the download.");
    yield { name: unique("Read me.txt"), data: new TextEncoder().encode(readMe({ title, place: place.label, period: period.label,
      made: new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC", files: excel.map(e => e.name), photos: added, photosAllowed, skipped })) };
  }

  const body = guardedZipBody(zipChunks(entries()), sameScope);
  return new Response(body, { status: 200, headers: { "cache-control": "no-store, private", "x-content-type-options": "nosniff",
    "content-type": "application/zip", "content-disposition": `attachment; filename="${base}.zip"` } });
  });
}

function ready(p: AccountantPhoto): boolean {
  return p.status === "clean" && p.object_version !== null && p.filename !== null && p.media_type !== null && p.byte_size !== null
    && p.sha256 !== null && p.storage_key !== null && p.storage_provider === "local-private";
}
