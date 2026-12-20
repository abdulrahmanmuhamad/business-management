"use client";

import { useCallback, useEffect, useState } from "react";
import { calendarCells, centsText, clockLabel, dayLabel, shiftDay, signedCents } from "../../lib/pnc-day";
import { ModalDialog } from "../modal-dialog";
import { apiGet, apiSend, idempotencyKey, intentFor } from "../module-client-utils";

/**
 * "Didn't use PNC" (owner, 20 Dec 2026; canvas "Daily transactions redesign", page "PNC not used"): the day's receipt is
 * saved as $0.00, without a photo and without the receipt reader, and compared with the day's drops as usual.
 */
interface Day { readonly date: string; readonly drops_cents: number; readonly drop_count: number; readonly receipt: { readonly not_used: boolean } | null }
interface Month { readonly month: string; readonly today: string; readonly manage: boolean; readonly cutoff: string; readonly closed: boolean; readonly days: readonly Day[] }
export interface NotUsedReceipt { readonly id: string; readonly version: number; readonly receipt_date: string | null; readonly matches?: boolean | null }

/** Today's date at the store: what a person there calls today, also after the PNC day ended at 10:00 PM. */
export const storeToday = (timezone: string): string => new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

export const undoNotUsed = (base: string, receipt: { readonly id: string; readonly version: number }) =>
  apiSend(`${base}/pnc-receipts/${receipt.id}/undo-not-used`, "POST", { expected_version: receipt.version }, idempotencyKey("pnc-not-used-undo"), undefined, undefined, intentFor("pnc.receipt", base));

type Mode = "today" | "yesterday" | "other";

export function PncNotUsedPanel({ base, timezone, day: asked, onClose, onSaved }: {
  readonly base: string; readonly timezone: string; /** The day the person is looking at; today without one. */ readonly day?: string;
  readonly onClose: () => void; readonly onSaved: (text: string) => void | Promise<void>;
}) {
  const [today] = useState(() => storeToday(timezone)), yesterday = shiftDay(today, -1), locationId = /\/locations\/([0-9a-f-]{36})/u.exec(base)?.[1] ?? "";
  const [mode, setMode] = useState<Mode>(asked === undefined || asked >= today ? "today" : asked === yesterday ? "yesterday" : "other");
  const [other, setOther] = useState<string | null>(asked !== undefined && asked < yesterday ? asked : null);
  const [months, setMonths] = useState<Readonly<Record<string, Month>>>({}), [shown, setShown] = useState((other ?? today).slice(0, 7));
  const [failed, setFailed] = useState<string | null>(null), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const loadMonth = useCallback(async (month: string) => {
    try { const value = await apiGet<Month>(`${base}/pnc-days?month=${month}`); setMonths((all) => ({ ...all, [month]: value })); }
    catch (error) { setFailed(error instanceof Error ? error.message : "The PNC days could not be loaded."); }
  }, [base]);
  // The months to start with; the calendar loads the others.
  const [start] = useState(() => [...new Set([today, yesterday, other ?? today].map((date) => date.slice(0, 7)))]);
  useEffect(() => {
    const first = window.setTimeout(() => { for (const month of start) void loadMonth(month); }, 0);
    return () => window.clearTimeout(first);
  }, [loadMonth, start]);

  const current = months[today.slice(0, 7)];
  if (current === undefined) return <ModalDialog panel="screen" title="Didn’t use PNC" onClose={onClose}>
    {failed === null ? <p className="field-note" role="status">Loading PNC days…</p> : <p className="module-message module-message--error" role="alert">{failed}</p>}</ModalDialog>;

  const cutoff = clockLabel(current.cutoff), manage = current.manage;
  const day = mode === "today" ? today : mode === "yesterday" ? yesterday : other;
  const summary = (date: string) => months[date.slice(0, 7)]?.days.find((item) => item.date === date);
  const chosen = day === null ? undefined : summary(day), closed = day !== null && months[day.slice(0, 7)]?.closed === true;
  const taken = chosen !== undefined && chosen.receipt !== null, drops = chosen?.drop_count ?? 0, cents = chosen?.drops_cents ?? 0;
  const ended = (date: string) => date === current.today ? `Open until ${cutoff}` : `Ended ${cutoff}`;
  const note = (date: string) => { const item = summary(date); return `${ended(date)}${!manage || item === undefined ? "" : item.receipt === null ? date === current.today ? "" : ". No receipt yet" : item.receipt.not_used ? ". Marked not used" : ". Receipt in"}`; };
  const choose = (next: Mode) => { setMode(next); setProblem(null); };
  const option = (value: Mode, label: string, text: string) => <label className={`pnc-ask__option${mode === value ? " pnc-ask__option--on" : ""}`}>
    <input type="radio" name="pnc_not_used_day" value={value} checked={mode === value} disabled={busy} onChange={() => choose(value)} /><span><strong>{label}</strong><small>{text}</small></span></label>;
  const show = (next: string) => { setShown(next); if (months[next] === undefined) void loadMonth(next); };
  const data = months[shown], earliest = shiftDay(today, -366);
  async function save() {
    if (day === null || busy) return;
    setBusy(true); setProblem(null);
    try {
      const saved = await apiSend<NotUsedReceipt>(`${base}/pnc-days/${day}/not-used`, "POST", {}, idempotencyKey("pnc-not-used"), undefined, undefined, intentFor("pnc.receipt", base));
      await onSaved(saved.matches === false ? `Saved. ${dayLabel(day)} is $0.00, but PNC drops are recorded on it. ${manage ? "Fix the difference or write a reason." : "Your manager was told."}` : `Saved. ${dayLabel(day)} is $0.00 and matches the drops.`);
      onClose();
    } catch (error) {
      setProblem(error instanceof TypeError ? "The connection dropped while saving. Check the signal and try again." : error instanceof Error && error.message ? error.message : "It could not be saved. Try again.");
      setBusy(false); void loadMonth(day.slice(0, 7));
    }
  }

  return <ModalDialog panel="screen" title="Didn’t use PNC" onClose={onClose}><div className="pnc-ask">
    <fieldset className="pnc-ask__options pnc-not-used__days" disabled={busy}><legend>Which day was the PNC machine not used?</legend>
      {option("today", `Today · ${dayLabel(today)}`, note(today))}
      {option("yesterday", `Yesterday · ${dayLabel(yesterday)}`, note(yesterday))}
      {manage && option("other", "Another day", mode === "other" && other !== null ? `${dayLabel(other)}. ${note(other)}` : "Choose it on the calendar")}
    </fieldset>
    {mode === "other" && <div className="pnc-ask__calendar" role="group" aria-label="Choose a PNC day">
      <div className="pnc-ask__month">
        <button type="button" className="module-button module-button--secondary" aria-label="Previous month" disabled={shown <= earliest.slice(0, 7)} onClick={() => show(shiftDay(`${shown}-01`, -1).slice(0, 7))}>‹</button>
        <strong>{new Date(`${shown}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}</strong>
        <button type="button" className="module-button module-button--secondary" aria-label="Next month" disabled={shown >= today.slice(0, 7)} onClick={() => show(shiftDay(`${shown}-28`, 5).slice(0, 7))}>›</button>
      </div>
      <div className="pnc-ask__grid">
        {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((name) => <span key={name} aria-hidden="true">{name}</span>)}
        {calendarCells(shown).map((date, index) => date === null ? <span key={`blank-${index}`} /> : <button key={date} type="button" aria-label={dayLabel(date)} aria-pressed={other === date}
          disabled={busy || date > today || date < earliest || data === undefined || data.closed || (summary(date)?.receipt ?? null) !== null} onClick={() => { setOther(date); setProblem(null); }}>{Number(date.slice(8))}</button>)}
      </div>
      <p className="field-note">{data?.closed === true ? "This month is closed. The owner can reopen it in Reports, Months." : "Days that already have a receipt can’t be picked."}</p>
    </div>}
    {manage && chosen !== undefined && !taken && <section className="pnc-not-used__effect" aria-live="polite" aria-label={`PNC report for ${dayLabel(chosen.date)}`}>
      <div className="pnc-trio"><div><span>PNC receipt</span><strong>$0.00</strong></div><div><span>PNC drops</span><strong>{centsText(cents)}</strong></div>
        <div className={cents === 0 ? "" : "pnc-trio__bad"}><span>Difference</span><strong>{signedCents(-cents)}</strong></div></div>
      {cents === 0 ? <p className="pnc-ask__verdict pnc-ask__verdict--match">{drops === 0 ? "It matches: no PNC drops on this day." : "It matches the drops."}</p> : <>
        <p className="pnc-ask__verdict pnc-ask__verdict--warn">{drops === 0 ? `${centsText(cents)} was added to PNC on this day from Cash reconciliation.` : drops === 1 ? "1 PNC drop is recorded on this day." : `${drops} PNC drops are recorded on this day.`} If the machine was used, add its receipt instead. If a drop has the wrong type or day, open it and change it. If you save $0.00, the day shows <span className="pnc-not-used__amount">{signedCents(-cents)}</span> and needs a reason.</p>
        <a className="module-button module-button--secondary" href={`/operations?location=${locationId}&date=${chosen.date}&module=pnc&day=${chosen.date}`}>{drops === 1 ? "See the drop" : drops === 0 ? "See this day" : `See the ${drops} drops`}</a></>}
    </section>}
    {taken && <p className="pnc-ask__verdict pnc-ask__verdict--warn" role="status">{chosen.receipt?.not_used === true ? `${dayLabel(chosen.date)} is already marked not used.` : `${dayLabel(chosen.date)} already has a receipt, so the machine was used.`}</p>}
    {closed && mode !== "other" && <p className="module-message module-message--error" role="alert">This month is closed. The owner can reopen it in Reports, Months.</p>}
    {!taken && !closed && <p className="pnc-ask__verdict pnc-ask__verdict--wait">No photo needed. The receipt is saved as $0.00 with your name and the time.{manage ? "" : " Your manager sees it, and is told if PNC money was dropped that day. You can undo it during your shift."}</p>}
    {problem !== null && <p className="module-message module-message--error" role="alert">{problem}</p>}
    <div className="pnc-ask__actions tx-foot">
      <button type="button" className="module-button" disabled={day === null || busy || closed || taken} aria-busy={busy} onClick={() => void save()}>{busy ? "Saving…" : day === null ? "Choose a day to continue" : `Save $0.00 for ${dayLabel(day)}`}</button>
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onClose}>Back</button>
    </div>
  </div></ModalDialog>;
}
