import PDFDocument from "pdfkit";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { gallons, monthTitle, PRODUCT_LABEL, signed, type LedgerMonth } from "./fuel-ledger";
import { safeCsvCell } from "./report-renderers";

const HEADERS = ["Date", "A Opening inventory", "B Gallons delivered (net)", "C Gallons sold", "D Book inventory (A+B-C)",
  "E Closing inventory", "F Daily gain/loss (E-D)", "G Cumulative gain/loss", "H Water"] as const;
const dayNumber = (date: string) => String(Number(date.slice(8, 10)));
const cells = (row: LedgerMonth["rows"][number]) =>
  [dayNumber(row.date), gallons(row.a), gallons(row.b), gallons(row.c), gallons(row.d), gallons(row.e), signed(row.f), signed(row.g), gallons(row.h)];
const checkText = (month: LedgerMonth) => month.varianceFailed || month.shortageRun
  ? `Check failed: ${[month.varianceFailed ? `|K| ${Math.abs(month.k).toLocaleString("en-US")} is over L ${month.l.toLocaleString("en-US")}` : "",
      month.shortageRun ? "7 days of shortages in a row totalling more than 80 gal" : ""].filter(Boolean).join("; ")}. Double check all numbers; if still yes, call your TM and IPT and explain.`
  : `Within limit: |K| ${Math.abs(month.k).toLocaleString("en-US")} is not over L ${month.l.toLocaleString("en-US")}; no 7 days of shortages in a row over 80 gal.`;

export function renderFuelLedgerCsv(facility: string, month: LedgerMonth, explanation: string): Buffer {
  const [year, number] = month.month.split("-");
  const lines: string[][] = [
    ["Monthly Inventory Reconciliation Per Maryland Standards"],
    ["Facility name", facility], ["Year", year ?? ""], ["Month", monthTitle(month.month).split(" ")[0] ?? number ?? ""], ["Product", PRODUCT_LABEL[month.product]],
    [], [...HEADERS], ...month.rows.map(cells),
    ["Total", "", gallons(month.totalDelivered), `J ${gallons(month.j)}`, "", "", `K ${signed(month.k)}`, "", ""],
    [], ["J Total gallons sold", gallons(month.j)], ["K Total gallons over/short", signed(month.k)], ["L J x 0.01 + 130", gallons(month.l)],
    ["Check", checkText(month)], ["Explanation", explanation]
  ];
  return Buffer.from(`﻿${lines.map((line) => line.map((cell) => safeCsvCell(cell)).join(",")).join("\r\n")}\r\n`, "utf8");
}

export async function renderFuelLedgerPdf(facility: string, month: LedgerMonth, explanation: string): Promise<Buffer> {
  const doc = new PDFDocument({ size: "LETTER", layout: "portrait", margin: 36, info: { Title: "Monthly Inventory Reconciliation", Author: "Business Management" } });
  const font = join(process.cwd(), "assets/report-font/NotoSans.ttf");
  doc.registerFont("Report", existsSync(font) ? font : join(process.cwd(), "apps/web/assets/report-font/NotoSans.ttf")).font("Report");
  const done = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk)); doc.on("end", () => resolve(Buffer.concat(chunks))); doc.on("error", reject);
  });
  const [year] = month.month.split("-");
  const monthName = monthTitle(month.month).split(" ")[0] ?? "";
  doc.fontSize(14).fillColor("#10243a").text("Monthly Inventory Reconciliation Per Maryland Standards", 36, 36);
  doc.fontSize(9).text(`Facility Name: ${facility}     Year: ${year ?? ""}     Month: ${monthName}     Product: ${PRODUCT_LABEL[month.product]}`, 36, 60);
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
  const shortHeaders = ["Date", "A Opening", "B Delivered", "C Sold", "D Book", "E Closing", "F Gain/Loss", "G Cumulative", "H Water"];
  row(shortHeaders, true, "#e6f1f2");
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
  doc.end();
  return done;
}
