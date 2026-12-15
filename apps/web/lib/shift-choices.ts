/**
 * The shift list on Hours forms (owner, 15 Dec 2026). Before, it showed every published shift of the location, for
 * everyone, in the server's id order, which reads as no order at all. Now it shows only the chosen person's shifts that
 * have already started, newest first, grouped by week, with today's shift chosen (else the most recent one).
 */
export interface ShiftRecord {
  readonly id?: unknown;
  readonly subject_membership_id?: unknown;
  readonly location_id?: unknown;
  readonly local_date?: unknown;
  readonly starts_at?: unknown;
  readonly ends_at?: unknown;
  readonly timezone?: unknown;
  readonly state?: unknown;
}
export interface ShiftChoice { readonly id: string; readonly label: string; readonly localDate: string; readonly startsAt: string; readonly endsAt: string; readonly timezone: string }
export interface ShiftGroup { readonly label: string; readonly items: readonly ShiftChoice[] }
export interface ShiftChoices { readonly groups: readonly ShiftGroup[]; readonly defaultId: string; readonly hiddenEarlier: number; readonly total: number }

const DAY = 86_400_000;
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** YYYY-MM-DD of an instant in a time zone. */
export function dateIn(instant: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(instant));
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch { return new Date(instant).toISOString().slice(0, 10); }
}
/** "YYYY-MM-DDTHH:MM" wall time of an instant in a time zone, for a datetime-local field. */
export function localInputIn(iso: string, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(iso));
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
    return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
  } catch { return iso.slice(0, 16); }
}
const mondayOf = (date: string) => { const at = Date.parse(`${date}T12:00:00Z`); return new Date(at - ((new Date(at).getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10); };
const dayLabel = (date: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${date}T12:00:00Z`));
const timeLabel = (iso: string, timeZone: string) => {
  try { return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(new Date(iso)); } catch { return iso.slice(11, 16); }
};

/**
 * Shift choices for one person at one location.
 * @param who  the person (membership id, or "*" when the records are already one person's) and location; null shows nothing.
 * @param recentDays  shifts that started within this many days are shown; older ones only when `showEarlier`.
 */
export function shiftChoices(records: readonly ShiftRecord[], who: { readonly membershipId: string | null; readonly locationId: string | null },
  options: { readonly timezone: string; readonly now?: number; readonly recentDays?: number; readonly showEarlier?: boolean; readonly publishedOnly?: boolean }): ShiftChoices {
  const now = options.now ?? Date.now(), recent = options.recentDays ?? 42;
  const today = dateIn(now, options.timezone), thisMonday = mondayOf(today), lastMonday = new Date(Date.parse(`${thisMonday}T12:00:00Z`) - 7 * DAY).toISOString().slice(0, 10);
  if (who.membershipId === null || who.membershipId === "") return { groups: [], defaultId: "", hiddenEarlier: 0, total: 0 };
  const seen = new Set<string>();
  const mine = records.filter((item) => {
    const id = text(item.id), starts = Date.parse(text(item.starts_at));
    if (id === "" || seen.has(id) || Number.isNaN(starts) || starts > now) return false;
    if (who.membershipId !== "*" && text(item.subject_membership_id) !== who.membershipId) return false;
    if (who.locationId !== null && text(item.location_id) !== "" && text(item.location_id) !== who.locationId) return false;
    if (options.publishedOnly === true && text(item.state) !== "published") return false;
    seen.add(id); return true;
  }).map((item): ShiftChoice => {
    const zone = text(item.timezone) || options.timezone, startsAt = text(item.starts_at), endsAt = text(item.ends_at);
    const localDate = text(item.local_date) || dateIn(Date.parse(startsAt), zone);
    const when = `${timeLabel(startsAt, zone)} – ${endsAt ? timeLabel(endsAt, zone) : "…"}`;
    return { id: text(item.id), localDate, startsAt, endsAt, timezone: zone, label: `${localDate === today ? "Today · " : ""}${dayLabel(localDate)} · ${when}` };
  }).sort((a, b) => Date.parse(b.startsAt) - Date.parse(a.startsAt) || b.id.localeCompare(a.id));
  const cutoff = now - recent * DAY;
  const shown = options.showEarlier === true ? mine : mine.filter((item, index) => index === 0 || Date.parse(item.startsAt) >= cutoff);
  const groups: { label: string; items: ShiftChoice[] }[] = [];
  for (const item of shown) {
    const monday = mondayOf(item.localDate);
    const label = monday === thisMonday ? "This week" : monday === lastMonday ? "Last week" : `Week of ${dayLabel(monday)}`;
    const group = groups.at(-1);
    if (group?.label === label) group.items.push(item); else groups.push({ label, items: [item] });
  }
  const todays = shown.find((item) => item.localDate === today);
  return { groups, defaultId: todays?.id ?? shown[0]?.id ?? "", hiddenEarlier: mine.length - shown.length, total: mine.length };
}
