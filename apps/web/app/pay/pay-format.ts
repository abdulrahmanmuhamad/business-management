/** Money and dates for the Pay pages (owner, 14 Nov 2026). Amounts arrive as whole cents in strings. */
export function dollars(minor: string | number | null | undefined): string {
  if (minor === null || minor === undefined || minor === "") return "—";
  const cents = BigInt(String(minor)), negative = cents < 0n, whole = (negative ? -cents : cents);
  const text = `${(whole / 100n).toLocaleString("en-US")}.${String(whole % 100n).padStart(2, "0")}`;
  return `${negative ? "−" : ""}$${text}`;
}
/** "12.5" → "1250"; null when it is not an amount. */
export function toMinor(value: string): string | null {
  const clean = value.replaceAll(",", "").replace(/^\$/u, "").trim();
  if (!/^\d{1,11}(\.\d{0,2})?$/u.test(clean)) return null;
  const [whole = "0", cents = ""] = clean.split(".");
  return String(BigInt(whole) * 100n + BigInt((cents + "00").slice(0, 2)));
}
export function plainAmount(minor: string): string {
  const cents = BigInt(minor);
  return `${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}
export function rateText(rate: string | null): string {
  if (rate === null) return "—";
  const value = Number(rate);
  return `$${Math.abs(Math.round(value * 100) - value * 100) < 1e-9 ? value.toFixed(2) : value.toFixed(4)}`;
}
export function hoursText(seconds: string | number): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0)), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60);
  return h === 0 ? `${m}m` : `${h}h${m ? ` ${m}m` : ""}`;
}
/** "Nov 6" or "Fri, Nov 6" for a YYYY-MM-DD date. */
export function shortDate(date: string, weekday = false): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", ...(weekday ? { weekday: "short" } : {}) }).format(new Date(`${date}T12:00:00Z`));
}
export function periodText(start: string, end: string): string {
  return start.slice(0, 7) === end.slice(0, 7) ? `${shortDate(start)} – ${Number(end.slice(8))}` : `${shortDate(start)} – ${shortDate(end)}`;
}
export const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
export function scheduleText(schedule: { readonly frequency: string; readonly pay_weekday: number | null } | null): string {
  if (schedule === null) return "No pay schedule";
  const day = schedule.pay_weekday ? weekdays[schedule.pay_weekday - 1] : "";
  if (schedule.frequency === "weekly") return `Weekly, payday ${day}`;
  if (schedule.frequency === "biweekly") return `Every 2 weeks, payday ${day}`;
  if (schedule.frequency === "semimonthly") return "Twice a month, the 15th and the last day";
  return "Monthly, the last day";
}
/** Today's date (YYYY-MM-DD) on this device. */
export function localToday(now = Date.now()): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
/** Today's date (YYYY-MM-DD) at a location, in its own time zone; this device's date if the zone is unknown. */
export function todayIn(timezone: string | null | undefined, now = Date.now()): string {
  if (!timezone) return localToday(now);
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(now));
    const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    return `${pick("year")}-${pick("month")}-${pick("day")}`;
  } catch { return localToday(now); }
}
export function addDays(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00Z`); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10);
}
export function mondayOfDate(date: string): string {
  const day = (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7; return addDays(date, -day);
}
export const statusText: Record<string, string> = { needs_rate: "Needs rate", needs_schedule: "Needs pay schedule", nothing: "No hours", not_paid: "Not paid", part_paid: "Part paid", paid: "Paid" };
export const statusTone: Record<string, string> = { needs_rate: "warn", needs_schedule: "warn", nothing: "quiet", not_paid: "quiet", part_paid: "warn", paid: "ok" };
/** Split an amount over pay periods, earliest first, each up to what it has due (owner, 15 Dec 2026). Parts come earliest first. */
export function splitEarliestFirst(parts: readonly { readonly due_minor: string }[], amount: bigint): bigint[] {
  let left = amount;
  return parts.map((part) => { const due = BigInt(part.due_minor), take = left < due ? left : due; left -= take; return take; });
}
