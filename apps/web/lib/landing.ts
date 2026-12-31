import {
  listAutoClockAsks, listGuests, readAutoClockWeek, type AutoClockWeek, readEbtHistory, readFuelLedgerSummary, readLandingLocationInfo, readLotteryPeriod, readPayAdvances, readPncMonth, readPosRange, readTeamHours, readTeamPay,
  readLandingMoneyOut, type DatabasePool, type EbtHistory, type FuelLedgerData, type LotteryPeriod, type PayAdvances, type PncMonth, type PosRange
} from "@bm/database";
import { addDays, monthOf, PRODUCT_LABEL, soldForTank, tankNow, type FuelProduct } from "./fuel-ledger";

/**
 * The landing page for owners and managers (owner, 15 Nov 2026). Everything here comes from the pages that own the
 * numbers (Fuel, EBT, Lottery, PNC, Hours, Pay, Vendors); nothing is recalculated in a new way.
 *  - Today is never missing: it is "in progress". A day before today with work not done is missing, and it stays in
 *    "Needs you" (with how many days) until it is done. The look-back is 14 days.
 *  - Over / short is for the chosen day when it has ended, else for the day before.
 *  - Advances are for owners and partners only.
 */
export type EntryState = "done" | "in_progress" | "missing" | "attention" | "soon";
export interface LandingEntry { readonly key: string; readonly label: string; readonly state: EntryState; readonly detail: string; readonly href: string }
export interface LandingNeed {
  readonly key: string; readonly label: string; readonly detail: string; readonly href: string;
  readonly tone: "missing" | "warning" | "decision"; readonly since: string | null; readonly days: number;
}
export interface LandingMoneyRow {
  /** "pos_till:<id>" for a POS till (owner, 18 Nov 2026). */
  readonly key: string; readonly label: string;
  readonly register_cents: number | null; readonly actual_cents: number | null; readonly diff_cents: number | null; readonly soon: boolean;
}
export interface LandingTank {
  readonly product: FuelProduct; readonly label: string; readonly now: number | null; readonly capacity: number | null;
  readonly percent: number | null; readonly days_left: number | null; readonly low: boolean;
}
export interface LandingPerson {
  readonly name: string; readonly start: string | null; readonly end: string | null;
  readonly status: "in" | "later" | "not_in" | "done" | "extra"; readonly since: string | null;
}
export interface LandingLocation {
  readonly location_id: string; readonly name: string; readonly type: "gas_station" | "restaurant"; readonly timezone: string;
  readonly today: string; readonly date: string; readonly money_date: string;
  readonly entries: readonly LandingEntry[]; readonly done: number; readonly total: number; readonly in_progress: boolean;
  readonly needs: readonly LandingNeed[];
  readonly money: { readonly rows: readonly LandingMoneyRow[]; readonly total_cents: number | null } | null;
  readonly fuel: { readonly tanks: readonly LandingTank[]; readonly sold_gallons: number | null; readonly sold_date: string;
    readonly last_delivery: { readonly date: string; readonly gallons: number } | null } | null;
  readonly people: { readonly list: readonly LandingPerson[]; readonly clocked_in: number; readonly not_in: number;
    readonly planned_seconds: number; readonly worked_seconds: number; readonly requests: number } | null;
  readonly pay: { readonly earned_cents: number; readonly pay_day: string | null } | null;
  readonly advances: { readonly waiting: number; readonly waiting_cents: number; readonly left_cents: number } | null;
  /** Last week's hours counted from the schedule, until the owner says they look right. */
  readonly auto_week: AutoClockWeek | null;
  readonly money_out: { readonly today_cents: number; readonly today_cash_cents: number; readonly today_check_cents: number;
    readonly month_cents: number; readonly last_month_cents: number; readonly top: readonly { readonly name: string; readonly cents: number }[] } | null;
}

const LOOK_BACK = 14;
const settle = async <T>(promise: Promise<T>): Promise<T | null> => { try { return await promise; } catch { return null; } };
/** Server timings (PR 8): the slowest time per read across the stores, sent back as a Server-Timing header. */
export type LandingTimings = Map<string, number>;
const timed = <T>(timings: LandingTimings | undefined, name: string, promise: Promise<T>): Promise<T> => {
  if (timings === undefined) return promise;
  const started = performance.now();
  const note = () => { const took = performance.now() - started; if (took > (timings.get(name) ?? 0)) timings.set(name, took); };
  promise.then(note, note);
  return promise;
};
const minDate = (a: string, b: string) => (a < b ? a : b);
const monday = (date: string) => { const day = new Date(`${date}T00:00:00Z`).getUTCDay(); return addDays(date, -((day + 6) % 7)); };
const longDay = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
const href = (loc: string, date: string, module: string) => `/operations?location=${loc}&date=${date}&module=${module}`;
const posHref = (loc: string, date: string, tab: "day" | "tills", doc?: string) => `/pos?location=${loc}&date=${date}&tab=${tab}${doc ? `&doc=${doc}` : ""}`;
const diff = (line: { register: number | null; actual: number | null }) => line.register === null || line.actual === null ? null : line.actual - line.register;

/** Dates of the look-back window (before today) and the chosen day, read with as few calls as the gap allows. */
function windows(date: string, today: string): readonly (readonly [string, string])[] {
  const back = addDays(today, -LOOK_BACK), chosenFrom = addDays(date, -1);
  if (chosenFrom >= back) return [[minDate(back, chosenFrom), today]];
  return [[chosenFrom, minDate(date, today)], [back, today]];
}
async function lotteryDays(pool: DatabasePool, sessionId: string, loc: string, ranges: readonly (readonly [string, string])[]) {
  const parts = await Promise.all(ranges.map(([from, through]) => readLotteryPeriod(pool, { sessionId, locationId: loc, fromDate: from, throughDate: through })));
  return parts.flatMap((part) => part.days);
}
async function ebtDays(pool: DatabasePool, sessionId: string, loc: string, ranges: readonly (readonly [string, string])[]) {
  const parts = await Promise.all(ranges.map(([from, through]) => readEbtHistory(pool, { sessionId, locationId: loc, fromDate: from, throughDate: through })));
  return { first: parts[0]?.first_date ?? null, days: parts.flatMap((part) => part.days) };
}
async function pncDays(pool: DatabasePool, sessionId: string, loc: string, months: readonly string[]) {
  const parts = await Promise.all([...new Set(months)].map((month) => readPncMonth(pool, { sessionId, locationId: loc, month })));
  return parts.some((part) => !part.manage || !part.setup) ? null : parts.flatMap((part) => part.days);
}

type Need = { key: string; label: string; module: string; dates: string[] };
function needsFrom(loc: string, groups: readonly Need[]): LandingNeed[] {
  return groups.filter((group) => group.dates.length > 0).map((group) => {
    const since = [...group.dates].sort()[0] ?? "";
    return { key: group.key, label: group.label, tone: "missing" as const, since, days: group.dates.length, href: href(loc, since, group.module),
      detail: group.dates.length === 1 ? longDay(since) : `since ${longDay(since)} · ${group.dates.length} days` };
  });
}

export async function landingLocation(pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string; readonly date: string;
  readonly owner: boolean; readonly advances: PayAdvances | null | Promise<PayAdvances | null>; readonly timings?: LandingTimings }): Promise<LandingLocation> {
  const { sessionId, locationId: loc, timings: t } = input;
  const info = await timed(t, "info", readLandingLocationInfo(pool, { sessionId, locationId: loc }));
  const today = info.today, date = input.date > today ? today : input.date, gas = info.type === "gas_station";
  const moneyDate = date < today ? date : addDays(today, -1), ranges = windows(date, today);
  const pncMonths = [monthOf(addDays(today, -LOOK_BACK)), monthOf(today), monthOf(date), monthOf(moneyDate)];
  const posFrom = minDate(addDays(today, -LOOK_BACK), addDays(date, -1));
  // PR 8: the guest list is read with the rest instead of after them (one fewer wait per store).
  const [fuel, lottery, ebt, pnc, hours, pay, paidOut, pos, guests, autoAsks, autoWeek] = await Promise.all([
    // Audit PERF-HISTORY-01: only the months Home shows (the day before the earliest one, for the opening).
    gas ? settle(timed(t, "fuel", readFuelLedgerSummary(pool, { sessionId, locationId: loc, fromDate: fuelFrom(date, today), throughDate: today }))) : Promise.resolve(null),
    gas ? settle(timed(t, "lottery", lotteryDays(pool, sessionId, loc, ranges))) : Promise.resolve(null),
    settle(timed(t, "ebt", ebtDays(pool, sessionId, loc, ranges))),
    gas ? settle(timed(t, "pnc", pncDays(pool, sessionId, loc, pncMonths))) : Promise.resolve(null),
    settle(timed(t, "hours", readTeamHours(pool, { sessionId, locationId: loc, weekStart: monday(date) }))),
    settle(timed(t, "pay", readTeamPay(pool, { sessionId, locationId: loc, mode: "current", from: date, through: date }))),
    // One read for the money-out box instead of three whole vendor directories (PR 5, migration 181).
    settle(timed(t, "money_out", readLandingMoneyOut(pool, { sessionId, locationId: loc, date }))),
    settle(timed(t, "pos", readPosRange(pool, { sessionId, locationId: loc, from: posFrom < addDays(today, -400) ? addDays(today, -400) : posFrom, through: today }))),
    settle(timed(t, "guests", listGuests(pool, { sessionId, locationId: loc }))),
    settle(timed(t, "auto_asks", listAutoClockAsks(pool, { sessionId, locationId: loc }))),
    settle(timed(t, "auto_week", readAutoClockWeek(pool, { sessionId, locationId: loc })))
  ]);
  const advanceList = await input.advances;
  const backlog = (d: string) => d < today && d >= addDays(today, -LOOK_BACK);
  const entries: LandingEntry[] = [], groups: Need[] = [];
  const entry = (key: string, label: string, complete: boolean, detail: string, module: string, attention = false) => entries.push({
    key, label, href: href(loc, date, module), detail,
    state: complete ? (attention ? "attention" : "done") : date < today ? "missing" : "in_progress" });

  // Fuel: a closing for every tank that has started.
  const fuelBlock = fuel === null ? null : fuelSummary(fuel, today, date);
  if (fuel !== null) {
    const tanks = fuel.tank_products.filter((product) => fuel.starts.some((start) => start.product === product));
    const closed = (d: string) => tanks.every((product) => {
      const start = fuel.starts.find((item) => item.product === product)?.start_date ?? d;
      return d < start || fuel.days.some((row) => row.business_date === d && row.product === product && row.closing !== null);
    });
    const firstStart = fuel.starts.map((item) => item.start_date).sort()[0];
    if (tanks.length > 0 && firstStart !== undefined && date >= firstStart) entry("fuel", "Fuel closing", closed(date), closed(date) ? "Done" : "Closing not entered", "fuel");
    groups.push({ key: "fuel", label: "Fuel closing missing", module: "fuel",
      dates: tanks.length === 0 || firstStart === undefined ? [] : dateList(today).filter((d) => backlog(d) && d >= firstStart && !closed(d)) });
  }
  // EBT: every shift of the day has its EBT.
  if (ebt !== null) {
    const of = (d: string) => ebt.days.find((day) => day.date === d);
    const entered = (d: string) => { const day = of(d); return day === undefined || day.shifts.every((shift) => shift.cents !== null); };
    const day = of(date);
    if (day !== undefined && day.shifts.length > 0) {
      const count = day.shifts.filter((shift) => shift.cents !== null).length;
      entry("ebt", "EBT shifts", count === day.shifts.length, `${count} of ${day.shifts.length}`, "ebt");
    }
    groups.push({ key: "ebt", label: "EBT shift missing", module: "ebt",
      dates: ebt.days.filter((d) => backlog(d.date) && (ebt.first === null || d.date >= ebt.first) && d.shifts.length > 0 && !entered(d.date)).map((d) => d.date) });
  }
  // Lottery: the day's totals, its report photos and the scratch-off closings.
  if (lottery !== null) {
    const of = (d: string) => lottery.find((day) => day.date === d);
    const chosen = of(date);
    if (chosen !== undefined) {
      if (chosen.lines.scratch.actual !== null || chosen.lines.scratch.missing > 0)
        entry("scratch", "Scratch-off closings", chosen.lines.scratch.missing === 0, chosen.lines.scratch.missing === 0 ? "Done" : `${chosen.lines.scratch.missing} cells left`, "lottery");
      const photos = chosen.machine_photos > 0 && chosen.register_photos > 0;
      entry("lottery", "Lottery day totals", chosen.entered, chosen.entered ? (photos ? "Done" : "Report photo still needed") : "Not entered", "lottery", chosen.entered && !photos);
    }
    const past = lottery.filter((day) => backlog(day.date));
    groups.push({ key: "lottery", label: "Lottery day totals missing", module: "lottery", dates: past.filter((day) => !day.entered).map((day) => day.date) });
    groups.push({ key: "lottery_photos", label: "Lottery report photo missing", module: "lottery",
      dates: past.filter((day) => day.entered && (day.machine_photos === 0 || day.register_photos === 0)).map((day) => day.date) });
    groups.push({ key: "scratch", label: "Scratch-off closings missing", module: "lottery", dates: past.filter((day) => day.lines.scratch.missing > 0).map((day) => day.date) });
  }
  // PNC: a receipt for each PNC day (from the first day that has one); a difference needs a reason.
  if (pnc !== null) {
    const first = pnc.filter((day) => day.receipt !== null).map((day) => day.date).sort()[0];
    const chosen = pnc.find((day) => day.date === date);
    if (chosen !== undefined && first !== undefined && date >= first)
      entry("pnc", "PNC comparison", chosen.receipt !== null && chosen.status !== "difference",
        chosen.receipt === null ? "No receipt yet" : chosen.status === "matched" ? "Matched" : chosen.reason ? "Explained" : "Needs a reason", "pnc");
    groups.push({ key: "pnc", label: "PNC receipt missing", module: "pnc",
      dates: first === undefined ? [] : pnc.filter((day) => backlog(day.date) && day.date >= first && day.receipt === null).map((day) => day.date) });
    groups.push({ key: "pnc_reason", label: "PNC difference needs a reason", module: "pnc",
      dates: pnc.filter((day) => backlog(day.date) && day.receipt !== null && day.status === "difference" && day.reason === null).map((day) => day.date) });
  }
  // POS day report (owner, 18 Nov 2026): from the first day report sent, every day needs a checked one.
  const posNeeds: LandingNeed[] = [];
  if (pos !== null && pos.manage) {
    const report = (d: string) => pos.days.find((day) => day.date === d);
    const checked = (d: string) => report(d)?.accepted === true;
    const first = pos.days.map((day) => day.date).sort()[0];
    const chosen = report(date);
    if (first !== undefined && date >= first) entries.push({ key: "pos", label: "POS day report", href: posHref(loc, date, "day", chosen?.id),
      detail: chosen === undefined ? "Not sent yet" : chosen.review === "flagged" ? "Flagged · needs a fix" : chosen.review === "open" ? "Sent · not checked yet" : chosen.review === "fixed" ? "Fixed" : "Saved",
      state: checked(date) ? "done" : chosen?.review === "flagged" ? "attention" : date < today ? "missing" : "in_progress" });
    const late = first === undefined ? [] : dateList(today).filter((d) => backlog(d) && d >= first && report(d) === undefined);
    if (late.length > 0) { const since = [...late].sort()[0] ?? today;
      posNeeds.push({ key: "pos_missing", label: "POS day report not sent", tone: "missing", since, days: late.length, href: posHref(loc, since, "day"),
        detail: late.length === 1 ? longDay(since) : `since ${longDay(since)} · ${late.length} days` }); }
    for (const day of pos.days.filter((item) => item.review === "flagged")) posNeeds.push({ key: `pos_flag_${day.id}`, tone: "warning", since: null, days: 0,
      label: `Day report ${longDay(day.date)} was flagged`, detail: `by ${day.submitted_by}${day.flag_note ? ` · ${day.flag_note}` : ""}`, href: posHref(loc, day.date, "day", day.id) });
    // Sent but not checked yet (before today), or not read: a manager checks or fixes it.
    for (const day of pos.days.filter((item) => item.review === "open" && item.date < today)) posNeeds.push({ key: `pos_check_${day.id}`, tone: "warning", since: null, days: 0,
      label: `Day report ${longDay(day.date)} · ${day.state === "read" ? "check the numbers" : "not read · type the numbers"}`, detail: `sent by ${day.submitted_by}`,
      href: posHref(loc, day.date, "day", day.id) });
    // A new scan of an accepted report waits for someone to choose (Codex DASH-02). It goes away once decided.
    for (const scan of pos.waiting ?? []) posNeeds.push({ key: `pos_rescan_${scan.id}`, tone: "decision", since: null, days: 0,
      label: scan.kind === "day" ? `New scan of the day report ${longDay(scan.date)}` : `New scan of till ${longDay(scan.date)} · ${scan.shift_label ?? "Shift"} · Reg ${scan.register_no ?? ""}`,
      detail: `${scan.person} · ${scan.state === "reading" ? "being read" : "choose which one counts"}`, href: posHref(loc, scan.date, scan.kind === "day" ? "day" : "tills", scan.id) });
    for (const till of pos.tills) {
      const where = `${longDay(till.date)} · ${till.shift_label ?? "Shift"} · Reg ${till.register_no}`, cents = till.values?.short_over ?? null;
      if (till.review === "open" && till.date < today && !till.not_used) posNeeds.push({ key: `pos_till_check_${till.id}`, tone: "warning", since: null, days: 0,
        label: `Till ${where} · ${till.state === "read" ? "not checked" : "not read"}`, detail: `sent by ${till.person}`, href: posHref(loc, till.date, "tills", till.id) });
      else if (till.review === "flagged") posNeeds.push({ key: `pos_till_flag_${till.id}`, tone: "warning", since: null, days: 0, label: `Till ${where} was flagged`,
        detail: `by ${till.person}`, href: posHref(loc, till.date, "tills", till.id) });
      else if (till.accepted && cents !== null && pos.alert_minor_units !== null && Math.abs(cents) > pos.alert_minor_units
        && backlog(till.date)) posNeeds.push({ key: `pos_till_alert_${till.id}`, tone: "warning", since: null, days: 0,
        label: `Till ${where} · ${cents < 0 ? "short" : "over"} ${money(Math.abs(cents))}`, detail: `${till.person} · over your ${money(pos.alert_minor_units)} alert`, href: posHref(loc, till.date, "tills", till.id) });
    }
  }

  const needs: LandingNeed[] = [...needsFrom(loc, groups), ...posNeeds];
  for (const tank of fuelBlock?.tanks ?? []) if (tank.low) needs.push({ key: `tank_${tank.product}`, label: `${tank.label} tank low · ${tank.percent ?? 0}%`, tone: "warning",
    detail: tank.days_left === null ? "Order fuel" : `about ${tank.days_left} day${tank.days_left === 1 ? "" : "s"} left`, href: href(loc, today, "fuel"), since: null, days: 0 });

  // People this week, today's shifts and who is clocked in.
  let people: LandingLocation["people"] = null;
  if (hours !== null) {
    const list: LandingPerson[] = [];
    let planned = 0, worked = 0, requests = 0;
    for (const person of hours.people.filter((item) => item.location_id === loc)) {
      planned += Number(person.planned_seconds); worked += Number(person.worked_seconds); requests += person.request_count;
      const days = person.days.filter((day) => localDate(day.planned_start ?? day.recorded_start ?? day.clock_started_at, info.timezone) === date);
      for (const day of days) list.push({ name: person.name, start: day.planned_start ?? day.recorded_start, end: day.planned_end ?? day.recorded_end,
        since: day.clock_started_at, status: day.status === "on_shift" || day.status === "still_clocked_in" ? "in"
          : day.status === "planned" ? "later" : day.status === "not_clocked_in" || day.status === "missing" ? "not_in" : day.status === "extra" ? "extra" : "done" });
      if (days.length === 0 && person.clock !== null && date === today) list.push({ name: person.name, start: person.clock.started_at, end: null, since: person.clock.started_at, status: "in" });
    }
    list.sort((a, b) => (a.start ?? "").localeCompare(b.start ?? "") || a.name.localeCompare(b.name));
    people = { list, clocked_in: hours.people.filter((item) => item.location_id === loc && item.clock !== null).length,
      not_in: list.filter((item) => item.status === "not_in").length, planned_seconds: planned, worked_seconds: worked, requests };
    if (requests > 0) needs.push({ key: "hours_requests", label: `${requests} hours ${requests === 1 ? "request" : "requests"} to review`, tone: "decision",
      detail: "this week", href: `/workforce?location=${loc}`, since: null, days: 0 });
  }
  const payRows = pay?.rows.filter((row) => row.location_id === loc) ?? [];
  const payBlock = pay === null ? null : { earned_cents: payRows.reduce((sum, row) => sum + Number(row.earned_minor), 0),
    pay_day: payRows.map((row) => row.is_period ? row.period_end : null).filter((value): value is string => value !== null).sort()[0] ?? null };
  let advances: LandingLocation["advances"] = null;
  if (input.owner && advanceList !== null) {
    const waiting = advanceList.waiting.filter((item) => item.location_id === loc);
    advances = { waiting: waiting.length, waiting_cents: waiting.reduce((sum, item) => sum + Number(item.requested_minor), 0),
      left_cents: advanceList.open.filter((item) => item.location_id === loc).reduce((sum, item) => sum + Number(item.left_minor), 0) };
    for (const item of waiting) needs.push({ key: `advance_${item.id}`, label: `Advance request · ${money(Number(item.requested_minor))}`, tone: "decision",
      detail: `${item.name} · waiting for you`, href: "/pay", since: null, days: 0 });
  }
  // Guests (owner, 15 Nov 2026): access ending within a day, not signed up yet, or a shift closed at the end.
  for (const guest of guests?.items ?? []) {
    const left = Date.parse(guest.ends_at) - Date.now(), href = `/guests?location=${loc}`;
    const ends = new Date(guest.ends_at).toLocaleString("en-US", { timeZone: info.timezone, weekday: "short", hour: "numeric", minute: "2-digit" });
    if (guest.status === "active" && left > 0 && left <= 86_400_000) needs.push({ key: `guest_end_${guest.id}`, label: `${guest.name}'s guest access ends soon`,
      tone: "decision", detail: `${ends} · extend or let it end`, href, since: null, days: 0 });
    if (guest.status === "invited" && Date.parse(guest.starts_at) - Date.now() <= 2 * 86_400_000) needs.push({ key: `guest_invite_${guest.id}`,
      label: `${guest.name} hasn't signed up`, tone: "warning", detail: "guest · send the invite link again", href, since: null, days: 0 });
    if (guest.status === "ended" && guest.clock_closed && guest.ended_at !== null && Date.now() - Date.parse(guest.ended_at) <= 3 * 86_400_000)
      needs.push({ key: `guest_clock_${guest.id}`, label: "Guest shift closed at access end", tone: "warning",
        detail: `${guest.name} was still clocked in · check hours`, href: `/workforce?location=${loc}`, since: null, days: 0 });
  }
  // Automatic clock in and out (owner, 31 Dec 2026): days someone asks to change.
  for (const ask of autoAsks?.items ?? []) if (!ask.mine) needs.push({ key: `auto_ask_${ask.id}`, label: `${ask.name} asks to change a day`, tone: "decision",
    detail: `${new Date(ask.planned_start).toLocaleDateString("en-US", { timeZone: info.timezone, weekday: "short", month: "short", day: "numeric" })} · ${ask.reason}`,
    href: `/workforce?location=${loc}&tab=requests`, since: null, days: 0 });
  const moneyOut = paidOut === null ? null : { today_cents: paidOut.today_cents, today_cash_cents: paidOut.today_cash_cents,
    today_check_cents: paidOut.today_check_cents, month_cents: paidOut.month_cents, last_month_cents: paidOut.last_month_cents, top: paidOut.top };

  return {
    location_id: loc, name: info.name, type: info.type, timezone: info.timezone, today, date, money_date: moneyDate,
    entries, done: entries.filter((item) => item.state === "done" || item.state === "attention").length,
    total: entries.filter((item) => item.state !== "soon").length, in_progress: date === today,
    needs: orderNeeds(needs), money: moneyBlock(gas, moneyDate, lottery, ebt, pnc, pos), fuel: fuelBlock, people, pay: payBlock, advances, money_out: moneyOut,
    auto_week: autoWeek === null || autoWeek.week === null || autoWeek.items.length === 0 ? null : autoWeek
  };
}

const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
function dateList(today: string): string[] { return Array.from({ length: LOOK_BACK }, (_, index) => addDays(today, -(index + 1))); }
function localDate(instant: string | null, timezone: string): string | null {
  if (instant === null) return null;
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(instant)); } catch { return null; }
}
export function orderNeeds(needs: readonly LandingNeed[]): LandingNeed[] {
  const rank = { missing: 0, warning: 1, decision: 2 } as const;
  return [...needs].sort((a, b) => rank[a.tone] - rank[b.tone] || b.days - a.days || a.label.localeCompare(b.label));
}

function moneyBlock(gas: boolean, date: string, lottery: readonly LotteryPeriod["days"][number][] | null, ebt: { days: EbtHistory["days"] } | null,
  pnc: PncMonth["days"] | null, pos: PosRange | null = null): LandingLocation["money"] {
  const rows: LandingMoneyRow[] = [];
  const lot = lottery?.find((day) => day.date === date);
  if (gas && lot !== undefined) {
    rows.push({ key: "lotto", label: "Lotto sales", register_cents: lot.lines.lotto.register, actual_cents: lot.lines.lotto.actual, diff_cents: diff(lot.lines.lotto), soon: false });
    rows.push({ key: "scratch", label: "Scratch-off", register_cents: lot.lines.scratch.register, actual_cents: lot.lines.scratch.actual, diff_cents: diff(lot.lines.scratch), soon: false });
    rows.push({ key: "payout", label: "Lotto paid out", register_cents: lot.lines.payout.register, actual_cents: lot.lines.payout.actual, diff_cents: diff(lot.lines.payout), soon: false });
  }
  const ebtDay = ebt?.days.find((day) => day.date === date);
  if (ebtDay !== undefined && ebtDay.shifts.length > 0) {
    const entered = ebtDay.shifts.filter((shift) => shift.cents !== null);
    rows.push({ key: "ebt", label: "EBT", register_cents: null, actual_cents: entered.length === 0 ? null : entered.reduce((sum, shift) => sum + (shift.cents ?? 0), 0), diff_cents: null, soon: false });
  }
  const pncDay = pnc?.find((day) => day.date === date);
  // PNC (owner, 22 Nov 2026; FIN-01): the money put in the PNC safe against the bank's PNC receipt; ± is receipt − drops.
  if (gas && pncDay !== undefined) rows.push({ key: "pnc", label: "PNC card", register_cents: pncDay.drops_cents,
    actual_cents: pncDay.receipt?.total_cents ?? null, diff_cents: pncDay.difference_cents, soon: false });
  // POS tills of the day (owner, 18 Nov 2026): each register's short (−) or over (+) as printed on its till report.
  for (const till of pos?.manage ? pos.tills : []) {
    // Only tills that count (saved after reading, or fixed): a flagged till waits for a fix (Codex DASH-03).
    if (till.date !== date || till.not_used || !till.accepted || till.values === null) continue;
    rows.push({ key: `pos_till:${till.id}`, label: `POS till · ${(till.shift_label ?? "Shift").replace(/ shift$/iu, "")} · Reg ${till.register_no} · ${till.person}`,
      register_cents: null, actual_cents: null, diff_cents: till.values.short_over, soon: false });
  }
  const diffs = rows.map((row) => row.diff_cents).filter((value): value is number => value !== null);
  return { rows, total_cents: diffs.length === 0 ? null : diffs.reduce((sum, value) => sum + value, 0) };
}

/**
 * The first day Home's fuel read needs: the day before the first month that holds the shown day, the backlog days
 * (LOOK_BACK) and the 7 days of recent sales. The ledger chain only looks one day back.
 */
export function fuelFrom(date: string, today: string): string {
  const earliest = [date, addDays(today, -LOOK_BACK), addDays(today, -8)].sort()[0] ?? today;
  return addDays(`${monthOf(earliest)}-01`, -1);
}

export function fuelSummary(fuel: FuelLedgerData, today: string, date: string): NonNullable<LandingLocation["fuel"]> {
  const soldDate = date < today ? date : addDays(today, -1);
  const tanks: LandingTank[] = [];
  for (const product of fuel.tank_products) {
    const start = fuel.starts.find((item) => item.product === product);
    if (start === undefined || today < start.start_date) continue;
    const capacity = fuel.settings.capacities[product] ?? null;
    let now = tankNow(fuel, product, today).now;
    if (now === null) {
      // The chain waits on a missing closing: start from the last closing entered, plus deliveries since.
      const last = fuel.days.filter((row) => row.product === product && row.closing !== null && row.business_date < today)
        .sort((a, b) => b.business_date.localeCompare(a.business_date))[0];
      if (last !== undefined) now = (last.closing ?? 0) + fuel.deliveries.filter((item) => item.product === product && item.business_date > last.business_date && item.business_date <= today)
        .reduce((sum, item) => sum + item.net, 0);
    }
    const recent = Array.from({ length: 7 }, (_, index) => soldForTank(fuel, product, addDays(today, -(index + 1)))).filter((value): value is number => value !== null);
    const average = recent.length === 0 ? null : recent.reduce((sum, value) => sum + value, 0) / recent.length;
    const percent = now === null || capacity === null || capacity <= 0 ? null : Math.max(0, Math.round((now / capacity) * 100));
    const daysLeft = now === null || average === null || average <= 0 ? null : Math.floor(now / average);
    tanks.push({ product, label: PRODUCT_LABEL[product], now, capacity, percent, days_left: daysLeft,
      low: (percent !== null && percent < 20) || (daysLeft !== null && daysLeft < 3) });
  }
  const sold = fuel.sold_products.map((product) => fuel.days.find((row) => row.business_date === soldDate && row.product === product))
    .map((row) => row === undefined ? null : row.sold_override ?? row.sold);
  const lastDelivery = [...fuel.deliveries].filter((item) => item.business_date <= date).sort((a, b) => b.business_date.localeCompare(a.business_date))[0];
  return { tanks, sold_date: soldDate, sold_gallons: sold.some((value) => value !== null) ? sold.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null,
    last_delivery: lastDelivery === undefined ? null : { date: lastDelivery.business_date,
      gallons: fuel.deliveries.filter((item) => item.business_date === lastDelivery.business_date).reduce((sum, item) => sum + item.net, 0) } };
}

/** Owners and partners see advances; read once for every location. */
export async function landingAdvances(pool: DatabasePool, sessionId: string, owner: boolean): Promise<PayAdvances | null> {
  return owner ? settle(readPayAdvances(pool, { sessionId })) : null;
}
