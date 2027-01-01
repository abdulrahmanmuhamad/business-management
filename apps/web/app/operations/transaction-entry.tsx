"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ModalDialog } from "../modal-dialog";
import { ApiRequestError, apiGet, apiSend, idempotencyKey, intentAt, type ApiRecord, type PageResult } from "../module-client-utils";
import type { TransactionsDay } from "@bm/database";
import { useLiveNow } from "../refresh-signal";
import { dayLabel, dayTimeLabel } from "../../lib/pnc-day";
import { categoryText, entryMoney, entryName, evidenceOf, periodText, purposeText, revisionText, unchangedBody, type Entry } from "../../lib/transactions-day";
import { EntryPhotoGallery } from "./entry-photo-field";
import { PncDayQuestion, questionEntry, refusalOf, type PncRefusal } from "./pnc-day-question";
import { AddPhoto, EntryCancel, EntryEdit, type TxContext } from "./transaction-forms";
import { TxIcon, TxPill } from "./tx-parts";

const messageOf = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;
type View = "detail" | "edit" | "cancel";
type Names = ReadonlyMap<string, string>;

/**
 * One entry, opened (owner, 19 Dec 2026; canvas "Daily transactions redesign"): what it is, its PNC day, its photo and
 * its history, and from here changing it, adding a photo, cancelling it or putting it on a PNC report.
 */
export function EntryPanel({ tx, kind, id, row: listed, names: listedNames, onChanged, onClose }: {
  readonly tx: TxContext; readonly kind: Entry["kind"]; readonly id: string;
  /** The entry as the day's list shows it now; missing when the entry is on another day. */
  readonly row: Entry | undefined; readonly names: Names; readonly onChanged: () => void; readonly onClose: () => void;
}) {
  const plural = kind === "payout" ? "payouts" : "safe-drops", base = `${tx.endpoint}/${plural}/${id}`, word = kind === "payout" ? "Payout" : "Safe Drop";
  const [record, setRecord] = useState<ApiRecord | null>(null), [history, setHistory] = useState<readonly ApiRecord[]>([]), [far, setFar] = useState<{ readonly row: Entry | undefined; readonly names: Names } | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading"), [problem, setProblem] = useState(""), [notice, setNotice] = useState("");
  const [view, setView] = useState<View>("detail"), [adding, setAdding] = useState(false), [changed, setChanged] = useState(""), [question, setQuestion] = useState<{ readonly body: ApiRecord; readonly saved: () => void } | null>(null);
  const generation = useRef(0), tell = useRef(tx), onAsk = useRef(onChanged), now = Date.parse(useLiveNow(""));
  useEffect(() => { tell.current = tx; onAsk.current = onChanged; });

  /** Reads the entry again. Actions come only from a fresh read, never from what a save answered. */
  const load = useCallback(async (note = ""): Promise<{ readonly record: ApiRecord; readonly history: readonly ApiRecord[]; readonly names: Names } | null> => {
    const mine = ++generation.current;
    setPhase("loading"); setProblem(""); setNotice(note);
    try {
      const fresh = await apiGet<ApiRecord>(base), open = fresh.projection !== "restricted";
      const [revisions, day] = await Promise.all([open ? apiGet<PageResult>(`${base}/revisions?limit=50`) : Promise.resolve<PageResult>({ items: [] }),
        apiGet<TransactionsDay>(`${tell.current.endpoint}/transactions-day?business_date=${String(fresh.business_date)}&part=${kind === "payout" ? "payouts" : "safe_drops"}`)]);
      if (mine !== generation.current) return null;
      const names = new Map(day.people.map((person) => [person.id, person.name]));
      setRecord(fresh); setHistory(revisions.items ?? []); setFar({ row: day.entries.find((entry) => entry.id === id), names }); setPhase("ready");
      return { record: fresh, history: revisions.items ?? [], names };
    } catch (error) {
      if (mine !== generation.current) return null;
      // An entry that can't be opened (an employee's older day) says so here; whether the page itself is still allowed is for its own read.
      if (error instanceof ApiRequestError && error.status === 404) { setPhase("failed"); setProblem("This entry can’t be opened here. Employees can open entries of today and yesterday."); onAsk.current(); return null; }
      if (tell.current.denied(error)) return null;
      setPhase("failed"); setProblem(messageOf(error, "The entry could not be loaded."));
      return null;
    }
  }, [base, id, kind]);
  useEffect(() => { const count = generation, first = window.setTimeout(() => void load(), 0); return () => { window.clearTimeout(first); count.current++; }; }, [load]);
  // The list refreshes by itself. An entry that moved on there is read again here, unless something is being typed.
  const listedVersion = listed?.version, version = record === null ? undefined : Number(record.version);
  useEffect(() => {
    if (phase !== "ready" || view !== "detail" || question !== null || adding || listedVersion === undefined || version === undefined || listedVersion <= version) return;
    const again = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(again);
  }, [listedVersion, version, phase, view, question, adding, load]);

  const row = listed !== undefined && listed.version === version ? listed : far?.row ?? listed, names: Names = new Map([...(far?.names ?? []), ...listedNames]);
  const nameOf = (revision: ApiRecord) => names.get(String((revision.actor as { id?: unknown } | undefined)?.id)) ?? "Someone";
  const lines = (items: readonly ApiRecord[], who = nameOf) => items.map((item, index) => ({ key: String(item.revision_id), at: String(item.committed_at), text: revisionText(item, items[index - 1] ?? null, { name: who(item), labels: tx.labels, timezone: tx.timezone }) }));
  const title = view === "edit" ? "Change entry" : view === "cancel" ? "Cancel entry" : row === undefined ? word : entryName(row, tx.labels);

  /** Someone saved the entry first: reads it again and says what they did. What was typed stays in the form. */
  async function conflict(): Promise<string | null> {
    const before = record?.version, fresh = await load();
    onChanged();
    // The entry is as it was: the refusal was about something else (a payment already counted in someone's pay).
    if (fresh !== null && fresh.record.version === before) return null;
    if (fresh === null) return "Someone changed this entry first. Nothing you chose was saved.";
    const last = lines(fresh.history, (item) => fresh.names.get(String((item.actor as { id?: unknown } | undefined)?.id)) ?? "Someone").at(-1);
    return last === undefined ? "Someone changed this entry first." : `${last.text} at ${new Date(last.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tx.timezone })}.`;
  }
  const stuck = (error: unknown) => record?.purpose === "Payroll" ? "This payment is already counted in the employee’s pay, so it can’t be changed this way." : messageOf(error, "The change was not saved. Try again.");
  const isConflict = (error: unknown) => error instanceof ApiRequestError && error.status === 409 && error.code === "STATE_CONFLICT" && !/cash reconciliation/iu.test(error.message);

  async function correct(body: ApiRecord, saved: () => void): Promise<string | null> {
    // Money changed to PNC asks which day's PNC report it goes on (owner, 19 Dec 2026); that answer saves it.
    if (kind === "safe_drop" && body.category === "PNC Safe" && record?.category !== "PNC Safe") { setQuestion({ body, saved }); return null; }
    try {
      await apiSend(`${base}/corrections`, "POST", body, idempotencyKey(kind === "payout" ? "payout-correction" : "safe-drop-correction"), undefined, undefined, intentAt("operations.correction", tx.locationId));
    } catch (error) {
      if (tx.denied(error)) return null;
      if (isConflict(error)) { const who = await conflict(); if (who === null) return stuck(error); setChanged(who); return "Nothing was saved. What you typed is still here: check it against the new version and save again."; }
      return messageOf(error, "The change was not saved. Try again.");
    }
    saved(); setChanged(""); setView("detail"); onChanged();
    await load("Changes saved.");
    return null;
  }
  async function savePncDay(day: string): Promise<PncRefusal | null> {
    if (question === null || record === null) return { kind: "other", text: "This entry was closed. Open it again." };
    try {
      await apiSend(`${base}/corrections`, "POST", { ...question.body, pnc_day: day }, idempotencyKey("safe-drop-correction"), undefined, undefined, intentAt("operations.correction", tx.locationId));
    } catch (error) {
      if (tx.denied(error)) { setQuestion(null); return null; }
      if (isConflict(error)) { const who = await conflict(); return who === null ? refusalOf(error) : { kind: "changed", text: who }; }
      return refusalOf(error);
    }
    question.saved(); setQuestion(null); setChanged(""); setView("detail"); onChanged();
    await load(`Saved. The money is on the PNC report for ${dayLabel(day)}.`);
    return null;
  }
  async function cancel(reason: string): Promise<string | null> {
    try {
      await apiSend(`${base}/cancellation`, "POST", { expected_version: record?.version, cancellation_reason: reason }, idempotencyKey(kind === "payout" ? "payout-cancellation" : "safe-drop-cancellation"), undefined, undefined, intentAt("operations.cancellation", tx.locationId));
    } catch (error) {
      if (tx.denied(error)) return null;
      if (isConflict(error)) { const who = await conflict(); return who === null ? stuck(error) : `${who} Nothing was cancelled. Check the entry, then cancel it again if you still need to.`; }
      return messageOf(error, "The entry was not cancelled. Try again.");
    }
    setView("detail"); onChanged();
    await load(`${word} cancelled. It stays in the list under “Cancelled”.`);
    return null;
  }

  if (record === null || row === undefined) return <ModalDialog panel="screen" title={title} onClose={onClose}>
    {phase === "loading" ? <p className="field-note" role="status">Loading the entry…</p>
      : <div className="tx-form"><p className="module-message module-message--error" role="alert">{problem || "This entry is not on this day any more."}</p><button type="button" className="module-button module-button--secondary" onClick={() => void load()}>Try again</button></div>}
  </ModalDialog>;

  const active = record.status !== "cancelled", hidden = record.projection === "restricted", evidence = evidenceOf(record), pnc = record.category === "PNC Safe";
  const capabilities = record.capabilities as { can_correct?: boolean; can_cancel?: boolean } | undefined;
  const fresh = phase === "ready", mayCorrect = fresh && active && row.can_correct && capabilities?.can_correct !== false, mayCancel = fresh && active && row.can_cancel && capabilities?.can_cancel !== false;
  const deadline = String(record.correction_deadline_at ?? record.editable_until ?? ""), over = deadline !== "" && Date.parse(deadline) <= now;
  const author = row.author ?? "Someone", pncDay = typeof record.pnc_day === "string" ? dayLabel(record.pnc_day) : null;
  const changedBox = changed === "" ? null : <div className="tx-changed" role="status"><strong>Someone changed this entry first</strong><p>{changed}</p><button type="button" className="module-button module-button--secondary" onClick={() => { setChanged(""); setView("detail"); }}>Show the new version</button></div>;
  const facts: readonly (readonly [string, string])[] = hidden ? [["Business day", dayLabel(String(record.business_date))], ["Status", active ? "Active" : "Cancelled"]] : [
    [kind === "safe_drop" ? "Dropped" : "Paid", dayTimeLabel(String(record.occurred_at), tx.timezone)],
    ...(kind === "payout" ? [["For", purposeText(row.purpose, tx.labels, row.category_name)] as const, ...(row.payee !== null ? [[row.purpose === "Payroll" ? "Employee" : "Vendor", row.payee] as const] : []),
      ...(row.pay_period !== null ? [["Pay period", periodText(row.pay_period.from, row.pay_period.through)] as const] : []), ...(row.invoice_number !== null ? [["Invoice number", row.invoice_number] as const] : []),
      ["Paid with", row.method === "Check" ? `Check${row.check_number === null ? "" : ` ${row.check_number}`}` : "Cash"] as const] : []),
    ...(row.for_person ? [["For", row.for_person] as const] : []),
    [row.for_person ? "Entered by" : "Recorded by", row.mine ? `${author} (you)` : author], ["Saved", dayTimeLabel(String(record.created_at), tx.timezone)], ["Business day", dayLabel(String(record.business_date))],
    ...(kind === "safe_drop" && tx.pncSafe ? [["PNC report day", pncDay ?? "Not on PNC"] as const] : []), ["Note", String(record.notes ?? "").trim() || "None"]];

  return <><ModalDialog panel="screen" title={title} onClose={onClose}>
    {view === "edit" ? <EntryEdit key={id} tx={tx} kind={kind} record={record} paid={row.payee} changed={changedBox} onSubmit={correct} onBack={() => { setChanged(""); setView("detail"); }} />
      : view === "cancel" ? <EntryCancel tx={tx} entry={row} onSubmit={cancel} onBack={() => setView("detail")} />
      : <div className="tx-form">
        {notice !== "" && <p className="module-message module-message--success" role="status">{notice}</p>}
        {phase === "loading" && <p className="field-note" role="status">Loading the entry…</p>}
        {phase === "failed" && <div className="tx-changed"><p role="alert">{notice !== "" ? "It was saved, but the entry could not be shown again." : problem}</p><button type="button" className="module-button module-button--secondary" onClick={() => void load(notice)}>Try again</button></div>}
        <div className="tx-row"><strong className={`tx-figure${active ? "" : " tx-struck"}`}>{entryMoney(row)}</strong><TxPill tone={active ? "ok" : "bad"}>{active ? "Active" : "Cancelled"}</TxPill></div>
        {!active && row.cancelled !== null && <p className="tx-note tx-note--quiet">Cancelled by {row.cancelled.by}, {dayTimeLabel(row.cancelled.at, tx.timezone)}: “{row.cancelled.reason}”. Not in any total.</p>}
        {hidden && <p className="tx-note tx-note--quiet">Only people who may see pay can see who was paid, how much and the note.</p>}
        {kind === "safe_drop" && mayCorrect && tx.pncSafe && (pnc
          ? <div className="pnc-prompt pnc-prompt--quiet"><p>This money is on the PNC report for <strong>{pncDay}</strong>.</p><button type="button" className="module-button module-button--secondary" onClick={() => setQuestion({ body: { ...unchangedBody(kind, record), category: "PNC Safe" }, saved: () => undefined })}>Change PNC day</button></div>
          : <div className="pnc-prompt"><div><strong>Did this money go in the PNC safe?</strong><p>Change it to PNC and choose which day’s PNC report it goes on.</p></div><button type="button" className="module-button" onClick={() => setQuestion({ body: { ...unchangedBody(kind, record), category: "PNC Safe" }, saved: () => undefined })}>Change to PNC</button></div>)}
        <dl className="tx-facts">{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        {!hidden && <section className="tx-photo" aria-label="Photo"><div className="tx-row"><span><strong>Photo</strong>{evidence.length === 0 && <small>{row.evidence_ids === null ? "Not shown to you" : "None yet"}</small>}</span>
          {mayCorrect && !adding && <button type="button" className="module-button module-button--secondary" onClick={() => { setAdding(true); setNotice(""); }}><TxIcon name="camera" />{evidence.length === 0 ? "Add photo" : "Add another photo"}</button>}</div>
          {evidence.length > 0 && <EntryPhotoGallery evidenceIds={evidence} canView />}
          {adding && mayCorrect && <AddPhoto tx={tx} entry={{ id, kind }} heading={false} label={kind === "payout" ? "Photo of the receipt" : "Photo of the drop slip"} onSaved={() => { setAdding(false); onChanged(); void load("Photo saved."); }} />}</section>}
        {!hidden && history.length > 0 && <section className="tx-history" aria-label="History"><h3>History</h3><ol>{lines(history).map((line) => <li key={line.key}>{dayTimeLabel(line.at, tx.timezone)} · {line.text}</li>)}</ol></section>}
        {!hidden && active && deadline !== "" && <p className="field-note">{over ? `The 36 hours to change it ended ${dayTimeLabel(deadline, tx.timezone)}. Only the owner can change it now.`
          : `${row.mine ? "You" : author} and managers can change it until ${dayTimeLabel(deadline, tx.timezone)} (36 hours after it was saved). After that only the owner can.`}</p>}
        {(mayCancel || mayCorrect) && <div className="tx-foot tx-foot--row">{mayCancel && <button type="button" className="module-button tx-danger-outline" onClick={() => { setNotice(""); setView("cancel"); }}>Cancel entry</button>}
          {mayCorrect && <button type="button" className="module-button module-button--secondary" onClick={() => { setNotice(""); setView("edit"); }}>Change details</button>}</div>}
      </div>}
  </ModalDialog>
  {question !== null && <PncDayQuestion locationId={tx.locationId} timezone={tx.timezone} pncName={tx.labels.pnc_safe} onChoose={savePncDay} onClose={() => setQuestion(null)} onShowEntry={() => { setQuestion(null); setChanged(""); setView("detail"); }}
    entry={questionEntry({ ...record, occurred_at: question.body.occurred_at, amount: question.body.amount }, categoryText(record.category as Entry["category"], tx.labels, row.category_name), author)} />}</>;
}
