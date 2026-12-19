"use client";

import { useCallback, useEffect, useState } from "react";
import { ModalDialog } from "../modal-dialog";
import { ApiRequestError, apiGet, apiSend, idempotencyKey, intentAt, type ApiRecord } from "../module-client-utils";
import { calendarCells, centsText, clockLabel, dayLabel, dayTimeLabel, pncDayEffect, pncDayOf, shiftDay, signedCents, type PncDaySummary } from "../../lib/pnc-day";

/**
 * "Which day's PNC report should this money be added to?" (owner, 19 Dec 2026; canvas "Daily transactions redesign").
 * Nothing is chosen for the person and nothing is saved until they choose. Managers and owners see what the choice does
 * to that day's report; employees only choose.
 */
interface PncMonth { readonly month: string; readonly today: string; readonly manage: boolean; readonly owner: boolean; readonly cutoff: string; readonly closed: boolean; readonly days: readonly PncDaySummary[] }
interface Balances { readonly setup: { readonly start_date: string; readonly weekend_mode: string } | null; readonly ones: { readonly balance: number } | null; readonly weekend: { readonly balance: number } | null }

export interface PncQuestionEntry {
  readonly cents: number; readonly occurredAt: string; readonly person: string;
  /** What the entry is now, as this location names it, and its stored category. */
  readonly name: string; readonly category: string;
  /** The PNC day it counts on now, when it is PNC already. */
  readonly pncDay: string | null;
}

/** Why a change to PNC was refused. `moved`, `closed` and `changed` take the place of the question, with what to do next. */
export interface PncRefusal { readonly kind: "moved" | "closed" | "changed" | "late" | "other"; readonly text: string }
const refusalTitle = { moved: "This money is already on a PNC report", closed: "The month is closed", changed: "Someone changed this entry first", late: "The 36 hours to change it are over" } as const;

/** The screen that takes the place of the question when the money can't be changed to PNC. */
export function PncBlocked({ refusal, locationId, manage = false, owner = false, onShowEntry, onBack, onClose }: { readonly refusal: PncRefusal & { readonly kind: Exclude<PncRefusal["kind"], "other"> }; readonly locationId: string; readonly manage?: boolean; readonly owner?: boolean; readonly onShowEntry?: (() => void) | undefined; readonly onBack: () => void; readonly onClose: () => void }) {
  return <ModalDialog panel="screen" title="Can’t change to PNC" onClose={onClose}><div className="tx-form">
    <section className="tx-blocked" role="alert"><h3>{refusalTitle[refusal.kind]}</h3><p>{refusal.text}{refusal.kind === "changed" ? " Nothing you chose was saved. Look at the new version, then choose the day again." : ""}</p>
      {refusal.kind === "moved" && manage && <a className="module-button module-button--secondary" href={`/cash?location=${locationId}`}>Open Cash reconciliation</a>}
      {refusal.kind === "closed" && owner && <a className="module-button module-button--secondary" href={`/reports?location=${locationId}&view=months`}>Open Months</a>}
      {refusal.kind === "changed" && onShowEntry !== undefined && <button type="button" className="module-button module-button--secondary" onClick={onShowEntry}>Show the new version</button>}</section>
    <div className="tx-foot"><button type="button" className="module-button module-button--secondary" onClick={onBack}>Back</button></div></div></ModalDialog>;
}

type Mode = "" | "dropped" | "open" | "other";

export function PncDayQuestion({ locationId, timezone, entry, pncName, onChoose, onClose, onShowEntry }: {
  readonly locationId: string; readonly timezone: string; readonly entry: PncQuestionEntry; readonly pncName: string;
  /** Saves with the chosen day; resolves to the reason when it was refused. */
  readonly onChoose: (day: string) => Promise<PncRefusal | null>; readonly onClose: () => void;
  /** Goes to the entry as it is now, after someone else changed it. */
  readonly onShowEntry?: () => void;
}) {
  const [months, setMonths] = useState<Readonly<Record<string, PncMonth>>>({});
  const [current, setCurrent] = useState<PncMonth | null>(null), [failed, setFailed] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(""), [other, setOther] = useState<string | null>(null), [shown, setShown] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<PncRefusal | null>(null), [balance, setBalance] = useState<{ readonly now: number } | null>(null);
  const base = `/api/v1/locations/${locationId}/pnc-days`;

  const loadMonth = useCallback(async (month: string): Promise<PncMonth | null> => {
    try { const value = await apiGet<PncMonth>(`${base}?month=${month}`); setMonths((all) => ({ ...all, [month]: value })); return value; }
    catch (error) { setFailed(error instanceof Error ? error.message : "The PNC days could not be loaded."); return null; }
  }, [base]);
  useEffect(() => {
    let live = true;
    const first = window.setTimeout(() => {
      void loadMonth(new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit" }).format(new Date()).slice(0, 7)).then((value) => {
        if (!live || value === null) return;
        setCurrent(value); setShown(value.today.slice(0, 7));
        for (const month of new Set([pncDayOf(entry.occurredAt, timezone, value.cutoff).slice(0, 7), value.today.slice(0, 7)])) if (month !== value.month) void loadMonth(month);
        // The balance the money leaves, for people who may see it. Without access the line is left out.
        if (value.manage && entry.pncDay === null) apiGet<Balances>(`/api/v1/cash?location=${locationId}`)
          .then((cash) => { const side = entry.category === "Reg Safe" ? cash.weekend : cash.ones; // Weekday Weekend Safe Drops count as 1's and 5's where the store keeps only Saturday and Sunday as weekend money.
            const plain = cash.setup !== null && (entry.category !== "Reg Safe" || cash.setup.weekend_mode === "all");
            if (live && plain && side !== null) setBalance({ now: side.balance }); }, () => undefined);
      });
    }, 0);
    return () => { live = false; window.clearTimeout(first); };
  }, [entry.category, entry.occurredAt, entry.pncDay, loadMonth, locationId, timezone]);

  if (problem !== null && problem.kind !== "other") return <PncBlocked refusal={{ kind: problem.kind, text: problem.kind === "closed" ? "This entry or the day you picked is in a closed month. The owner can reopen the month for 24 hours in Reports, Months." : problem.text }} locationId={locationId} manage={current?.manage === true} owner={current?.owner === true} onShowEntry={onShowEntry} onClose={onClose}
    onBack={problem.kind === "changed" && onShowEntry !== undefined ? onShowEntry : () => setProblem(null)} />;
  const title = entry.pncDay === null ? "Change to PNC" : "Change PNC day";
  if (current === null) return <ModalDialog panel="screen" title={title} onClose={onClose}>
    {failed === null ? <p className="field-note" role="status">Loading PNC days…</p> : <p className="module-message module-message--error" role="alert">{failed}</p>}
  </ModalDialog>;

  const dropped = pncDayOf(entry.occurredAt, timezone, current.cutoff), today = current.today, cutoff = clockLabel(current.cutoff);
  const day = mode === "dropped" ? dropped : mode === "open" ? today : mode === "other" ? other : null;
  const summary = (date: string) => months[date.slice(0, 7)]?.days.find((item) => item.date === date);
  const chosen = day === null ? undefined : summary(day);
  const effect = chosen === undefined || day === null ? null : pncDayEffect(chosen, entry.cents, today, entry.pncDay === day);
  const closed = day !== null && months[day.slice(0, 7)]?.closed === true;
  const unchanged = day !== null && entry.pncDay === day;
  const receiptTag = (date: string) => { const item = summary(date); return !current.manage || item === undefined ? null
    : <span className={`pnc-ask__tag${item.receipt ? " pnc-ask__tag--ok" : ""}`}>{item.receipt ? "Receipt in" : "No receipt yet"}</span>; };
  const choose = (next: Mode) => { setMode(next); setProblem(null); };
  const option = (value: Exclude<Mode, "">, label: string, note: string, tag: React.ReactNode) => <label className={`pnc-ask__option${mode === value ? " pnc-ask__option--on" : ""}`}>
    <input type="radio" name="pnc_day_choice" value={value} checked={mode === value} disabled={busy} onChange={() => choose(value)} />
    <span><strong>{label}</strong><small>{note}</small></span>{tag}</label>;
  async function save() {
    if (day === null || busy) return;
    setBusy(true); setProblem(null);
    const refusal = await onChoose(day);
    setBusy(false);
    if (refusal !== null) setProblem(refusal);
  }
  const month = shown ?? today.slice(0, 7), data = months[month];
  const show = (next: string) => { setShown(next); if (months[next] === undefined) void loadMonth(next); };
  const from = entry.category === "Reg Safe" || entry.category === "Liquid Cash" ? entry.name : null;

  return <ModalDialog panel="screen" title={title} onClose={onClose}>
    <div className="pnc-ask">
      <div className="pnc-ask__entry"><span><strong>{entry.pncDay === null ? <>{entry.name} <span aria-hidden="true">→</span><span className="visually-hidden">to</span> {pncName}</> : `${pncName} · on ${dayLabel(entry.pncDay)}`}</strong>
        <small>Dropped {dayTimeLabel(entry.occurredAt, timezone)} · {entry.person}</small></span><strong>{centsText(entry.cents)}</strong></div>
      <fieldset className="pnc-ask__options" disabled={busy}>
        <legend>Which day’s PNC report should this {centsText(entry.cents)} be added to?</legend>
        <p className="field-note">Pick the day whose PNC receipt includes this cash. A PNC day runs {cutoff} to {cutoff}.</p>
        {option("dropped", dayLabel(dropped), "The PNC day when it was dropped", receiptTag(dropped))}
        {dropped !== today && option("open", dayLabel(today), `The PNC day open now, until ${cutoff}`, receiptTag(today))}
        {option("other", "Another day", mode === "other" && other !== null ? dayLabel(other) : "Choose it on the calendar", null)}
      </fieldset>
      {mode === "other" && <div className="pnc-ask__calendar" role="group" aria-label="Choose a PNC day">
        <div className="pnc-ask__month">
          <button type="button" className="module-button module-button--secondary" aria-label="Previous month" disabled={month <= shiftDay(today, -366).slice(0, 7)} onClick={() => show(shiftDay(`${month}-01`, -1).slice(0, 7))}>‹</button>
          <strong>{new Date(`${month}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}</strong>
          <button type="button" className="module-button module-button--secondary" aria-label="Next month" disabled={month >= today.slice(0, 7)} onClick={() => show(shiftDay(`${month}-28`, 5).slice(0, 7))}>›</button>
        </div>
        {data?.closed === true && <p className="field-note">This month is closed. The owner can reopen it in Reports, Months.</p>}
        <div className="pnc-ask__grid">
          {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((name) => <span key={name} aria-hidden="true">{name}</span>)}
          {calendarCells(month).map((date, index) => date === null ? <span key={`blank-${index}`} /> : <button key={date} type="button" aria-label={dayLabel(date)} aria-pressed={other === date}
            disabled={busy || date > today || date < shiftDay(today, -366) || data === undefined || data.closed} onClick={() => { setOther(date); setProblem(null); }}>{Number(date.slice(8))}</button>)}
        </div>
      </div>}
      {day !== null && current.manage && effect !== null && <section className="pnc-ask__effect" aria-live="polite" aria-label={`PNC report for ${dayLabel(day)}`}>
        <table><caption>PNC report · {dayLabel(day)}</caption><thead><tr><th scope="col"><span className="visually-hidden">Line</span></th><th scope="col">Now</th><th scope="col">After</th></tr></thead>
          <tbody><tr><th scope="row">PNC drops</th><td>{centsText(effect.dropsNow)}</td><td>{centsText(effect.dropsAfter)}</td></tr>
            <tr><th scope="row">Receipt</th>{[0, 1].map((key) => <td key={key}>{effect.receipt === null ? "Not in yet" : centsText(effect.receipt)}</td>)}</tr>
            <tr><th scope="row">Difference</th><td>{effect.differenceNow === null ? "—" : signedCents(effect.differenceNow)}</td><td>{effect.differenceAfter === null ? "—" : signedCents(effect.differenceAfter)}</td></tr></tbody></table>
        <p className={`pnc-ask__verdict pnc-ask__verdict--${effect.tone}`}>{unchanged ? "The money is on this day already." : effect.message}</p>
      </section>}
      {day !== null && !current.manage && <p className="pnc-ask__verdict pnc-ask__verdict--wait" role="status">Your {centsText(entry.cents)} will be added to the PNC report for {dayLabel(day)}. Your manager will see that you changed it.</p>}
      {closed && <p className="module-message module-message--error" role="alert">This month is closed. The owner can reopen it in Reports, Months.</p>}
      {current.manage && <p className="field-note">{from !== null && balance !== null ? `${from} balance goes from ${centsText(balance.now)} to ${centsText(balance.now - entry.cents)}. ` : ""}The entry keeps its own business day in Daily transactions.</p>}
      {problem !== null && <p className="module-message module-message--error" role="alert">{problem.text}</p>}
      <div className="pnc-ask__actions tx-foot">
        <button type="button" className="module-button" disabled={day === null || busy || closed || unchanged} aria-busy={busy} onClick={() => void save()}>
          {busy ? "Saving…" : day === null ? "Choose a day to continue" : entry.pncDay === null ? `Change to PNC for ${dayLabel(day)}` : `Move to ${dayLabel(day)}`}</button>
        <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onClose}>Back, don’t change it</button>
      </div>
    </div>
  </ModalDialog>;
}

const moneyOf = (record: ApiRecord): { currency: string; minor_units: string } => record.amount as { currency: string; minor_units: string };
export const questionEntry = (record: ApiRecord, name: string, person: string): PncQuestionEntry => ({
  cents: Number(moneyOf(record).minor_units), occurredAt: String(record.occurred_at), person, name, category: String(record.category),
  pncDay: record.category === "PNC Safe" && typeof record.pnc_day === "string" ? record.pnc_day : null
});

/** Saves a recorded entry as PNC on the chosen day, with everything else as it is. */
export function savePncDay(locationId: string, record: ApiRecord, day: string): Promise<ApiRecord> {
  return apiSend<ApiRecord>(`/api/v1/locations/${locationId}/safe-drops/${String(record.id)}/corrections`, "POST", {
    expected_version: record.version, occurred_at: record.occurred_at, category: "PNC Safe", amount: moneyOf(record), pnc_machine_id: null, pnc_day: day,
    notes: String(record.notes ?? ""), evidence_ids: record.evidence_ids ?? []
  }, idempotencyKey("safe-drop-correction"), undefined, undefined, intentAt("operations.correction", locationId));
}

/** The question for an entry known by its id (Fix PNC): reads the entry, asks, and saves. */
export function PncDayQuestionFor({ locationId, timezone, recordId, person, nameOf, pncName, onSaved, onClose }: {
  readonly locationId: string; readonly timezone: string; readonly recordId: string; readonly person: string; readonly pncName: string;
  readonly nameOf: (category: string) => string; readonly onSaved: (day: string) => void; readonly onClose: () => void;
}) {
  const [record, setRecord] = useState<ApiRecord | null>(null), [failed, setFailed] = useState<string | null>(null);
  const [tries, setTries] = useState(0), reload = () => { setRecord(null); setFailed(null); setTries((value) => value + 1); };
  useEffect(() => {
    let live = true;
    apiGet<ApiRecord>(`/api/v1/locations/${locationId}/safe-drops/${recordId}`).then((value) => { if (live) setRecord(value); },
      (error: unknown) => { if (live) setFailed(error instanceof Error ? error.message : "The entry could not be loaded."); });
    return () => { live = false; };
  }, [locationId, recordId, tries]);
  const allowed = (record?.capabilities as { can_correct?: boolean } | undefined)?.can_correct === true;
  if (record === null) return <ModalDialog panel="screen" title="Change to PNC" onClose={onClose}>
    {failed !== null ? <p className="module-message module-message--error" role="alert">{failed}</p> : <p className="field-note" role="status">Loading the entry…</p>}</ModalDialog>;
  if (!allowed) return <PncBlocked locationId={locationId} onBack={onClose} onClose={onClose}
    refusal={{ kind: "late", text: `${person} saved this on ${dayTimeLabel(String(record.created_at), timezone)}. From ${dayTimeLabel(String(record.correction_deadline_at ?? record.editable_until), timezone)} only the owner can change it.` }} />;
  return <PncDayQuestion locationId={locationId} timezone={timezone} entry={questionEntry(record, nameOf(String(record.category)), person)} pncName={pncName} onClose={onClose}
    onShowEntry={reload}
    onChoose={async (day) => {
      try { await savePncDay(locationId, record, day); onSaved(day); return null; }
      catch (error) { return error instanceof ApiRequestError && error.status === 409 && error.code === "STATE_CONFLICT" && !/cash reconciliation/iu.test(error.message) ? { kind: "changed", text: "It was saved again while this was open." } : refusalOf(error); }
    }} />;
}

/** A refused change to PNC, as the card the canvas shows in place of the question. */
export function refusalOf(error: unknown): PncRefusal {
  const text = error instanceof Error && error.message ? error.message : "The change was not saved. Try again.";
  if (error instanceof ApiRequestError && error.code === "MONTH_CLOSED") return { kind: "closed", text };
  if (/cash reconciliation/iu.test(text)) return { kind: "moved", text: error instanceof ApiRequestError ? error.details.serverMessage ?? text : text };
  return { kind: "other", text };
}
