import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { gallonsText, shortOver, usd, type PosSalesReport, type PosTillsReport } from "./pos-report";

/** The POS reports as Excel and PDF files (owner, 18 Nov 2026). Amounts are written as numbers in dollars in Excel. */
type Table = { readonly title: string; readonly summary: readonly (readonly [string, string])[]; readonly headers: readonly string[]; readonly rows: readonly (readonly (string | number | null)[])[] };

export function posReportTable(kind: "sales" | "tills", place: string, report: PosSalesReport | PosTillsReport): Table {
  const dollars = (cents: number | null) => cents === null ? null : cents / 100;
  if (kind === "sales") {
    const r = report as PosSalesReport;
    return { title: `POS sales · ${place}`, headers: ["Day", "Status", "Total sales", "Fuel sales", "Non-fuel (merch)", "Taxes", ...(r.pay_ok ? ["Payment out"] : [])],
      summary: [["Period", `${r.from} – ${r.through}`], ["Day reports counted", `${r.counted} of ${r.days_in_period} days${r.fixed ? ` · ${r.fixed} fixed` : ""}${r.waiting ? ` · ${r.waiting} waiting for a fix` : ""}`],
        ["Total sales", usd(r.totals.total_sales)], ["Fuel sales", usd(r.totals.fuel_sales)], ["Non-fuel (merch)", usd(r.totals.merch_sales)],
        ["Taxes", usd(r.totals.taxes)], ...(r.pay_ok ? [["Payment out", usd(r.totals.payment_out)] as const] : []),
        ...r.grades.map((grade) => [grade.grade, `${gallonsText(grade.gallons)} · ${usd(grade.cents)}`] as const)],
      rows: r.rows.map((row) => [row.date, row.status, dollars(row.total_sales), dollars(row.fuel_sales), dollars(row.merch_sales), dollars(row.taxes), ...(r.pay_ok ? [dollars(row.payment_out)] : [])]) };
  }
  const r = report as PosTillsReport;
  return { title: `Tills · short / over · ${place}`, headers: ["Day", "Shift", "Register", "Person", "Status", "Total sales", "Short (−) / over (+)"],
    summary: [["Period", `${r.from} – ${r.through}`], ["Tills counted", `${r.counted}${r.waiting ? ` · ${r.waiting} waiting for a fix` : ""}`],
      ["Total short", usd(r.short_cents)], ["Total over", usd(r.over_cents)], ["Net", shortOver(r.net_cents)],
      ...r.people.map((person) => [person.person, `${person.tills} tills · short ${usd(person.short_cents)} · over ${usd(person.over_cents)}`] as const)],
    rows: r.rows.map((row) => [row.date, row.shift, row.register, row.person, row.status, dollars(row.total_sales), dollars(row.short_over)]) };
}

export async function posReportXlsx(table: Table): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook(); workbook.creator = "Business Management";
  const sheet = workbook.addWorksheet("Report", { views: [{ state: "frozen", ySplit: table.summary.length + 3 }] });
  sheet.addRow([table.title]).font = { bold: true, size: 14 };
  for (const [label, value] of table.summary) sheet.addRow([label, value]);
  sheet.addRow([]);
  const head = sheet.addRow([...table.headers]); head.font = { bold: true };
  for (const row of table.rows) {
    const added = sheet.addRow([...row]);
    // Text cells stay text: a formula-like name is never run as a formula.
    added.eachCell((cell) => { if (typeof cell.value === "number") cell.numFmt = '"$"#,##0.00;[Red]-"$"#,##0.00'; else cell.numFmt = "@"; });
  }
  sheet.columns.forEach((column, index) => { column.width = index === 0 ? 14 : 20; });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export async function posReportPdf(table: Table): Promise<Buffer> {
  const doc = new PDFDocument({ size: "LETTER", layout: "landscape", margin: 36, info: { Title: table.title, Author: "Business Management" } });
  const font = join(process.cwd(), "assets/report-font/NotoSans.ttf");
  doc.registerFont("Report", existsSync(font) ? font : join(process.cwd(), "apps/web/assets/report-font/NotoSans.ttf")).font("Report");
  const done = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk)); doc.on("end", () => resolve(Buffer.concat(chunks))); doc.on("error", reject);
  });
  doc.fontSize(14).fillColor("#10243a").text(table.title, 36, 36);
  let y = 60;
  for (const [label, value] of table.summary) { doc.fontSize(9).text(`${label}: ${value}`, 36, y, { width: 700 }); y += 13; }
  y += 8;
  const width = 720 / table.headers.length;
  const line = (values: readonly string[], bold = false) => {
    if (y > 560) { doc.addPage(); y = 36; }
    if (bold) doc.rect(36, y - 2, 720, 14).fill("#e6f1f2").fillColor("#10243a");
    values.forEach((value, index) => doc.fontSize(8).text(value, 36 + index * width + 2, y, { width: width - 4, align: index < 2 ? "left" : "right", lineBreak: false }));
    y += 14;
  };
  line(table.headers, true);
  const last = table.headers.length - 1;
  for (const row of table.rows) line(row.map((cell, index) => cell === null ? "—" : typeof cell === "number"
    ? index === last && table.title.startsWith("Tills") ? shortOver(Math.round(cell * 100)) : usd(Math.round(cell * 100)) : cell));
  doc.end();
  return done;
}
