"use client";

import { ForPerson, forQuery, useShiftPeople } from "../virtual/auto-clock";
import type { AddedCategory } from "@bm/domain";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Field, focusFirstInvalid } from "../form-field";
import { KeptForm, KeptNotice, useFormSession, useKeptForm } from "../form-session";
import { ModalDialog } from "../modal-dialog";
import { apiGet, apiSend, idempotencyKey, intentAt, moneyMinorUnits, serverFieldErrors, type ApiRecord } from "../module-client-utils";
import { useConfirmLarge } from "../use-confirm-large";
import { addedFor, categoryName, type CashLabels } from "../cash-labels";
import { editedWorkInstant, workInstantInput } from "../../lib/work-record-edit";
import { businessDateForLocationLocal, formatInstantForLocationInput, locationLocalDateTimeToInstant } from "../../lib/location-local-time";
import { clockLabel, dayLabel, dayTimeLabel, pncDayOf } from "../../lib/pnc-day";
import { categoryText, entryDetail, entryMoney, entryName, evidenceOf, unchangedBody, type Entry } from "../../lib/transactions-day";
import { EntryPhotoField, EntryPhotoGallery, useEntryPhoto, type EntryPhoto } from "./entry-photo-field";
import { TxChoices, TxNote, allPages } from "./tx-parts";

/** The panels that record or change an entry (owner, 19 Dec 2026; canvas "Daily transactions redesign"). */
export interface TxContext {
  readonly locationId: string; readonly endpoint: string; readonly timezone: string; readonly businessDayCutoff: string; readonly pncCutoff: string;
  /** The day the page shows, and the business day open now. */
  readonly date: string; readonly today: string;
  readonly labels: CashLabels; readonly isEmployee: boolean; readonly photoRule: boolean; readonly pncSafe: boolean; readonly canUsePayroll: boolean; readonly largeLimit: bigint;
  /** True when the failure means this person may no longer see the page; the page then closes everything. */
  readonly denied: (error: unknown) => boolean;
}
type Errors = Record<string, string>;
type Category = "PNC Safe" | "Reg Safe" | "Liquid Cash" | AddedCategory;
type Purpose = "Vendor" | "Payroll" | "Owner Expense" | AddedCategory;
const OTHER_VENDOR = "other";
/** The store's own categories as choices; a removed one only on an entry that already has it. */
const added = (kind: "safe_drop" | "payout", labels: CashLabels, saved: string) => addedFor(labels, kind, saved).map((item) => ({ value: item.key as AddedCategory, label: item.removed ? `${item.name} (removed)` : item.name }));
const messageOf = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;
const text = (record: ApiRecord | undefined, key: string) => typeof record?.[key] === "string" ? record[key] as string : "";
const dollars = (record: ApiRecord | undefined) => { const minor = (record?.amount as { minor_units?: string } | undefined)?.minor_units; if (minor === undefined) return ""; const padded = minor.padStart(3, "0"); return `${padded.slice(0, -2)}.${padded.slice(-2)}`; };

/** A typed local time as an instant, or a reason in plain words. Editing keeps the exact saved instant when it was not changed. */
export function occurrenceInstant(value: string, tx: Pick<TxContext, "timezone" | "businessDayCutoff">, saved?: unknown): string {
  if (saved !== undefined) return editedWorkInstant(value, saved, tx.timezone);
  const resolved = locationLocalDateTimeToInstant(value, tx.timezone);
  if (resolved.ok) {
    if (!businessDateForLocationLocal(value, tx.businessDayCutoff)) throw new Error("Enter a date and time within the supported range.");
    return resolved.instant;
  }
  if (resolved.reason === "nonexistent") throw new Error(`That local time does not exist in ${tx.timezone} because of the daylight-saving transition.`);
  if (resolved.reason === "ambiguous") throw new Error(`That local time occurs twice in ${tx.timezone}. Choose another time.`);
  if (resolved.reason === "timezone") throw new Error("This location's time zone is not valid. Reload the page.");
  throw new Error("Enter a valid date and time.");
}
/** Checks the amount and time of an entry and says what is wrong beside each field. */
function problems(form: FormData, tx: TxContext, saved?: ApiRecord): { readonly errors: Errors; readonly occurred: string; readonly minor: string } {
  const errors: Errors = {}, minor = moneyMinorUnits(String(form.get("amount") ?? "")) ?? "";
  let occurred = "";
  if (minor === "") errors.amount = "Enter a valid amount, like 25.00.";
  try { occurred = occurrenceInstant(String(form.get("occurred_at") ?? ""), tx, saved?.occurred_at); } catch (error) { errors.occurred_at = messageOf(error, "Enter a valid date and time."); }
  return { errors, occurred, minor };
}
/** A photo is required for employees where the location rule is on; a chosen photo must finish its check first. */
function photoIssue(photo: EntryPhoto, required: boolean): string {
  if (photo.status === "uploading" || photo.status === "checking") return "The photo is still uploading. Try saving again in a moment.";
  if (photo.status === "failed") return "This photo was not accepted. Take another one or remove it.";
  return required && (photo.status !== "ready" || photo.evidenceId === null) ? "Add a photo of the receipt or drop slip before saving." : "";
}
const photoIds = (photo: EntryPhoto): readonly string[] => photo.status === "ready" && photo.evidenceId !== null ? [photo.evidenceId] : [];
/** The time a new entry starts with: now, or the same clock time on the day the page shows when that day is over. */
function startingTime(tx: TxContext): string {
  const now = formatInstantForLocationInput(new Date().toISOString(), tx.timezone);
  return tx.date < tx.today ? `${tx.date}T${now.slice(11)}` : now;
}

function PanelProblem({ message, busyText }: { readonly message: string; readonly busyText: string }) {
  return message !== "" ? <p className="module-message module-message--error" role="alert">{message}</p> : busyText !== "" ? <p className="module-message module-message--idle" role="status">{busyText}</p> : null;
}
const photoNote = (tx: TxContext) => tx.photoRule ? "Employees must add a photo at this store." : "Optional";

// ---- Fields

function DropFields({ tx, record, errors, editing = false }: { readonly tx: TxContext; readonly record?: ApiRecord; readonly errors: Errors; readonly editing?: boolean }) {
  const saved = text(record, "category") as Category | "";
  const [category, setCategory] = useState<Category>(saved !== "" ? saved : tx.pncSafe ? "PNC Safe" : "Reg Safe");
  const [initial] = useState(() => record === undefined ? startingTime(tx) : workInstantInput(record.occurred_at, tx.timezone)), [when, setWhen] = useState(initial);
  let counts: string | null = null;
  if (category === "PNC Safe" && saved !== "PNC Safe") { try { counts = pncDayOf(occurrenceInstant(when, tx), tx.timezone, tx.pncCutoff); } catch { counts = null; } }
  const business = businessDateForLocationLocal(when, tx.businessDayCutoff);
  return <>
    <TxChoices label={editing ? "Type" : "Where did the cash go?"} name="category" value={category} onChange={setCategory}
      options={[...(tx.pncSafe || saved === "PNC Safe" ? [{ value: "PNC Safe" as const, label: tx.labels.pnc_safe }] : []), { value: "Reg Safe" as const, label: tx.labels.reg_safe }, { value: "Liquid Cash" as const, label: tx.labels.liquid_cash }, ...added("safe_drop", tx.labels, saved)]} />
    {editing && saved !== "PNC Safe" && tx.pncSafe && <TxNote>Choosing <strong>{tx.labels.pnc_safe}</strong> opens the question “Which day’s PNC report?” before anything is saved.</TxNote>}
    <Field label="Amount" error={errors.amount}><input name="amount" inputMode="decimal" autoComplete="off" required defaultValue={dollars(record)} /></Field>
    <Field label="Date and time dropped" error={errors.occurred_at}><input name="occurred_at" type="datetime-local" step="any" required defaultValue={initial} onChange={(event) => setWhen(event.target.value)} /></Field>
    {!editing && tx.date < tx.today && <TxNote>You are adding this to <strong>{dayLabel(tx.date)}</strong>. Check the time it was dropped.</TxNote>}
    {!editing && counts !== null && <TxNote>{business !== null && counts !== business
      ? <>It is after {clockLabel(tx.pncCutoff)}, so this counts on the <strong>{dayLabel(counts)}</strong> PNC report. It stays on {dayLabel(business)} in Daily transactions.</>
      : <>This counts on the <strong>{dayLabel(counts)}</strong> PNC report.</>}</TxNote>}
  </>;
}

interface PayPeriod { readonly from: string; readonly through: string; readonly current: boolean }
const periodLabel = (period: PayPeriod) => { const day = (value: string) => new Date(`${value}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" }); return `${day(period.from)} – ${day(period.through)}${period.current ? " (current)" : ""}`; };

function PayoutFields({ tx, record, errors, paid }: { readonly tx: TxContext; readonly record?: ApiRecord; readonly errors: Errors; /** The name saved on the entry, for a vendor or person no longer in the list. */ readonly paid?: string | null }) {
  const editing = record !== undefined, savedSubject = text(record, "pay_subject_id"), savedVendor = text(record, "vendor_id");
  const [purpose, setPurpose] = useState<Purpose>(() => editing ? text(record, "purpose") as Purpose
    // Team pay's "Record employee payment" opens this same form with Employee payment selected.
    : tx.canUsePayroll && typeof window !== "undefined" && new URLSearchParams(window.location.search).get("purpose") === "Payroll" ? "Payroll" : "Vendor");
  const [method, setMethod] = useState<"Cash" | "Check">(text(record, "method") === "Check" ? "Check" : "Cash");
  const [vendor, setVendor] = useState(savedVendor || (text(record, "other_name") ? OTHER_VENDOR : "")), [subject, setSubject] = useState(savedSubject);
  const [vendors, setVendors] = useState<readonly ApiRecord[] | null>(null), [vendorProblem, setVendorProblem] = useState(""), [vendorTry, setVendorTry] = useState(0);
  const [people, setPeople] = useState<readonly ApiRecord[] | null>(null), [peopleProblem, setPeopleProblem] = useState(""), [peopleTry, setPeopleTry] = useState(0);
  const [initial] = useState(() => editing ? workInstantInput(record.occurred_at, tx.timezone) : startingTime(tx));
  const endpoint = tx.endpoint, needVendors = purpose === "Vendor", needPeople = purpose === "Payroll" && tx.canUsePayroll;
  useEffect(() => {
    if (!needVendors) return;
    let live = true;
    allPages(`${endpoint}/vendors?limit=50`).then((items) => { if (live) { setVendors(items); setVendorProblem(""); } }, (error: unknown) => { if (live) setVendorProblem(messageOf(error, "The vendors could not be loaded.")); });
    return () => { live = false; };
  }, [endpoint, needVendors, vendorTry]);
  useEffect(() => {
    if (!needPeople) return;
    let live = true;
    // Managers who work shifts are paid like employees (owner, 16 Nov 2026); the owner is not (the owner uses Money transfers).
    allPages(`${endpoint}/discovery?kind=person&limit=25`).then((items) => { if (live) { setPeople(items.filter((person) => person.location_role === "employee" || person.location_role === "manager")); setPeopleProblem(""); } },
      (error: unknown) => { if (live) setPeopleProblem(messageOf(error, "The employees could not be loaded.")); });
    return () => { live = false; };
  }, [endpoint, needPeople, peopleTry]);
  // Audit FIN-A (migration 195): a new employee payment is recorded for one of the person's pay periods.
  const [periods, setPeriods] = useState<{ readonly key: string; readonly items: readonly PayPeriod[]; readonly error: string } | null>(null);
  const wanted = !editing && purpose === "Payroll" ? subject : "";
  useEffect(() => {
    if (wanted === "") return;
    let live = true;
    apiGet<{ items: PayPeriod[] }>(`${endpoint}/pay-employee?employee_location=${encodeURIComponent(wanted)}`)
      .then((result) => { if (live) setPeriods({ key: wanted, items: result.items, error: "" }); }, (error: unknown) => { if (live) setPeriods({ key: wanted, items: [], error: messageOf(error, "Pay periods could not be loaded.") }); });
    return () => { live = false; };
  }, [wanted, endpoint]);
  const ready = periods !== null && periods.key === wanted ? periods : null;
  const retry = (problem: string, again: () => void) => problem === "" ? null : <p className="field-note" role="alert">{problem} <button type="button" className="text-link" onClick={again}>Try again</button></p>;
  return <>
    <TxChoices label="What was it for?" name="purpose" value={purpose} onChange={(next) => { setPurpose(next); if (!editing) setVendor(""); }}
      options={[{ value: "Vendor", label: categoryName(tx.labels, "Vendor") }, ...(tx.canUsePayroll || savedSubject !== "" ? [{ value: "Payroll" as const, label: categoryName(tx.labels, "Payroll"), disabled: !tx.canUsePayroll }] : []), { value: "Owner Expense", label: categoryName(tx.labels, "Owner Expense") }, ...added("payout", tx.labels, text(record, "purpose"))]} />
    {purpose === "Vendor" && <>
      <div className="form-field"><label htmlFor="tx-vendor">Vendor</label><select id="tx-vendor" name="vendor_id" required value={vendor} aria-describedby="tx-vendor-note" onChange={(event) => setVendor(event.target.value)}>
        <option value="" disabled>{vendors === null && vendorProblem === "" ? "Loading vendors…" : "Choose a vendor"}</option>
        {savedVendor !== "" && !(vendors ?? []).some((item) => item.id === savedVendor) && <option value={savedVendor}>{paid ?? "Saved vendor"}</option>}
        {[...(vendors ?? [])].sort((a, b) => text(a, "name").localeCompare(text(b, "name"))).map((item) => <option key={String(item.id)} value={String(item.id)}>{text(item, "name")}</option>)}
        <option value={OTHER_VENDOR}>Vendor not listed</option></select><small id="tx-vendor-note" className="tx-hint">Not listed? Choose “Vendor not listed” and type the name.</small></div>
      {retry(vendorProblem, () => setVendorTry((value) => value + 1))}
      {vendor === OTHER_VENDOR && <Field label="Vendor name" error={errors.other_name}><input name="other_name" required maxLength={200} defaultValue={text(record, "other_name")} /></Field>}
      <Field label="Invoice number" error={errors.invoice_number}><input name="invoice_number" required maxLength={120} defaultValue={text(record, "invoice_number")} /></Field></>}
    {purpose === "Payroll" && <>
      <Field label="Employee" error={errors.pay_subject_id}><select name="pay_subject_id" required value={subject} onChange={(event) => setSubject(event.target.value)}>
        <option value="" disabled>{people === null && peopleProblem === "" ? "Loading employees…" : people?.length === 0 ? "Nobody to pay at this location" : "Choose an employee"}</option>
        {savedSubject !== "" && !(people ?? []).some((person) => person.employee_location_id === savedSubject) && <option value={savedSubject}>{paid ?? "Saved employee"}</option>}
        {(people ?? []).map((person) => <option key={String(person.id)} value={String(person.employee_location_id)}>{text(person, "label")}{person.location_role === "manager" ? " (Manager)" : ""}</option>)}</select></Field>
      {retry(peopleProblem, () => setPeopleTry((value) => value + 1))}
      {!editing && subject !== "" && <div className="form-field"><label htmlFor="tx-period">Pay period</label>
        {ready === null ? <select id="tx-period" disabled><option>Loading pay periods…</option></select>
          : ready.items.length === 0 ? <select id="tx-period" name="pay_period_date" disabled><option value="">{ready.error || "No pay schedule yet. Ask the owner to set one in Pay"}</option></select>
          : <select id="tx-period" name="pay_period_date" required defaultValue={ready.items[0]?.from} aria-describedby="tx-period-note">{ready.items.map((period) => <option key={period.from} value={period.from}>{periodLabel(period)}</option>)}</select>}
        {errors.pay_period ? <span className="field-error" role="alert">{errors.pay_period}</span> : null}
        <small id="tx-period-note" className="tx-hint">Same as paying from the Pay page. It can’t be more than is still due.</small></div>}</>}
    <Field label="Amount" error={errors.amount}><input name="amount" inputMode="decimal" autoComplete="off" required defaultValue={dollars(record)} /></Field>
    <TxChoices label="Paid with" name="method" value={method} onChange={setMethod} options={[{ value: "Cash", label: "Cash" }, { value: "Check", label: "Check" }]} />
    {method === "Check" && <div className="form-field"><label htmlFor="tx-check">Check number</label><input id="tx-check" name="check_number" maxLength={80} required={purpose === "Payroll"} aria-invalid={errors.check_number ? true : undefined} aria-describedby="tx-check-note" defaultValue={text(record, "check_number")} />
      <small id="tx-check-note" className="tx-hint">{purpose === "Payroll" ? "Needed for an employee payment" : "Optional"}</small>{errors.check_number ? <span className="field-error" role="alert">{errors.check_number}</span> : null}</div>}
    <Field label="Date and time paid" error={errors.occurred_at}><input name="occurred_at" type="datetime-local" step="any" required defaultValue={initial} /></Field>
    {!editing && tx.date < tx.today && <TxNote>You are adding this to <strong>{dayLabel(tx.date)}</strong>. Check the time it was paid.</TxNote>}
  </>;
}

const NoteField = ({ record }: { readonly record?: ApiRecord }) => <Field label="Note"><textarea name="notes" rows={2} placeholder="Optional" defaultValue={text(record, "notes")} /></Field>;

function payoutBody(form: FormData, occurred: string, minor: string, evidence: readonly string[]): ApiRecord {
  const get = (name: string) => String(form.get(name) ?? "").trim(), purpose = get("purpose"), method = get("method");
  const body: ApiRecord = { occurred_at: occurred, method, purpose, amount: { currency: "USD", minor_units: minor }, notes: String(form.get("notes") ?? ""), evidence_ids: evidence };
  if (method === "Check" && get("check_number") !== "") body.check_number = get("check_number");
  if (purpose === "Vendor") {
    body.invoice_number = get("invoice_number");
    if (get("vendor_id") !== "" && get("vendor_id") !== OTHER_VENDOR) body.vendor_id = get("vendor_id"); else body.other_name = get("other_name");
  }
  if (purpose === "Payroll") body.pay_subject_id = get("pay_subject_id");
  return body;
}

// ---- New entries

/** `confirmed` runs for every confirmed save, also when the panel was closed meanwhile; `onSaved` only while it is open. */
function useNewEntry(tx: TxContext, confirmed: () => void, onSaved: (text: string) => void) {
  const confirmLarge = useConfirmLarge(), photo = useEntryPhoto(tx.locationId), pending = useRef(false);
  const [errors, setErrors] = useState<Errors>({}), [message, setMessage] = useState(""), [busy, setBusy] = useState(""), live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  /** Checks the form, waits for a photo that is still uploading, asks about a large amount, then sends. */
  async function submit(event: FormEvent<HTMLFormElement>, check: (form: FormData) => Errors, send: (form: FormData, occurred: string, minor: string, evidence: readonly string[]) => Promise<unknown>, done: string, failed: string) {
    event.preventDefault();
    if (pending.current) return;
    const element = event.currentTarget, form = new FormData(element), found = problems(form, tx);
    pending.current = true; setMessage("");
    try {
      let chosen = photo.photo;
      if (chosen.status === "uploading" || chosen.status === "checking") { setErrors({}); setBusy("Saving as soon as the photo has uploaded…"); chosen = await photo.settled(); }
      if (!live.current) return;
      const issue = photoIssue(chosen, tx.isEmployee && tx.photoRule), all: Errors = { ...found.errors, ...check(form), ...(issue === "" ? {} : { photo: issue }) };
      setErrors(all);
      if (Object.keys(all).length > 0) { focusFirstInvalid(element, all); return; }
      const large = await confirmLarge(found.minor, !tx.isEmployee, tx.largeLimit);
      if (!large.ok) { setMessage(large.message); return; }
      setBusy("Saving…");
      await send(form, found.occurred, found.minor, photoIds(chosen));
      confirmed();
      if (live.current) onSaved(done);
    } catch (error) {
      if (!live.current || tx.denied(error)) return;
      setErrors((current) => ({ ...current, ...serverFieldErrors(error) }));
      setMessage(messageOf(error, failed));
    } finally { pending.current = false; if (live.current) setBusy(""); }
  }
  const field = (label: string, required: boolean) => <EntryPhotoField label={label} required={required} error={errors.photo} photo={photo.photo} note={photoNote(tx)}
    onChoose={(file) => { setErrors((current) => ({ ...current, photo: "" })); void photo.choose(file); }} onClear={photo.clear} />;
  return { submit, errors, message, busy, field };
}

export function NewSafeDrop({ tx, onSaved, onClose }: { readonly tx: TxContext; readonly onSaved: (text: string) => void; readonly onClose: () => void }) {
  const form = useRef<HTMLFormElement>(null);
  const people = useShiftPeople(tx.locationId, !tx.isEmployee), [forWho, setForWho] = useState("");
  // FX-06: unsent typing is kept per location and day while the app session lives, and as an online draft.
  const session = useFormSession(form, { kind: "operations.safe-drop", scope: { locationId: tx.locationId, date: tx.date }, label: "New Safe Drop", fields: ["category", "amount", "occurred_at", "notes"], persist: true });
  const entry = useNewEntry(tx, () => session.confirmSaved(), onSaved);
  return <ModalDialog panel="screen" title="New safe drop" onClose={onClose}>
    <form id="cash-entry" ref={form} className="tx-form" onSubmit={(event) => void entry.submit(event, () => ({}), (values, occurred, minor, evidence) => {
      return apiSend(`${tx.endpoint}/safe-drops${forQuery(forWho)}`, "POST", { occurred_at: occurred, shift_assignment_id: null, category: String(values.get("category")), amount: { currency: "USD", minor_units: minor }, pnc_machine_id: null,
        notes: String(values.get("notes") ?? ""), evidence_ids: evidence }, idempotencyKey("safe-drop"), undefined, undefined, { intent: { kind: "operations.safe-drop", locationId: tx.locationId } });
    }, "Safe Drop saved.", "The safe drop was not saved. What you typed is still here.")}>
      <KeptNotice session={session} />
      <ForPerson people={people} value={forWho} onChange={setForWho} />
      <DropFields tx={tx} errors={entry.errors} />
      {entry.field("Photo of the drop slip", tx.isEmployee && tx.photoRule)}
      <NoteField />
      <PanelProblem message={entry.message} busyText={entry.busy} />
      <div className="tx-foot"><button className="module-button" disabled={entry.busy !== ""} aria-busy={entry.busy !== ""}>Save safe drop</button></div>
    </form>
  </ModalDialog>;
}

export function NewPayout({ tx, onSaved, onClose }: { readonly tx: TxContext; readonly onSaved: (text: string) => void; readonly onClose: () => void }) {
  const form = useRef<HTMLFormElement>(null);
  const people = useShiftPeople(tx.locationId, !tx.isEmployee), [forWho, setForWho] = useState("");
  const session = useFormSession(form, { kind: "operations.payout", scope: { locationId: tx.locationId, date: tx.date }, label: "New Payout", persist: true,
    fields: ["purpose", "method", "amount", "occurred_at", "notes", "vendor_id", "other_name", "invoice_number", "check_number", "pay_subject_id", "pay_period_date"] });
  const entry = useNewEntry(tx, () => session.confirmSaved(), onSaved);
  return <ModalDialog panel="screen" title="New payout" onClose={onClose}>
    <form id="new-payout" ref={form} className="tx-form" onSubmit={(event) => void entry.submit(event,
      (values) => values.get("purpose") === "Payroll" && String(values.get("pay_period_date") ?? "") === "" ? { pay_period: "Pick the pay period this payment is for." } : {},
      (values, occurred, minor, evidence) => {

        const body = payoutBody(values, occurred, minor, evidence), intent = { intent: { kind: "operations.payout", locationId: tx.locationId } };
        return body.purpose === "Payroll"
          ? apiSend(`${tx.endpoint}/pay-employee`, "POST", { employee_location_id: body.pay_subject_id, period_date: String(values.get("pay_period_date")), amount_minor: minor, method: body.method,
              check_number: body.check_number ?? null, evidence_ids: evidence, occurred_at: occurred, notes: String(body.notes ?? "") || null }, idempotencyKey("pay-employee"), undefined, undefined, intent)
          : apiSend(`${tx.endpoint}/payouts${forQuery(forWho)}`, "POST", { ...body, shift_assignment_id: null }, idempotencyKey("payout"), undefined, undefined, intent);
      }, "Payout saved.", "The payout was not saved. What you typed is still here.")}>
      <KeptNotice session={session} />
      <ForPerson people={people} value={forWho} onChange={setForWho} />
      <PayoutFields tx={tx} errors={entry.errors} />
      {entry.field("Photo of the receipt", tx.isEmployee && tx.photoRule)}
      <NoteField />
      <PanelProblem message={entry.message} busyText={entry.busy} />
      <div className="tx-foot"><button className="module-button" disabled={entry.busy !== ""} aria-busy={entry.busy !== ""}>Save payout</button></div>
    </form>
  </ModalDialog>;
}

// ---- Changing an entry

/** The fields of a saved entry. `onSubmit` sends it, or asks the PNC day first; it answers with the reason when it was refused. */
export function EntryEdit({ tx, kind, record, paid, changed, onSubmit, onBack }: {
  readonly tx: TxContext; readonly kind: Entry["kind"]; readonly record: ApiRecord; readonly paid: string | null;
  /** Shown when someone else changed the entry while this was open. */ readonly changed: ReactNode;
  readonly onSubmit: (body: ApiRecord, saved: () => void) => Promise<string | null>; readonly onBack: () => void;
}) {
  const form = useRef<HTMLFormElement>(null), photo = useEntryPhoto(tx.locationId), confirmLarge = useConfirmLarge(), pending = useRef(false);
  const kept = useKeptForm(form, { kind: "operations.correction", path: tx.endpoint, record: String(record.id), label: "Correction" });
  const [errors, setErrors] = useState<Errors>({}), [message, setMessage] = useState(""), [busy, setBusy] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const element = event.currentTarget, values = new FormData(element), found = problems(values, tx, record);
    pending.current = true; setMessage("");
    try {
      let chosen = photo.photo;
      if (chosen.status === "uploading" || chosen.status === "checking") { setBusy("Saving as soon as the photo has uploaded…"); chosen = await photo.settled(); }
      const issue = photoIssue(chosen, false), all: Errors = { ...found.errors, ...(issue === "" ? {} : { photo: issue }) };
      setErrors(all);
      if (Object.keys(all).length > 0) { focusFirstInvalid(element, all); return; }
      const large = await confirmLarge(found.minor, !tx.isEmployee, tx.largeLimit);
      if (!large.ok) { setMessage(large.message); return; }
      const evidence = [...evidenceOf(record), ...photoIds(chosen)];
      const body: ApiRecord = { ...(kind === "payout" ? payoutBody(values, found.occurred, found.minor, evidence)
        : { occurred_at: found.occurred, category: String(values.get("category")), amount: { currency: "USD", minor_units: found.minor }, pnc_machine_id: null, notes: String(values.get("notes") ?? ""), evidence_ids: evidence }), expected_version: record.version };
      setBusy("Saving…");
      const refusal = await onSubmit(body, kept.saved);
      if (refusal !== null) setMessage(refusal);
    } finally { pending.current = false; setBusy(""); }
  }
  return <form ref={form} className="tx-form" onSubmit={(event) => void submit(event)}>
    <KeptNotice session={kept.session} />
    {changed}
    {kind === "safe_drop" ? <DropFields tx={tx} record={record} errors={errors} editing /> : <PayoutFields tx={tx} record={record} errors={errors} paid={paid} />}
    <NoteField record={record} />
    {evidenceOf(record).length > 0 && <div className="form-field"><span className="entry-photo__label">Photo saved with it</span><EntryPhotoGallery compact canView evidenceIds={evidenceOf(record)} /></div>}
    <EntryPhotoField label={evidenceOf(record).length > 0 ? "Add another photo" : kind === "payout" ? "Photo of the receipt" : "Photo of the drop slip"} required={false} note="" error={errors.photo} photo={photo.photo}
      onChoose={(file) => { setErrors((current) => ({ ...current, photo: "" })); void photo.choose(file); }} onClear={photo.clear} />
    <p className="field-note">The first version, who recorded it and when stay in the history.</p>
    <PanelProblem message={message} busyText={busy} />
    <div className="tx-foot"><button className="module-button" disabled={busy !== ""} aria-busy={busy !== ""}>Save changes</button>
      <button type="button" className="module-button module-button--secondary" disabled={busy !== ""} onClick={onBack}>Back</button></div>
  </form>;
}

export function EntryCancel({ tx, entry, onSubmit, onBack }: { readonly tx: TxContext; readonly entry: Entry; readonly onSubmit: (reason: string) => Promise<string | null>; readonly onBack: () => void }) {
  const [message, setMessage] = useState(""), [busy, setBusy] = useState(false), name = entryName(entry, tx.labels);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const reason = String(new FormData(event.currentTarget).get("reason") ?? "").trim();
    if (reason === "") { setMessage("Say why you are cancelling it."); return; }
    setBusy(true); setMessage("");
    const refusal = await onSubmit(reason);
    if (refusal !== null) { setMessage(refusal); setBusy(false); }
  }
  return <KeptForm kind="operations.cancel-reason" locationId={tx.locationId} record={entry.id} label="Cancellation reason" className="tx-form" onSubmit={(event) => void submit(event)}>
    <div className="tx-row"><strong>{name}</strong><strong className="tx-money">{entryMoney(entry)}</strong></div>
    <p className="field-note">{entry.occurred_at === null ? "" : dayTimeLabel(entry.occurred_at, tx.timezone)}{entry.author === null ? "" : ` · ${entry.author}`}</p>
    <TxNote tone="warn">It leaves the totals{entry.kind === "safe_drop" ? entry.category === "PNC Safe" && entry.pnc_day !== null ? ` and the PNC report for ${dayLabel(entry.pnc_day)}` : ` and the ${categoryText(entry.category, tx.labels)} balance` : entry.purpose === "Payroll" ? " and no longer counts as paid to the employee" : ""}. It stays in the list under “Cancelled” with your name and reason.</TxNote>
    <Field label="Why are you cancelling it?"><textarea name="reason" required rows={2} maxLength={4000} placeholder="For example: typed twice" /></Field>
    <PanelProblem message={message} busyText="" />
    <div className="tx-foot"><button className="module-button tx-danger" disabled={busy} aria-busy={busy}>Cancel this entry</button>
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onBack}>Keep it</button></div>
  </KeptForm>;
}

// ---- Adding a photo to a saved entry

/** Takes or chooses a photo and saves it on the entry by itself, with everything else as it is. */
export function AddPhoto({ tx, entry, label, heading, onSaved }: { readonly tx: TxContext; readonly entry: Pick<Entry, "id" | "kind">; readonly label: string; readonly heading?: boolean; readonly onSaved: (photo: string) => void }) {
  const photo = useEntryPhoto(tx.locationId), [state, setState] = useState<"" | "saving" | "failed">(""), [message, setMessage] = useState(""), confirmLarge = useConfirmLarge(), live = useRef(true), running = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  async function attach(id: string) {
    if (running.current) return;
    running.current = true; setState("saving"); setMessage("");
    const plural = entry.kind === "payout" ? "payouts" : "safe-drops", key = entry.kind === "payout" ? "payout-correction" : "safe-drop-correction";
    try {
      // The entry as it is this moment, so a change someone just made is never undone by adding a photo.
      const record = await apiGet<ApiRecord>(`${tx.endpoint}/${plural}/${entry.id}`);
      if (!evidenceOf(record).includes(id)) {
        const large = await confirmLarge(String((record.amount as { minor_units: string }).minor_units), !tx.isEmployee, tx.largeLimit);
        if (!large.ok) throw new Error(large.message);
        await apiSend(`${tx.endpoint}/${plural}/${entry.id}/corrections`, "POST", { ...unchangedBody(entry.kind, record), evidence_ids: [...evidenceOf(record), id] }, idempotencyKey(key), undefined, undefined, intentAt("operations.correction", tx.locationId));
      }
      if (live.current) { setState(""); photo.clear(); }
      onSaved(id);
    } catch (error) { if (live.current && !tx.denied(error)) { setState("failed"); setMessage(messageOf(error, "The photo was not saved on the entry. Try again.")); } }
    finally { running.current = false; }
  }
  async function choose(file: File | null) {
    setState(""); setMessage("");
    void photo.choose(file);
    const done = await photo.settled();
    if (live.current && done.status === "ready" && done.evidenceId !== null) await attach(done.evidenceId);
  }
  return <div className="tx-add-photo">
    <EntryPhotoField label={label} required={false} note="" heading={heading ?? true} photo={photo.photo} onChoose={(file) => void choose(file)} onClear={() => { photo.clear(); setState(""); setMessage(""); }} />
    {state === "saving" && <p className="field-note" role="status">Saving the photo on the entry…</p>}
    {message !== "" && <p className="module-message module-message--error" role="alert">{message}</p>}
    {state === "failed" && photo.photo.evidenceId !== null && <button type="button" className="module-button module-button--secondary" onClick={() => void attach(photo.photo.evidenceId ?? "")}>Try saving it again</button>}
  </div>;
}

/** Still to do: every entry of the day without a photo, each with its own buttons. */
export function MissingPhotos({ tx, entries, onSaved, onClose }: { readonly tx: TxContext; readonly entries: readonly Entry[]; readonly onSaved: () => void; readonly onClose: () => void }) {
  return <ModalDialog panel="screen" title={entries.length === 0 ? "All photos are in" : entries.length === 1 ? "1 entry with no photo" : `${entries.length} entries with no photo`} onClose={onClose}>
    <div className="tx-form">
      {entries.length === 0 && <p role="status">Every entry of {dayLabel(tx.date)} has its photo.</p>}
      {entries.map((entry) => <section key={entry.id} className="tx-missing" aria-label={`${entryName(entry, tx.labels)} ${entryMoney(entry)}`}>
        <div className="tx-row"><strong>{entryName(entry, tx.labels)}</strong><strong className="tx-money">{entryMoney(entry)}</strong></div>
        <p className="field-note">{[entry.occurred_at === null ? "" : dayTimeLabel(entry.occurred_at, tx.timezone), entry.author ?? "", entryDetail(entry, { date: tx.date, timezone: tx.timezone, cutoff: tx.pncCutoff })].filter(Boolean).join(" · ")}</p>
        {entry.can_correct ? <AddPhoto tx={tx} entry={entry} heading={false} label={`Photo for ${entryName(entry, tx.labels)} ${entryMoney(entry)}`} onSaved={onSaved} /> : <p className="field-note">The 36 hours to change it are over. Only the owner can add its photo now.</p>}
      </section>)}
      <p className="field-note">The entry is done as soon as its photo is saved. Employees can add photos to their own entries. The usual 36 hours apply; after that only the owner can.</p>
    </div>
  </ModalDialog>;
}
