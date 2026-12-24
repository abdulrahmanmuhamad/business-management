/** Shared helpers for Cash reconciliation and Money transfers (owner, 16 Nov 2026). */
export type CashKind = "ones" | "weekend";
export type CashTarget = CashKind | "pnc";
export type TransferFrom = CashKind | "owner" | "bank";
export type TransferTo = CashTarget | "owner" | "bank";
/** One end of a movement. The Owner has no location (migration 151). */
export interface CashSide { readonly location_id: string | null; readonly location: string | null; readonly type: TransferTo; readonly type_name: string; readonly bank_id?: string | null }
/** "Owner" or "Station A · 1's and 5's" for one end. */
export const sideName = (side: CashSide | null): string => side === null ? "" : side.type === "owner" ? "Owner" : `${side.location ?? ""} · ${side.type_name}`;
export interface CashMovement {
  /** One side is a store this partner does not have (migration 283); only the owner can undo it. */
  readonly other_store?: true;
  readonly id: string; readonly kind: "pickup" | "convert" | "transfer"; readonly side: "out" | "in"; readonly cents: number;
  readonly at: string; readonly on: string; readonly saved_at: string; readonly by: string; readonly auto: boolean; readonly full: boolean;
  readonly note: string | null; readonly photo: string | null; readonly pnc_date: string | null; readonly before: number | null; readonly after: number | null;
  readonly from: CashSide; readonly to: CashSide | null; readonly state: "active" | "undone";
  readonly undone_by: string | null; readonly undone_at: string | null; readonly undo_reason: string | null;
}

export const KIND_NAME: Record<CashTarget, string> = { ones: "1's and 5's", weekend: "Weekend Safe Drop", pnc: "PNC" };
export const SHORT_NAME: Record<CashTarget, string> = { ones: "1's and 5's", weekend: "Weekend", pnc: "PNC" };

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const dollars = (cents: number | null | undefined) => cents === null || cents === undefined ? "—" : money.format(cents / 100);

/** "12.50" or "$1,234" → cents; null when it isn't a positive amount with at most 2 decimals. */
export function toCents(text: string, allowZero = false): number | null {
  const clean = text.replace(/[$,\s]/gu, "");
  if (!/^\d{1,9}(\.\d{0,2})?$/u.test(clean)) return null;
  const [whole = "0", part = ""] = clean.split(".");
  const value = Number(whole) * 100 + Number(part.padEnd(2, "0"));
  return value > 0 || (allowZero && value === 0) ? value : null;
}
export const centsText = (cents: number) => (cents / 100).toFixed(2);

/** Date and time in the location's time zone. */
export function when(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}
/** "Mon Nov 16" for a YYYY-MM-DD date. */
export function dayName(date: string, withWeekday = true): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...(withWeekday ? { weekday: "short" } : {}), month: "short", day: "numeric" })
    .format(new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1))).replace(",", "");
}
/** The PNC day money joins: Saturday and Sunday go to the next Monday. */
export function pncDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const value = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)), dow = value.getUTCDay();
  if (dow === 6) value.setUTCDate(value.getUTCDate() + 2); else if (dow === 0) value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString().slice(0, 10);
}
export const isWeekend = (date: string) => pncDay(date) !== date;
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const value = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + days));
  return value.toISOString().slice(0, 10);
}
/** Local wall time "YYYY-MM-DDTHH:MM" in a time zone → an ISO instant. */
export function zonedInstant(local: string, timeZone: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/u.exec(local);
  if (!match) return null;
  const [, y, mo, d, h, mi] = match.map(Number) as [number, number, number, number, number, number];
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date(guess));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const shown = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return new Date(guess - (shown - guess)).toISOString();
}
/** Now as "YYYY-MM-DDTHH:MM" in a time zone. */
export function zonedNow(timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date());
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}
/** "Monday Nov 16 at 9:00 PM" from local "YYYY-MM-DDTHH:MM". */
export function deadlineText(local: string): string {
  const [date = "", time = "21:00"] = local.split("T");
  const [h = 21, mi = 0] = time.split(":").map(Number);
  return `${dayName(date).replace(/^Mon/u, "Monday")} at ${h % 12 === 0 ? 12 : h % 12}:${String(mi).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
export const newId = () => globalThis.crypto.randomUUID();
/**
 * One request id per set of details (FIN-02): pressing Save again after a lost connection sends the same id, so the
 * server answers it as a repeat instead of saving a second entry. Changing any detail makes a new id.
 */
export function requestIdFor(memory: { current: { key: string; id: string } | null }, details: unknown): string {
  const key = JSON.stringify(details);
  if (memory.current?.key !== key) memory.current = { key, id: newId() };
  return memory.current.id;
}
