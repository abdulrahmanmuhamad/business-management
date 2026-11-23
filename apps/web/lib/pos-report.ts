import type { PosRange } from "@bm/database";

/**
 * POS reports for a period (owner, 18 Nov 2026): "POS sales" from the day reports and "Tills · short / over" from the
 * till reports. Only checked numbers count (saved, or fixed by a manager or owner); flagged reports are listed as
 * waiting for a fix and left out of the totals.
 */
export type PosReportKind = "sales" | "tills";
const GRADE_LABEL = { regular: "Regular", mid: "Mid-grade", premium: "Premium", diesel: "Diesel" } as const;
type Grade = keyof typeof GRADE_LABEL;
/** The server says which reports count (saved after reading, or fixed); older servers without the flag use the review. */
const counted = (row: { readonly review: string; readonly accepted?: boolean }) => row.accepted ?? (row.review === "saved" || row.review === "fixed");
const add = (a: number | null, b: number | null) => b === null ? a : (a ?? 0) + b;

export interface PosSalesReport {
  /** False when the viewer may not see "Payment out" (it adds payroll): leave the figure out of every view and export. */
  readonly pay_ok: boolean;
  readonly from: string; readonly through: string; readonly days_in_period: number; readonly counted: number; readonly fixed: number; readonly waiting: number;
  readonly totals: { readonly total_sales: number | null; readonly fuel_sales: number | null; readonly merch_sales: number | null; readonly taxes: number | null; readonly payment_out: number | null };
  readonly grades: readonly { readonly grade: string; readonly gallons: number; readonly cents: number }[];
  readonly rows: readonly { readonly date: string; readonly status: string; readonly total_sales: number | null; readonly fuel_sales: number | null;
    readonly merch_sales: number | null; readonly taxes: number | null; readonly payment_out: number | null }[];
}
export interface PosTillsReport {
  readonly from: string; readonly through: string; readonly counted: number; readonly waiting: number;
  readonly short_cents: number; readonly over_cents: number; readonly net_cents: number;
  readonly people: readonly { readonly person: string; readonly tills: number; readonly short_cents: number; readonly over_cents: number }[];
  readonly rows: readonly { readonly date: string; readonly shift: string; readonly register: string; readonly person: string; readonly status: string;
    readonly total_sales: number | null; readonly short_over: number | null }[];
}

const dayCount = (from: string, through: string) => Math.round((Date.parse(`${through}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
const status = (review: string, state: string) => review === "fixed" ? "Fixed" : review === "saved" ? "Saved" : review === "flagged" ? "Flagged · waiting for a fix"
  : state === "read" ? "Not checked yet" : state === "reading" ? "Being read" : "Not read";

export function posSalesReport(range: PosRange, from: string, through: string): PosSalesReport {
  const totals = { total_sales: null as number | null, fuel_sales: null as number | null, merch_sales: null as number | null, taxes: null as number | null, payment_out: null as number | null };
  const grades = new Map<Grade, { gallons: number; cents: number }>();
  let used = 0, fixed = 0, waiting = 0;
  for (const day of range.days) {
    if (day.review === "flagged") waiting++;
    if (!counted(day) || day.values === null) continue;
    used++; if (day.review === "fixed") fixed++;
    const v = day.values;
    totals.total_sales = add(totals.total_sales, v.total_sales); totals.fuel_sales = add(totals.fuel_sales, v.fuel_sales);
    totals.merch_sales = add(totals.merch_sales, v.merch_sales); totals.taxes = add(totals.taxes, v.taxes); totals.payment_out = add(totals.payment_out, v.payment_out);
    for (const line of v.grades) {
      if (!(line.grade in GRADE_LABEL)) continue;
      const current = grades.get(line.grade as Grade) ?? { gallons: 0, cents: 0 };
      grades.set(line.grade as Grade, { gallons: current.gallons + Number(line.gallons ?? 0), cents: current.cents + (line.cents ?? 0) });
    }
  }
  return { pay_ok: range.pay_ok === true, from, through, days_in_period: dayCount(from, through), counted: used, fixed, waiting, totals,
    grades: (Object.keys(GRADE_LABEL) as Grade[]).filter((grade) => grades.has(grade)).map((grade) => ({ grade: GRADE_LABEL[grade], ...(grades.get(grade) ?? { gallons: 0, cents: 0 }) })),
    rows: [...range.days].sort((a, b) => b.date.localeCompare(a.date)).map((day) => ({ date: day.date, status: status(day.review, day.state),
      total_sales: day.values?.total_sales ?? null, fuel_sales: day.values?.fuel_sales ?? null, merch_sales: day.values?.merch_sales ?? null,
      taxes: day.values?.taxes ?? null, payment_out: day.values?.payment_out ?? null })) };
}

export function posTillsReport(range: PosRange, from: string, through: string): PosTillsReport {
  let short = 0, over = 0, used = 0, waiting = 0;
  const people = new Map<string, { tills: number; short_cents: number; over_cents: number }>();
  for (const till of range.tills) {
    if (till.review === "flagged") waiting++;
    if (!counted(till) || till.not_used) continue;
    used++;
    const cents = till.values?.short_over ?? 0, person = people.get(till.person) ?? { tills: 0, short_cents: 0, over_cents: 0 };
    person.tills++;
    if (cents < 0) { short += -cents; person.short_cents += -cents; } else { over += cents; person.over_cents += cents; }
    people.set(till.person, person);
  }
  return { from, through, counted: used, waiting, short_cents: short, over_cents: over, net_cents: over - short,
    people: [...people.entries()].map(([person, value]) => ({ person, ...value })).sort((a, b) => a.person.localeCompare(b.person)),
    rows: [...range.tills].sort((a, b) => b.date.localeCompare(a.date) || a.shift_position - b.shift_position || a.register_no - b.register_no).map((till) => ({
      date: till.date, shift: till.shift_label ?? `Shift ${till.shift_position}`, register: `Reg ${till.register_no}${till.pos_number ? ` · POS #${till.pos_number}` : ""}`,
      person: till.person, status: till.not_used ? "Not used" : status(till.review, till.state), total_sales: till.values?.total_sales ?? null,
      short_over: till.not_used ? 0 : till.values?.short_over ?? null })) };
}

export const usd = (cents: number | null) => cents === null ? "—"
  : `${cents < 0 ? "−" : ""}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const shortOver = (cents: number | null) => cents === null ? "—" : cents < 0 ? `Short ${usd(-cents)}` : cents > 0 ? `Over ${usd(cents)}` : "Even";
export const gallonsText = (value: number) => `${value.toLocaleString("en-US", { maximumFractionDigits: 3 })} gal`;
