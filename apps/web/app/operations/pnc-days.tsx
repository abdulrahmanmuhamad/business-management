"use client";

import { ForPerson, forQuery, useShiftPeople } from "../virtual/auto-clock";
import { KeptNotice, hasKept, useKeptForm, usePendingFinalization, finalizationUnconfirmed } from "../form-session";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import { preparePhotoForUpload } from "../photo-upload";
import { cameraLabelClick } from "../in-page-camera";
import { SmallPhoto } from "../small-photo";
import { apiGet, apiSend, intentFor, ApiRequestError, idempotencyKey, sha256Hex, type ApiRecord } from "../module-client-utils";
import { categoryName, useCashLabels } from "../cash-labels";
import { useRefreshSignal } from "../refresh-signal";
import { PncDayQuestionFor } from "./pnc-day-question";
import { PncNotUsedPanel, storeToday, undoNotUsed } from "./pnc-not-used";
import { TxPill } from "./tx-parts";
import { csvPlain, csvText } from "../../lib/csv-text";

/**
 * PNC (owner, 14 Nov 2026): every PNC day compares the closing receipt with the PNC Safe drops entered from 10:00 PM
 * the night before to 10:00 PM. A receipt photo is read and saved automatically, matching or not. Managers and owners
 * see every day of a month, the month-to-date totals, and a details pop-up where they write the reason for a
 * difference. After two photos that can't be read, the uploader sends one to the managers, who type the total.
 */
type ReceiptState = "reading" | "saved" | "unreadable" | "sent" | "duplicate" | "replaced";
interface Receipt {
  readonly id: string; readonly version: number; readonly state: ReceiptState; readonly problem: string | null;
  readonly receipt_date: string | null; readonly chosen_date?: string | null; readonly report_number: string | null; readonly total_cents: number | null;
  readonly period_source?: "printed" | "typed" | "picked_day" | null;
  readonly cashiers: readonly { readonly name: string; readonly cents: number }[]; /** Marked "Didn't use PNC" (20 Dec 2026): $0.00, without a photo. */
  readonly not_used: boolean; readonly evidence_id: string | null;
  readonly period_started?: string | null; readonly period_ended?: string | null; readonly matches?: boolean | null;
  readonly drops_cents?: number | null; readonly difference_cents?: number | null;
  readonly submitted_by: string; readonly submitted_at: string; readonly typed_by: string | null; readonly sent_at: string | null;
  readonly unreadable_tries?: number; readonly can_send?: boolean; readonly can_type?: boolean;
}
type Status = "open" | "matched" | "difference" | "explained" | "no_receipt";
interface Day {
  readonly date: string; readonly drops_cents: number; readonly drop_count: number;
  readonly receipt: { readonly id: string; readonly total_cents: number; readonly report_number: string | null; readonly typed: boolean; readonly not_used: boolean } | null;
  readonly difference_cents: number | null; readonly reason: { readonly text: string; readonly by: string; readonly version: number; readonly earlier?: boolean } | null;
  readonly status: Status;
}
export interface PncMonthData {
  readonly month: string; readonly today: string; readonly manage: boolean; readonly owner: boolean; readonly can_upload: boolean;
  readonly setup: boolean; readonly cutoff: string; readonly days: readonly Day[]; readonly waiting: readonly Receipt[]; readonly mine: readonly Receipt[];
}
interface Cause {
  readonly id: string; readonly why: "other_type" | "other_day" | "extra" | "twice"; readonly category: string; readonly cents: number; readonly at: string;
  readonly business_date: string; readonly pnc_day: string | null; readonly person: string;
}
interface DayDetail {
  /** The exact inputs of the day's difference (migration 213); a reason is saved against it. */
  readonly comparison: string;
  readonly date: string; readonly today: string; readonly starts_at: string; readonly ends_at: string; readonly receipt: Receipt | null;
  readonly drops_cents: number; readonly difference_cents: number | null;
  readonly drops: readonly { readonly id: string; readonly business_date: string; readonly at: string; readonly cents: number; readonly person: string;
    /** Changed to PNC, or to this PNC day, after it was recorded (19 Dec 2026). */
    readonly change: { readonly was: string; readonly was_pnc_day: string | null; readonly by: string; readonly at: string } | null }[];
  readonly likely: readonly Cause[];
  readonly total_changes: readonly { readonly before_cents: number; readonly total_cents: number; readonly by: string; readonly at: string }[];
  /** Cash reconciliation (16 Nov 2026): weekend money and transfers that joined PNC on this day. */
  readonly additions?: readonly { readonly kind: string; readonly cents: number; readonly label: string; readonly by: string; readonly at: string }[];
  readonly people: readonly { readonly person: string; readonly printed_name: string | null; readonly receipt_cents: number | null; readonly drops_cents: number }[];
  readonly cashiers_read: boolean;
  readonly reason: { readonly text: string; readonly by: string; readonly at: string; readonly version: number; readonly earlier?: boolean } | null;
  readonly earlier: readonly Receipt[]; readonly can_write: boolean;
}

export const pncMoney = (cents: number) => `$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Receipt minus drops, with a sign: "−$40.00", "+$20.00", "$0.00" (owner, 22 Nov 2026; FIN-01). */
export const pncDifference = (cents: number) => cents === 0 ? "$0.00" : `${cents < 0 ? "−" : "+"}${pncMoney(cents)}`;
const dayName = (date: string, options: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric" }) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { ...options, timeZone: "UTC" });
const longDay = (date: string) => dayName(date, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
const clock = (cutoff: string) => { const [h = 22, m = 0] = cutoff.split(":").map(Number); return new Date(Date.UTC(2000, 0, 1, h, m)).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" }); };
const at = (iso: string, timezone: string) => new Date(iso).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: timezone });
const monthOf = (date: string) => date.slice(0, 7);
const shiftMonth = (month: string, delta: number) => { const d = new Date(`${month}-15T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + delta); return d.toISOString().slice(0, 7); };
const monthName = (month: string) => new Date(`${month}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const photoUrl = (evidenceId: string) => `/api/v1/evidence/${evidenceId}/download?view=1`;
// A dropped connection shows as "Failed to fetch" (Chrome) or "Load failed" (Safari): say what it means.
const errorText = (error: unknown) => error instanceof TypeError ? "The connection dropped while sending. Check the signal and try again."
  : error instanceof Error && error.message ? error.message : "Something went wrong. Try again.";
export function parsePncCents(text: string): number | undefined {
  const value = text.replace(/[$,\s]/gu, "");
  if (!/^\d{1,9}(\.\d{1,2})?$/u.test(value)) return undefined;
  return Math.round(Number(value) * 100);
}
const problemText: Record<string, string> = {
  unreadable: "We couldn't read the receipt. Take the photo again flat, in good light, with the whole receipt in the picture.",
  other_site: "This receipt is from a different site, not this station's PNC safe.",
  other_safe: "The safe serial on this receipt doesn't match this station's PNC safe.",
  not_cutoff: "This receipt doesn't cover 10:00 PM to 10:00 PM. Use the daily closing report.",
  future: "This receipt's day isn't over yet.",
  setup: "The PNC setup changed while this photo was being read. Take the photo again.",
  other_day: "This receipt is for a different day than the one you picked.",
  slow: "The receipt reader didn't answer. Try again in a minute, or a manager can type the total from the photo.",
  period_unread: "The total was read, but not the receipt's printed period, so it isn't filed for a day yet. A manager checks the day and total on the photo and saves them."
};
const stateText = (receipt: Receipt): string => {
  if (receipt.not_used) return `${dayName(receipt.receipt_date ?? "")} · ${receipt.state === "saved" ? "PNC not used, saved as $0.00" : "marked not used, no longer counted"}`;
  switch (receipt.state) {
    case "reading": return "Reading the receipt…";
    case "saved": return `Saved for ${dayName(receipt.receipt_date ?? "")}${receipt.total_cents === null ? "" : ` · ${pncMoney(receipt.total_cents)}`}${receipt.report_number ? ` · ${receipt.report_number}` : ""}${receipt.typed_by ? ` · total typed by ${receipt.typed_by}` : ""}${receipt.period_source === "picked_day" ? " · day picked by the uploader (period not read)" : ""}${receipt.matches === true ? " · matches the drops" : receipt.matches === false ? " · doesn't match the drops" : ""}`;
    case "duplicate": return `Not used: ${dayName(receipt.receipt_date ?? "")} already has a receipt`;
    case "replaced": return `Replaced by a newer receipt for ${dayName(receipt.receipt_date ?? "")}`;
    case "sent": return "Sent to the managers to type the total";
    default: return receipt.problem === "slow" ? "The reader didn't answer" : receipt.problem === "period_unread" ? "Period not read: a manager confirms the day" : receipt.problem === "other_day" ? `Shows ${dayName(receipt.receipt_date ?? "")}, not ${dayName(receipt.chosen_date ?? "")}` : "Couldn't be read";
  }
};

/** Month-to-date totals over the days that have a receipt. */
export function pncMonthTotals(days: readonly Day[]) {
  const withReceipt = days.filter((day) => day.receipt !== null);
  const receipts = withReceipt.reduce((sum, day) => sum + (day.receipt?.total_cents ?? 0), 0);
  const drops = withReceipt.reduce((sum, day) => sum + day.drops_cents, 0);
  const count = (status: Status) => days.filter((day) => day.status === status).length;
  return { receipts, drops, difference: receipts - drops, days: withReceipt.length, matched: count("matched"),
    difference_days: count("difference"), explained: count("explained"), missing: count("no_receipt") };
}

function statusBadge(day: Day, cutoff: string) {
  if (day.status === "open") return <span className="pnc-badge pnc-badge--open">Open until {clock(cutoff)}</span>;
  if (day.status === "no_receipt") return <span className="pnc-badge pnc-badge--missing">No receipt</span>;
  if (day.status === "matched") return <span className="pnc-badge pnc-badge--ok">Matched</span>;
  return <span className={`pnc-badge ${day.status === "difference" ? "pnc-badge--bad" : "pnc-badge--explained"}`}>{pncDifference(day.difference_cents ?? 0)}</span>;
}
const statusWord: Record<Status, string> = { open: "Open", matched: "Matched", difference: "Needs a reason", explained: "Explained", no_receipt: "No receipt" };

export function pncMonthCsv(data: PncMonthData): string {
  const dollars = (cents: number | null | undefined) => cents === null || cents === undefined ? "" : (cents / 100).toFixed(2);
  const lines = [["Day", "Report", "Receipt", "PNC Safe drops", "Difference (receipt − drops)", "Status", "Reason"].join(",")];
  for (const day of [...data.days].reverse()) {
    lines.push([csvPlain(day.date), csvText(day.receipt?.not_used === true ? "Not used" : day.receipt?.report_number ?? ""), csvPlain(dollars(day.receipt?.total_cents)), csvPlain(dollars(day.drops_cents)),
      csvPlain(dollars(day.difference_cents)), csvText(statusWord[day.status]), csvText(day.reason?.text ?? "")].join(","));
  }
  const totals = pncMonthTotals(data.days);
  lines.push(["Month to date", "", dollars(totals.receipts), dollars(totals.drops), dollars(totals.difference), "", ""].join(","));
  return lines.join("\n");
}

export function PncDays({ locationId, timezone, receiptDay = "" }: { readonly locationId: string; readonly timezone: string;
  /** Opens with the receipt form, for this day (from a PNC day's "Add receipt photo"). */ readonly receiptDay?: string }) {
  const base = `/api/v1/locations/${locationId}`;
  const [month, setMonth] = useState(() => new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit" }).format(new Date()).slice(0, 7));
  const [data, setData] = useState<PncMonthData | null>(null), [failed, setFailed] = useState<string | null>(null);
  const [uploading, setUploading] = useState(receiptDay !== ""), [open, setOpen] = useState<string | null>(null), [typing, setTyping] = useState<Receipt | null>(null);
  const [message, setMessage] = useState<string | null>(null), [unused, setUnused] = useState<{ readonly day?: string } | null>(null);
  const ticket = useRef(0);
  const load = useCallback(async (value: string) => {
    const mine = ++ticket.current;
    try { const next = await apiGet<PncMonthData>(`${base}/pnc-days?month=${value}`); if (mine === ticket.current) { setData(next); setFailed(null); } }
    catch (error) { if (mine === ticket.current) setFailed(errorText(error)); }
  }, [base]);
  useEffect(() => { const first = window.setTimeout(() => void load(month), 0); return () => window.clearTimeout(first); }, [load, month]);
  // A notice opens the PNC page with ?receipt=: open that day, or the receipt that needs its total.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("receipt");
    if (!id || !/^[0-9a-f-]{36}$/u.test(id)) return;
    void apiGet<Receipt>(`${base}/pnc-receipts/${id}`).then((receipt) => {
      if (receipt.state === "saved" && receipt.receipt_date) { setMonth(monthOf(receipt.receipt_date)); setOpen(receipt.receipt_date); }
      else if (receipt.can_type) setTyping(receipt);
    }).catch(() => undefined);
  }, [base]);
  async function saved(text: string) { setMessage(text); setTyping(null); await load(month); }
  const [undoing, setUndoing] = useState(false);
  async function undo(receipt: Receipt) {
    setUndoing(true); setMessage(null);
    try { await undoNotUsed(base, receipt); setMessage(`Undone. ${dayName(receipt.receipt_date ?? "")} has no receipt again.`); } catch (error) { setMessage(errorText(error)); }
    await load(month); setUndoing(false);
  }
  // While one of your uploads is still being read, check again every 5 seconds.
  const reading = data?.mine.some((receipt) => receipt.state === "reading") ?? false;
  useEffect(() => {
    if (!reading) return;
    const again = window.setTimeout(() => void load(month), 5000);
    return () => window.clearTimeout(again);
  }, [reading, data, load, month]);

  if (failed !== null && data === null) return <p className="module-message module-message--error" role="alert">{failed}</p>;
  if (data === null) return <p className="field-note">Loading PNC…</p>;
  const totals = pncMonthTotals(data.days);
  const download = () => {
    const url = URL.createObjectURL(new Blob([pncMonthCsv(data)], { type: "text/csv" }));
    const link = document.createElement("a"); link.href = url; link.download = `pnc-${data.month}.csv`; link.click(); URL.revokeObjectURL(url);
  };
  return <section className="pnc-days module-stack" aria-label="PNC">
    <div className="pnc-days__head">
      <div><h2>PNC</h2><p className="field-note">Each PNC day runs from {clock(data.cutoff)} the night before to {clock(data.cutoff)} ({timezone} time; the starting {clock(data.cutoff)} is included, the ending one starts the next PNC day). Only PNC Safe drops count. Difference = receipt total − PNC Safe drops. A PNC day is not a business day.</p></div>
      {data.can_upload && <div className="pnc-days__add">
        {!uploading && <button type="button" className="module-button" onClick={() => { setUploading(true); setMessage(null); }}>Add receipt photo</button>}
        <button type="button" className="module-button module-button--secondary" onClick={() => { setUnused({}); setMessage(null); }}>Didn’t use PNC</button></div>}
    </div>
    {!data.setup && <p className="module-message" role="status">The PNC safe isn&apos;t set up yet. {data.owner
      ? <a className="text-link" href={`/settings?location=${locationId}#pnc-source`}>Set the Site Name and safe serial</a>
      : "Ask the owner to set the Site Name and safe serial."}</p>}
    {data.setup && !data.can_upload && !data.manage && <p className="field-note">You can add the PNC receipt during your shift that sends the PNC report.</p>}
    {message && <p className="module-message" role="status">{message}</p>}
    {uploading && data.can_upload && <PncUpload base={base} startDay={receiptDay} manage={data.manage} today={data.today} cutoff={data.cutoff} timezone={timezone} onClose={() => setUploading(false)} onDone={() => void load(month)} onType={setTyping} onNotUsed={(day) => setUnused({ day })} />}
    {data.waiting.length > 0 && <section className="module-card pnc-waiting" aria-label="Receipts waiting for a total">
      <h3>Receipts waiting for a total</h3>
      {data.waiting.map((receipt) => <div key={receipt.id} className="pnc-waiting__row">
        <span><strong>Sent by {receipt.submitted_by}</strong><small>{receipt.sent_at ? at(receipt.sent_at, timezone) : ""} · photo couldn&apos;t be read</small></span>
        <button type="button" className="module-button module-button--secondary" onClick={() => setTyping(receipt)}>Type the total</button>
      </div>)}
    </section>}
    {data.manage && <>
      <div className="pnc-days__month">
        <button type="button" className="module-button module-button--secondary" aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))}>‹</button>
        <strong>{monthName(month)}</strong>
        <button type="button" className="module-button module-button--secondary" aria-label="Next month" disabled={month >= monthOf(data.today)} onClick={() => setMonth(shiftMonth(month, 1))}>›</button>
      </div>
      <div className="pnc-stats" aria-label={`${monthName(month)} so far`}>
        <div><span>Receipts{month === monthOf(data.today) ? ", month so far" : ""}</span><strong>{pncMoney(totals.receipts)}</strong></div>
        <div><span>PNC Safe drops, same days</span><strong>{pncMoney(totals.drops)}</strong></div>
        <div className={totals.difference === 0 ? "" : "pnc-stats__bad"}><span>Month difference</span><strong>{pncDifference(totals.difference)}</strong></div>
        <div><span>Days</span><strong className="pnc-stats__days">{totals.matched} matched · {totals.difference_days} need a reason · {totals.explained} explained</strong>
          {totals.missing > 0 && <small className="pnc-stats__warn">{totals.missing} {totals.missing === 1 ? "day" : "days"} without a receipt</small>}</div>
      </div>
      {data.days.length === 0 ? <p className="field-note">No PNC days in this month yet.</p> : <div className="pnc-table-wrap">
        <table className="pnc-table">
          <caption className="visually-hidden">PNC days in {monthName(month)}</caption>
          <thead><tr><th scope="col">Day</th><th scope="col">Report</th><th scope="col">Receipt</th><th scope="col">PNC Safe drops</th><th scope="col">Difference</th><th scope="col">Reason</th></tr></thead>
          <tbody>{data.days.map((day) => <tr key={day.date} className={`pnc-row pnc-row--${day.status}`}>
            <th scope="row"><button type="button" className="pnc-row__open" onClick={() => setOpen(day.date)} aria-label={`${longDay(day.date)}: details`}>{dayName(day.date)}</button>
              <small className="pnc-row__phone">{day.receipt ? day.receipt.not_used ? "Not used · " : `Receipt ${pncMoney(day.receipt.total_cents)} · ` : ""}Drops {pncMoney(day.drops_cents)}{day.status === "open" ? " so far" : ""}</small></th>
            <td data-label="Report">{day.receipt?.not_used === true ? "Not used" : day.receipt?.report_number ?? "—"}{day.receipt?.typed ? <small> (typed)</small> : null}</td>
            <td data-label="Receipt" className="pnc-num">{day.receipt ? pncMoney(day.receipt.total_cents) : "—"}</td>
            <td data-label="Drops" className="pnc-num">{pncMoney(day.drops_cents)}</td>
            <td data-label="Difference" className="pnc-num">{statusBadge(day, data.cutoff)}{day.status === "difference" && <small className="pnc-row__need">Needs a reason</small>}</td>
            <td data-label="Reason" className="pnc-row__reason">{day.reason ? `${day.reason.text} — ${day.reason.by}${day.reason.earlier ? " (for an earlier difference)" : ""}` : ""}</td>
          </tr>)}</tbody>
          <tfoot><tr><th scope="row" colSpan={2}>{monthName(month)} so far</th><td className="pnc-num">{pncMoney(totals.receipts)}</td><td className="pnc-num">{pncMoney(totals.drops)}</td>
            <td className="pnc-num">{pncDifference(totals.difference)}</td><td /></tr></tfoot>
        </table>
      </div>}
      <p className="field-note">Difference = the PNC receipt minus the PNC Safe drops. “+” means the receipt is higher than what was entered in the app. The month totals compare only days with a receipt.
        {" "}<button type="button" className="text-link pnc-days__csv" onClick={download}>Download CSV</button>
        {data.owner && <>{" · "}<a className="text-link" href={`/settings?location=${locationId}#pnc-source`}>PNC setup</a></>}</p>
    </>}
    {data.mine.length > 0 && <section className="module-card pnc-mine" aria-label="Your uploads">
      <h3>Your uploads</h3>
      {data.mine.map((receipt) => <div key={receipt.id} className="pnc-mine__row">
        <span>{stateText(receipt)}</span><small>{at(receipt.submitted_at, timezone)}</small>
        {receipt.not_used && receipt.state === "saved" && data.can_upload && <button type="button" className="tx-link" disabled={undoing} aria-label={`Undo “not used” for ${dayName(receipt.receipt_date ?? "")}`} onClick={() => void undo(receipt)}>Undo</button>}
      </div>)}
    </section>}
    {open !== null && <PncDayDialog base={base} date={open} timezone={timezone} cutoff={data.cutoff} onClose={() => setOpen(null)} onSaved={saved} onChanged={() => void load(month)} />}
    {unused !== null && <PncNotUsedPanel base={base} timezone={timezone} {...unused} onClose={() => setUnused(null)} onSaved={async (text) => { setUploading(false); await saved(text); }} />}
    {typing !== null && <PncTypeDialog base={base} receipt={typing} today={data.today} timezone={timezone} onClose={() => setTyping(null)} onSaved={saved} />}
  </section>;
}

function Dialog({ title, sub, onClose, children, panel = false }: { readonly panel?: boolean; readonly title: string; readonly sub?: string; readonly onClose: () => void; readonly children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className={`fuel-ledger__dialog pnc-dialog${panel ? " tx-panel" : ""}`} aria-labelledby="pnc-dialog-h" onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="fuel-ledger__dialog-head">
      <div><h2 id="pnc-dialog-h">{title}</h2>{sub && <p className="field-note">{sub}</p>}</div>
      <button type="button" className="module-button module-button--secondary fuel-ledger__close" aria-label="Close" onClick={onClose}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" /></svg>
      </button>
    </div>
    {children}
  </dialog>;
}

function ReceiptPhoto({ receipt, timezone }: { readonly receipt: Receipt; readonly timezone: string }) {
  if (receipt.evidence_id === null) return null;
  return <div className="pnc-photo">
    <a href={photoUrl(receipt.evidence_id)} target="_blank" rel="noreferrer" aria-label="Open the receipt photo full size">
      {/* Owner, 18 Nov 2026: a small copy on the page; tapping opens the full photo. */}
      <SmallPhoto src={photoUrl(receipt.evidence_id)} alt="PNC receipt" />
    </a>
    <p className="field-note">Uploaded by {receipt.submitted_by}, {at(receipt.submitted_at, timezone)}.{receipt.typed_by ? ` Total typed by ${receipt.typed_by}.` : ""} Tap the photo to open it full size.</p>
  </div>;
}

type DayView = "fix" | "day" | "receipt" | "reason";
const causeText: Record<Cause["why"], string> = {
  other_type: "If this cash went in the PNC safe, change its type.", other_day: "It counts on the PNC day next to this one. If the receipt of this day includes it, move it here.",
  extra: "It may belong to another PNC day, or not be PNC money.", twice: "The same amount is on this day more than once. One may have been typed twice."
};

/**
 * One PNC day (managers and owners). A day with a difference opens on "Fix PNC" (owner, 19 Dec 2026): the likely cause
 * first, then what else to check, and a reason only when nothing explains it.
 */
export function PncDayDialog({ base, date, timezone, cutoff, onClose, onSaved, onChanged }: {
  readonly base: string; readonly date: string; readonly timezone: string; readonly cutoff: string; readonly onClose: () => void; readonly onSaved: (text: string) => Promise<void>;
  /** Something on the day changed while the pop-up stays open. */
  readonly onChanged: () => void;
}) {
  const locationId = /\/locations\/([0-9a-f-]{36})/u.exec(base)?.[1] ?? "", labels = useCashLabels(locationId);
  const [detail, setDetail] = useState<DayDetail | null>(null), [failed, setFailed] = useState<string | null>(null);
  // A reason that was typed and never saved opens again where it was typed.
  const [view, setView] = useState<DayView | null>(() => hasKept("pnc.reason", { locationId, date }) ? "reason" : null), [asking, setAsking] = useState<{ readonly id: string; readonly person: string } | null>(null), [note, setNote] = useState<string | null>(null);
  const [undoing, setUndoing] = useState(false);
  const reasonForm = useRef<HTMLFormElement>(null);
  const keptReason = useKeptForm(reasonForm, { kind: "pnc.reason", path: base, date, label: "PNC difference reason" });
  const [reason, setReason] = useState(""), [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const load = useCallback(() => apiGet<DayDetail>(`${base}/pnc-days/${date}`), [base, date]);
  useEffect(() => {
    let live = true;
    load().then((value) => { if (live) { setDetail(value); setReason(value.reason?.text ?? ""); } })
      .catch((error: unknown) => { if (live) setFailed(errorText(error)); });
    return () => { live = false; };
  }, [load]);
  async function changed(text: string) {
    onChanged(); setAsking(null);
    try { setDetail(await load()); setNote(text); setView(null); } catch (error) { setFailed(errorText(error)); }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (detail === null) return;
    setBusy(true); setMessage(null);
    try { await apiSend(`${base}/pnc-days/${date}/reason`, "PUT", { reason: reason.trim(), expected_version: detail.reason?.version ?? 0, expected_difference_cents: detail.difference_cents, expected_comparison: detail.comparison }, idempotencyKey("pnc-reason"), undefined, undefined, intentFor("pnc.receipt", base)); keptReason.saved(); await onSaved(reason.trim() ? "Reason saved." : "Reason removed."); onClose(); }
    catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  const span = `${dayName(new Date(Date.parse(`${date}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10), { weekday: "short" })} ${clock(cutoff)} → ${dayName(date, { weekday: "short" })} ${clock(cutoff)}`;
  const sub = `${span}${detail?.receipt?.report_number ? ` · Report ${detail.receipt.report_number}` : ""}`;
  if (failed !== null) return <Dialog title={longDay(date)} sub={sub} onClose={onClose}><p className="module-message module-message--error" role="alert">{failed}</p></Dialog>;
  if (detail === null) return <Dialog title={longDay(date)} sub={sub} onClose={onClose}><p className="field-note">Loading…</p></Dialog>;

  const difference = detail.difference_cents ?? 0, receipt = detail.receipt;
  const off = receipt !== null && difference !== 0, explained = detail.reason !== null && detail.reason.earlier !== true;
  const now: DayView = view ?? (off && detail.can_write && !explained ? "fix" : "day");
  const go = (next: DayView) => { setView(next); setMessage(null); setNote(null); };
  const entryHref = (item: { readonly id: string; readonly business_date: string }) => `/operations?location=${locationId}&date=${item.business_date}&module=cash&open=safe_drop:${item.id}`;
  const trio = <div className="pnc-trio">
    <div><span>Receipt</span><strong>{receipt === null || receipt.total_cents === null ? "—" : pncMoney(receipt.total_cents)}</strong></div>
    <div><span>Drops</span><strong>{pncMoney(detail.drops_cents)}</strong></div>
    <div className={detail.difference_cents ? "pnc-trio__bad" : ""}><span>Difference</span><strong>{detail.difference_cents === null ? "—" : pncDifference(detail.difference_cents)}</strong></div>
  </div>;
  const noteLine = note && <p className="module-message module-message--success" role="status">{note}</p>;
  if (asking !== null) return <PncDayQuestionFor locationId={locationId} timezone={timezone} recordId={asking.id} person={asking.person} pncName={labels.pnc_safe} nameOf={(category) => categoryName(labels, category)}
    onClose={() => setAsking(null)} onSaved={(day) => void changed(`Saved. The money is on the PNC report for ${dayName(day)}.`)} />;

  const undo = async () => {
    if (receipt === null || undoing) return;
    setUndoing(true); setMessage(null);
    try { await undoNotUsed(base, receipt); await changed("Undone. This day has no receipt again."); } catch (error) { setMessage(errorText(error)); }
    setUndoing(false);
  };
  const undoButton = <button type="button" className="module-button module-button--secondary" disabled={undoing} onClick={() => void undo()}>Undo “not used”</button>;
  const step = (title: string, text: string, action: ReactNode) => <section className="pnc-fix__step"><h3>{title}</h3><p>{text}</p>{action}</section>;
  const drops = detail.drops.length;
  const checkDrops = (label: string) => <button type="button" className="module-button module-button--secondary" onClick={() => go("day")}>{label}</button>;
  if (now === "fix") return <Dialog panel title={`Fix PNC · ${dayName(date)}`} sub={sub} onClose={onClose}>
    <div className="pnc-fix">{noteLine}{trio}
      {message && <p className="module-message module-message--error" role="alert">{message}</p>}
      <p className="pnc-fix__what">{receipt?.not_used === true ? `The day is marked not used, but ${pncMoney(difference)} is recorded as dropped.` : difference > 0 ? `The PNC safe received ${pncMoney(difference)} more than the drops recorded.` : `The drops recorded are ${pncMoney(difference)} more than the PNC safe received.`}</p>
      {detail.likely.length > 0 && <section className="pnc-fix__likely" aria-label="Likely cause"><h3>Likely cause: same amount</h3>
        {detail.likely.map((item) => <div key={item.id} className="pnc-fix__cause"><strong>{categoryName(labels, item.category)}, {pncMoney(item.cents)}</strong>
          <span>{at(item.at, timezone)} · {item.person}{item.pnc_day !== null && item.pnc_day !== date ? ` · on ${dayName(item.pnc_day)}` : ""}. {causeText[item.why]}</span>
          {item.why === "other_type" || item.why === "other_day"
            ? <button type="button" className="module-button" onClick={() => setAsking({ id: item.id, person: item.person })}>{item.why === "other_type" ? "Change to PNC" : "Change its PNC day"}</button>
            : <a className="module-button" href={entryHref(item)}>Open this entry</a>}</div>)}
      </section>}
      <h3 className="pnc-fix__else">{detail.likely.length > 0 ? "If that is not it" : "What to check"}</h3>
      {receipt?.not_used === true && step("The machine was used", "Undo “not used”, then add the receipt photo.", undoButton)}
      {difference > 0 ? <>
        {step("A drop was not recorded", "Ask who was on shift, then add it with the time it was dropped.", <a className="module-button module-button--secondary" href={`/operations?location=${locationId}&date=${date}&module=cash#cash-entry`}>Add the missing drop</a>)}
        {step("A drop has the wrong amount or PNC day", `Compare the ${drops === 1 ? "drop" : `${drops} drops`} counted on this day with the drop slips.`, checkDrops(drops === 0 ? "See this day" : drops === 1 ? "Check the drop" : `Check the ${drops} drops`))}
      </> : <>
        {step("Cash went somewhere else", `Change the type of a drop that went to ${labels.reg_safe} or ${labels.liquid_cash}.`, checkDrops(drops === 1 ? "Check the drop" : `Check the ${drops} drops`))}
        {step("A drop belongs to the next PNC day", `Cash put in close to ${clock(cutoff)} can be on the next receipt. Open the drop and change its PNC day.`, checkDrops("Change a PNC day"))}
      </>}
      {receipt?.not_used !== true && step("The receipt was read wrong", `Compare ${pncMoney(receipt?.total_cents ?? 0)} with the total on the photo.`, <button type="button" className="module-button module-button--secondary" onClick={() => go("receipt")}>Check the receipt</button>)}
      {step("Nothing explains it", "Write what you know. The difference stays visible on the report.", <button type="button" className="module-button module-button--secondary" onClick={() => go("reason")}>Write a reason</button>)}
    </div>
  </Dialog>;
  if (now === "receipt" && receipt !== null) return <PncReceiptCheck base={base} receipt={receipt} timezone={timezone} changes={detail.total_changes} onBack={() => setView(null)} onClose={onClose}
    onSaved={() => changed("Total saved.")} onReload={() => void changed("Someone changed this receipt. Check the total now.")} />;
  if (now === "reason" && receipt !== null) return <Dialog panel title="Write a reason" sub={`PNC report · ${dayName(date)}`} onClose={onClose}>
    <div className="pnc-fix">{trio}<p className="pnc-fix__what">Use this only when you could not find the cause.</p>
      <form ref={reasonForm} className="pnc-reason" onSubmit={(event) => void save(event)}>
        <KeptNotice session={keptReason.session} />
        <label className="form-field"><span>Reason for the difference</span>
          <textarea name="reason" rows={3} maxLength={1000} value={reason} placeholder="What happened? e.g. asked everyone on shift, no drop slip found" onChange={(event) => setReason(event.target.value)} /></label>
        {detail.reason && <p className="field-note">Written by {detail.reason.by}, {at(detail.reason.at, timezone)}.</p>}
        {detail.reason?.earlier && <p className="field-note pnc-row__need">This reason was written for an earlier difference (the receipt or the drops changed since). Check it against the difference now and save it again.</p>}
        <p className="pnc-ask__verdict pnc-ask__verdict--wait">The day changes from <strong>Needs a reason</strong> to <strong>Explained</strong>. The difference stays on the PNC report. If the drops or the receipt change later, the app asks again.</p>
        {message && <p className="module-message module-message--error" role="alert">{message}</p>}
        <div className="pnc-ask__actions"><button type="submit" className="module-button" disabled={busy || (reason.trim() === (detail.reason?.text ?? "") && detail.reason?.earlier !== true)}>Save reason</button>
          <button type="button" className="module-button module-button--secondary" onClick={() => setView(null)}>Back</button></div>
      </form>
    </div>
  </Dialog>;

  return <Dialog panel title={longDay(date)} sub={sub} onClose={onClose}>
    <div className="module-stack pnc-fix">{noteLine}{trio}
      {off && detail.can_write && <button type="button" className="module-button" onClick={() => go("fix")}>Fix this difference</button>}
      {receipt === null && <p className="field-note">{detail.date === detail.today ? `This day is still open until ${clock(cutoff)}.` : "No receipt has been saved for this day yet."}</p>}
      {detail.people.length > 0 && <section className="pnc-section" aria-label="By person">
        <h3>By person</h3>
        <table className="pnc-people"><thead><tr><th scope="col">Person</th>{detail.cashiers_read && <th scope="col">Receipt</th>}<th scope="col">Drops</th>{detail.cashiers_read && <th scope="col">Diff.</th>}</tr></thead>
          <tbody>{detail.people.map((row) => <tr key={`${row.person}:${row.printed_name ?? ""}`}>
            <th scope="row">{row.person}</th>
            {detail.cashiers_read && <td className="pnc-num">{row.receipt_cents === null ? "—" : pncMoney(row.receipt_cents)}</td>}
            <td className="pnc-num">{pncMoney(row.drops_cents)}</td>
            {detail.cashiers_read && <td className={`pnc-num ${row.receipt_cents !== null && row.drops_cents !== row.receipt_cents ? "pnc-text-bad" : ""}`}>{row.receipt_cents === null ? "—" : pncDifference(row.receipt_cents - row.drops_cents)}</td>}
          </tr>)}</tbody></table>
        {detail.cashiers_read
          ? <p className="field-note">Receipt amounts come from the cashier lines printed on the receipt. The owner links each printed name to a person in PNC setup.</p>
          : receipt && !receipt.not_used && <p className="field-note">The cashier lines on this receipt couldn&apos;t be read, so only the drops are shown per person.</p>}
      </section>}
      <section className="pnc-section" aria-label="PNC Safe drops in this day">
        <h3>PNC Safe drops in this day</h3>
        {drops === 0 ? <p className="field-note">No PNC Safe drops.</p> : <ul className="pnc-drops">{detail.drops.map((drop) =>
          <li key={drop.id}><span><a className="text-link" href={entryHref(drop)}>{at(drop.at, timezone)} · {drop.person}</a>{drop.change !== null && <small className="pnc-drops__change"><span className="pnc-ask__tag pnc-ask__tag--on">{drop.change.was === "PNC Safe" ? "Moved here" : "Changed to PNC"}</span>{" "}
            {drop.change.was === "PNC Safe" ? `Was on ${drop.change.was_pnc_day === null ? "another day" : dayName(drop.change.was_pnc_day)}.` : `Was ${categoryName(labels, drop.change.was)}.`} {drop.change.by}, {at(drop.change.at, timezone)}</small>}</span><strong>{pncMoney(drop.cents)}</strong></li>)}</ul>}
      </section>
      {(detail.additions ?? []).length > 0 && <section className="pnc-section" aria-label="Added to PNC from cash reconciliation">
        <h3>Added to PNC from cash reconciliation</h3>
        <ul className="pnc-drops">{(detail.additions ?? []).map((item, index) =>
          <li key={`${item.at}:${index}`}><span>{item.label} · {item.by}</span><strong>{pncMoney(item.cents)}</strong></li>)}</ul>
        <p className="field-note">Included in the Drops total above.</p>
      </section>}
      {receipt?.not_used === true && <section className="pnc-section" aria-label="PNC not used"><h3>PNC not used</h3>
        <p className="field-note">Marked by {receipt.submitted_by}, {at(receipt.submitted_at, timezone)}. Saved as $0.00 without a photo.</p>
        {message && <p className="module-message module-message--error" role="alert">{message}</p>}{detail.can_write && <div>{undoButton}</div>}</section>}
      {receipt && !receipt.not_used && <section className="pnc-section" aria-label="Receipt photo"><h3>Receipt photo</h3><ReceiptPhoto receipt={receipt} timezone={timezone} />
        <TotalChanges changes={detail.total_changes} timezone={timezone} />
        {detail.can_write && <div><button type="button" className="module-button module-button--secondary" onClick={() => go("receipt")}>Check the receipt total</button></div>}</section>}
      {detail.earlier.length > 0 && <p className="field-note">Other receipts for this day: {detail.earlier.map((item) => item.not_used ? `marked not used (${item.submitted_by}), no longer counted` : `${item.state === "duplicate" ? "not used" : "replaced"} (${item.submitted_by}${item.total_cents === null ? "" : `, ${pncMoney(item.total_cents)}`})`).join("; ")}.</p>}
      {detail.reason && <p><strong>Reason:</strong> {detail.reason.text} — {detail.reason.by}{detail.reason.earlier ? " (for an earlier difference)" : ""}</p>}
      {detail.can_write && receipt && (off || detail.reason) && <div><button type="button" className="module-button module-button--secondary" onClick={() => go("reason")}>{detail.reason ? "Change the reason" : "Write a reason"}</button></div>}
    </div>
  </Dialog>;
}

const statusTag: Record<"open" | "no_receipt" | "matched" | "explained" | "difference", readonly [string, "ok" | "bad" | "quiet"]> = {
  open: ["Open", "quiet"], no_receipt: ["No receipt", "bad"], matched: ["Matches the receipt", "ok"], explained: ["Explained", "quiet"], difference: ["Needs a reason", "bad"]
};
/**
 * One PNC day as a page (owner, 19 Dec 2026; canvas "Daily transactions redesign"): the receipt, the drops counted on it
 * and how each one got there, and the difference. Reached from Daily transactions.
 */
export function PncDayPage({ locationId, date, timezone, onStatus, onAll, onAddReceipt }: {
  readonly locationId: string; readonly date: string; readonly timezone: string; readonly onStatus: (tag: ReactNode) => void; readonly onAll: () => void; readonly onAddReceipt: () => void;
}) {
  const base = `/api/v1/locations/${locationId}`, labels = useCashLabels(locationId);
  const [detail, setDetail] = useState<DayDetail | null>(null), [failed, setFailed] = useState<string | null>(null), [open, setOpen] = useState(false), [note, setNote] = useState<string | null>(null), [unused, setUnused] = useState(false), [undoing, setUndoing] = useState(false);
  const signal = useRefreshSignal(), ticket = useRef(0);
  const load = useCallback(async () => {
    const mine = ++ticket.current;
    try { const value = await apiGet<DayDetail>(`${base}/pnc-days/${date}`); if (mine === ticket.current) { setDetail(value); setFailed(null); } }
    catch (error) { if (mine === ticket.current) setFailed(errorText(error)); }
  }, [base, date]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load, signal.tick]);
  const receipt = detail?.receipt ?? null, off = detail?.difference_cents ?? null;
  const status = detail === null ? null : receipt === null ? detail.date === detail.today ? "open" : "no_receipt" : off === 0 ? "matched" : detail.reason !== null && detail.reason.earlier !== true ? "explained" : "difference";
  useEffect(() => { onStatus(status === null ? null : <TxPill tone={statusTag[status][1]}>{statusTag[status][0]}</TxPill>); return () => onStatus(null); }, [onStatus, status]);
  const all = <button type="button" className="tx-link" onClick={onAll}>All PNC days</button>;
  if (detail === null) return <div className="tx-page"><div>{all}</div>{failed === null ? <p className="field-note" role="status">Loading the PNC report…</p> : <p className="module-message module-message--error" role="alert">{failed}</p>}</div>;
  const undo = async (marked: Receipt) => {
    setUndoing(true); setNote(null);
    try { await undoNotUsed(base, marked); setNote("Undone. This day has no receipt again."); await load(); } catch (error) { await load(); setFailed(errorText(error)); }
    setUndoing(false);
  };
  const notUsed = receipt === null && detail.can_write && date <= storeToday(timezone) && <button type="button" className="module-button module-button--secondary" onClick={() => { setNote(null); setUnused(true); }}>{date === storeToday(timezone) ? "Didn’t use PNC today" : "Didn’t use PNC this day"}</button>;
  const instant = (iso: string) => new Date(iso).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", timeZone: timezone });
  const additions = detail.additions ?? [];
  // What was changed to PNC for this day after it was recorded: the cards say what the day was before that.
  const changed = detail.drops.filter((drop) => drop.change !== null).reduce((sum, drop) => sum + drop.cents, 0), before = detail.drops_cents - changed;
  const rows = [...detail.drops.map((drop) => ({ key: drop.id, at: drop.at, person: drop.person, cents: drop.cents, href: `/operations?location=${locationId}&date=${drop.business_date}&module=cash&open=safe_drop:${drop.id}`,
    mark: drop.change === null ? null : drop.change.was === "PNC Safe" ? "Moved here" : "Changed to PNC",
    how: drop.change === null ? "Dropped in the PNC safe" : `${drop.change.was === "PNC Safe" ? `Was on ${drop.change.was_pnc_day === null ? "another day" : dayName(drop.change.was_pnc_day)}. Moved to` : `Was ${categoryName(labels, drop.change.was)}. Changed to PNC for`} this day by ${drop.change.by}, ${at(drop.change.at, timezone)}` })),
    ...additions.map((item, index) => ({ key: `added-${index}`, at: item.at, person: item.by, cents: item.cents, href: null, mark: "Added", how: `${item.label}, from Cash reconciliation` }))];
  const name = (row: (typeof rows)[number]) => row.href === null ? <>{at(row.at, timezone)}</> : <a href={row.href}>{at(row.at, timezone)}</a>;
  const total = `${rows.length} ${rows.length === 1 ? "drop" : "drops"}`;
  return <div className="tx-page">
    <div className="tx-row"><p className="field-note">{instant(detail.starts_at)} to {instant(detail.ends_at)}</p>{all}</div>
    {note !== null && <p className="module-message module-message--success" role="status">{note}</p>}
    {failed !== null && <p className="module-message module-message--error" role="alert">{failed}</p>}
    <div className="tx-cards tx-cards--pnc">
      <section className="tx-card" aria-label="PNC receipt"><span className="tx-small">PNC receipt</span><strong className="tx-figure">{receipt?.total_cents == null ? "—" : pncMoney(receipt.total_cents)}</strong>
        <span className="tx-small">{receipt === null ? status === "open" ? `This day is open until ${clock(new Date(detail.ends_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: timezone }))}` : "No receipt yet" : `${receipt.not_used ? "Not used · marked" : `${receipt.report_number ? `Report ${receipt.report_number} · ` : ""}sent`} by ${receipt.submitted_by}, ${new Date(receipt.submitted_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: timezone })}`}</span></section>
      <section className="tx-card" aria-label="PNC drops"><span className="tx-small">PNC drops</span><strong className="tx-figure">{pncMoney(detail.drops_cents)}</strong><span className="tx-small">{changed > 0 ? `Was ${pncMoney(before)} before the change` : total}</span></section>
      <section className="tx-card" aria-label="Difference"><span className="tx-small">Difference</span><strong className={`tx-figure${off === null ? "" : off === 0 ? " tx-figure--ok" : " tx-figure--bad"}`}>{off === null ? "—" : pncDifference(off)}</strong>
        <span className="tx-small">{off === null ? "Shows when the receipt is in" : changed > 0 && receipt?.total_cents != null ? `Was ${pncDifference(receipt.total_cents - before)}` : off === 0 ? "No difference" : off > 0 ? "Receipt above drops" : "Receipt below drops"}</span></section>
    </div>
    {detail.reason !== null && <p className="tx-note tx-note--quiet"><strong>Reason:</strong> {detail.reason.text} ({detail.reason.by}){detail.reason.earlier ? ". Written for an earlier difference" : ""}</p>}
    <div className="tx-row tx-row--start">{receipt === null && detail.can_write && <button type="button" className="module-button" onClick={onAddReceipt}>Add receipt photo</button>}{notUsed}{status === "difference" && detail.can_write && <button type="button" className="module-button" onClick={() => setOpen(true)}>Fix this difference</button>}
      {status !== "difference" && <button type="button" className="module-button module-button--secondary" onClick={() => setOpen(true)}>{receipt === null || receipt.not_used ? "By person and details" : "Receipt photo and by person"}</button>}
      {receipt?.not_used === true && detail.can_write && <button type="button" className="module-button module-button--secondary" disabled={undoing} onClick={() => void undo(receipt)}>Undo “not used”</button>}</div>
    <h2 className="tx-heading">Drops counted on this day</h2>
    {rows.length === 0 ? <section className="tx-card tx-state"><strong>No PNC drops on this day</strong></section> : <div className="tx-table tx-table--pnc"><table><caption className="visually-hidden">Drops counted on {longDay(date)}</caption>
      <thead><tr><th scope="col">Dropped</th><th scope="col">Recorded by</th><th scope="col">Mark</th><th scope="col">How it got here</th><th scope="col" className="tx-right">Amount</th></tr></thead>
      <tbody>{rows.map((row) => <tr key={row.key}><th scope="row">{name(row)}</th><td>{row.person}</td><td>{row.mark === null ? null : <TxPill tone="accent">{row.mark}</TxPill>}</td><td className={`tx-quiet${row.mark === null ? " tx-plain" : ""}`}>{row.how}</td><td className="tx-right"><strong>{pncMoney(row.cents)}</strong></td></tr>)}</tbody>
      <tfoot><tr><th scope="row" colSpan={4}>{total}</th><td className="tx-right">{pncMoney(detail.drops_cents)}</td></tr></tfoot></table></div>}
    <p className="field-note">To undo a change, open the entry and change its type or its PNC report day. The same day question comes up again.</p>
    {unused && <PncNotUsedPanel base={base} timezone={timezone} day={date} onClose={() => setUnused(false)} onSaved={async (text) => { setNote(text); await load(); }} />}
    {open && <PncDayDialog base={base} date={date} timezone={timezone} cutoff={new Date(detail.ends_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: timezone })} onClose={() => setOpen(false)} onChanged={() => void load()} onSaved={async (text) => { setNote(text); await load(); }} />}
  </div>;
}

function TotalChanges({ changes, timezone }: { readonly changes: DayDetail["total_changes"]; readonly timezone: string }) {
  return changes.length === 0 ? null : <ul className="pnc-changes" aria-label="Earlier totals">{changes.map((item) => <li key={item.at}>Total changed from {pncMoney(item.before_cents)} to {pncMoney(item.total_cents)} by {item.by}, {at(item.at, timezone)}</li>)}</ul>;
}

/** The saved receipt beside its total: a manager types the total on the photo when it was read wrong. */
function PncReceiptCheck({ base, receipt, timezone, changes, onBack, onClose, onSaved, onReload }: {
  readonly base: string; readonly receipt: Receipt; readonly timezone: string; readonly changes: DayDetail["total_changes"];
  readonly onBack: () => void; readonly onClose: () => void; readonly onSaved: () => Promise<void>; readonly onReload: () => void;
}) {
  const saved = ((receipt.total_cents ?? 0) / 100).toFixed(2);
  const [total, setTotal] = useState(saved), [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cents = parsePncCents(total);
    if (cents === undefined) { setMessage("Type the Day Totals total, for example 6128.00."); return; }
    setBusy(true); setMessage(null);
    try {
      await apiSend(`${base}/pnc-receipts/${receipt.id}/total`, "PUT", { expected_version: receipt.version, total_cents: cents }, idempotencyKey("pnc-total"), undefined, undefined, intentFor("pnc.receipt", base));
      await onSaved();
    } catch (error) { if (error instanceof ApiRequestError && error.status === 409 && !/closed/iu.test(error.message)) onReload(); else setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  return <Dialog panel title="Check the receipt" sub={`PNC report · ${dayName(receipt.receipt_date ?? "")}${receipt.report_number ? ` · Report ${receipt.report_number}` : ""}`} onClose={onClose}>
    <form className="pnc-fix" onSubmit={(event) => void save(event)}>
      <ReceiptPhoto receipt={receipt} timezone={timezone} />
      <label className="form-field"><span>Total on the photo (Day Totals)</span>
        <input name="total" inputMode="decimal" autoComplete="off" required readOnly={busy} value={total} onChange={(event) => setTotal(event.target.value)} /></label>
      <p className="field-note">{receipt.typed_by ? `Saved as ${pncMoney(receipt.total_cents ?? 0)} by ${receipt.typed_by}.` : `Read automatically as ${pncMoney(receipt.total_cents ?? 0)}.`} Type over it only if the photo shows another total. The old total, your name and the time stay in the history.</p>
      <TotalChanges changes={changes} timezone={timezone} />
      {message && <p className="module-message module-message--error" role="alert">{message}</p>}
      <div className="pnc-ask__actions"><button type="submit" className="module-button" disabled={busy || parsePncCents(total) === receipt.total_cents}>Save total</button>
        <button type="button" className="module-button module-button--secondary" onClick={onBack}>Back</button></div>
      <p className="field-note">Wrong photo? Close this and use Add receipt photo: a manager&apos;s new photo replaces this one.</p>
    </form>
  </Dialog>;
}

function PncTypeDialog({ base, receipt, today, timezone, onClose, onSaved }: {
  readonly base: string; readonly receipt: Receipt; readonly today: string; readonly timezone: string; readonly onClose: () => void; readonly onSaved: (text: string) => Promise<void>;
}) {
  const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  // A receipt whose period wasn't read starts from the day the uploader picked; the manager checks it on the photo.
  const [date, setDate] = useState(receipt.receipt_date ?? receipt.chosen_date ?? yesterday), [total, setTotal] = useState(receipt.total_cents === null ? "" : (receipt.total_cents / 100).toFixed(2));
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  // FX-06: a typed total is kept when leaving with the dialog open; Cancel discards it; a confirmed save forgets it.
  const formRef = useRef<HTMLFormElement>(null);
  const kept = useKeptForm(formRef, { kind: "pnc.receipt", path: base, record: receipt.id, label: "PNC receipt total" });
  const finalization = usePendingFinalization("pnc.receipt", /\/locations\/([0-9a-f-]{36})/u.exec(base)?.[1] ?? "", receipt.id);
  const blocked = busy || finalization.pending;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cents = parsePncCents(total);
    if (cents === undefined) { setMessage("Type the Day Totals total, for example 6128.00."); return; }
    if (!(date < today)) { setMessage("Pick a day that is over (the day the receipt's period ended)."); return; }
    const pendingToken = finalization.begin(); if (pendingToken === null) return;
    setBusy(true); setMessage(null);
    try {
      const current = await apiGet<Receipt>(`${base}/pnc-receipts/${receipt.id}`);
      await apiSend(`${base}/pnc-receipts/${receipt.id}/total`, "POST", { expected_version: current.version, receipt_date: date, total_cents: cents }, idempotencyKey("pnc-type"), undefined, undefined, intentFor("pnc.receipt", base));
      kept.saved();
      await onSaved(`Receipt saved for ${dayName(date)}.`);
    } catch (error) { finalization.fail(pendingToken); setMessage(errorText(error)); }
    finally { finalization.end(pendingToken); setBusy(false); }
  }
  return <Dialog title="Type the receipt total" sub={receipt.state === "sent" ? `Sent by ${receipt.submitted_by} after photos that couldn't be read` : stateText(receipt)} onClose={onClose}>
    <form ref={formRef} className="module-stack" onSubmit={(event) => void save(event)}>
      <KeptNotice session={kept.session} discardable={false} />
      <ReceiptPhoto receipt={receipt} timezone={timezone} />
      <label className="form-field"><span>Day (the date printed as Period Ended)</span><input name="receipt_date" readOnly={blocked} type="date" max={yesterday} value={date} required onChange={(event) => setDate(event.target.value)} /></label>
      <label className="form-field ebt-dialog__amount"><span>Day Totals total</span>
        <input name="total" readOnly={blocked} inputMode="decimal" autoComplete="off" placeholder="0.00" required value={total} onChange={(event) => setTotal(event.target.value)} /></label>
      <p className="field-note">This saves the receipt for that day. A receipt already saved for that day is replaced.</p>
      <div className="fuel-ledger__actions">
        <button type="button" className="module-button module-button--secondary" disabled={blocked} onClick={() => { kept.cancel(); onClose(); }}>Cancel</button>
        <button type="submit" className="module-button" disabled={blocked}>Save total</button>
      </div>
      {finalization.failed && !message && <p role="alert" className="module-message module-message--error">{finalizationUnconfirmed}</p>}
      {message && <p className="module-message module-message--error" role="alert">{message}</p>}
    </form>
  </Dialog>;
}

/** Take or choose the photo, retake freely, then submit: upload, the private photo check, then the receipt reader. */
function PncUpload({ base, startDay, manage, today, cutoff, timezone, onClose, onDone, onType, onNotUsed }: {
  readonly base: string; readonly startDay: string; readonly manage: boolean; readonly today: string; readonly cutoff: string; readonly timezone: string;
  readonly onClose: () => void; readonly onDone: () => void; readonly onType: (receipt: Receipt) => void; readonly onNotUsed: (day: string) => void;
}) {
  // The receipt prints at the cutoff and is usually uploaded after it: the PNC day that ended last.
  const lastDay = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const earliest = new Date(Date.parse(`${today}T12:00:00Z`) - 366 * 86_400_000).toISOString().slice(0, 10);
  const [day, setDay] = useState(startDay !== "" && startDay < lastDay && startDay >= earliest ? startDay : lastDay);
  const [file, setFile] = useState<File | null>(null), [preview, setPreview] = useState<string | null>(null);
  const [step, setStep] = useState<string | null>(null), [result, setResult] = useState<Receipt | null>(null), [failure, setFailure] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  const people = useShiftPeople(base.split("/").at(-1) ?? "", manage), [forWho, setForWho] = useState("");
  async function pick(event: ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0];
    event.target.value = "";
    if (chosen) await loadPhoto(chosen);
  }
  async function loadPhoto(chosen: File) {
    setResult(null); setFailure(null); setSlow(false);
    // Owner, 18 Nov 2026: the preview and the upload use the same prepared copy, never the full camera original
    // (a 50 MP photo shown on screen took about 200 MB of phone memory).
    const prepared = await preparePhotoForUpload(chosen, 3200, 0.92);
    if (!live.current) return;
    setFile(prepared); setPreview(URL.createObjectURL(prepared));
  }
  function retake() { setFile(null); setPreview(null); setResult(null); setFailure(null); setSlow(false); }
  async function submit() {
    if (file === null) return;
    setFailure(null); setResult(null); setSlow(false);
    try {
      setStep("Uploading the photo…");
      const prepared = file; // prepared when it was picked
      const checksum = await sha256Hex(prepared);
      const intake = await apiSend<ApiRecord>(`${base}/evidence`, "POST", { filename: prepared.name, media_type: prepared.type, byte_size: prepared.size, sha256: checksum, purpose: "pnc_report" }, idempotencyKey("pnc-receipt-photo"));
      const id = String(intake.id);
      const put = await fetch(`/api/v1/evidence/${id}/content`, { method: "PUT", headers: { "content-type": "application/octet-stream", "idempotency-key": idempotencyKey("pnc-receipt-content") }, body: prepared });
      if (!put.ok) { const body = await put.json().catch(() => ({})) as { message?: unknown }; throw new ApiRequestError(typeof body.message === "string" ? body.message : "The photo could not be uploaded.", put.status); }
      setStep("Checking the photo…");
      const uploaded = await put.json().catch(() => ({})) as { status?: unknown };
      let state = uploaded.status === "clean" ? "clean" : "";
      for (let tries = 0; tries < 45 && state !== "clean" && live.current; tries++) {
        state = String((await apiGet<ApiRecord>(`/api/v1/evidence/${id}`)).status ?? "");
        if (["rejected", "infected", "failed"].includes(state)) throw new Error("The photo did not pass the check. Take a clearer photo and try again.");
        if (state !== "clean") await new Promise((resolve) => window.setTimeout(resolve, 2000));
      }
      if (state !== "clean") throw new Error("The photo check is taking longer than expected. Try again in a moment.");
      setStep("Reading the receipt…");
      let receipt = await apiSend<Receipt>(`${base}/pnc-receipts${forQuery(forWho)}`, "POST", { evidence_id: id, evidence_version: 1, receipt_date: day }, idempotencyKey("pnc-receipt"), undefined, undefined, intentFor("pnc.receipt", base));
      for (let tries = 0; tries < 45 && receipt.state === "reading" && live.current; tries++) {
        await new Promise((resolve) => window.setTimeout(resolve, 2000));
        receipt = await apiGet<Receipt>(`${base}/pnc-receipts/${receipt.id}`);
      }
      if (receipt.state !== "reading") receipt = await apiGet<Receipt>(`${base}/pnc-receipts/${receipt.id}`);
      if (!live.current) return;
      setResult(receipt); setSlow(receipt.state === "reading"); onDone();
    } catch (error) { if (live.current) setFailure(errorText(error)); }
    finally { if (live.current) setStep(null); }
  }
  async function send() {
    if (result === null) return;
    setStep("Sending…");
    try { const sent = await apiSend<Receipt>(`${base}/pnc-receipts/${result.id}/send`, "POST", {}, idempotencyKey("pnc-send"), undefined, undefined, intentFor("pnc.receipt", base)); setResult({ ...result, ...sent, can_send: false }); onDone(); }
    catch (error) { setFailure(errorText(error)); }
    finally { setStep(null); }
  }
  const tries = result?.unreadable_tries ?? 0;
  return <section className="module-card pnc-upload" aria-label="Add receipt photo">
    <div className="section-heading-row"><h3>Add receipt photo</h3>
      <button type="button" className="module-button module-button--secondary" onClick={onClose}>Close</button></div>
    <p className="field-note">Take one clear photo of the whole closing receipt, top to bottom. It prints at {clock(cutoff)}.</p>
    {result === null && <>
      <label className="form-field"><span>Receipt day (the date printed as Period Ended)</span>
        <input type="date" min={earliest} max={lastDay} value={day} required disabled={step !== null}
          onChange={(event) => setDay(event.target.value || lastDay)} /></label>
      <p className="field-note">{longDay(day)}: from {clock(cutoff)} the night before to {clock(cutoff)}.</p>
      <ForPerson people={people} value={forWho} onChange={setForWho} disabled={step !== null} />
      {/* eslint-disable-next-line @next/next/no-img-element -- a local preview of the picked photo */}
      {preview && <img className="pnc-upload__preview" src={preview} alt="The receipt photo you picked" />}
      <div className="pnc-upload__pick">
        <label className="module-button module-button--secondary entry-photo__pick" onClick={(event) => cameraLabelClick(event, (taken) => void loadPhoto(taken), { maxSide: 3200, quality: 0.92, title: "PNC receipt" })}>{file ? "Retake photo" : "Take photo"}
          <input className="entry-photo__input" type="file" accept="image/jpeg,image/png" capture="environment" aria-label="PNC receipt: take photo" onChange={(event) => void pick(event)} disabled={step !== null} /></label>
        <label className="module-button module-button--secondary entry-photo__pick">Choose from gallery
          <input className="entry-photo__input" type="file" accept="image/jpeg,image/png" aria-label="PNC receipt photo" onChange={(event) => void pick(event)} disabled={step !== null} /></label>
        {file && step === null && <button type="button" className="module-button module-button--quiet" onClick={retake}>Cancel this photo</button>}
      </div>
      {file && <button type="button" className="module-button pnc-upload__submit" disabled={step !== null} onClick={() => void submit()}>Submit receipt</button>}
      {file === null && step === null && <div className="pnc-upload__unused"><strong>Didn’t use the PNC machine that day?</strong><p className="field-note">Don’t send a receipt full of zeros. Save the day as $0.00 without a photo.</p>
        <button type="button" className="module-button module-button--secondary" onClick={() => onNotUsed(day)}>Didn’t use PNC</button></div>}
    </>}
    {step && <p className="module-message" role="status">{step}</p>}
    {failure && <p className="module-message module-message--error" role="alert">{failure}</p>}
    {result && result.state === "saved" && <div className={`pnc-result ${result.matches === false ? "pnc-result--warn" : "pnc-result--ok"}`} role="status">
      <strong>Saved for {longDay(result.receipt_date ?? "")}</strong>
      <ReadValues receipt={result} timezone={timezone} />
      {manage && typeof result.drops_cents === "number"
        ? <span>PNC Safe drops {pncMoney(result.drops_cents)} · difference {pncDifference(result.difference_cents ?? 0)}{result.matches ? " · matches" : " · managers and the owner were told"}</span>
        : <span>{result.matches ? "Matches the PNC Safe drops entered for this day." : "Doesn't match the PNC Safe drops entered for this day. The managers were told."}</span>}
    </div>}
    {result && result.state === "duplicate" && <div className="pnc-result pnc-result--warn" role="status">
      <strong>{longDay(result.receipt_date ?? "")} already has a receipt</strong>
      <span>This photo was kept but not used. Ask a manager if the saved receipt needs replacing.</span>
    </div>}
    {result && slow && <div className="pnc-result" role="status"><strong>Still reading the receipt</strong><span>It will show in Your uploads in a minute.</span></div>}
    {result && (result.state === "unreadable" || result.state === "sent") && <div className="pnc-result pnc-result--warn" role="status">
      <strong>{result.state === "sent" ? "Sent to the managers" : `We couldn't read the receipt${tries > 0 ? ` (try ${Math.min(tries, 2)} of 2)` : ""}`}</strong>
      <span>{result.state === "sent" ? "Managers and the owner got a notice. They will look at the photo and type the total."
        : result.problem === "other_day" ? `The receipt's Period Ended is ${longDay(result.receipt_date ?? "")}, but you picked ${longDay(result.chosen_date ?? day)}. Pick the right day and submit again.`
        : problemText[result.problem ?? "unreadable"] ?? problemText.unreadable}</span>
      {result.state === "unreadable" && result.total_cents !== null && <ReadValues receipt={result} timezone={timezone} />}
      {result.state === "unreadable" && <div className="fuel-ledger__actions pnc-result__actions">
        {manage && result.can_type && <button type="button" className="module-button module-button--secondary" onClick={() => onType(result)}>Type the total</button>}
        {result.can_send && <button type="button" className="module-button module-button--secondary" disabled={step !== null} onClick={() => void send()}>Send to manager to check</button>}
        {result.problem === "other_day" && result.receipt_date && <button type="button" className="module-button module-button--secondary"
          onClick={() => { setDay(result.receipt_date ?? lastDay); setResult(null); setFailure(null); }}>Use {dayName(result.receipt_date)}</button>}
        <button type="button" className="module-button" onClick={retake}>Retake photo</button>
      </div>}
    </div>}
  </section>;
}

/** What the reader took from the receipt: period, report number, Day Totals total and the cashier lines. */
function ReadValues({ receipt, timezone }: { readonly receipt: Receipt; readonly timezone: string }) {
  const when = (iso: string) => new Date(iso).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: timezone });
  return <dl className="pnc-read">
    {receipt.period_started && receipt.period_ended && <div><dt>Period</dt><dd>{when(receipt.period_started)} → {when(receipt.period_ended)}</dd></div>}
    {receipt.report_number && <div><dt>Report</dt><dd>{receipt.report_number}</dd></div>}
    {receipt.total_cents !== null && <div><dt>Day Totals</dt><dd>{pncMoney(receipt.total_cents)}</dd></div>}
    {receipt.cashiers.map((cashier) => <div key={cashier.name}><dt>Cashier {cashier.name}</dt><dd>{pncMoney(cashier.cents)}</dd></div>)}
  </dl>;
}
