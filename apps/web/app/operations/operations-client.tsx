"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TransactionsDay, TransactionsDayPart } from "@bm/database";
import { CashSettingsCard } from "../administration/cash-settings-card";
import { addedFor, categoryName, useCashLabels } from "../cash-labels";
import { ModalDialog } from "../modal-dialog";
import { ApiRequestError, apiGet, loadLargeLimit } from "../module-client-utils";
import { useRefreshSignal } from "../refresh-signal";
import { dayLabel } from "../../lib/pnc-day";
import { businessDayText, categoryOf, dayTodos, dropTotals, entryDetail, entryMoney, entryName, filterEntries, isActive, missesPhoto, moneyText, noFilters, payoutTotals, pncCard, pncSince, showCount, shows, type EbtDaySummary, type Entry, type Filters, type AddedTotal, type Show, type Todo } from "../../lib/transactions-day";
import { PncDayDialog } from "./pnc-days";
import { EntryPanel } from "./transaction-entry";
import { MissingPhotos, NewPayout, NewSafeDrop, type TxContext } from "./transaction-forms";
import { TxBadge, TxIcon, TxPill, useWide } from "./tx-parts";

/**
 * Daily transactions (owner, 19 Dec 2026; canvas "Daily transactions redesign"): the day's totals and what is still to
 * do first, then one list of safe drops and payouts by time. Entries are recorded and changed in panels.
 */
export interface OperationsProps {
  readonly pncSafe?: boolean; readonly dailyBusinessDate: string; readonly lotteryAvailable: boolean; readonly lotteryEnabled: boolean; readonly lotterySettingsVersion: number; readonly canLotterySettings: boolean;
  readonly ebtEnabled: boolean; readonly locationId: string; readonly locationName: string; readonly timezone: string; readonly businessDayCutoff: string; readonly defaultBusinessDate: string; readonly evaluatedAt: string;
  readonly canView: boolean; readonly canCreate: boolean; readonly canEdit: boolean; readonly canCancel: boolean; readonly canViewEvidence: boolean; readonly canUploadEvidence: boolean; readonly canUsePayroll: boolean;
  readonly isEmployee: boolean; readonly membershipId: string; readonly accessMessage: string;
}
export type TxPanel = "" | "safe-drop" | "payout" | "settings";
interface Part<T> { readonly data: T | null; readonly error: string }
const waiting = { data: null, error: "" } as const;
const clock = (iso: string, timezone: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: timezone });
const count = (value: number, one: string, many = `${one}s`) => `${value} ${value === 1 ? one : many}`;

export function OperationsClient({ pncSafe = true, dailyBusinessDate: date, ebtEnabled, locationId, locationName, timezone, businessDayCutoff, defaultBusinessDate, canView, canCreate, canUsePayroll, isEmployee, accessMessage, panel, onPanel, onOpenPnc, onAccess, onCutoff }: OperationsProps & {
  /** Which panel is open; the buttons are in the page heading. */
  readonly panel: TxPanel; readonly onPanel: (panel: TxPanel) => void; readonly onOpenPnc: (day: string) => void; readonly onAccess?: (allowed: boolean) => void;
  /** When a PNC day ends here, once it is known. */
  readonly onCutoff?: (cutoff: string) => void;
}) {
  const endpoint = `/api/v1/locations/${locationId}`, labels = useCashLabels(locationId), signal = useRefreshSignal(), wide = useWide();
  const [drops, setDrops] = useState<Part<TransactionsDay>>(waiting), [payouts, setPayouts] = useState<Part<TransactionsDay>>(waiting), [pnc, setPnc] = useState<Part<TransactionsDay>>(waiting), [ebt, setEbt] = useState<Part<EbtDaySummary>>(waiting);
  const [denied, setDenied] = useState(false), [notice, setNotice] = useState(""), [photoRule, setPhotoRule] = useState(false), [largeLimit, setLargeLimit] = useState(200000n);
  const [filters, setFilters] = useState<Filters>(() => ({ ...noFilters, who: isEmployee ? "me" : "" })), [filtering, setFiltering] = useState(false);
  const [opened, setOpened] = useState<{ readonly kind: Entry["kind"]; readonly id: string } | null>(null), [photos, setPhotos] = useState(false), [fixing, setFixing] = useState(false);
  const generation = useRef(0), seePnc = pncSafe && !isEmployee, seeEbt = ebtEnabled && !isEmployee;

  const refuse = useCallback((error: unknown): boolean => {
    if (!(error instanceof ApiRequestError) || ![401, 403, 404].includes(error.status)) return false;
    generation.current++;
    setDenied(true); setDrops(waiting); setPayouts(waiting); setPnc(waiting); setEbt(waiting); setOpened(null); setPhotos(false); setFixing(false); onPanel(""); onAccess?.(false);
    return true;
  }, [onAccess, onPanel]);

  /** Every part is read on its own: one that fails leaves the others, and its total stays blank. */
  const load = useCallback(async () => {
    if (!canView) return;
    const mine = ++generation.current, live = () => mine === generation.current;
    const part = async <T,>(read: Promise<T>, set: (value: (before: Part<T>) => Part<T>) => void, core: boolean) => {
      try { const data = await read; if (live()) set(() => ({ data, error: "" })); }
      catch (error) { if (!live()) return; if (core && refuse(error)) return; set((before) => ({ data: before.data, error: error instanceof Error && error.message ? error.message : "It could not be loaded." })); }
    };
    const day = (name: TransactionsDayPart) => apiGet<TransactionsDay>(`${endpoint}/transactions-day?business_date=${date}&part=${name}`);
    await Promise.all([part(day("safe_drops"), setDrops, true), part(day("payouts"), setPayouts, true), ...(seePnc ? [part(day("pnc"), setPnc, false)] : []),
      ...(seeEbt ? [part(apiGet<EbtDaySummary>(`${endpoint}/ebt-entries?business_date=${date}`), setEbt, false)] : [])]);
  }, [canView, date, endpoint, refuse, seeEbt, seePnc]);
  // Entries other people make show by themselves: the page checks again every half minute, when it is back on screen and after a save.
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load, signal.tick]);
  useEffect(() => () => { generation.current++; }, []);
  useEffect(() => {
    let live = true;
    void loadLargeLimit(locationId).then((value) => { if (live) setLargeLimit(value); });
    apiGet<{ required?: unknown }>(`${endpoint}/entry-photo-rule`).then((value) => { if (live) setPhotoRule(value.required === true); }, () => undefined);
    return () => { live = false; };
  }, [endpoint, locationId]);

  // The address can open an entry (a notice: ?open=safe_drop:<id>), a filter (?show=photo) or a new entry (#cash-entry, #new-payout).
  useEffect(() => {
    if (!canView) return;
    const read = () => {
      const query = new URLSearchParams(window.location.search), open = /^(safe_drop|payout):([0-9a-f-]{36})$/u.exec(query.get("open") ?? ""), show = query.get("show");
      if (open !== null) setOpened({ kind: open[1] === "payout" ? "payout" : "safe_drop", id: open[2] ?? "" });
      if (shows.includes(show as Show)) setFilters((current) => ({ ...current, show: show as Show }));
    };
    const hash = () => {
      const wanted: TxPanel = window.location.hash === "#cash-entry" ? "safe-drop" : window.location.hash === "#new-payout" ? "payout" : window.location.hash === "#names-and-alerts" && !isEmployee ? "settings" : "";
      if (wanted === "" || wanted !== "settings" && !canCreate) return;
      setFixing(false); onPanel(wanted);
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    };
    const first = window.setTimeout(() => { read(); hash(); }, 0);
    window.addEventListener("hashchange", hash);
    return () => { window.clearTimeout(first); window.removeEventListener("hashchange", hash); };
  }, [canCreate, canView, isEmployee, onPanel]);

  const entries = useMemo(() => [...(drops.data?.entries ?? []), ...(payouts.data?.entries ?? [])].sort((a, b) =>
    (b.occurred_at ?? "").localeCompare(a.occurred_at ?? "") || a.id.localeCompare(b.id)), [drops.data, payouts.data]);
  const names = useMemo(() => new Map([...(drops.data?.people ?? []), ...(payouts.data?.people ?? [])].map((person) => [person.id, person.name])), [drops.data, payouts.data]);
  const authors = useMemo(() => [...new Map(entries.filter((entry) => entry.author_id !== null && !entry.mine).map((entry) => [entry.author_id ?? "", entry.author ?? "Someone"]))].sort((a, b) => a[1].localeCompare(b[1])), [entries]);
  const cutoff = drops.data?.pnc_cutoff ?? payouts.data?.pnc_cutoff, pncCutoff = cutoff ?? "22:00";
  useEffect(() => { if (cutoff !== undefined) onCutoff?.(cutoff); }, [cutoff, onCutoff]);
  const detail = (entry: Entry) => entryDetail(entry, { date, timezone, cutoff: pncCutoff, labels });
  /** An entry made for a virtual employee keeps both names (owner, 31 Dec 2026). */
  const whoOf = (entry: Entry) => entry.for_person ? `For ${entry.for_person} · entered by ${entry.author ?? "someone"}` : entry.author ?? "";
  const searchable = (entry: Entry) => [entryName(entry, labels), entry.category, detail(entry), entry.notes, entry.author, entry.for_person, entryMoney(entry), entry.payee, entry.occurred_at === null ? "" : clock(entry.occurred_at, timezone).replace(/\u202f/gu, " ")].join(" ");

  if (!canView || denied) return <p className="module-message module-message--error" role="alert">{denied ? "You no longer have access to this location’s transactions." : accessMessage}</p>;

  const tx: TxContext = { locationId, endpoint, timezone, businessDayCutoff, pncCutoff, date, today: defaultBusinessDate, labels, isEmployee, photoRule, pncSafe, canUsePayroll, largeLimit, denied: refuse };
  const change = (next: Partial<Filters>) => {
    setFilters((current) => ({ ...current, ...next }));
    if (next.show !== undefined) { const url = new URL(window.location.href); if (next.show === "all") url.searchParams.delete("show"); else url.searchParams.set("show", next.show); window.history.replaceState(null, "", url); }
  };
  const clear = () => change({ ...noFilters, who: isEmployee ? filters.who : "" });
  const close = () => {
    setOpened(null);
    const url = new URL(window.location.href);
    if (url.searchParams.has("open")) { url.searchParams.delete("open"); window.history.replaceState(null, "", url); }
  };
  const saved = (text: string) => { onPanel(""); setNotice(text); void load(); };

  const shown = filterEntries(entries, filters, searchable), all = showCount(entries, "all"), both = drops.data !== null && payouts.data !== null;
  const settled = (part: Part<unknown>) => part.data !== null || part.error !== "", loading = !settled(drops) || !settled(payouts);
  const dropSum = dropTotals(entries, labels), payoutSum = payoutTotals(entries, labels, ebt.data?.total_cents ?? 0), pncDay = pnc.data?.pnc ?? null;
  const own = entries.filter((entry) => entry.mine), bare = entries.filter(missesPhoto);
  const todos = both ? dayTodos({ entries, ebt: ebt.data, pnc: pncDay, labels, clock: new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: timezone }) }) : [];
  const missing = [...(drops.error ? ["safe drops"] : []), ...(payouts.error ? ["payouts"] : []), ...(pnc.error ? ["the PNC report"] : []), ...(ebt.error ? ["EBT"] : [])];
  // Every part that failed still shows what it read before (a refresh that failed), so nothing on the page is blank.
  const stale = [drops, payouts, pnc, ebt].every((part: Part<unknown>) => part.error === "" || part.data !== null);
  const chips = (text: Readonly<Record<Show, string>>) => shows.map((show) => <button key={show} type="button" className="tx-chip" aria-pressed={filters.show === show} onClick={() => change({ show })}>{text[show]} {showCount(entries, show)}</button>);
  const chipNames = { all: "All", drops: "Safe drops", payouts: "Payouts", photo: "No photo", cancelled: "Cancelled" } as const;
  const who = (id: string) => <select id={id} value={filters.who} onChange={(event) => change({ who: event.target.value })}><option value="">Everyone</option><option value="me">Only mine</option>{authors.map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select>;

  const choices = (kind: "safe_drop" | "payout", standard: readonly string[]) => [...standard, ...addedFor(labels, kind).map((item) => item.key),
    ...entries.filter((entry) => entry.kind === kind).map(categoryOf).filter((key): key is string => key?.startsWith("cat:") === true)].filter((key, at, all) => all.indexOf(key) === at);
  const options = (kind: "safe_drop" | "payout", standard: readonly string[]) => choices(kind, standard).map((key) => <option key={key} value={key}>{categoryName(labels, key)}</option>);
  const which = (id: string) => <select id={id} value={filters.category} onChange={(event) => change({ category: event.target.value })}><option value="">All categories</option>
    <optgroup label="Safe drops">{options("safe_drop", [...(pncSafe ? ["PNC Safe"] : []), "Reg Safe", "Liquid Cash"])}</optgroup><optgroup label="Payouts">{options("payout", ["Vendor", "Payroll", "Owner Expense"])}</optgroup></select>;

  const act = (todo: Todo) => {
    const link = (extra: string) => `/operations?location=${locationId}&date=${date}&module=${extra}`;
    return todo.kind === "photos" ? <button type="button" className="tx-link" onClick={() => setPhotos(true)} aria-label={`Show: ${todo.title}`}>{todo.action}</button>
      : todo.kind === "pnc-fix" ? <button type="button" className="tx-link" onClick={() => setFixing(true)} aria-label={`Fix: ${todo.title}`}>{todo.action}</button>
      : <a className="tx-link" aria-label={`${todo.action}: ${todo.title}`} href={todo.kind === "ebt" ? link("ebt") : todo.kind === "pnc-total" ? `${link("pnc")}&receipt=${pncDay?.waiting_receipt_id ?? ""}` : link("pnc")}>{todo.action}</a>;
  };
  /** A category's line opens its entries of this day on the Categories page (owner, 31 Dec 2026). */
  const see = (key: string, name: string) => <a className="tx-lines__open" href={`/categories?location=${locationId}&category=${encodeURIComponent(key)}&period=pick&from=${date}&through=${date}`}>{name}</a>;
  const addedLines = (items: readonly AddedTotal[]) => items.map((item) => <div key={item.key}><dt>{see(item.key, item.name)}</dt><dd>{moneyText(item.cents)}</dd></div>);
  const failed = (name: string, part: Part<unknown>): ReactNode => part.error !== "" && part.data === null ? <><strong className="tx-figure">—</strong><p className="tx-small">{name} didn’t load. The total stays blank until it does.</p></> : null;

  return <div className="tx-page">
    {notice !== "" && <p className="module-message module-message--success" role="status">{notice}</p>}
    {accessMessage !== "" && <p className="module-message module-message--idle">{accessMessage}</p>}
    {missing.length > 0 && <section className="tx-card tx-state" role="alert"><span><TxPill tone="bad">Couldn’t load</TxPill></span><strong>{`${missing.join(" and ").replace(/^./u, (first) => first.toUpperCase())} didn’t load`}</strong>
      <p>{stale ? "What you see is from the last time it loaded." : drops.error && payouts.error ? "Nothing can be shown for this day until it loads." : "Everything else is shown. Its total is left blank, not $0.00, until it loads."}</p><button type="button" className="module-button module-button--secondary" onClick={() => void load()}>Try again</button></section>}

    {isEmployee ? (() => {
      // Owner, 20 Dec 2026: the day's total for everyone, with the employee's own share under it. Every amount in it is
      // already on the "Everyone" list; private employee payments have no amount here and are only counted as not shown.
      const today = date === defaultBusinessDate, mineDrops = dropTotals(own, labels), minePay = payoutTotals(own, labels); // private payments: counted, never added
      const line = (cents: bigint) => <dl className="tx-lines"><div><dt>Mine</dt><dd>{moneyText(cents)}</dd></div></dl>;
      return <div className="tx-cards tx-cards--two" aria-label="Totals">
        <section className="tx-card" aria-label="Safe drops"><span className="tx-small">{today ? "Safe drops today" : "Safe drops"}</span>
          {failed("Safe drops", drops) ?? <><strong className="tx-figure">{drops.data === null ? "…" : moneyText(dropSum.total)}</strong>{drops.data !== null && <><span className="tx-small">{count(dropSum.count, "entry", "entries")}</span>{line(mineDrops.total)}</>}</>}</section>
        <section className="tx-card" aria-label="Payouts"><span className="tx-small">{today ? "Payouts today" : "Payouts"}</span>
          {failed("Payouts", payouts) ?? <><strong className="tx-figure">{payouts.data === null ? "…" : moneyText(payoutSum.recorded)}</strong>{payouts.data !== null && <><span className="tx-small">{count(payoutSum.count, "entry", "entries")}{payoutSum.hidden > 0 ? `, ${payoutSum.hidden} private` : ""}</span>{line(minePay.total)}</>}</>}</section>
      </div>; })()
 : <div className={`tx-cards${seePnc && pncDay !== null ? "" : " tx-cards--three"}`}>
      <section className="tx-card" aria-label="Safe drops"><div className="tx-row"><h2>Safe drops</h2><span className="tx-small">{drops.data === null ? "" : count(dropSum.count, "entry", "entries")}</span></div>
        {failed("Safe drops", drops) ?? <><strong className="tx-figure">{drops.data === null ? "…" : moneyText(dropSum.total)}</strong>
          <dl className="tx-lines">{pncSafe && <div><dt>{see("PNC Safe", labels.pnc_safe)}</dt><dd>{moneyText(dropSum.pnc)}</dd></div>}<div><dt>{see("Reg Safe", labels.reg_safe)}</dt><dd>{moneyText(dropSum.regular)}</dd></div><div><dt>{see("Liquid Cash", labels.liquid_cash)}</dt><dd>{moneyText(dropSum.liquid)}</dd></div>{addedLines(dropSum.added)}</dl></>}</section>
      <section className="tx-card" aria-label="Payouts"><div className="tx-row"><h2>Payouts</h2><span className="tx-small">{payouts.data === null ? "" : seeEbt ? `${payoutSum.count} + EBT` : count(payoutSum.count, "entry", "entries")}</span></div>
        {failed("Payouts", payouts) ?? (seeEbt && ebt.data === null && ebt.error !== "" ? failed("EBT", ebt) : <><strong className="tx-figure">{payouts.data === null || seeEbt && ebt.data === null ? "…" : moneyText(payoutSum.total)}</strong>
          <dl className="tx-lines"><div><dt>Cash</dt><dd>{moneyText(payoutSum.cash)}</dd></div><div><dt>Check</dt><dd>{moneyText(payoutSum.check)}</dd></div>{seeEbt && <div><dt>EBT</dt><dd>{moneyText(BigInt(ebt.data?.total_cents ?? 0))}</dd></div>}{addedLines(payoutSum.added)}</dl></>)}
        {payoutSum.hidden > 0 && <p className="tx-small">{count(payoutSum.hidden, "private payment")} not shown</p>}</section>
      {seePnc && pncDay !== null && (() => { const card = pncCard(pncDay); return <section className="tx-card" aria-label="PNC report"><div className="tx-row"><h2>PNC report · {dayLabel(pncDay.date)}</h2><TxPill tone={card.tone === "wait" ? "accent" : card.tone}>{card.tag}</TxPill></div>
        {card.figure === null ? <p className="tx-small">{card.note}</p> : <div className="tx-row"><strong className={`tx-figure tx-figure--${card.tone}`}>{card.figure}</strong><span className="tx-small">{card.note}</span></div>}
        <dl className="tx-lines">{pncDay.receipt_cents !== null && <div><dt>Receipt</dt><dd>{moneyText(BigInt(pncDay.receipt_cents))}</dd></div>}<div><dt>PNC drops since {pncSince(pncDay.date, pncDay.cutoff)}</dt><dd>{moneyText(BigInt(pncDay.drops_cents))}</dd></div></dl>
        <a className="tx-link" href={`/operations?location=${locationId}&date=${date}&module=pnc&day=${pncDay.date}`} data-keeps-forms="" onClick={(event) => { if (event.ctrlKey || event.metaKey || event.shiftKey) return; event.preventDefault(); onOpenPnc(pncDay.date); }}>Open PNC report</a></section>; })()}
      <section className="tx-card" aria-label="Still to do"><div className="tx-row"><h2>Still to do</h2>{!loading && <TxPill tone={todos.length === 0 ? "ok" : "warn"}>{todos.length === 0 ? "All done" : todos.length}</TxPill>}</div>
        {todos.length === 0 ? <p className="tx-small">{loading ? "Checking the day…" : missing.length > 0 ? "Part of the day didn’t load, so this may not be all." : "Nothing is left to do for this day."}</p>
          : <ul className="tx-todo">{todos.map((todo) => <li key={todo.kind}><span><strong>{todo.title}</strong><small>{todo.note}</small></span>{act(todo)}</li>)}</ul>}</section>
    </div>}

    {isEmployee ? <div className="tx-chips" role="group" aria-label="Whose entries">
      <button type="button" className="tx-chip" aria-pressed={filters.who === "me" && filters.show !== "cancelled"} onClick={() => change({ who: "me", show: "all" })}>Only mine</button>
      <button type="button" className="tx-chip" aria-pressed={filters.who === "" && filters.show !== "cancelled"} onClick={() => change({ who: "", show: "all" })}>{date === defaultBusinessDate ? "Everyone today" : "Everyone"}</button>
      {showCount(own, "cancelled") > 0 && <button type="button" className="tx-chip" aria-pressed={filters.show === "cancelled"} onClick={() => change({ who: "me", show: "cancelled" })}>Cancelled {showCount(own, "cancelled")}</button>}</div>
      : !loading && entries.length === 0 ? null : wide ? <div className="tx-filters"><div className="tx-chips" role="group" aria-label="Show">{chips(chipNames)}</div>
        <div className="tx-find"><label className="visually-hidden" htmlFor="tx-who">Recorded by</label>{who("tx-who")}
          <label className="tx-search"><TxIcon name="search" size={17} /><span className="visually-hidden">Search entries</span><input type="search" value={filters.text} placeholder="Vendor, invoice, note, amount" onChange={(event) => change({ text: event.target.value })} /></label></div></div>
      : <div className="tx-row tx-filters"><h2>{filters.show === "all" && filters.who === "" && filters.category === "" && filters.text.trim() === "" ? `${count(all, "entry", "entries")}, newest first` : `${shown.length} of ${count(entries.length, "entry", "entries")}`}</h2>
        <button type="button" className="module-button module-button--secondary" onClick={() => setFiltering(true)}><TxIcon name="search" />Filter</button></div>}

    {loading ? <p className="field-note" role="status">Loading the day…</p>
      : shown.length > 0 ? wide ? entryTable(shown) : entryList(shown)
      : filters.text.trim() !== "" ? <section className="tx-card tx-state"><span><TxPill>No match</TxPill></span><strong>No entries match “{filters.text.trim()}”</strong><p>The search covers {all === 1 ? "the 1 entry" : `all ${all} entries`} of {dayLabel(date)}.</p><button type="button" className="module-button module-button--secondary" onClick={() => change({ text: "" })}>Clear search</button></section>
      : entries.length > 0 && both ? <section className="tx-card tx-state"><span><TxPill>No match</TxPill></span><strong>{isEmployee && filters.who === "me" ? `You have recorded nothing on ${dayLabel(date)} yet` : "No entries like that on this day"}</strong><p>{count(all, "entry", "entries")} on {dayLabel(date)} in all.</p>
        <button type="button" className="module-button module-button--secondary" onClick={() => isEmployee ? change({ who: "", show: "all" }) : clear()}>Show everyone’s entries</button></section>
      : both ? <section className="tx-card tx-state"><span><TxPill>Nothing recorded</TxPill></span><strong>No safe drops or payouts on {dayLabel(date)} yet</strong><p>Totals show $0.00. Entries made by anyone at this store appear here within a minute.</p>
        {canCreate && <button type="button" className="module-button" onClick={() => onPanel("safe-drop")}><TxIcon name="plus" />Add a safe drop</button>}</section> : null}

    {isEmployee ? <p className="tx-small">You can change or cancel your own entries for 36 hours after you save them.{pncSafe ? " If you change one to PNC, you choose the PNC report day too." : ""}{/^00:00/u.test(businessDayCutoff) ? "" : ` ${businessDayText(businessDayCutoff, null)}`}</p>
      : <p className="tx-small">{seeEbt && ebt.data !== null && ebt.data.total_cents > 0 ? `EBT of ${moneyText(BigInt(ebt.data.total_cents))} is entered on the EBT tab and added to Payouts${wide ? ` above: ${moneyText(payoutSum.recorded)} + ${moneyText(BigInt(ebt.data.total_cents))} = ${moneyText(payoutSum.total)}` : ""}. ` : ""}{wide ? "" : businessDayText(businessDayCutoff, null).replace("Business day runs", "Business day:")}</p>}

    {panel === "safe-drop" && canCreate && <NewSafeDrop tx={tx} onSaved={saved} onClose={() => onPanel("")} />}
    {panel === "payout" && canCreate && <NewPayout tx={tx} onSaved={saved} onClose={() => onPanel("")} />}
    {panel === "settings" && !isEmployee && <ModalDialog panel="screen" title="Names and alerts" onClose={() => onPanel("")}><CashSettingsCard panel locationId={locationId} locationName={locationName} /></ModalDialog>}
    {opened !== null && <EntryPanel key={opened.id} tx={tx} kind={opened.kind} id={opened.id} row={entries.find((entry) => entry.id === opened.id)} names={names} onChanged={() => void load()} onClose={close} />}
    {photos && <MissingPhotos tx={tx} entries={bare} onSaved={() => void load()} onClose={() => setPhotos(false)} />}
    {fixing && pncDay !== null && <PncDayDialog base={endpoint} date={pncDay.date} timezone={timezone} cutoff={pncDay.cutoff} onClose={() => setFixing(false)} onChanged={() => void load()} onSaved={async (text) => { setNotice(text); await load(); }} />}
    {filtering && <ModalDialog panel="screen" title="Filter entries" onClose={() => setFiltering(false)}><div className="tx-form">
      <label className="form-field">Search<input type="search" value={filters.text} placeholder="Vendor, invoice, note, amount" onChange={(event) => change({ text: event.target.value })} /></label>
      <div className="form-field"><span>Show</span><div className="tx-chips" role="group" aria-label="Show">{chips(chipNames)}</div></div>
      <div className="form-field"><label htmlFor="tx-category-phone">Category</label>{which("tx-category-phone")}</div>
      <div className="form-field"><label htmlFor="tx-who-phone">Recorded by</label>{who("tx-who-phone")}</div>
      <div className="tx-foot"><button type="button" className="module-button" onClick={() => setFiltering(false)}>Show {count(shown.length, "entry", "entries")}</button><button type="button" className="module-button module-button--secondary" onClick={clear}>Clear</button></div></div></ModalDialog>}
  </div>;

  function entryList(items: readonly Entry[]) {
    return <ul className="tx-list" aria-label="Entries">{items.map((entry) => { const line = detail(entry), struck = isActive(entry) ? "" : " tx-struck"; return <li key={entry.id}><button type="button" onClick={() => setOpened({ kind: entry.kind, id: entry.id })}><TxBadge kind={entry.kind} />
      <span className="tx-list__text"><span className="tx-row"><strong className={struck}>{entryName(entry, labels)}</strong><strong className={`tx-money${struck}`}>{entry.kind === "payout" && entry.amount !== null ? "−" : ""}{entryMoney(entry)}</strong></span>
        <small>{[entry.occurred_at === null ? "" : clock(entry.occurred_at, timezone), whoOf(entry), line].filter(Boolean).join(" · ")}</small>
        {(missesPhoto(entry) || isActive(entry) && entry.pnc_day !== null && entry.pnc_day !== date) && <span className="tx-tags">{missesPhoto(entry) && <TxPill tone="warn">No photo</TxPill>}{isActive(entry) && entry.pnc_day !== null && entry.pnc_day !== date && <TxPill tone="accent">PNC day {dayLabel(entry.pnc_day)}</TxPill>}</span>}</span></button></li>; })}</ul>;
  }
  function entryTable(items: readonly Entry[]) {
    const cancelled = filters.show === "cancelled";
    return <div className="tx-table"><table><caption className="visually-hidden">Safe drops and payouts on {dayLabel(date)}, newest first</caption>
      <thead><tr><th scope="col">Time</th><th scope="col">Entry</th><th scope="col">Details</th><th scope="col">Recorded by</th><th scope="col">Photo</th>{pncSafe && <th scope="col">PNC report day</th>}<th scope="col" className="tx-right">Safe drop</th><th scope="col" className="tx-right">Paid out</th></tr></thead>
      <tbody>{items.map((entry) => { const line = detail(entry), struck = isActive(entry) ? "" : " tx-struck", amount = <strong className={`tx-money${struck}`}>{entryMoney(entry)}</strong>; return <tr key={entry.id} onClick={(event) => { if (!(event.target instanceof Element && event.target.closest("button, a"))) setOpened({ kind: entry.kind, id: entry.id }); }}>
        <td className="tx-quiet">{entry.occurred_at === null ? "—" : clock(entry.occurred_at, timezone)}</td>
        <th scope="row"><button type="button" className="tx-open" onClick={() => setOpened({ kind: entry.kind, id: entry.id })}><TxBadge kind={entry.kind} /><span className={struck}>{entryName(entry, labels)}</span></button></th>
        <td className="tx-quiet">{line || "No note"}</td><td>{whoOf(entry) || "—"}</td>
        <td>{entry.evidence_ids === null ? <span className="tx-quiet">—</span> : entry.evidence_ids.length > 0 ? <TxPill tone="ok">Photo</TxPill> : isActive(entry) ? <TxPill tone="warn">No photo</TxPill> : <span className="tx-quiet">None</span>}</td>
        {pncSafe && <td className={entry.pnc_day !== null && entry.pnc_day !== date && isActive(entry) ? "tx-moved" : "tx-quiet"}>{entry.kind === "payout" ? "—" : entry.pnc_day === null || !isActive(entry) ? "Not on PNC" : dayLabel(entry.pnc_day)}</td>}
        <td className="tx-right">{entry.kind === "safe_drop" ? amount : null}</td><td className="tx-right">{entry.kind === "payout" ? amount : null}</td></tr>; })}</tbody>
      <tfoot><tr><th scope="row">{cancelled ? "Cancelled" : "Total"}</th><td colSpan={pncSafe ? 5 : 4}>{count(items.length, "entry", "entries")}{cancelled ? ", not in any total" : ""}</td>
        <td className="tx-right">{cancelled ? "—" : moneyText(dropTotals(items, labels).total)}</td><td className="tx-right">{cancelled ? "—" : moneyText(payoutTotals(items, labels).recorded)}</td></tr></tfoot></table></div>;
  }
}
