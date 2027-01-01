import type { TransactionsDayEntry, TransactionsDayPnc } from "@bm/database";
import type { AddedLabel, CashLabels } from "../app/cash-labels";
import { categoryName } from "../app/cash-labels";
import { centsText, clockLabel, dayLabel, pncDayOf, shiftDay } from "./pnc-day";

/** Daily transactions (owner, 19 Dec 2026; canvas "Daily transactions redesign"): the sums, filters, search and "Still to do" of one day. */
export type Entry = TransactionsDayEntry;
export type Show = "all" | "drops" | "payouts" | "photo" | "cancelled";
export const shows: readonly Show[] = ["all", "drops", "payouts", "photo", "cancelled"];

/** What is under an entry's money: the stored category of a safe drop or purpose of a payout. Null for a private payment. */
export const categoryOf = (entry: Entry): string | null => entry.kind === "safe_drop" ? entry.category : entry.projection === "restricted" ? "Payroll" : entry.purpose;
const isAdded = (entry: Entry): boolean => categoryOf(entry)?.startsWith("cat:") === true;
export interface AddedTotal { readonly key: string; readonly name: string; readonly cents: bigint }
/** One line for each category the store added: those in use now, and a removed one that has entries on the day. */
function addedTotals(active: readonly Entry[], kind: AddedLabel["kind"], labels: CashLabels): readonly AddedTotal[] {
  const known = (labels.added ?? []).filter((item) => item.kind === kind), used = new Set(active.filter(isAdded).map((entry) => categoryOf(entry) ?? ""));
  return [...known.filter((item) => !item.removed || used.has(item.key)).map((item) => ({ key: item.key, name: item.name })),
    ...[...used].filter((key) => !known.some((item) => item.key === key)).map((key) => ({ key, name: active.find((entry) => categoryOf(entry) === key)?.category_name ?? "Added category" }))]
    .map((item) => ({ ...item, cents: sum(active.filter((entry) => categoryOf(entry) === item.key)) }));
}

const minor = (entry: Entry): bigint => BigInt(entry.amount?.minor_units ?? "0");
const sum = (entries: readonly Entry[]): bigint => entries.reduce((total, entry) => total + minor(entry), 0n);

/** "$1,234.56" from exact cents, without turning them into a number. */
export function moneyText(value: bigint | string): string {
  const cents = typeof value === "string" ? BigInt(value) : value, digits = (cents < 0n ? -cents : cents).toString().padStart(3, "0");
  return `${cents < 0n ? "−" : ""}$${digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/gu, ",")}.${digits.slice(-2)}`;
}
export const entryMoney = (entry: Entry): string => entry.amount === null ? "Private" : entry.amount.currency === "USD" ? moneyText(entry.amount.minor_units) : `${entry.amount.currency} ${moneyText(entry.amount.minor_units).replace("$", "")}`;

export const isActive = (entry: Entry): boolean => entry.status === "active";
/** A photo is missing only when this person can know that: a private payment says nothing. */
export const missesPhoto = (entry: Entry): boolean => isActive(entry) && entry.evidence_ids !== null && entry.evidence_ids.length === 0;

export function dropTotals(entries: readonly Entry[], labels: CashLabels) {
  const active = entries.filter((entry) => entry.kind === "safe_drop" && isActive(entry)), of = (category: string) => sum(active.filter((entry) => entry.category === category));
  return { count: active.length, total: sum(active), pnc: of("PNC Safe"), regular: of("Reg Safe"), liquid: of("Liquid Cash"), added: addedTotals(active, "safe_drop", labels) };
}
/** Cash and Check leave out what an added category shows on its own line, so the lines add up to the total. */
export function payoutTotals(entries: readonly Entry[], labels: CashLabels, ebtCents = 0) {
  const active = entries.filter((entry) => entry.kind === "payout" && isActive(entry)), of = (method: string) => sum(active.filter((entry) => entry.method === method && !isAdded(entry)));
  const recorded = sum(active);
  return { count: active.length, recorded, total: recorded + BigInt(ebtCents), cash: of("Cash"), check: of("Check"), added: addedTotals(active, "payout", labels), hidden: active.filter((entry) => entry.amount === null).length };
}

/** The store's name for a category or purpose; `name` is what the server sent with the entry, for one these labels do not have yet. */
export const categoryText = (category: Entry["category"], labels: CashLabels, name?: string | null): string =>
  category?.startsWith("cat:") === true && !labels.added?.some((item) => item.key === category) && name ? name : categoryName(labels, category ?? "Liquid Cash");
export const purposeText = (purpose: Entry["purpose"], labels: CashLabels, name?: string | null): string =>
  purpose?.startsWith("cat:") === true && !labels.added?.some((item) => item.key === purpose) && name ? name : categoryName(labels, purpose ?? "Vendor");
/** What the entry is called in the list: the kind of drop, the vendor, or what the payout was for. */
export const entryName = (entry: Entry, labels: CashLabels): string => entry.kind === "safe_drop" ? categoryText(entry.category, labels, entry.category_name)
  : entry.projection === "restricted" ? `${purposeText("Payroll", labels)} · Private` : entry.purpose === "Vendor" ? entry.payee ?? purposeText("Vendor", labels) : purposeText(entry.purpose, labels, entry.category_name);

const shortDate = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
/** "Dec 14 – 20", or "Dec 28 – Jan 3" across months. */
export const periodText = (from: string, through: string): string => `${shortDate(from)} – ${from.slice(0, 7) === through.slice(0, 7) ? Number(through.slice(8)) : shortDate(through)}`;

/** The line under the name: how it was paid, to whom, the invoice and the note. Empty when there is nothing to add. */
export function entryDetail(entry: Entry, day: { readonly date: string; readonly timezone: string; readonly cutoff: string; /** What the store calls its categories. */ readonly labels?: CashLabels }): string {
  if (entry.status === "cancelled" && entry.cancelled !== null) return `Cancelled by ${entry.cancelled.by}: “${entry.cancelled.reason}”`;
  if (entry.projection === "restricted") return "Only people who may see pay can open it";
  const note = entry.notes?.trim() ?? "";
  if (entry.kind === "safe_drop") {
    if (note !== "" || entry.pnc_day === null || entry.pnc_day === day.date || entry.occurred_at === null) return note;
    return pncDayOf(entry.occurred_at, day.timezone, day.cutoff) === entry.pnc_day && entry.pnc_day > day.date
      ? `After ${clockLabel(day.cutoff)}, so it counts for ${new Date(`${entry.pnc_day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })}` : `Counts on the ${dayLabel(entry.pnc_day)} PNC report`;
  }
  const paid = entry.method === "Check" ? `Check${entry.check_number === null ? "" : ` ${entry.check_number}`}` : "Cash";
  return [entry.purpose === "Vendor" ? day.labels?.vendor ?? "Vendor" : "", paid, entry.purpose === "Payroll" ? entry.payee ?? "" : "", entry.pay_period === null ? "" : `Pay period ${periodText(entry.pay_period.from, entry.pay_period.through)}`,
    entry.invoice_number === null ? "" : `Invoice ${entry.invoice_number}`, entry.purpose === "Payroll" && entry.pay_period !== null && /^Pay [A-Z]/u.test(note) ? "" : note].filter(Boolean).join(" · ");
}

export interface Filters { readonly show: Show; readonly who: string; readonly text: string; /** A stored category or purpose; "" for all. */ readonly category: string }
export const noFilters: Filters = { show: "all", who: "", text: "", category: "" };

const inShow = (entry: Entry, show: Show): boolean => show === "cancelled" ? !isActive(entry) : isActive(entry) &&
  (show === "all" || (show === "drops" ? entry.kind === "safe_drop" : show === "payouts" ? entry.kind === "payout" : missesPhoto(entry)));
export const showCount = (entries: readonly Entry[], show: Show): number => entries.filter((entry) => inShow(entry, show)).length;

/** The entries to list. `who`: "" for everyone, "me", or an author's id. The search covers every entry of the day. */
export function filterEntries(entries: readonly Entry[], filters: Filters, text: (entry: Entry) => string): readonly Entry[] {
  const words = filters.text.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  return entries.filter((entry) => {
    if (!inShow(entry, filters.show) || (filters.who === "me" ? !entry.mine : filters.who !== "" && entry.author_id !== filters.who)) return false;
    if (filters.category !== "" && categoryOf(entry) !== filters.category) return false;
    if (words.length === 0) return true;
    const hay = text(entry).toLowerCase(), plain = hay.replace(/[$,]/gu, "");
    return words.every((word) => hay.includes(word) || plain.includes(word.replace(/[$,]/gu, "")));
  });
}

export interface EbtDaySummary {
  readonly total_cents: number; readonly business_date: string; readonly today: string;
  readonly shifts: readonly { readonly label: string; readonly start: string | null; readonly total_cents: number; readonly entries: readonly unknown[] }[];
}
export type TodoKind = "photos" | "ebt" | "pnc-fix" | "pnc-receipt" | "pnc-total";
export interface Todo { readonly kind: TodoKind; readonly title: string; readonly note: string; readonly action: string }

/** What is left to do for the day, worked out from what is recorded now. `clock`: HH:MM at the location. */
export function dayTodos(input: { readonly entries: readonly Entry[]; readonly ebt: EbtDaySummary | null; readonly pnc: TransactionsDayPnc | null; readonly labels: CashLabels; readonly clock: string }): readonly Todo[] {
  const todos: Todo[] = [], bare = input.entries.filter(missesPhoto);
  if (bare.length > 0) {
    const named = bare.slice(0, 3).map((entry) => `${entryName(entry, input.labels)} ${entryMoney(entry)}`);
    todos.push({ kind: "photos", title: bare.length === 1 ? "1 entry has no photo" : `${bare.length} entries have no photo`, note: `${named.join(", ")}${bare.length > 3 ? ` and ${bare.length - 3} more` : ""}`, action: "Show" });
  }
  if (input.ebt !== null && input.ebt.business_date <= input.ebt.today) {
    // A shift that has not started today is not missing yet.
    const started = (start: string | null) => input.ebt?.business_date !== input.ebt?.today || start === null || start.slice(0, 5) <= input.clock;
    const missing = input.ebt.shifts.filter((shift) => shift.entries.length === 0 && started(shift.start)), done = input.ebt.shifts.filter((shift) => shift.entries.length > 0);
    const named = (label: string) => /shift$/iu.test(label) ? label : `${label} shift`;
    if (missing.length > 0) todos.push({ kind: "ebt", title: missing.length === 1 ? missing[0]?.start === null ? "EBT not entered" : `${named(missing[0]?.label ?? "")} EBT not entered` : `${missing.length} shifts have no EBT`,
      note: [...(missing.length > 1 ? [missing.map((shift) => shift.label).join(", ")] : []), ...done.map((shift) => `${shift.label} ${centsText(shift.total_cents)}`)].join(" · ") || "Nothing entered for this day yet", action: "Enter" });
  }
  const pnc = input.pnc;
  if (pnc !== null && pnc.setup && pnc.can_write) {
    if (pnc.waiting_receipt_id !== null) todos.push({ kind: "pnc-total", title: "PNC receipt needs its total", note: "The photo couldn’t be read. Type the total from it", action: "Type" });
    else if (pnc.status === "no_receipt" && !pnc.reading) todos.push({ kind: "pnc-receipt", title: "PNC receipt is missing", note: pnc.drops_cents === 0 ? "No PNC drops. Add it, or mark PNC not used" : `PNC drops are ${centsText(pnc.drops_cents)}`, action: "Add" });
    else if (pnc.status === "difference") todos.push({ kind: "pnc-fix", title: `PNC is off by ${centsText(Math.abs(pnc.difference_cents ?? 0))}`, note: "See what can fix it, or write a reason", action: "Fix" });
  }
  return todos;
}

/** The PNC card: its tag, the big figure and the words beside it. */
export function pncCard(pnc: TransactionsDayPnc): { readonly tag: string; readonly tone: "ok" | "bad" | "wait" | "quiet"; readonly figure: string | null; readonly note: string } {
  const cutoff = clockLabel(pnc.cutoff), off = pnc.difference_cents ?? 0;
  if (!pnc.setup) return { tag: "Not set up", tone: "quiet", figure: null, note: pnc.owner ? "Add the Site Name and safe serial to compare receipts." : "Ask the owner to set up the PNC safe." };
  if (pnc.reading) return { tag: "Reading", tone: "wait", figure: null, note: "PNC receipt is being read. The difference appears when it is done." };
  switch (pnc.status) {
    case "open": return { tag: `Open until ${cutoff}`, tone: "quiet", figure: null, note: "The receipt comes in after this PNC day ends." };
    case "no_receipt": return { tag: "No receipt", tone: "bad", figure: null, note: pnc.waiting_receipt_id === null ? "No receipt has been added for this day." : "A receipt photo is waiting for its total." };
    case "matched": return { tag: "Matches the receipt", tone: "ok", figure: "$0.00", note: pnc.not_used ? "PNC was not used" : "No difference" };
    case "explained": return { tag: "Explained", tone: "quiet", figure: `${off > 0 ? "+" : ""}${centsText(off)}`, note: off > 0 ? "Receipt above drops" : "Receipt below drops" };
    default: return { tag: "Needs a reason", tone: "bad", figure: `${off > 0 ? "+" : ""}${centsText(off)}`, note: off > 0 ? "Receipt above drops" : "Receipt below drops" };
  }
}
/** "Thu 10 PM": when the PNC day named `date` began. */
export const pncSince = (date: string, cutoff: string): string => `${new Date(`${shiftDay(date, -1)}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })} ${clockLabel(cutoff)}`;

/** When the business day runs, in one sentence. */
export function businessDayText(cutoff: string, pncCutoff: string | null): string {
  const [hours = 0, minutes = 0] = cutoff.split(":").map(Number), at = clockLabel(cutoff), pnc = pncCutoff === null ? "" : clockLabel(pncCutoff);
  return `Business day runs ${hours === 0 && minutes === 0 ? "midnight to midnight" : `${at} to ${at}`}.${pnc === "" ? "" : ` A PNC day runs ${pnc} to ${pnc}.`}`;
}

// ---- One entry: what is sent when it changes, and its history in words

export type EntryRecord = Readonly<Record<string, unknown>>;
export const evidenceOf = (record: EntryRecord): readonly string[] => Array.isArray(record.evidence_ids) ? record.evidence_ids.filter((item): item is string => typeof item === "string") : [];
const str = (record: EntryRecord, key: string): string => typeof record[key] === "string" ? record[key] as string : "";

/** The entry exactly as it is, as a correction: the starting point for adding a photo or changing one thing. */
export function unchangedBody(kind: Entry["kind"], record: EntryRecord): Record<string, unknown> {
  const body: Record<string, unknown> = { expected_version: record.version, occurred_at: record.occurred_at, amount: record.amount, notes: str(record, "notes"), evidence_ids: evidenceOf(record) };
  if (kind === "safe_drop") return { ...body, category: record.category, pnc_machine_id: null };
  body.method = record.method; body.purpose = record.purpose;
  for (const key of ["vendor_id", "other_name", "invoice_number", "check_number", "pay_subject_id"]) if (str(record, key) !== "") body[key] = record[key];
  return body;
}

/** One line per version: who did what. `previous` is the version before it. */
export function revisionText(revision: EntryRecord, previous: EntryRecord | null, context: { readonly name: string; readonly labels: CashLabels; readonly timezone: string }): string {
  const of = (item: EntryRecord | null) => (item === null ? {} : (item.safe_drop ?? item.payout ?? {})) as EntryRecord;
  const now = of(revision), before = of(previous), money = (item: EntryRecord) => { const amount = item.amount as { minor_units?: string } | undefined; return amount?.minor_units === undefined ? "a private amount" : moneyText(amount.minor_units); };
  const what = (item: EntryRecord) => typeof item.category === "string" ? categoryText(item.category as Entry["category"], context.labels) : purposeText(item.purpose as Entry["purpose"], context.labels);
  const time = (item: EntryRecord) => new Date(str(item, "occurred_at")).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: context.timezone });
  if (revision.transition === "created" || previous === null && revision.transition !== "cancelled") return `${context.name} recorded ${what(now)}, ${money(now)}`;
  if (revision.transition === "cancelled") { const reason = (now.cancellation as { reason?: string } | undefined)?.reason; return `${context.name} cancelled it${reason === undefined ? "" : `: “${reason}”`}`; }
  const changes: string[] = [], photos = evidenceOf(now).length - evidenceOf(before).length;
  if (what(now) !== what(before)) changes.push(`the type from ${what(before)} to ${what(now)}${typeof now.pnc_day === "string" ? ` for the ${dayLabel(now.pnc_day)} PNC report` : ""}`);
  else if (now.pnc_day !== before.pnc_day && typeof now.pnc_day === "string") changes.push(`the PNC report day to ${dayLabel(now.pnc_day)}`);
  if (money(now) !== money(before)) changes.push(`the amount from ${money(before)} to ${money(now)}`);
  if (Date.parse(str(now, "occurred_at")) !== Date.parse(str(before, "occurred_at"))) changes.push(`the time to ${time(now)}`);
  if (now.method !== before.method) changes.push(`how it was paid to ${String(now.method)}`);
  if (str(now, "vendor_id") !== str(before, "vendor_id") || str(now, "other_name") !== str(before, "other_name")) changes.push("the vendor");
  if (str(now, "pay_subject_id") !== str(before, "pay_subject_id")) changes.push("the employee");
  if (str(now, "invoice_number") !== str(before, "invoice_number")) changes.push(`the invoice number to ${str(now, "invoice_number") || "none"}`);
  if (str(now, "check_number") !== str(before, "check_number")) changes.push(`the check number to ${str(now, "check_number") || "none"}`);
  if (str(now, "notes") !== str(before, "notes")) changes.push("the note");
  const photo = photos > 0 ? `added ${photos === 1 ? "a photo" : `${photos} photos`}` : photos < 0 ? "removed a photo" : evidenceOf(now).join() !== evidenceOf(before).join() ? "replaced the photo" : "";
  const list = changes.length > 1 ? `${changes.slice(0, -1).join(", ")} and ${changes.at(-1)}` : changes[0];
  if (list === undefined) return `${context.name} ${photo || "saved it again with no change"}`;
  return `${context.name} changed ${list}${photo ? ` and ${photo}` : ""}`;
}

/** The day on the date button. Today, yesterday and tomorrow need no year: with it the button was wider than a phone on New Year's Day. */
export function dayButtonText(date: string, today: string): string {
  const days = Math.round((Date.parse(`${date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
  const word = days === 0 ? "Today" : days === -1 ? "Yesterday" : days === 1 ? "Tomorrow" : "";
  if (word !== "") return `${word} · ${dayLabel(date)}`;
  return date.slice(0, 4) === today.slice(0, 4) ? dayLabel(date) : `${dayLabel(date)}, ${date.slice(0, 4)}`;
}
