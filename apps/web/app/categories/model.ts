import type { CashCategory, CategoryChange, CategoryKind } from "@bm/database";

/** Periods of the Categories page (owner, 31 Dec 2026). */
export type PeriodName = "today" | "week" | "month" | "pick";
export const periodNames: readonly (readonly [PeriodName, string])[] = [["today", "Today"], ["week", "This week"], ["month", "This month"], ["pick", "Pick dates"]];
export interface Period { readonly name: PeriodName; readonly from: string; readonly through: string }

const date = /^\d{4}-\d{2}-\d{2}$/u;
export const isDay = (value: string | null | undefined): value is string => typeof value === "string" && date.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const move = (day: string, days: number) => new Date(Date.parse(`${day}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** A period from the address. Weeks start on Monday, as on the other pages. Anything unusable is today. */
export function periodOf(name: string | null | undefined, from: string | null | undefined, through: string | null | undefined, today: string): Period {
  if (name === "week") return { name, from: move(today, -((new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7)), through: today };
  if (name === "month") return { name, from: `${today.slice(0, 7)}-01`, through: today };
  if (name === "pick" && isDay(from) && isDay(through) && from <= through && !(from === today && through === today)) return { name, from, through };
  return { name: "today", from: today, through: today };
}
/** Why a picked period can't be used; empty when it can. */
export function periodProblem(from: string, through: string): string {
  if (!isDay(from) || !isDay(through)) return "Pick both days.";
  if (from > through) return "The first day must be before the last day.";
  return (Date.parse(through) - Date.parse(from)) / 86_400_000 > 365 ? "Pick one year or less." : "";
}
const day = (value: string, options: Intl.DateTimeFormatOptions) => new Date(`${value}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", ...options });
/** "Mon, Jan 4", "Dec 1 – Dec 31, 2026", or with both years when they differ. */
export function periodLabel(period: Pick<Period, "from" | "through">): string {
  const year = { month: "short", day: "numeric", year: "numeric" } as const;
  if (period.from === period.through) return day(period.from, { weekday: "short", ...year });
  return `${day(period.from, period.from.slice(0, 4) === period.through.slice(0, 4) ? { month: "short", day: "numeric" } : year)} – ${day(period.through, year)}`;
}
export const entryCount = (value: number): string => value === 0 ? "No entries" : value === 1 ? "1 entry" : `${value.toLocaleString("en-US")} entries`;
export const kindName = (kind: CategoryKind): string => kind === "payout" ? "payout" : "safe drop";

/** One change in words. */
export const changeText = (change: CategoryChange): string => change.action === "renamed" ? `${change.was ?? ""} → ${change.now ?? ""}` : change.action === "added" ? "Added" : change.action === "removed" ? "Removed" : "Brought back";
export const inUse = (items: readonly CashCategory[], kind: CategoryKind): readonly CashCategory[] => items.filter((item) => item.kind === kind && item.removed_at === null);
export const categoryHref = (locationId: string, key: string, period: Pick<Period, "name"> & Partial<Period>): string =>
  `/categories?location=${locationId}&category=${encodeURIComponent(key)}&period=${period.name}${period.name === "pick" ? `&from=${period.from ?? ""}&through=${period.through ?? ""}` : ""}`;
