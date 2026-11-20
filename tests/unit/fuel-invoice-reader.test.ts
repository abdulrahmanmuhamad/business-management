import { expect, it } from "vitest";
import { gallonsE3, invoiceAnswerFrom, invoiceTool, priceE6 } from "../../apps/worker/src/fuel-invoice-reader.js";
import { parseFixed, showGallons, showMoney, showPrice } from "../../apps/web/app/operations/invoice/fuel-invoice-client.js";

// Owner, 19 Nov 2026: the fuel delivery invoice is read into exact whole numbers (Howard Energy invoice 2713017).
it("turns printed gallons and prices into exact whole numbers, and refuses anything else", () => {
  expect(gallonsE3("6,000")).toBe(6_000_000);
  expect(gallonsE3("7,300.5 gal")).toBe(7_300_500);
  expect(gallonsE3("about 6000")).toBeNull();
  expect(priceE6("$2.4205")).toBe(2_420_500);
  expect(priceE6("0.466")).toBe(466_000);
  expect(priceE6(".184")).toBe(184_000);
  expect(priceE6("2.4205/gal")).toBe(2_420_500);
  expect(priceE6("$")).toBeNull();
  expect(priceE6("1.2345678")).toBeNull();
});

it("keeps the fuel lines of grades the station sells and the tax lines, each with an amount", () => {
  const answer = invoiceAnswerFrom({ is_invoice: true, supplier: "Howard Energy", invoice_number: "2713017", due_date: "2026-11-18", total: "22,739.65",
    fuel_lines: [
      { name: "87 UNL", grade_guess: "regular", gallons: "6,000", price: "2.4205", amount: "14,523.00" },
      { name: "93 PREM", grade_guess: "premium", gallons: "1,300", price: "2.6705", amount: "3,471.65" },
      { name: "ULSD", grade_guess: "diesel", gallons: "100", price: "3.10", amount: "310.00" },
      { name: "89", grade_guess: "mid", gallons: "1", price: "1", amount: null }],
    tax_lines: [
      { name: "MD motor fuel tax", gallons: "7,300", rate: "0.466", amount: "3,401.80" },
      { name: "Federal excise tax", gallons: "7,300", rate: "0.184", amount: "1,343.20" },
      { name: null, gallons: null, rate: null, amount: "1.00" }] }, ["regular", "premium", "mid"]);
  expect(answer).toEqual({ ok: true, supplier: "Howard Energy", invoice_number: "2713017", due_date: "2026-11-18", total_cents: 2_273_965, lines: [
    { kind: "fuel", product: "regular", gallons_e3: 6_000_000, price_e6: 2_420_500, amount_cents: 1_452_300 },
    { kind: "fuel", product: "premium", gallons_e3: 1_300_000, price_e6: 2_670_500, amount_cents: 347_165 },
    { kind: "tax", label: "MD motor fuel tax", gallons_e3: 7_300_000, price_e6: 466_000, amount_cents: 340_180 },
    { kind: "tax", label: "Federal excise tax", gallons_e3: 7_300_000, price_e6: 184_000, amount_cents: 134_320 }] });
  const sum = answer.ok ? answer.lines.reduce((total, line) => total + line.amount_cents, 0) : 0;
  expect(sum).toBe(2_273_965);
});

it("refuses a paper that is not an invoice and a bad date; the tool asks only for printed values", () => {
  expect(invoiceAnswerFrom({ is_invoice: false }, ["regular"])).toEqual({ ok: false });
  expect(invoiceAnswerFrom({ is_invoice: true, due_date: "next week", fuel_lines: [], tax_lines: [] }, ["regular"])).toMatchObject({ ok: true, due_date: null, lines: [] });
  expect(invoiceTool.input_schema.required).toEqual(["is_invoice", "supplier", "invoice_number", "due_date", "total", "fuel_lines", "tax_lines"]);
});

it("the invoice page shows numbers like the canvas and reads them back exactly", () => {
  expect(showGallons(6_000_000)).toBe("6,000");
  expect(showGallons(7_300_500)).toBe("7,300.5");
  expect(showPrice(2_420_500)).toBe("$2.4205");
  expect(showPrice(466_000)).toBe("$0.4660");
  expect(showPrice(2_420_512)).toBe("$2.420512");
  expect(showMoney(1_452_300)).toBe("$14,523.00");
  expect(showMoney(347_165)).toBe("$3,471.65");
  expect(parseFixed("$14,523.00", 2, 1e11)).toBe(1_452_300);
  expect(parseFixed("$2.4205", 6, 1e11)).toBe(2_420_500);
  expect(parseFixed("6,000", 3, 1e11)).toBe(6_000_000);
  expect(parseFixed("", 2, 1e11)).toBeNull();
  expect(parseFixed("12.345", 2, 1e11)).toBeUndefined();
  expect(parseFixed("abc", 2, 1e11)).toBeUndefined();
});
