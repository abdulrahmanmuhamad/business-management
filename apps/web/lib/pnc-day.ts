/**
 * PNC days in the browser (owner, 19 Dec 2026): a PNC day is named by the date it ends on, at the location's cutoff
 * (10:00 PM unless set). The server works out the same day again and decides; this only fills in the question.
 */
export interface PncDaySummary {
  readonly date: string; readonly drops_cents: number;
  readonly receipt: { readonly total_cents: number } | null;
}

export const shiftDay = (date: string, days: number): string => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The PNC day of an instant: on or after the cutoff it belongs to the next date. */
export function pncDayOf(instant: string, timezone: string, cutoff: string): string {
  const parts = new Map(new Intl.DateTimeFormat("en-CA", { timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date(instant)).map((part) => [part.type, part.value]));
  const date = `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}`, time = `${parts.get("hour")}:${parts.get("minute")}`;
  return time >= cutoff.slice(0, 5) ? shiftDay(date, 1) : date;
}

export const dayLabel = (date: string): string => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
/** "Fri, Dec 18, 4:20 PM" on the location's clock. */
export const dayTimeLabel = (instant: string, timezone: string): string => new Date(instant).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: timezone });
export const clockLabel = (cutoff: string): string => {
  const [hours = 22, minutes = 0] = cutoff.split(":").map(Number);
  return new Date(Date.UTC(2000, 0, 1, hours, minutes)).toLocaleTimeString("en-US", { hour: "numeric", ...(minutes === 0 ? {} : { minute: "2-digit" }), timeZone: "UTC" });
};
export const centsText = (cents: number): string => `${cents < 0 ? "−" : ""}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const signedCents = (cents: number): string => `${cents > 0 ? "+" : ""}${centsText(cents)}`;

/** A month as calendar cells, Sunday first; null for the blanks before the 1st. */
export function calendarCells(month: string): readonly (string | null)[] {
  const first = new Date(`${month}-01T12:00:00Z`), count = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return [...Array.from({ length: first.getUTCDay() }, () => null), ...Array.from({ length: count }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`)];
}

export interface PncDayEffect {
  readonly dropsNow: number; readonly dropsAfter: number; readonly receipt: number | null; readonly differenceNow: number | null; readonly differenceAfter: number | null;
  readonly tone: "match" | "warn" | "wait"; readonly message: string;
}

/** What choosing a day does to that day's report. `already`: the money is on this day now. */
export function pncDayEffect(day: PncDaySummary, cents: number, today: string, already = false): PncDayEffect {
  const dropsAfter = day.drops_cents + (already ? 0 : cents), receipt = day.receipt?.total_cents ?? null;
  const differenceNow = receipt === null ? null : receipt - day.drops_cents, differenceAfter = receipt === null ? null : receipt - dropsAfter;
  const base = { dropsNow: day.drops_cents, dropsAfter, receipt, differenceNow, differenceAfter };
  if (differenceAfter === null) {
    return { ...base, tone: "wait", message: day.date === today ? `When this day's receipt comes in, it should include this ${centsText(cents)}.`
      : `This day has no receipt yet. When it is added, it should include this ${centsText(cents)}.` };
  }
  if (differenceAfter === 0) return { ...base, tone: "match", message: "This day will match its receipt." };
  return { ...base, tone: "warn", message: `This day will be off by ${centsText(Math.abs(differenceAfter))}, and a manager will have to write a reason. Check the day before you save.` };
}
