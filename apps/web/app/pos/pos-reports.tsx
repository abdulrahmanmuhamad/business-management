"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { apiGet, apiSend, idempotencyKey } from "../module-client-utils";
import { InvoicePhotoPicker, useInvoicePhotos } from "../operations/fuel-invoice-photos";
import { SmallPhoto } from "../small-photo";
import { clockLabel, dayCheck, posDateLabel, shortOverLabel, tillCheck, typedCents, type PosDayNumbers, type PosTillNumbers } from "../../lib/pos-checks";

/**
 * POS reports (owner, 18 Nov 2026). Two tabs: the Day report (sent by the shift with "Sends the POS report", and by
 * managers and owners) and Shift tills (every employee working a shift at a store with POS till on). The photos are
 * read on the server; the person checks the numbers and saves them, or flags them for a manager to fix.
 */
type Grade = "regular" | "mid" | "premium" | "diesel" | "not_fuel";
type Values = PosDayNumbers | PosTillNumbers;
interface Doc {
  readonly id: string; readonly version: number; readonly kind: "day" | "till"; readonly business_date: string;
  readonly shift_position: number | null; readonly shift_label: string | null; readonly register_no: number | null;
  readonly state: "reading" | "read" | "unreadable" | "slow"; readonly problem: "wrong_paper" | "unreadable" | "reader" | null;
  readonly review: "open" | "saved" | "flagged" | "fixed"; readonly not_used: boolean; readonly mine: boolean;
  readonly submitted_by: string; readonly submitted_at: string;
  readonly values?: Values | null; readonly read_values?: Values | null; readonly fixed?: boolean; readonly fixed_by?: string | null;
  readonly fixed_at?: string | null; readonly flag_note?: string | null; readonly paper_date?: string | null; readonly photos?: readonly string[];
}
interface Register { readonly shift_position: number; readonly register_no: number; readonly pos_number: string | null; readonly required: boolean }
interface Page {
  readonly manage: boolean; readonly today: string; readonly date: string; readonly till_on: boolean; readonly can_day: boolean;
  readonly day: Doc | null; readonly ops_payment_out: number | null; readonly till_date: string;
  readonly live_shift: { readonly business_date: string; readonly position: number; readonly label: string; readonly starts_at: string; readonly ends_at: string; readonly sends_day: boolean } | null;
  readonly shifts: readonly { readonly position: number; readonly label: string; readonly start: string; readonly end: string }[];
  readonly registers: readonly Register[]; readonly tills: readonly Doc[]; readonly my_tills: readonly Doc[];
}
type Tab = "day" | "tills";

const GRADE_LABEL: Record<Grade, string> = { regular: "Regular", mid: "Mid-grade", premium: "Premium", diesel: "Diesel", not_fuel: "Not fuel" };
const money = (cents: number | null | undefined) => cents === null || cents === undefined ? "—"
  : `${cents < 0 ? "−" : ""}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dollars = (cents: number | null) => cents === null ? "" : (cents / 100).toFixed(2);
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : "Something went wrong. Try again.";
const photoUrl = (id: string) => `/api/v1/evidence/${id}/download?view=1`;
const timeLabel = (value: string) => new Date(value).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
function shiftDate(value: string, days: number): string {
  const parsed = new Date(`${value}T12:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

export function PosReports({ locationId, date: givenDate, standalone = false, initialTab, focusDoc }: {
  readonly locationId: string; readonly date: string; readonly standalone?: boolean; readonly initialTab?: Tab; readonly focusDoc?: string;
}) {
  const [date, setDate] = useState(givenDate);
  const [page, setPage] = useState<Page | null>(null), [failed, setFailed] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab | undefined>(initialTab);
  const base = `/api/v1/locations/${locationId}/pos`;
  const load = useCallback(async () => {
    try { setPage(await apiGet<Page>(`${base}?date=${date}`)); setFailed(null); }
    catch (error) { setFailed(errorText(error)); }
  }, [base, date]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  // While a report is being read, check again every few seconds (not while the page is hidden).
  const reading = page !== null && [page.day, ...page.tills, ...page.my_tills].some((doc) => doc?.state === "reading");
  useEffect(() => {
    if (!reading) return;
    const timer = window.setInterval(() => { if (window.document.visibilityState === "visible") void load(); }, 3000);
    return () => window.clearInterval(timer);
  }, [reading, load]);
  useEffect(() => {
    if (focusDoc === undefined || page === null) return;
    window.document.querySelector(`[data-doc="${CSS.escape(focusDoc)}"]`)?.scrollIntoView({ block: "center" });
  }, [focusDoc, page]);
  function go(next: string) {
    setDate(next); setPage(null);
    if (standalone) { const url = new URL(window.location.href); url.searchParams.set("date", next); url.searchParams.delete("doc"); window.history.replaceState(null, "", url); }
  }
  if (failed !== null && page === null) return <section className="module-card"><p role="alert">{failed}</p><button type="button" className="module-button" onClick={() => void load()}>Try again</button></section>;
  const showDay = page !== null && (page.can_day || page.day !== null);
  const showTills = page !== null && (page.till_on || page.tills.length > 0 || page.my_tills.length > 0);
  const tabs: Tab[] = [...(showDay ? ["day" as const] : []), ...(showTills ? ["tills" as const] : [])];
  const active: Tab | undefined = tab !== undefined && tabs.includes(tab) ? tab : tabs[0];
  return <section className="pos-reports" aria-label="POS reports">
    {standalone && <div className="business-date-control">
      <label className="form-field">Business date<input type="date" value={date} max={page?.today} onChange={(event) => { if (event.target.value) go(event.target.value); }} /></label>
      <div className="business-date-control__steps">
        <button type="button" className="module-button module-button--secondary" onClick={() => go(shiftDate(date, -1))}>← Previous day</button>
        <button type="button" className="module-button module-button--secondary" disabled={page !== null && date >= page.today} onClick={() => go(shiftDate(date, 1))}>Next day →</button>
      </div>
    </div>}
    {page === null ? <p className="field-note">Loading POS reports…</p> : tabs.length === 0
      ? <section className="module-card"><p>Nothing to send here right now. The day report is sent by the shift that has “Sends the POS report” in the schedule.</p></section>
      : <>
        {tabs.length > 1 && <nav className="daily-navigation pos-tabs" aria-label="POS reports">{tabs.map((item) =>
          <button key={item} type="button" className="module-button module-button--secondary" aria-current={active === item ? "page" : undefined}
            onClick={() => setTab(item)}>{item === "day" ? "Day report" : "Shift tills"}</button>)}</nav>}
        {failed !== null && <p className="module-message module-message--error" role="alert">{failed}</p>}
        {active === "day" ? <DayTab page={page} base={base} locationId={locationId} reload={load} />
          : <TillsTab page={page} base={base} locationId={locationId} reload={load} />}
      </>}
  </section>;
}

/** Managers and owners only: who sees each tab. */
function WhoSees({ page, children }: { readonly page: Page; readonly children: ReactNode }) {
  return page.manage ? <p className="pos-who"><strong>Who sees this:</strong> {children}</p> : null;
}

function DayTab({ page, base, locationId, reload }: { readonly page: Page; readonly base: string; readonly locationId: string; readonly reload: () => Promise<void> }) {
  const [again, setAgain] = useState(false);
  const doc = page.day;
  const canSend = page.can_day && (doc === null || page.manage || doc.mine && doc.review === "open");
  return <div className="module-stack">
    <WhoSees page={page}>the employee whose shift has “Sends the POS report” (usually the last shift), plus managers and owners. Other employees see only their shift tills.</WhoSees>
    <header className="pos-heading"><h2>Day report · {posDateLabel(page.date)}</h2>
      {doc === null && <p>{page.can_day ? "Take photos of the whole day report. A long receipt usually needs 2–3 photos." : "No day report for this day yet."}</p>}</header>
    {doc !== null && <DocCard doc={doc} title="Day report" base={base} manage={page.manage} opsPaymentOut={page.ops_payment_out} reload={reload} />}
    {doc !== null && canSend && !again && <button type="button" className="module-button module-button--secondary pos-again" onClick={() => setAgain(true)}>Send new photos instead</button>}
    {canSend && (doc === null || again) && <SendForm key={doc?.id ?? "new"} base={base} locationId={locationId} label="Day report"
      command={{ kind: "day", business_date: page.date, shift_position: null, register_no: null }} onSent={async () => { setAgain(false); await reload(); }} />}
  </div>;
}

function TillsTab({ page, base, locationId, reload }: { readonly page: Page; readonly base: string; readonly locationId: string; readonly reload: () => Promise<void> }) {
  const registersOf = (position: number) => page.registers.filter((item) => item.shift_position === position);
  const tillOf = (position: number, register: number) => page.tills.find((doc) => doc.shift_position === position && doc.register_no === register) ?? null;
  const live = page.live_shift;
  // Times are the store's shift pattern times.
  const shifts = page.manage ? page.shifts.filter((shift) => registersOf(shift.position).length > 0)
    : live === null ? [] : [page.shifts.find((shift) => shift.position === live.position) ?? { position: live.position, label: live.label, start: "", end: "" }];
  return <div className="module-stack">
    <WhoSees page={page}>every employee working a shift at this store while POS till is on. They upload the tills of their own shift and see only their own tills.</WhoSees>
    {!page.till_on && <p className="field-note">POS till is switched off at this store. Saved tills still show here.</p>}
    {page.manage && page.till_on && page.registers.length === 0 && <p className="module-card">No registers are set up yet. Add them in Operational setup → POS reports.</p>}
    {!page.manage && page.till_on && live === null && <section className="module-card"><p>Tills are sent during your shift, or within your grace time after it ends.</p></section>}
    {shifts.map((shift) => <section key={shift.position} className="module-stack" aria-label={`Tills · ${shift.label}`}>
      <header className="pos-heading"><h2>Tills · {shift.label}</h2>
        <p>{posDateLabel(page.till_date)}{shift.start ? ` · ${clockLabel(shift.start)} – ${clockLabel(shift.end)}` : ""}
          {page.manage ? "" : ". Upload the till report of each register before you leave, or within your grace time after clock-out."}</p></header>
      {registersOf(shift.position).length === 0 && <p className="field-note">No registers are set up for this shift.</p>}
      {registersOf(shift.position).map((register) => {
        const doc = tillOf(shift.position, register.register_no);
        const title = `Register ${register.register_no}${register.pos_number ? ` · POS #${register.pos_number}` : ""} · ${register.required ? "required" : "optional"}`;
        const command = { kind: "till" as const, business_date: page.till_date, shift_position: shift.position, register_no: register.register_no };
        if (doc !== null && !doc.mine && !page.manage) return <section key={register.register_no} className="module-card pos-card">
          <div className="pos-card__head"><h3>{title}</h3><span className="status-badge status-badge--done">Sent</span></div>
          <p className="field-note">Sent by {doc.submitted_by}.</p></section>;
        if (doc !== null) return <TillSlot key={register.register_no} doc={doc} title={title} base={base} locationId={locationId} command={command}
          register={register} manage={page.manage} reload={reload} />;
        return <section key={register.register_no} className="module-card pos-card">
          <div className="pos-card__head"><h3>{title}</h3><span className="status-badge status-badge--attention">Waiting</span></div>
          <SendForm base={base} locationId={locationId} label={`Register ${register.register_no} till report`} command={command} optional={!register.required} onSent={reload} bare />
        </section>;
      })}
    </section>)}
    {!page.manage && page.my_tills.length > 0 && <section className="module-card pos-mine" aria-label="My tills">
      <h3>My tills</h3>
      {page.my_tills.map((doc) => { const values = doc.values as PosTillNumbers | null | undefined; return <div key={doc.id} className="pos-mine__row">
        <span>{posDateLabel(doc.business_date)} · {doc.shift_label ?? "Shift"} · Reg {doc.register_no}</span>
        <b className={soClass(doc.not_used ? null : values?.short_over ?? null)}>{doc.not_used ? "Not used" : doc.state === "read" ? shortOverLabel(values?.short_over ?? null) : stateLabel(doc)}</b>
      </div>; })}
      <p className="field-note">You see only your own tills.</p>
    </section>}
  </div>;
}

function TillSlot({ doc, title, base, locationId, command, register, manage, reload }: {
  readonly doc: Doc; readonly title: string; readonly base: string; readonly locationId: string; readonly register: Register; readonly manage: boolean;
  readonly command: { readonly kind: "till"; readonly business_date: string; readonly shift_position: number; readonly register_no: number }; readonly reload: () => Promise<void>;
}) {
  const [again, setAgain] = useState(false);
  const canSend = manage || doc.mine && doc.review === "open";
  return <>
    <DocCard doc={doc} title={title} base={base} manage={manage} opsPaymentOut={null} reload={reload} />
    {canSend && !again && <button type="button" className="module-button module-button--secondary pos-again" onClick={() => setAgain(true)}>Send new photos for register {register.register_no}</button>}
    {canSend && again && <section className="module-card pos-card"><SendForm base={base} locationId={locationId} label={`Register ${register.register_no} till report`} command={command}
      optional={!register.required} onSent={async () => { setAgain(false); await reload(); }} bare /></section>}
  </>;
}

const soClass = (cents: number | null) => cents === null || cents === 0 ? "pos-so" : cents > 0 ? "pos-so pos-so--over" : "pos-so pos-so--short";
function stateLabel(doc: Doc): string {
  if (doc.not_used) return "Not used";
  if (doc.state === "reading") return "Reading…";
  if (doc.state !== "read") return "Not read";
  return doc.review === "flagged" ? "Flagged" : doc.review === "fixed" ? "Fixed" : doc.review === "saved" ? "Saved" : "Check the numbers";
}
function badge(doc: Doc): string {
  if (doc.review === "flagged") return "status-badge status-badge--attention";
  if (doc.review === "saved" || doc.review === "fixed") return "status-badge status-badge--done";
  if (doc.state === "read" || doc.state === "reading") return "status-badge";
  return "status-badge status-badge--attention";
}

/** Photos are uploaded as soon as they are picked; "Read the report" sends them. Optional registers can be "Not used today". */
function SendForm({ base, locationId, label, command, optional = false, onSent, bare = false }: {
  readonly base: string; readonly locationId: string; readonly label: string; readonly optional?: boolean; readonly bare?: boolean;
  readonly command: { readonly kind: "day" | "till"; readonly business_date: string; readonly shift_position: number | null; readonly register_no: number | null };
  readonly onSent: () => Promise<void>;
}) {
  const photos = useInvoicePhotos(locationId);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const key = useRef(idempotencyKey("pos-doc"));
  async function send(notUsed: boolean) {
    setBusy(true); setMessage(null);
    try {
      await apiSend(`${base}/docs`, "POST", { ...command, photos: notUsed ? [] : photos.evidenceIds, not_used: notUsed }, key.current);
      key.current = idempotencyKey("pos-doc"); photos.clear(); await onSent();
    } catch (error) { setMessage(errorText(error)); key.current = idempotencyKey("pos-doc"); }
    finally { setBusy(false); }
  }
  const ready = photos.evidenceIds.length > 0 && !photos.busy;
  const body = <>
    <InvoicePhotoPicker label="Photos of the report" required={false} photos={photos.photos} onAdd={photos.add} onRemove={photos.remove}
      name={label} hint={command.kind === "day" ? "A long receipt usually needs 2–3 photos, top to bottom." : "Take the whole till report. Add a second photo if it is long."} />
    <div className="pos-actions">
      <button type="button" className="module-button" disabled={busy || !ready || photos.evidenceIds.length > 8} onClick={() => void send(false)}>
        {busy ? "Sending…" : "Read the report"}</button>
      {optional && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void send(true)}>Not used today (records $0)</button>}
    </div>
    {photos.evidenceIds.length > 8 && <p className="field-note">Use 8 photos at most.</p>}
    {message !== null && <p className="module-message module-message--error" role="alert">{message}</p>}
  </>;
  return bare ? body : <section className="module-card pos-card">{body}</section>;
}

function problemText(doc: Doc): string {
  const paper = doc.kind === "day" ? "a day report" : "a till report";
  if (doc.problem === "wrong_paper") return `This doesn’t look like ${paper}. Check the paper and take the photos again.`;
  if (doc.state === "slow" || doc.problem === "reader") return "Reading is taking too long. Try again in a minute, or use “Something’s wrong” so a manager types the numbers.";
  return "The numbers couldn’t be read. Take clearer photos, or use “Something’s wrong” so a manager types the numbers.";
}

function DocCard({ doc, title, base, manage, opsPaymentOut, reload }: {
  readonly doc: Doc; readonly title: string; readonly base: string; readonly manage: boolean; readonly opsPaymentOut: number | null; readonly reload: () => Promise<void>;
}) {
  const [flagging, setFlagging] = useState(false), [note, setNote] = useState(""), [fixing, setFixing] = useState(false);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const values = doc.values ?? null;
  const check = values === null ? null : doc.kind === "day" ? dayCheck(values as PosDayNumbers) : tillCheck(values as PosTillNumbers);
  const canReview = doc.review === "open" && (doc.mine || manage);
  async function review(action: "save" | "flag") {
    setBusy(true); setMessage(null);
    try {
      await apiSend(`${base}/docs/${doc.id}/review`, "POST", { action, note: action === "flag" && note.trim() ? note.trim() : null, expected_version: doc.version }, idempotencyKey("pos-review"));
      setFlagging(false); await reload();
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  return <section className="module-card pos-card" data-doc={doc.id} aria-label={title}>
    <div className="pos-card__head"><h3>{title}</h3><span className={badge(doc)}>{stateLabel(doc)}</span></div>
    {(doc.photos?.length ?? 0) > 0 && <div className="pos-photos">{doc.photos?.map((id, index) =>
      <a key={id} href={photoUrl(id)} target="_blank" rel="noreferrer" aria-label={`Open photo ${index + 1} full size`}><SmallPhoto className="pos-photo" src={photoUrl(id)} alt={`Photo ${index + 1}`} /></a>)}</div>}
    <p className="field-note">Sent by {doc.submitted_by} · {timeLabel(doc.submitted_at)}</p>
    {doc.state === "reading" && <p className="pos-status" role="status">Reading the report… this usually takes under a minute.</p>}
    {(doc.state === "unreadable" || doc.state === "slow") && <p className="pos-warn" role="status">{problemText(doc)}</p>}
    {doc.not_used && <p className="pos-status">Not used today · recorded as $0.</p>}
    {values !== null && !doc.not_used && (doc.kind === "day" ? <DayNumbers values={values as PosDayNumbers} opsPaymentOut={opsPaymentOut} /> : <TillNumbers values={values as PosTillNumbers} />)}
    {check === "adds_up" && !doc.not_used && <p className="pos-ok">{doc.kind === "day" ? "Adds up: fuel + non-fuel + taxes = total sales." : "Adds up: sales + tax = total sales, and fuel + merchandise = total sales."}</p>}
    {check === "does_not_add_up" && <p className="pos-warn"><b>These numbers don’t add up.</b> Check the photos or take a clearer one. You can still save with “Something’s wrong”.</p>}
    {check === "missing" && <p className="pos-warn">Some numbers were not found on the paper. Check them, or use “Something’s wrong”.</p>}
    {doc.paper_date && doc.paper_date !== doc.business_date && <p className="pos-warn">This report is for {posDateLabel(doc.paper_date)}, not {posDateLabel(doc.business_date)}. Is this the right paper?</p>}
    {doc.review === "flagged" && <p className="pos-warn">Marked “Something’s wrong”{doc.flag_note ? `: ${doc.flag_note}` : ""}. A manager or owner will fix it.</p>}
    {doc.fixed && <details className="pos-read"><summary>Fixed by {doc.fixed_by}{doc.fixed_at ? ` · ${timeLabel(doc.fixed_at)}` : ""}. Show the numbers read from the photos</summary>
      {doc.read_values ? (doc.kind === "day" ? <DayNumbers values={doc.read_values as PosDayNumbers} opsPaymentOut={opsPaymentOut} /> : <TillNumbers values={doc.read_values as PosTillNumbers} />)
        : <p className="field-note">Nothing could be read from the photos.</p>}</details>}
    {canReview && !flagging && <div className="pos-actions">
      <button type="button" className="module-button" disabled={busy || doc.state !== "read"} onClick={() => void review("save")}>Looks right · Save</button>
      <button type="button" className="module-button module-button--secondary pos-wrong" disabled={busy || doc.state === "reading"} onClick={() => setFlagging(true)}>Something’s wrong</button>
    </div>}
    {canReview && !flagging && <p className="field-note">“Something’s wrong” saves the photos and the numbers as they are, marks the report for checking and tells the manager and owner.</p>}
    {flagging && <div className="pos-flag">
      <label className="form-field">What looks wrong? (optional)<textarea value={note} maxLength={500} rows={2} onChange={(event) => setNote(event.target.value)} /></label>
      <div className="pos-actions"><button type="button" className="module-button" disabled={busy} onClick={() => void review("flag")}>Send to the manager</button>
        <button type="button" className="module-button module-button--secondary" onClick={() => setFlagging(false)}>Back</button></div>
    </div>}
    {manage && doc.state !== "reading" && !doc.not_used && !fixing && <button type="button" className="module-button module-button--secondary pos-fix-open" onClick={() => setFixing(true)}>Fix the numbers</button>}
    {fixing && <FixForm doc={doc} base={base} opsPaymentOut={opsPaymentOut} onDone={async (saved) => { setFixing(false); if (saved) await reload(); }} />}
    {message !== null && <p className="module-message module-message--error" role="alert">{message}</p>}
  </section>;
}

function Row({ label, value, strong = true, note }: { readonly label: string; readonly value: string; readonly strong?: boolean; readonly note?: string }) {
  return <div className="pos-row"><span>{label}{note ? <small> {note}</small> : null}</span>{strong ? <b>{value}</b> : <span>{value}</span>}</div>;
}

function DayNumbers({ values, opsPaymentOut }: { readonly values: PosDayNumbers; readonly opsPaymentOut: number | null }) {
  return <div className="pos-numbers" role="group" aria-label="Day report numbers">
    <Row label="Total sales" value={money(values.total_sales)} />
    <Row label="Fuel sales" value={money(values.fuel_sales)} />
    <Row label="Non-fuel (merch) sales" value={money(values.merch_sales)} />
    <Row label="Taxes" value={money(values.taxes)} />
    {values.discounts !== null && <Row label="Discounts" value={money(values.discounts)} />}
    {values.payment_out !== null ? <Row label="Payment out" value={money(values.payment_out)} />
      : <Row label="Payment out" value={money(opsPaymentOut)} note="(not printed: Safe drops + cash Payouts from Daily operations)" />}
    {values.grades.length > 0 && <>
      <p className="pos-numbers__sub">Gas by grade</p>
      {values.grades.map((line, index) => <div key={`${line.name}-${index}`} className="pos-grade">
        <span>{line.name} → {GRADE_LABEL[line.grade as Grade] ?? line.grade}</span>
        <b>{line.gallons === null ? "—" : `${Number(line.gallons).toLocaleString("en-US", { maximumFractionDigits: 3 })} gal`}</b><b>{money(line.cents)}</b>
      </div>)}
    </>}
  </div>;
}

function TillNumbers({ values }: { readonly values: PosTillNumbers }) {
  return <div className="pos-numbers" role="group" aria-label="Till report numbers">
    <Row label="Sales" value={money(values.sales)} />
    <Row label="Tax" value={money(values.tax)} />
    <Row label="Total sales" value={money(values.total_sales)} />
    <Row label="Fuel sales" value={money(values.fuel_sales)} />
    <Row label="Merchandise" value={money(values.merch_sales)} />
    <div className="pos-row"><span>Short / over</span><b className={soClass(values.short_over)}>{shortOverLabel(values.short_over)}</b></div>
  </div>;
}

const DAY_FIELDS = [["total_sales", "Total sales"], ["fuel_sales", "Fuel sales"], ["merch_sales", "Non-fuel (merch) sales"], ["taxes", "Taxes"],
  ["discounts", "Discounts (if printed)"], ["payment_out", "Payment out (empty: from Daily operations)"]] as const;
const TILL_FIELDS = [["sales", "Sales"], ["tax", "Tax"], ["total_sales", "Total sales"], ["fuel_sales", "Fuel sales"], ["merch_sales", "Merchandise"]] as const;

/** Managers and owners: type the right numbers. The numbers read from the photos stay with the report. */
function FixForm({ doc, base, opsPaymentOut, onDone }: { readonly doc: Doc; readonly base: string; readonly opsPaymentOut: number | null; readonly onDone: (saved: boolean) => Promise<void> }) {
  const start = (doc.values ?? null) as Record<string, unknown> | null;
  const initial = (key: string) => dollars(typeof start?.[key] === "number" ? start[key] as number : null);
  const [fields, setFields] = useState<Record<string, string>>(() => Object.fromEntries((doc.kind === "day" ? DAY_FIELDS : TILL_FIELDS).map(([key]) => [key, initial(key)])));
  const startSo = typeof start?.short_over === "number" ? start.short_over as number : null;
  const [soKind, setSoKind] = useState<"short" | "over">(startSo !== null && startSo > 0 ? "over" : "short");
  const [soAmount, setSoAmount] = useState(startSo === null ? "" : dollars(Math.abs(startSo)));
  const [grades, setGrades] = useState(() => (doc.kind === "day" ? ((start?.grades ?? []) as PosDayNumbers["grades"]) : []).map((line) =>
    ({ name: line.name, grade: line.grade as Grade, gallons: line.gallons ?? "", cents: dollars(line.cents) })));
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  function build(): Values | string {
    const out: Record<string, number | null> = {};
    for (const [key, label] of doc.kind === "day" ? DAY_FIELDS : TILL_FIELDS) {
      const value = typedCents(fields[key] ?? "", key === "discounts");
      if (value === undefined) return `Check “${label}”.`;
      out[key] = value;
    }
    if (doc.kind === "till") {
      const amount = typedCents(soAmount);
      if (amount === undefined) return "Check the short / over amount.";
      return { ...out, short_over: amount === null ? null : soKind === "short" ? -amount : amount } as unknown as PosTillNumbers;
    }
    const lines = [];
    for (const line of grades) {
      const cents = typedCents(line.cents);
      if (cents === undefined || line.gallons !== "" && !/^\d{1,6}(\.\d{1,3})?$/u.test(line.gallons.replace(/,/gu, ""))) return `Check the ${line.name} line.`;
      lines.push({ name: line.name, grade: line.grade, gallons: line.gallons === "" ? null : line.gallons.replace(/,/gu, ""), cents });
    }
    return { ...out, grades: lines } as unknown as PosDayNumbers;
  }
  const built = build();
  const check = typeof built === "string" ? null : doc.kind === "day" ? dayCheck(built as PosDayNumbers) : tillCheck(built as PosTillNumbers);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = build();
    if (typeof values === "string") { setMessage(values); return; }
    setBusy(true); setMessage(null);
    try { await apiSend(`${base}/docs/${doc.id}/fix`, "PUT", { kind: doc.kind, values, expected_version: doc.version }, idempotencyKey("pos-fix")); await onDone(true); }
    catch (error) { setMessage(errorText(error)); setBusy(false); }
  }
  return <form className="pos-fix module-form" onSubmit={(event) => void save(event)} aria-label="Fix the numbers">
    <h4>Fix the numbers</h4>
    {(doc.kind === "day" ? DAY_FIELDS : TILL_FIELDS).map(([key, label]) => <label key={key} className="form-field">{label}
      <input inputMode="decimal" value={fields[key] ?? ""} placeholder={key === "payment_out" && opsPaymentOut !== null ? dollars(opsPaymentOut) : ""}
        onChange={(event) => setFields((current) => ({ ...current, [key]: event.target.value }))} /></label>)}
    {doc.kind === "till" && <div className="pos-fix__so">
      <label className="form-field">Short or over<select value={soKind} onChange={(event) => setSoKind(event.target.value as "short" | "over")}>
        <option value="short">Short</option><option value="over">Over</option></select></label>
      <label className="form-field">Amount<input inputMode="decimal" value={soAmount} onChange={(event) => setSoAmount(event.target.value)} /></label>
    </div>}
    {doc.kind === "day" && grades.length > 0 && <fieldset className="pos-fix__grades"><legend>Gas by grade</legend>
      {grades.map((line, index) => <div key={`${line.name}-${index}`} className="pos-fix__grade">
        <span>{line.name}</span>
        <label className="form-field">Fuel<select value={line.grade} onChange={(event) => setGrades((current) => current.map((item, i) => i === index ? { ...item, grade: event.target.value as Grade } : item))}>
          {(Object.keys(GRADE_LABEL) as Grade[]).map((grade) => <option key={grade} value={grade}>{grade === "not_fuel" ? "Not fuel (ignore this line)" : GRADE_LABEL[grade]}</option>)}</select></label>
        <label className="form-field">Gallons<input inputMode="decimal" value={line.gallons} onChange={(event) => setGrades((current) => current.map((item, i) => i === index ? { ...item, gallons: event.target.value } : item))} /></label>
        <label className="form-field">Dollars<input inputMode="decimal" value={line.cents} onChange={(event) => setGrades((current) => current.map((item, i) => i === index ? { ...item, cents: event.target.value } : item))} /></label>
      </div>)}
    </fieldset>}
    {check === "adds_up" && <p className="pos-ok">Adds up.</p>}
    {check === "does_not_add_up" && <p className="pos-warn">These numbers don’t add up yet.</p>}
    <div className="pos-actions"><button className="module-button" disabled={busy}>{busy ? "Saving…" : "Save the fix"}</button>
      <button type="button" className="module-button module-button--secondary" onClick={() => void onDone(false)}>Cancel</button></div>
    {message !== null && <p className="module-message module-message--error" role="alert">{message}</p>}
  </form>;
}
