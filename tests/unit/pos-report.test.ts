import { describe, expect, it } from "vitest";
import type { PosRange } from "@bm/database";
import { posSalesReport, posTillsReport, shortOver } from "../../apps/web/lib/pos-report";
import { posReportPdf, posReportTable, posReportXlsx } from "../../apps/web/lib/pos-report-export";

// Owner, 18 Nov 2026: POS sales and tills for a chosen period, with Excel and PDF downloads.
const values = (total: number) => ({ total_sales: total, fuel_sales: total - 1000, merch_sales: 900, taxes: 100, discounts: null, payment_out: null,
  grades: [{ name: "UNLD-1", grade: "regular" as const, gallons: "10.5", cents: total - 1000 }, { name: "KERO", grade: "not_fuel" as const, gallons: "3", cents: 1 }] });
const range: PosRange = { pay_ok: true, manage: true, today: "2026-11-18", alert_minor_units: 2000,
  days: [
    { id: "a", date: "2026-11-16", state: "read", review: "saved", values: values(10_000), submitted_by: "Sam", flag_note: null },
    { id: "b", date: "2026-11-17", state: "read", review: "fixed", values: values(20_000), submitted_by: "Sam", flag_note: null },
    { id: "c", date: "2026-11-18", state: "read", review: "flagged", values: values(99_999), submitted_by: "Sam", flag_note: "Taxes" }
  ],
  tills: [
    { id: "t1", date: "2026-11-17", shift_position: 1, shift_label: "Day", register_no: 1, pos_number: "1", person: "Moataz", state: "read", review: "saved", not_used: false,
      values: { sales: 1, tax: 0, total_sales: 1, fuel_sales: 0, merch_sales: 1, short_over: -452 } },
    { id: "t2", date: "2026-11-17", shift_position: 2, shift_label: "Night", register_no: 1, pos_number: null, person: "Moataz", state: "read", review: "fixed", not_used: false,
      values: { sales: 1, tax: 0, total_sales: 1, fuel_sales: 0, merch_sales: 1, short_over: 662 } },
    { id: "t3", date: "2026-11-17", shift_position: 2, shift_label: "Night", register_no: 2, pos_number: null, person: "Nora", state: "read", review: "saved", not_used: true,
      values: { sales: 0, tax: 0, total_sales: 0, fuel_sales: 0, merch_sales: 0, short_over: 0 } }
  ] };

describe("POS reports", () => {
  it("leaves 'Payment out' out of the report and its downloads when the viewer may not see payroll (SEC-06)", () => {
    const hidden = posSalesReport({ ...range, pay_ok: false }, "2026-11-12", "2026-11-18");
    const table = posReportTable("sales", "Liberty", hidden);
    expect(hidden.pay_ok).toBe(false);
    expect(table.headers).not.toContain("Payment out");
    expect(table.summary.map(([label]) => label)).not.toContain("Payment out");
    expect(table.rows.every((row) => row.length === table.headers.length)).toBe(true);
    const shown = posReportTable("sales", "Liberty", posSalesReport(range, "2026-11-12", "2026-11-18"));
    expect(shown.headers).toContain("Payment out");
  });
  it("counts only checked day reports, adds gallons by grade and leaves out lines that are not fuel", () => {
    const report = posSalesReport(range, "2026-11-12", "2026-11-18");
    expect(report).toMatchObject({ days_in_period: 7, counted: 2, fixed: 1, waiting: 1, totals: { total_sales: 30_000, merch_sales: 1800, payment_out: null } });
    expect(report.grades).toEqual([{ grade: "Regular", gallons: 21, cents: 28_000 }]);
    expect(report.rows[0]).toMatchObject({ date: "2026-11-18", status: "Flagged · waiting for a fix" });
  });

  it("adds up short and over per person; a register not used counts as nothing", () => {
    const report = posTillsReport(range, "2026-11-12", "2026-11-18");
    expect(report).toMatchObject({ counted: 2, short_cents: 452, over_cents: 662, net_cents: 210 });
    expect(report.people).toEqual([{ person: "Moataz", tills: 2, short_cents: 452, over_cents: 662 }]);
    expect(report.rows.find((row) => row.person === "Nora")).toMatchObject({ status: "Not used", short_over: 0 });
    expect(shortOver(-452)).toBe("Short $4.52");
  });

  it("downloads as Excel and PDF", async () => {
    const table = posReportTable("tills", "Liberty", posTillsReport(range, "2026-11-12", "2026-11-18"));
    expect(table.summary).toContainEqual(["Net", "Over $2.10"]);
    expect(table.rows[0]?.at(-1)).toBe(-4.52);
    const xlsx = await posReportXlsx(table), pdf = await posReportPdf(posReportTable("sales", "Liberty", posSalesReport(range, "2026-11-12", "2026-11-18")));
    expect(xlsx.subarray(0, 2).toString()).toBe("PK");
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });
});
