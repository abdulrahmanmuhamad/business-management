import { fuelReconciliationsDue, saveFuelReconciliation, type DatabasePool, type FuelReconciliationDue } from "@bm/database";
import { gallons, ledgerMonth, monthTitle, PRODUCT_LABEL, signed, type FuelProduct, type LedgerInput, type LedgerMonth } from "@bm/domain/fuel-ledger";
import { buildPrivateEvidenceObjectKey, type PrivateObjectStorage } from "@bm/integrations";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Documents (owner, 16 Nov 2026): on the 1st of every month each location keeps last month's fuel table as a PDF and
 * an Excel file under Documents › Fuel reconciliation › year (first time 1 Dec 2026, for November). If that month's
 * numbers change later, a new version is saved next to the old one.
 */
const HEADERS = ["Date", "A Opening inventory", "B Gallons delivered (net)", "C Gallons sold", "D Book inventory (A+B-C)",
  "E Closing inventory", "F Daily gain/loss (E-D)", "G Cumulative gain/loss", "H Water"] as const;
const SHORT = ["Date", "A Opening", "B Delivered", "C Sold", "D Book", "E Closing", "F Gain/Loss", "G Cumulative", "H Water"] as const;
const dayNumber = (date: string) => String(Number(date.slice(8, 10)));
const cells = (row: LedgerMonth["rows"][number]) =>
  [dayNumber(row.date), gallons(row.a), gallons(row.b), gallons(row.c), gallons(row.d), gallons(row.e), signed(row.f), signed(row.g), gallons(row.h)];
const checkText = (month: LedgerMonth) => month.varianceFailed || month.shortageRun
  ? `Check failed: ${[month.varianceFailed ? `|K| ${Math.abs(month.k).toLocaleString("en-US")} is over L ${month.l.toLocaleString("en-US")}` : "",
      month.shortageRun ? "7 days of shortages in a row totalling more than 80 gal" : ""].filter(Boolean).join("; ")}. Double check all numbers; if still yes, call your TM and IPT and explain.`
  : `Within limit: |K| ${Math.abs(month.k).toLocaleString("en-US")} is not over L ${month.l.toLocaleString("en-US")}; no 7 days of shortages in a row over 80 gal.`;

export interface FuelSheet { readonly month: LedgerMonth; readonly explanation: string }

export function fuelSheets(item: FuelReconciliationDue): readonly FuelSheet[] {
  const input = item.input as unknown as LedgerInput & { tank_products: readonly FuelProduct[]; explanations: Record<string, string> };
  return input.tank_products.map((product) => ({ month: ledgerMonth(input, product, item.month), explanation: input.explanations[product] ?? "" }));
}
export const sheetsHash = (sheets: readonly FuelSheet[]) =>
  createHash("sha256").update(JSON.stringify(sheets.map((sheet) => ({ product: sheet.month.product, rows: sheet.month.rows.map(cells), explanation: sheet.explanation })))).digest("hex");

export async function renderFuelPdf(facility: string, sheets: readonly FuelSheet[]): Promise<Buffer> {
  const doc = new PDFDocument({ size: "LETTER", layout: "portrait", margin: 36, autoFirstPage: false,
    info: { Title: "Monthly Inventory Reconciliation", Author: "Business Management" } });
  const font = fileURLToPath(new URL("../assets/report-font/NotoSans.ttf", import.meta.url));
  const done = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk)); doc.on("end", () => resolve(Buffer.concat(chunks))); doc.on("error", reject);
  });
  for (const { month, explanation } of sheets) {
    doc.addPage();
    if (existsSync(font)) doc.font(font);
    const [year] = month.month.split("-");
    doc.fontSize(14).fillColor("#10243a").text("Monthly Inventory Reconciliation Per Maryland Standards", 36, 36);
    doc.fontSize(9).text(`Facility Name: ${facility}     Year: ${year ?? ""}     Month: ${monthTitle(month.month).split(" ")[0] ?? ""}     Product: ${PRODUCT_LABEL[month.product]}`, 36, 60);
    const widths = [34, 62, 66, 58, 66, 62, 58, 62, 40], left = 36;
    let y = 84;
    const row = (values: readonly string[], bold = false, fill?: string) => {
      if (fill) doc.rect(left, y - 2, widths.reduce((a, b) => a + b, 0), 14).fill(fill).fillColor("#10243a");
      let x = left;
      values.forEach((value, index) => {
        doc.fontSize(bold ? 7.5 : 8).text(value, x + 2, y, { width: (widths[index] ?? 40) - 4, align: index === 0 ? "left" : "right", lineBreak: false });
        x += widths[index] ?? 40;
      });
      y += 14;
    };
    row(SHORT, true, "#e6f1f2");
    for (const item of month.rows) row(cells(item));
    row(["Total", "", gallons(month.totalDelivered), `J ${gallons(month.j)}`, "", "", `K ${signed(month.k)}`, "", ""], true, "#f1f4f6");
    y += 10;
    doc.fontSize(9).text(`J Total gallons sold: ${gallons(month.j)}     K Total over/short: ${signed(month.k)}     L (J × 0.01 + 130): ${gallons(month.l)}`, left, y);
    y += 16;
    doc.fontSize(9).fillColor(month.varianceFailed || month.shortageRun ? "#9c302b" : "#215b3c").text(checkText(month), left, y, { width: 540 });
    y = doc.y + 10;
    doc.fillColor("#10243a").fontSize(9).text("Explanation:", left, y);
    doc.rect(left, doc.y + 2, 540, 60).stroke("#a3afb9");
    doc.fontSize(9).text(explanation, left + 4, doc.y + 6, { width: 532, height: 54 });
  }
  doc.end();
  return done;
}

export async function renderFuelXlsx(facility: string, sheets: readonly FuelSheet[]): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  book.creator = "Business Management";
  for (const { month, explanation } of sheets) {
    const sheet = book.addWorksheet(PRODUCT_LABEL[month.product]);
    const [year] = month.month.split("-");
    sheet.addRow(["Monthly Inventory Reconciliation Per Maryland Standards"]).font = { bold: true, size: 14 };
    sheet.addRow(["Facility name", facility]); sheet.addRow(["Year", year ?? ""]);
    sheet.addRow(["Month", monthTitle(month.month).split(" ")[0] ?? ""]); sheet.addRow(["Product", PRODUCT_LABEL[month.product]]);
    sheet.addRow([]);
    sheet.addRow([...HEADERS]).font = { bold: true };
    for (const row of month.rows) sheet.addRow([Number(dayNumber(row.date)), row.a, row.b, row.c, row.d, row.e, row.f, row.g, row.h]);
    sheet.addRow(["Total", null, month.totalDelivered, month.j, null, null, month.k, null, null]).font = { bold: true };
    sheet.addRow([]);
    sheet.addRow(["J Total gallons sold", month.j]); sheet.addRow(["K Total gallons over/short", month.k]); sheet.addRow(["L J x 0.01 + 130", month.l]);
    sheet.addRow(["Check", checkText(month)]); sheet.addRow(["Explanation", explanation]);
    sheet.columns.forEach((column, index) => { column.width = index === 0 ? 26 : 16; });
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}

async function store(storage: PrivateObjectStorage, tenantId: string, bytes: Buffer, mediaType: string, extension: "pdf" | "xlsx") {
  const objectId = randomUUID(), sha256 = createHash("sha256").update(bytes).digest("hex");
  const key = buildPrivateEvidenceObjectKey({ tenantId, evidenceId: objectId, objectVersion: 1 });
  const stored = await storage.put({ tenantId, evidenceId: objectId, objectVersion: 1, key, mediaType, expectedByteSize: BigInt(bytes.length),
    expectedSha256: sha256, body: (async function* () { yield new Uint8Array(bytes); })() });
  return { object_id: objectId, storage_key: stored.key, provider_object_version: stored.providerObjectVersion ?? null, byte_size: bytes.length, sha256,
    media_type: mediaType, extension };
}

/** Saves months that are due (new or changed), at most `limit` per call. Returns how many months were saved. */
export async function saveDueFuelReconciliations(pool: DatabasePool, storage: PrivateObjectStorage, asOf?: Date, limit = Number.POSITIVE_INFINITY): Promise<number> {
  let saved = 0;
  for (const item of await fuelReconciliationsDue(pool, asOf)) {
    if (saved >= limit) break;
    const sheets = fuelSheets(item);
    if (sheets.length === 0) continue;
    const hash = sheetsHash(sheets);
    if (hash === item.last_hash) continue;
    const pdf = await store(storage, item.tenant_id, await renderFuelPdf(item.location_name, sheets), "application/pdf", "pdf");
    const xlsx = await store(storage, item.tenant_id, await renderFuelXlsx(item.location_name, sheets),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx");
    const result = await saveFuelReconciliation(pool, { tenantId: item.tenant_id, locationId: item.location_id, month: item.month, contentHash: hash, files: [pdf, xlsx] });
    if (result.status === "saved") saved += 1;
  }
  return saved;
}
