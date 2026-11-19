/** POS report numbers (owner, 18 Nov 2026). Amounts are whole cents. */
export interface PosDayNumbers {
  readonly total_sales: number | null; readonly fuel_sales: number | null; readonly merch_sales: number | null;
  readonly taxes: number | null; readonly discounts: number | null; readonly payment_out: number | null;
  readonly grades: readonly { readonly name: string; readonly grade: string; readonly gallons: string | null; readonly cents: number | null }[];
}
export interface PosTillNumbers {
  readonly sales: number | null; readonly tax: number | null; readonly total_sales: number | null;
  readonly fuel_sales: number | null; readonly merch_sales: number | null; readonly short_over: number | null;
}
export type PosCheck = "adds_up" | "does_not_add_up" | "missing";

/** Day report: fuel + non-fuel + taxes − discounts = total sales (a cent of rounding is allowed). */
export function dayCheck(values: PosDayNumbers): PosCheck {
  const { total_sales: total, fuel_sales: fuel, merch_sales: merch, taxes } = values;
  if (total === null || fuel === null || merch === null || taxes === null) return "missing";
  return Math.abs(fuel + merch + taxes - (values.discounts ?? 0) - total) <= 1 ? "adds_up" : "does_not_add_up";
}

/** Till report: sales + tax = total sales, and fuel + merchandise = total sales. */
export function tillCheck(values: PosTillNumbers): PosCheck {
  const { sales, tax, total_sales: total, fuel_sales: fuel, merch_sales: merch } = values;
  if (sales === null || tax === null || total === null || fuel === null || merch === null) return "missing";
  return Math.abs(sales + tax - total) <= 1 && Math.abs(fuel + merch - total) <= 1 ? "adds_up" : "does_not_add_up";
}

/** "Over $6.62", "Short $4.52" or "Even". */
export function shortOverLabel(cents: number | null): string {
  if (cents === null) return "Not read";
  const amount = `$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return cents > 0 ? `Over ${amount}` : cents < 0 ? `Short ${amount}` : "Even $0.00";
}

/** Dollars typed by a person ("1,234.5") as cents; empty is null; anything else is undefined. */
export function typedCents(text: string, signed = false): number | null | undefined {
  const clean = text.replace(/[$,\s]/gu, "");
  if (clean === "") return null;
  const match = /^(-)?(\d{1,9})(?:\.(\d{1,2}))?$/u.exec(clean);
  if (match === null || match[1] === "-" && !signed) return undefined;
  const value = Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"));
  return match[1] === "-" ? -value : value;
}

/** A business date as "Mon, Nov 16". */
export function posDateLabel(date: string): string {
  const parsed = new Date(`${date}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }) : date;
}

/** "17:00" as "5:00 PM". */
export function clockLabel(time: string): string {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);
  return new Date(Date.UTC(2000, 0, 1, hours, minutes)).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
}
