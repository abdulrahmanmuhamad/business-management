"use client";

import { ForPerson, forQuery, useShiftPeople } from "../virtual/auto-clock";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { apiGet, apiSend, intentFor, idempotencyKey } from "../module-client-utils";
import { KeptNotice, useKeptForm } from "../form-session";
import { useInvoicePhotos, type InvoicePhoto } from "../operations/fuel-invoice-photos";
import { SmallPhoto } from "../small-photo";
import { cameraLabelClick } from "../in-page-camera";
import { clockLabel, dayCheck, posDateLabel, shortOverLabel, tillCheck, typedCents, type PosDayNumbers, type PosTillNumbers } from "../../lib/pos-checks";

/**
 * POS reports (owner, 18–19 Nov 2026, canvas "POS reports and tills", screens 1–4 and cases A–J). Two tabs: the Day
 * report (sent by the shift with "Sends the POS report", and by managers and owners) and Shift tills (every employee
 * working a shift at a store with POS till on; managers and owners always see it). The photos are read on the server;
 * the person checks the numbers and saves them, or flags them for a manager to fix.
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
  readonly fixed_at?: string | null; readonly flag_note?: string | null; readonly fix_note?: string | null; readonly paper_date?: string | null;
  readonly period?: string | null; readonly reviewed_by?: string | null; readonly reviewed_at?: string | null; readonly photos?: readonly string[];
  readonly payment_out_hidden?: boolean;
  readonly current?: boolean; readonly candidate?: "pending" | "used" | "kept_old" | "replaced" | null; readonly accepted?: boolean;
  readonly decided_by?: string | null; readonly decided_at?: string | null; readonly decide_note?: string | null;
}
interface Waiting { readonly id: string; readonly kind: "day" | "till"; readonly business_date: string; readonly shift_label: string | null; readonly register_no: number | null; readonly submitted_by: string; readonly submitted_at: string }
interface Register { readonly shift_position: number; readonly register_no: number; readonly pos_number: string | null; readonly required: boolean }
interface Page {
  readonly manage: boolean; readonly today: string; readonly date: string; readonly till_on: boolean; readonly can_day: boolean;
  readonly day: Doc | null; readonly ops_payment_out: number | null; readonly till_date: string; readonly next_shift?: string | null;
  readonly live_shift: { readonly business_date: string; readonly position: number; readonly label: string; readonly starts_at: string; readonly ends_at: string; readonly sends_day: boolean } | null;
  readonly shifts: readonly { readonly position: number; readonly label: string; readonly start: string; readonly end: string }[];
  readonly registers: readonly Register[]; readonly tills: readonly Doc[]; readonly my_tills: readonly Doc[];
  readonly day_pending?: Doc | null; readonly tills_pending?: readonly Doc[]; readonly waiting?: readonly Waiting[];
}
type Tab = "day" | "tills";

const GRADE_LABEL: Record<Grade, string> = { regular: "Regular", mid: "Mid-grade", premium: "Premium", diesel: "Diesel", not_fuel: "Not fuel" };
const money = (cents: number | null | undefined) => cents === null || cents === undefined ? "—"
  : `${cents < 0 ? "−" : ""}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dollars = (cents: number | null) => cents === null ? "" : (cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : "Something went wrong. Try again.";
const photoUrl = (id: string) => `/api/v1/evidence/${id}/download?view=1`;
const timeLabel = (value: string) => new Date(value).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const clockOf = (value: string) => new Date(value).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const shortShift = (label: string | null) => (label ?? "Shift").replace(/ shift$/iu, "");
const gallonsText = (gallons: string | null) => gallons === null ? "—" : `${Number(gallons).toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 })} gal`;
function shiftDate(value: string, days: number): string {
  const parsed = new Date(`${value}T12:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

export function PosReports({ locationId, locationName, date: givenDate, standalone = false, initialTab, focusDoc }: {
  readonly locationId: string; readonly locationName?: string; readonly date: string; readonly standalone?: boolean; readonly initialTab?: Tab; readonly focusDoc?: string;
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
  // While a report is being read, check every 3 seconds whether the reading finished (not while the page is hidden).
  // PR 5: the check asks only for those reports' state; the whole page reloads once one has finished. Reports the
  // check can't answer for (someone else's) fall back to a whole-page reload every 15 seconds, and the whole page
  // still reloads every 30 seconds so a slow reading shows as slow.
  const readingIds = page === null ? "" : [page.day, page.day_pending, ...page.tills, ...page.my_tills, ...(page.tills_pending ?? [])]
    .filter((doc) => doc?.state === "reading").map((doc) => doc?.id ?? "").filter((id) => id !== "").slice(0, 20).join(",");
  useEffect(() => {
    if (readingIds === "") return;
    let busy = false, lastFull = Date.now();
    const timer = window.setInterval(() => {
      if (busy || window.document.visibilityState !== "visible") return;
      busy = true;
      void apiGet<{ docs: readonly { id: string; read_state: string }[] }>(`${base}/reading?ids=${readingIds}`)
        .then((result) => {
          const ids = readingIds.split(","), known = new Map(result.docs.map((doc) => [doc.id, doc.read_state]));
          const finished = ids.some((id) => known.has(id) && known.get(id) !== "reading");
          const unknown = ids.some((id) => !known.has(id));
          if (finished || (unknown && Date.now() - lastFull >= 15_000) || Date.now() - lastFull >= 30_000) { lastFull = Date.now(); return load(); }
          return undefined;
        })
        .catch(() => { if (Date.now() - lastFull >= 15_000) { lastFull = Date.now(); return load(); } return undefined; })
        .finally(() => { busy = false; });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [readingIds, base, load]);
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
  // Case J: managers and owners always see Shift tills, so a store with the till off says so instead of hiding the tab.
  const showTills = page !== null && (page.manage || page.till_on || page.tills.length > 0 || page.my_tills.length > 0);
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
      // Case G: an employee who is not sending the day report, at a store with the till off.
      ? <div className="module-stack">
        <section className="module-card pos-card"><p className="pos-lead">Nothing for you to send today.</p>
          <p className="field-note">The day report is sent by the person whose shift has “Sends the POS report”.{page.till_on ? "" : " POS till is off at this store."}</p></section>
      </div>
      : <>
        {tabs.length > 1 && <nav className="pos-tabs" aria-label="POS reports">{tabs.map((item) =>
          <button key={item} type="button" className="pos-tab" aria-current={active === item ? "page" : undefined}
            onClick={() => setTab(item)}>{item === "day" ? "Day report" : "Shift tills"}</button>)}</nav>}
        {failed !== null && <p className="module-message module-message--error" role="alert">{failed}</p>}
        {page.manage && (page.waiting?.length ?? 0) > 0 && <WaitingBanner waiting={page.waiting ?? []}
          open={(item) => { if (item.business_date !== date) go(item.business_date); setTab(item.kind === "day" ? "day" : "tills"); }} />}
        {active === "day" ? <DayTab page={page} base={base} locationId={locationId} reload={load} />
          : <TillsTab page={page} base={base} locationId={locationId} locationName={locationName} reload={load} />}
      </>}
  </section>;
}

/** Managers and owners only: who sees each tab. */
function WhoSees({ page, children }: { readonly page: Page; readonly children: ReactNode }) {
  return page.manage ? <p className="pos-who"><strong>Who sees this:</strong> {children}</p> : null;
}

function DayTab({ page, base, locationId, reload }: { readonly page: Page; readonly base: string; readonly locationId: string; readonly reload: () => Promise<void> }) {
  const [again, setAgain] = useState(false);
  const doc = page.day, pending = page.day_pending ?? null;
  const canSend = page.can_day && (doc === null || page.manage || doc.mine && doc.review === "open" || accepted(doc));
  const closer = !page.manage && page.can_day && page.date === page.today;
  return <div className="module-stack">
    <WhoSees page={page}>the employee whose shift has “Sends the POS report” (usually the last shift), plus managers and owners. Other employees see only their shift tills.</WhoSees>
    <header className="pos-heading"><h2>Day report · {posDateLabel(page.date)}</h2>
      {doc === null && <p>{!page.can_day ? "No day report for this day yet."
        : `${closer ? "You close tonight. " : ""}Take photos of the whole day report. A long receipt usually needs 2–3 photos.`}</p>}</header>
    {doc !== null && <DocCard doc={doc} title="Day report" base={base} manage={page.manage} opsPaymentOut={page.ops_payment_out} reload={reload} />}
    {doc !== null && pending !== null && <PendingCard pending={pending} inUse={doc} title="Day report" base={base} manage={page.manage} opsPaymentOut={page.ops_payment_out} reload={reload} />}
    {doc !== null && canSend && !again && <button type="button" className="module-button module-button--secondary pos-again" onClick={() => setAgain(true)}>{accepted(doc) ? "Send a new scan" : "Send new photos instead"}</button>}
    {doc !== null && canSend && again && accepted(doc) && <p className="field-note">The saved report stays in use until a manager or the owner reviews the new scan.</p>}
    {canSend && (doc === null || again) && <section className="module-card pos-card"><SendForm key={doc?.id ?? "new"} manage={page.manage} base={base} locationId={locationId} label="Day report"
      command={{ kind: "day", business_date: page.date, shift_position: null, register_no: null }} onSent={async () => { setAgain(false); await reload(); }} /></section>}
  </div>;
}

function TillsTab({ page, base, locationId, locationName, reload }: {
  readonly page: Page; readonly base: string; readonly locationId: string; readonly locationName: string | undefined; readonly reload: () => Promise<void>;
}) {
  const registersOf = (position: number) => page.registers.filter((item) => item.shift_position === position);
  const tillOf = (position: number, register: number) => page.tills.find((doc) => doc.shift_position === position && doc.register_no === register) ?? null;
  const live = page.live_shift;
  // Times are the store's shift pattern times.
  const shifts = page.manage ? page.shifts.filter((shift) => registersOf(shift.position).length > 0 || page.tills.some((doc) => doc.shift_position === shift.position))
    : live === null || !page.till_on ? [] : [page.shifts.find((shift) => shift.position === live.position) ?? { position: live.position, label: live.label, start: "", end: "" }];
  const registerCards = (position: number) => registersOf(position).map((register) => {
    const doc = tillOf(position, register.register_no);
    const name = `Register ${register.register_no}`;
    const meta = [register.pos_number ? `POS #${register.pos_number}` : null, page.manage && doc !== null && !doc.not_used ? doc.submitted_by : register.required ? "required" : "optional"]
      .filter((part) => part !== null).join(" · ");
    const title = `${name} · ${[register.pos_number ? `POS #${register.pos_number}` : null, register.required ? "required" : "optional"].filter((part) => part !== null).join(" · ")}`;
    const command = { kind: "till" as const, business_date: page.till_date, shift_position: position, register_no: register.register_no };
    if (doc !== null && !doc.mine && !page.manage) return <section key={register.register_no} className="module-card pos-card" aria-label={title}>
      <CardHead name={name} meta={meta}><span className="pos-badge pos-badge--ok">Sent</span></CardHead>
      <p className="field-note">Sent by {doc.submitted_by}.</p></section>;
    if (doc !== null) return <TillSlot key={register.register_no} doc={doc} pending={(page.tills_pending ?? []).find((item) => item.shift_position === position && item.register_no === register.register_no) ?? null} name={name} meta={meta} title={title} base={base} locationId={locationId} command={command}
      register={register} manage={page.manage} reload={reload} />;
    return <section key={register.register_no} className="module-card pos-card" aria-label={title}>
      <CardHead name={name} meta={meta}><span className="pos-badge pos-badge--wait">Waiting</span></CardHead>
      <SendForm manage={page.manage} base={base} locationId={locationId} label={`${name} till report`} command={command} optional={!register.required} onSent={reload} till />
    </section>;
  });
  return <div className="module-stack">
    <WhoSees page={page}>every employee working a shift at this store while POS till is on. They upload the tills of their own shift and see only their own tills.</WhoSees>
    {page.manage && !page.till_on && <>
      <header className="pos-heading"><h2>Shift tills</h2></header>
      <section className="module-card pos-card" aria-label="POS till is off">
        <h3>POS till is off at {locationName ?? "this store"}</h3>
        <p className="pos-lead">Turn it on and add the registers for each shift. Then every employee on a shift sees the Shift tills tab.</p>
        <a className="module-button pos-wide" href={`/administration?location=${locationId}`}>Turn on in Operational setup</a>
      </section>
    </>}
    {page.manage && page.till_on && <header className="pos-heading"><h2>Tills · {posDateLabel(page.till_date)}</h2></header>}
    {page.manage && page.till_on && page.registers.length === 0 && <section className="module-card pos-card"><p>No registers are set up yet. Add them in Operational setup → POS reports.</p></section>}
    {!page.manage && live === null && <>
      <header className="pos-heading"><h2>Shift tills</h2></header>
      {page.till_on && <section className="module-card pos-card"><p className="pos-lead">You’re not on a shift now. Tills are sent during your shift, or within your grace time after clock-out.</p>
        {page.next_shift && <p className="field-note">Next shift: {posDateLabel(page.next_shift.slice(0, 10))} · {clockOf(page.next_shift)}</p>}</section>}
    </>}
    {!page.manage && !page.till_on && live !== null && <header className="pos-heading"><h2>Shift tills</h2><p>POS till is switched off at this store. Saved tills still show here.</p></header>}
    {shifts.map((shift) => page.manage
      ? <section key={shift.position} className="module-stack" aria-label={`Tills · ${shift.label}`}>
        <h3 className="pos-subhead">{shift.label}{shift.start ? ` · ${clockLabel(shift.start)} – ${clockLabel(shift.end)}` : ""}</h3>
        {registersOf(shift.position).length === 0 && <p className="field-note">No registers are set up for this shift.</p>}
        {registerCards(shift.position)}
      </section>
      : <section key={shift.position} className="module-stack" aria-label={`Tills · ${shift.label}`}>
        <header className="pos-heading"><h2>Tills · {shift.label}</h2>
          <p>{posDateLabel(page.till_date)}{shift.start ? ` · ${clockLabel(shift.start)} – ${clockLabel(shift.end)}` : ""}. Upload the till report of each register before you leave, or within your grace time after clock-out.</p></header>
        {registersOf(shift.position).length === 0 && <p className="field-note">No registers are set up for this shift.</p>}
        {registerCards(shift.position)}
        <section className="module-card pos-card pos-help">
          <h3>After reading, same check as the day report</h3>
          <p>Sales + tax = total sales, and fuel + merchandise = total sales. Then <b>Looks right · Save</b> or <b>Something’s wrong</b>.</p>
        </section>
      </section>)}
    {!page.manage && page.my_tills.length > 0 && <section className="module-card pos-mine" aria-label="My tills">
      <h3>My tills</h3>
      {page.my_tills.map((doc) => { const values = doc.values as PosTillNumbers | null | undefined; return <div key={doc.id} className="pos-mine__row">
        <span>{posDateLabel(doc.business_date)} · {shortShift(doc.shift_label)} · Reg {doc.register_no}</span>
        <b className={soClass(doc.not_used ? null : values?.short_over ?? null)}>{doc.not_used ? "Not used" : doc.state === "read" ? shortOverLabel(values?.short_over ?? null) : stateLabel(doc)}</b>
      </div>; })}
      <p className="field-note">You see only your own tills.</p>
    </section>}
  </div>;
}

function CardHead({ name, meta, children }: { readonly name: string; readonly meta?: string; readonly children: ReactNode }) {
  return <div className="pos-card__head"><h3>{name}{meta ? <span className="pos-card__meta"> · {meta}</span> : null}</h3>{children}</div>;
}

function TillSlot({ doc, pending, name, meta, title, base, locationId, command, register, manage, reload }: {
  readonly doc: Doc; readonly pending: Doc | null; readonly name: string; readonly meta: string; readonly title: string; readonly base: string; readonly locationId: string; readonly register: Register;
  readonly manage: boolean; readonly command: { readonly kind: "till"; readonly business_date: string; readonly shift_position: number; readonly register_no: number };
  readonly reload: () => Promise<void>;
}) {
  const [again, setAgain] = useState(false);
  const canSend = manage || doc.mine && doc.review === "open" || doc.mine && accepted(doc);
  return <>
    <DocCard doc={doc} title={title} name={name} meta={meta} base={base} manage={manage} opsPaymentOut={null} reload={reload} />
    {pending !== null && <PendingCard pending={pending} inUse={doc} title={title} base={base} manage={manage} opsPaymentOut={null} reload={reload} />}
    {canSend && !again && <button type="button" className="module-button module-button--secondary pos-again" onClick={() => setAgain(true)}>{accepted(doc) ? `Send a new scan for register ${register.register_no}` : `Send new photos for register ${register.register_no}`}</button>}
    {canSend && again && <section className="module-card pos-card"><SendForm manage={manage} base={base} locationId={locationId} label={`Register ${register.register_no} till report`} command={command}
      optional={!register.required} onSent={async () => { setAgain(false); await reload(); }} till /></section>}
  </>;
}

const soClass = (cents: number | null) => cents === null || cents === 0 ? "pos-so" : cents > 0 ? "pos-so pos-so--over" : "pos-so pos-so--short";
function stateLabel(doc: Doc): string {
  if (doc.not_used) return "Not used · $0";
  // A report a manager typed in after the reader failed counts: it is "Fixed", not "Not read" (Codex DASH-04).
  // A flagged report is with the manager, whatever the reader did.
  if (doc.review === "fixed") return "Fixed";
  if (doc.review === "flagged") return "Waiting for a fix";
  if (doc.state === "reading") return "Reading…";
  if (doc.state !== "read") return "Not read";
  return doc.review === "saved" ? "Saved" : "Check the numbers";
}
function badge(doc: Doc): string {
  if (doc.not_used) return "pos-badge pos-badge--info";
  if (doc.review === "flagged") return "pos-badge pos-badge--bad";
  if (doc.review === "saved" || doc.review === "fixed") return "pos-badge pos-badge--ok";
  if (doc.state === "read" || doc.state === "reading") return "pos-badge pos-badge--info";
  return "pos-badge pos-badge--wait";
}

/** The photos of a report, canvas style: small pictures in a row and a "+" tile for the next one. */
function PhotoRow({ name, photos, onAdd, onRemove }: {
  readonly name: string; readonly photos: readonly InvoicePhoto[]; readonly onAdd: (files: FileList | readonly File[] | null) => void; readonly onRemove: (key: string) => void;
}) {
  const inputId = useId(), cameraId = useId();
  return <div className="pos-photo-row">
    {photos.map((item, index) => <div key={item.key} className={`pos-thumb pos-thumb--${item.status}`}>
      {item.previewUrl ? <span className="pos-thumb__image" role="img" aria-label={`${name} photo ${index + 1}`} style={{ backgroundImage: `url("${item.previewUrl}")` }} />
        : <span className="pos-thumb__image pos-thumb__image--file">Photo {index + 1}</span>}
      <span className="pos-thumb__status" role="status">{item.status === "ready" ? "✓ Ready" : item.message}</span>
      <button type="button" className="pos-thumb__remove" aria-label={`Remove ${name.toLowerCase()} photo ${index + 1}`} onClick={() => onRemove(item.key)}>✕</button>
    </div>)}
    {photos.length < 8 && <>
      {/* Owner, 16 Dec 2026: the till page still handed the photo to Android's camera app ("low memory"). "Take photo"
          opens the camera inside the page on phones; "Choose" keeps the gallery and files. */}
      <label htmlFor={cameraId} className="pos-add" onClick={(event) => cameraLabelClick(event, (file) => onAdd([file]), { title: name })}><span aria-hidden="true">+</span>Take photo</label>
      <input id={cameraId} className="pos-file" type="file" accept="image/*" capture="environment" aria-label={`${name}: take photo`}
        onChange={(event) => { onAdd(event.target.files); event.target.value = ""; }} />
      <label htmlFor={inputId} className="pos-add"><span aria-hidden="true">⇪</span>Choose</label>
      <input id={inputId} className="pos-file" type="file" accept="image/*,application/pdf" multiple aria-label={`${name}: choose photos`}
        onChange={(event) => { onAdd(event.target.files); event.target.value = ""; }} />
    </>}
  </div>;
}

/** Photos are uploaded as soon as they are picked; "Read the report" sends them. Optional registers can be "Not used today". */
function SendForm({ manage, base, locationId, label, command, optional = false, onSent, till = false }: {
  readonly manage: boolean; readonly base: string; readonly locationId: string; readonly label: string; readonly optional?: boolean; readonly till?: boolean;
  readonly command: { readonly kind: "day" | "till"; readonly business_date: string; readonly shift_position: number | null; readonly register_no: number | null };
  readonly onSent: () => Promise<void>;
}) {
  const people = useShiftPeople(locationId, manage), [forWho, setForWho] = useState("");
  const photos = useInvoicePhotos(locationId);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const key = useRef(idempotencyKey("pos-doc"));
  const firstId = useId(), firstCameraId = useId();
  async function send(notUsed: boolean) {
    setBusy(true); setMessage(null);
    try {
      await apiSend(`${base}/docs${forQuery(forWho)}`, "POST", { ...command, photos: notUsed ? [] : photos.evidenceIds, not_used: notUsed }, key.current, undefined, undefined, intentFor("pos.report", base));
      key.current = idempotencyKey("pos-doc"); photos.clear(); await onSent();
    } catch (error) { setMessage(errorText(error)); key.current = idempotencyKey("pos-doc"); }
    finally { setBusy(false); }
  }
  const ready = photos.evidenceIds.length, waiting = photos.photos.filter((item) => item.status === "uploading" || item.status === "checking").length;
  const failed = photos.photos.filter((item) => item.status === "failed");
  // Canvas screen 2: a register still waiting shows one big button for the camera, then the photo row once a photo is in.
  if (till && photos.photos.length === 0) return <div className="pos-send">
    <label htmlFor={firstCameraId} className="module-button pos-wide" onClick={(event) => cameraLabelClick(event, (file) => photos.add([file]), { title: label })}>Take photos of the till report</label>
    <input id={firstCameraId} className="pos-file" type="file" accept="image/*" capture="environment" aria-label={`${label}: take photo`}
      onChange={(event) => { photos.add(event.target.files); event.target.value = ""; }} />
    <label htmlFor={firstId} className="module-button module-button--secondary pos-wide">Choose photos or a PDF</label>
    <input id={firstId} className="pos-file" type="file" accept="image/*,application/pdf" multiple aria-label={`${label}: choose photos`}
      onChange={(event) => { photos.add(event.target.files); event.target.value = ""; }} />
    {optional && <button type="button" className="module-button module-button--secondary pos-wide" disabled={busy} onClick={() => void send(true)}>Not used today (records $0)</button>}
    {message !== null && <p className="module-message module-message--error" role="alert">{message}</p>}
  </div>;
  return <div className="pos-send" role="group" aria-label={`${label} photos`}>
    <ForPerson people={people} value={forWho} onChange={setForWho} disabled={busy} />
    <p className="pos-send__title">Photos of the report · top to bottom</p>
    <PhotoRow name={label} photos={photos.photos} onAdd={photos.add} onRemove={photos.remove} />
    {photos.photos.length === 0 ? <p className="field-note">Add at least one photo. Tap + again for the next part of a long receipt (up to 8).</p>
      : waiting > 0 ? <p className="pos-status">Uploading {waiting} {waiting === 1 ? "photo" : "photos"}…</p>
        : ready > 0 ? <p className="pos-good">✓ {ready} {ready === 1 ? "photo" : "photos"} ready</p> : null}
    {failed.length > 0 && <p className="pos-warn">{failed[0]?.message}</p>}
    <button type="button" className="module-button pos-wide" disabled={busy || ready === 0 || waiting > 0} onClick={() => void send(false)}>
      {busy ? "Sending…" : "Read the report"}</button>
    {till && optional && <button type="button" className="module-button module-button--secondary pos-wide" disabled={busy} onClick={() => void send(true)}>Not used today (records $0)</button>}
    {message !== null && <p className="module-message module-message--error" role="alert">{message}</p>}
  </div>;
}

function problemText(doc: Doc): string {
  const paper = doc.kind === "day" ? "a day report" : "a till report";
  if (doc.problem === "wrong_paper") return `This doesn’t look like ${paper}. Check the paper and take the photos again.`;
  if (doc.state === "slow" || doc.problem === "reader") return "Reading is taking too long. Try again in a minute, or use “Something’s wrong” so a manager types the numbers.";
  return "The numbers couldn’t be read. Take clearer photos, or use “Something’s wrong” so a manager types the numbers.";
}

/** Who did what to the report, as one line ("Saved by Sam · Nov 16, 11:58 PM"). */
function historyLine(doc: Doc): string {
  if (doc.not_used) return `Marked not used by ${doc.submitted_by} · ${timeLabel(doc.submitted_at)}`;
  const by = doc.reviewed_by ?? doc.submitted_by, at = doc.reviewed_at ?? doc.submitted_at;
  if (doc.review === "saved") return `Saved by ${by} · ${timeLabel(at)}`;
  if (doc.review === "flagged") return `Flagged by ${by} · ${clockOf(at)}${doc.flag_note ? ` · “${doc.flag_note}”` : ""}. The manager and owner were told.`;
  if (doc.review === "fixed") return `Fixed by ${doc.fixed_by ?? "a manager"}${doc.fixed_at ? ` · ${timeLabel(doc.fixed_at)}` : ""}`;
  return `Sent by ${doc.submitted_by} · ${timeLabel(doc.submitted_at)}`;
}

const DAY_ROWS = [["total_sales", "Total sales"], ["fuel_sales", "Fuel sales"], ["merch_sales", "Non-fuel (merch) sales"], ["taxes", "Taxes"],
  ["discounts", "Discounts"], ["payment_out", "Payment out"]] as const;
const TILL_ROWS = [["sales", "Sales"], ["tax", "Tax"], ["total_sales", "Total sales"], ["fuel_sales", "Fuel sales"], ["merch_sales", "Merchandise"], ["short_over", "Short / over"]] as const;
/** The lines a manager changed: "Merch sales: read $1,437.77 · fixed to $1,473.77". */
function fixedLines(doc: Doc): string[] {
  if (!doc.fixed || !doc.read_values || !doc.values) return [];
  const read = doc.read_values as unknown as Record<string, unknown>, now = doc.values as unknown as Record<string, unknown>;
  const label = (cents: unknown, key: string) => key === "short_over" ? shortOverLabel(typeof cents === "number" ? cents : null) : money(typeof cents === "number" ? cents : null);
  const lines = (doc.kind === "day" ? DAY_ROWS : TILL_ROWS).filter(([key]) => read[key] !== now[key])
    .map(([key, name]) => `${name}: read ${label(read[key], key)} · fixed to ${label(now[key], key)}`);
  if (doc.kind === "day") {
    const before = (read.grades ?? []) as PosDayNumbers["grades"], after = (now.grades ?? []) as PosDayNumbers["grades"];
    after.forEach((line, index) => {
      const old = before[index];
      if (old === undefined) return;
      if (old.grade !== line.grade) lines.push(`${line.name}: read as ${GRADE_LABEL[old.grade as Grade] ?? old.grade} · fixed to ${GRADE_LABEL[line.grade as Grade] ?? line.grade}`);
      if (old.cents !== line.cents) lines.push(`${line.name}: read ${money(old.cents)} · fixed to ${money(line.cents)}`);
      if (old.gallons !== line.gallons) lines.push(`${line.name}: read ${gallonsText(old.gallons)} · fixed to ${gallonsText(line.gallons)}`);
    });
  }
  return lines;
}

function DocCard({ doc, title, name, meta, base, manage, opsPaymentOut, reload }: {
  readonly doc: Doc; readonly title: string; readonly name?: string; readonly meta?: string; readonly base: string; readonly manage: boolean;
  readonly opsPaymentOut: number | null; readonly reload: () => Promise<void>;
}) {
  const [flagging, setFlagging] = useState(false), [note, setNote] = useState(""), [fixing, setFixing] = useState(false);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const values = doc.values ?? null;
  const check = values === null ? null : doc.kind === "day" ? dayCheck(values as PosDayNumbers) : tillCheck(values as PosTillNumbers);
  const canReview = doc.review === "open" && (doc.mine || manage);
  async function review(action: "save" | "flag") {
    setBusy(true); setMessage(null);
    try {
      await apiSend(`${base}/docs/${doc.id}/review`, "POST", { action, note: action === "flag" && note.trim() ? note.trim() : null, expected_version: doc.version }, idempotencyKey("pos-review"), undefined, undefined, intentFor("pos.report", base));
      setFlagging(false); await reload();
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  const numbersTitle = doc.review === "open" ? "Check these numbers" : doc.review === "flagged" ? "Numbers as read" : "Numbers";
  const numbers = values !== null && !doc.not_used ? (doc.kind === "day" ? <DayNumbers values={values as PosDayNumbers} opsPaymentOut={opsPaymentOut} hidePay={doc.payment_out_hidden === true} />
    : <TillNumbers values={values as PosTillNumbers} />) : null;
  const sums = !doc.not_used && check !== null && <>
    {check === "adds_up" && <p className="pos-ok">{doc.kind === "day" ? "Adds up: fuel + non-fuel + taxes = total sales." : "Adds up: sales + tax = total sales, and fuel + merchandise = total sales."}</p>}
    {check === "does_not_add_up" && <p className="pos-warn"><b>These numbers don’t add up.</b> Check the photos or take a clearer one. You can still save with “Something’s wrong”.</p>}
    {check === "missing" && <p className="pos-warn">Some numbers were not found on the paper. Check them, or use “Something’s wrong”.</p>}
  </>;
  const fixes = fixedLines(doc);
  const after = <>
    {doc.paper_date && doc.paper_date !== doc.business_date && <DateWarning doc={doc} />}
    {doc.review === "flagged" && !doc.not_used && <p className="pos-warn">These numbers don’t count in the dashboard or reports until a manager or the owner fixes them.</p>}
    {doc.fixed && <div className="pos-fixed" role="note">
      {fixes.length === 0 ? <p>Checked by {doc.fixed_by}; the numbers were kept as read.</p> : fixes.map((line) => <p key={line}>{line}</p>)}
      <p className="field-note">Both values are kept · fixed by {doc.fixed_by}{doc.fixed_at ? `, ${timeLabel(doc.fixed_at)}` : ""}{doc.fix_note ? ` · “${doc.fix_note}”` : ""}</p>
    </div>}
    {doc.review === "saved" && !manage && <p className="field-note">Saved numbers can only be changed by a manager or the owner.</p>}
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
    {manage && doc.state !== "reading" && !doc.not_used && !fixing && <button type="button" className={`module-button ${doc.review === "flagged" ? "" : "module-button--secondary "}pos-wide pos-fix-open`}
      onClick={() => setFixing(true)}>Fix the numbers</button>}
    {fixing && <FixForm doc={doc} base={base} opsPaymentOut={opsPaymentOut} onDone={async (saved) => { setFixing(false); if (saved) await reload(); }} />}
    {message !== null && <p className="module-message module-message--error" role="alert">{message}</p>}
  </>;
  const top = <>
    <CardHead name={name ?? title} {...(meta === undefined ? {} : { meta })}><span className={badge(doc)}>{stateLabel(doc)}</span></CardHead>
    {manage && doc.review === "flagged" && <p className="pos-bad-line">Needs checking · flagged by {doc.reviewed_by ?? doc.submitted_by}{doc.reviewed_at ? ` at ${clockOf(doc.reviewed_at)}` : ""}{doc.flag_note ? ` · “${doc.flag_note}”` : ""}</p>}
    {(doc.photos?.length ?? 0) > 0 && <div className={`pos-photos${doc.kind === "till" ? " pos-photos--small" : ""}`}>{doc.photos?.map((id, index) =>
      <a key={id} href={photoUrl(id)} target="_blank" rel="noreferrer" aria-label={`Open photo ${index + 1} full size`}><SmallPhoto className="pos-photo" src={photoUrl(id)} alt={`Photo ${index + 1}`} /></a>)}</div>}
    {doc.state === "reading" && <div role="status"><p className="pos-reading">Reading the report… usually under a minute</p>
      <p className="field-note">You can leave this page. The numbers will be here when you come back.</p></div>}
    {doc.state === "read" && doc.period && !doc.not_used && <p className="pos-good">✓ Read · {doc.period}</p>}
    {(doc.state === "unreadable" || doc.state === "slow") && (doc.review === "fixed"
      ? <p className="field-note">The reader couldn’t read the photo; {doc.fixed_by ?? "a manager"} typed the numbers.</p>
      : <p className="pos-warn" role="status">{problemText(doc)}</p>)}
    {!(manage && doc.review === "flagged") && <p className="field-note">{historyLine(doc)}</p>}
  </>;
  // Day report (canvas screen 1): the photos card, then the numbers card, then the buttons. A till keeps it all in one card (screen 2).
  if (doc.kind === "day") return <div className="module-stack" data-doc={doc.id}>
    <section className="module-card pos-card" aria-label={title}>{top}</section>
    {numbers !== null && <section className="module-card pos-card pos-card--numbers" aria-label={`${title} numbers`}>
      <h3>{numbersTitle}</h3>{numbers}{sums}</section>}
    {after}
  </div>;
  return <section className="module-card pos-card" data-doc={doc.id} aria-label={title}>{top}{numbers}{sums}{after}</section>;
}

/** Read and saved (or fixed): its numbers count. A new scan of such a report waits for a manager or owner. */
const accepted = (doc: Doc) => doc.accepted ?? (doc.review === "fixed" || doc.state === "read" && doc.review === "saved");

/** The printed date differs from the business date: a warning only; saving still works (owner, 23 Nov 2026). */
function DateWarning({ doc }: { readonly doc: Doc }) {
  return <p className="pos-warn" role="status"><b>The paper is for {posDateLabel(doc.paper_date ?? doc.business_date)}.</b> This page is for {posDateLabel(doc.business_date)}.
    {" "}Check that you took the right report. If it’s right, you can still save it.</p>;
}

/** Managers and owners: every new scan still waiting at the store. */
function WaitingBanner({ waiting, open }: { readonly waiting: readonly Waiting[]; readonly open: (item: Waiting) => void }) {
  return <div className="pos-waiting" role="status">
    <p><strong>{waiting.length} POS {waiting.length === 1 ? "scan" : "scans"} waiting for review.</strong> Reports keep using the saved one until you choose.</p>
    <ul>{waiting.map((item) => <li key={item.id}>
      <button type="button" className="pos-link" onClick={() => open(item)}>{item.kind === "day" ? "Day report" : `${shortShift(item.shift_label)} · register ${item.register_no ?? ""}`} · {posDateLabel(item.business_date)}</button>
      {" "}· sent by {item.submitted_by}, {timeLabel(item.submitted_at)}</li>)}</ul>
  </div>;
}

const signedMoney = (cents: number) => cents === 0 ? "same" : `${cents > 0 ? "+" : "−"}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** A new scan of an accepted report (canvas "PR 2", screens 3 and 5): the report in use keeps counting until a manager or owner chooses. */
function PendingCard({ pending, inUse, title, base, manage, opsPaymentOut, reload }: {
  readonly pending: Doc; readonly inUse: Doc; readonly title: string; readonly base: string; readonly manage: boolean;
  readonly opsPaymentOut: number | null; readonly reload: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const [note, setNote] = useState(""), [fixing, setFixing] = useState(false);
  const noteId = useId();
  const now = (inUse.values ?? null) as Record<string, unknown> | null, next = (pending.values ?? null) as Record<string, unknown> | null;
  const cents = (source: Record<string, unknown> | null, key: string) => typeof source?.[key] === "number" ? source[key] as number : null;
  const rows = (pending.kind === "day" ? DAY_ROWS : TILL_ROWS).filter(([key]) => (key !== "payment_out" || pending.payment_out_hidden !== true)
    && (cents(now, key) !== null || cents(next, key) !== null));
  const show = (key: string, value: number | null) => key === "short_over" ? shortOverLabel(value) : money(value);
  async function decide(action: "use" | "keep") {
    setBusy(true); setMessage(null);
    try {
      await apiSend(`${base}/docs/${pending.id}/review`, "POST", { action, note: note.trim() ? note.trim() : null, expected_version: pending.version }, idempotencyKey("pos-decide"), undefined, undefined, intentFor("pos.report", base));
      await reload();
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  return <section className="module-card pos-card pos-pending" data-doc={pending.id} aria-label={`${title} · new scan`}>
    <CardHead name="New scan" meta={`sent by ${pending.submitted_by} · ${timeLabel(pending.submitted_at)}`}><span className="pos-badge pos-badge--wait">Waiting for review</span></CardHead>
    <p className="pos-pending__note">{manage ? "Compare the new scan with the one in use, then choose which one counts. Reports keep using the saved one until you choose."
      : "A manager or the owner will check it. Until then, the saved report stays in use."}</p>
    {(pending.photos?.length ?? 0) > 0 && <div className={`pos-photos${pending.kind === "till" ? " pos-photos--small" : ""}`}>{pending.photos?.map((id, index) =>
      <a key={id} href={photoUrl(id)} target="_blank" rel="noreferrer" aria-label={`Open new scan photo ${index + 1} full size`}><SmallPhoto className="pos-photo" src={photoUrl(id)} alt={`New scan photo ${index + 1}`} /></a>)}</div>}
    {pending.state === "reading" && <p className="pos-reading" role="status">Reading the new scan… usually under a minute</p>}
    {(pending.state === "unreadable" || pending.state === "slow") && <p className="pos-warn" role="status">{problemText(pending)}</p>}
    {pending.state === "read" && pending.period && !pending.not_used && <p className="pos-good">✓ Read · {pending.period}</p>}
    {pending.paper_date && pending.paper_date !== pending.business_date && <DateWarning doc={pending} />}
    {next !== null && !pending.not_used && <div className="pos-compare-wrap"><table className="pos-compare">
      <caption className="visually-hidden">What changes with the new scan</caption>
      <thead><tr><th scope="col">Line</th><th scope="col">In use now</th><th scope="col">New scan</th><th scope="col">Difference</th></tr></thead>
      <tbody>{rows.map(([key, label]) => { const a = cents(now, key), b = cents(next, key);
        return <tr key={key}><th scope="row">{label}</th><td>{show(key, a)}</td><td>{show(key, b)}</td><td>{a === null || b === null ? "—" : signedMoney(b - a)}</td></tr>; })}</tbody>
    </table></div>}
    {pending.not_used && <p className="field-note">The new scan marks this register “Not used today” ($0).</p>}
    {manage && !fixing && <>
      <label className="form-field" htmlFor={noteId}>Note (optional)</label>
      <textarea id={noteId} value={note} maxLength={500} rows={2} onChange={(event) => setNote(event.target.value)} />
      <div className="pos-actions">
        <button type="button" className="module-button" disabled={busy || pending.state !== "read"} onClick={() => void decide("use")}>Use the new scan</button>
        <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void decide("keep")}>Keep the one in use</button>
        {pending.state !== "reading" && !pending.not_used && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => setFixing(true)}>Fix the numbers</button>}
      </div>
      {pending.state !== "read" && pending.state !== "reading" && <p className="field-note">The new scan couldn’t be read. Fix its numbers to use it, or keep the one in use.</p>}
    </>}
    {fixing && <><p className="field-note">Saving the fixed numbers uses the new scan.</p>
      <FixForm doc={pending} base={base} opsPaymentOut={opsPaymentOut} onDone={async (saved) => { setFixing(false); if (saved) await reload(); }} /></>}
    {message !== null && <p className="module-message module-message--error" role="alert">{message}</p>}
  </section>;
}

function Row({ label, value, strong = true, note }: { readonly label: string; readonly value: string; readonly strong?: boolean; readonly note?: string }) {
  return <div className="pos-row"><span>{label}{note ? <small> {note}</small> : null}</span>{strong ? <b>{value}</b> : <span>{value}</span>}</div>;
}

function DayNumbers({ values, opsPaymentOut, hidePay }: { readonly values: PosDayNumbers; readonly opsPaymentOut: number | null; readonly hidePay: boolean }) {
  return <div className="pos-numbers" role="group" aria-label="Day report numbers">
    <Row label="Total sales" value={money(values.total_sales)} />
    <Row label="Fuel sales" value={money(values.fuel_sales)} />
    <Row label="Non-fuel (merch) sales" value={money(values.merch_sales)} />
    <Row label="Taxes" value={money(values.taxes)} />
    {values.discounts !== null && <Row label="Discounts" value={money(values.discounts)} />}
    {hidePay ? null : values.payment_out !== null ? <Row label="Payment out" value={money(values.payment_out)} />
      : <Row label="Payment out" value={money(opsPaymentOut)} note="(not printed: Safe drops + cash Payouts from Daily operations)" />}
    {values.grades.length > 0 && <>
      <p className="pos-numbers__sub">Gas by grade (Tank Report)</p>
      {values.grades.map((line, index) => <div key={`${line.name}-${index}`} className="pos-grade">
        <span>{line.name} → {GRADE_LABEL[line.grade as Grade] ?? line.grade}</span>
        <b>{gallonsText(line.gallons)}</b><b>{money(line.cents)}</b>
      </div>)}
    </>}
  </div>;
}

function TillNumbers({ values }: { readonly values: PosTillNumbers }) {
  return <div className="pos-till-grid" role="group" aria-label="Till report numbers">
    <span>Sales</span><b>{money(values.sales)}</b>
    <span>Tax</span><b>{money(values.tax)}</b>
    <span>Total sales</span><b>{money(values.total_sales)}</b>
    <span>Fuel sales</span><b>{money(values.fuel_sales)}</b>
    <span>Merchandise</span><b>{money(values.merch_sales)}</b>
    <span>Short / over</span><b className={soClass(values.short_over)}>{shortOverLabel(values.short_over)}</b>
  </div>;
}

const DAY_FIELDS = [["total_sales", "Total sales"], ["fuel_sales", "Fuel sales"], ["merch_sales", "Merch sales"], ["taxes", "Taxes"],
  ["discounts", "Discounts"], ["payment_out", "Payment out"]] as const;
const TILL_FIELDS = [["sales", "Sales"], ["tax", "Tax"], ["total_sales", "Total sales"], ["fuel_sales", "Fuel sales"], ["merch_sales", "Merchandise"]] as const;

/**
 * Managers and owners (canvas screen 4): type the right numbers next to the numbers read. Both are kept with the report,
 * and a fuel line linked to the wrong grade is remembered for this store.
 */
function FixForm({ doc, base, opsPaymentOut, onDone }: { readonly doc: Doc; readonly base: string; readonly opsPaymentOut: number | null; readonly onDone: (saved: boolean) => Promise<void> }) {
  const start = (doc.values ?? null) as Record<string, unknown> | null;
  const read = (doc.read_values ?? doc.values ?? null) as Record<string, unknown> | null;
  const cents = (source: Record<string, unknown> | null, key: string) => typeof source?.[key] === "number" ? source[key] as number : null;
  const fieldList = (doc.kind === "day" ? DAY_FIELDS : TILL_FIELDS).filter(([key]) => (key !== "discounts" || cents(read, key) !== null || cents(start, key) !== null)
    && (key !== "payment_out" || doc.payment_out_hidden !== true));
  const [fields, setFields] = useState<Record<string, string>>(() => Object.fromEntries(fieldList.map(([key]) => [key, dollars(cents(start, key))])));
  const startSo = cents(start, "short_over");
  const [soKind, setSoKind] = useState<"short" | "over">(startSo !== null && startSo > 0 ? "over" : "short");
  const [soAmount, setSoAmount] = useState(startSo === null ? "" : dollars(Math.abs(startSo)));
  const readGrades = (doc.kind === "day" ? ((read?.grades ?? []) as PosDayNumbers["grades"]) : []);
  const [grades, setGrades] = useState(() => (doc.kind === "day" ? ((start?.grades ?? []) as PosDayNumbers["grades"]) : []).map((line) =>
    ({ name: line.name, grade: line.grade as Grade, gallons: line.gallons ?? "", cents: dollars(line.cents) })));
  const [fixNote, setFixNote] = useState("");
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  // FX-06: unsent fixes are kept in this app session and the leave guard asks first.
  const formRef = useRef<HTMLFormElement>(null);
  const kept = useKeptForm(formRef, { kind: "pos.fix", path: base, record: doc.id, label: "POS report fix" });
  function build(): Values | string {
    const out: Record<string, number | null> = { discounts: null };
    for (const [key, label] of fieldList) {
      const value = typedCents(fields[key] ?? "", key === "discounts");
      if (value === undefined) return `Check “${label}”.`;
      out[key] = value;
    }
    if (doc.kind === "till") {
      delete out.discounts;
      const amount = typedCents(soAmount);
      if (amount === undefined) return "Check the short / over amount.";
      return { ...out, short_over: amount === null ? null : soKind === "short" ? -amount : amount } as unknown as PosTillNumbers;
    }
    const lines = [];
    for (const line of grades) {
      const value = typedCents(line.cents);
      if (value === undefined || line.gallons !== "" && !/^\d{1,6}(\.\d{1,3})?$/u.test(line.gallons.replace(/,/gu, ""))) return `Check the ${line.name} line.`;
      lines.push({ name: line.name, grade: line.grade, gallons: line.gallons === "" ? null : line.gallons.replace(/,/gu, ""), cents: value });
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
    try {
      await apiSend(`${base}/docs/${doc.id}/fix`, "PUT", { kind: doc.kind, values, expected_version: doc.version, note: fixNote.trim() || null }, idempotencyKey("pos-fix"), undefined, undefined, intentFor("pos.report", base));
      // A fuel name linked to the wrong grade is remembered for this store (used for every report read after this).
      const regraded = grades.filter((line, index) => readGrades[index] !== undefined && readGrades[index]?.grade !== line.grade);
      if (regraded.length > 0) await apiSend(`${base}/setup/fuel-names`, "PUT", { names: regraded.map((line) => ({ printed: line.name, grade: line.grade })) }, idempotencyKey("pos-names"));
      kept.saved();
      await onDone(true);
    }
    catch (error) { setMessage(errorText(error)); setBusy(false); }
  }
  const changedClass = (now: string, was: number | null) => typedCents(now) !== undefined && typedCents(now) !== was ? " pos-fix__row--changed" : "";
  return <form ref={formRef} className="pos-fix module-form" onSubmit={(event) => void save(event)} aria-label="Fix the numbers">
    <KeptNotice session={kept.session} />
    <h4>Fix the numbers</h4>
    <div className="pos-fix__table" role="group" aria-label="Numbers read and correct values">
      <div className="pos-fix__row pos-fix__row--head"><span>Number</span><span>Read</span><span>Correct value</span></div>
      {fieldList.map(([key, label]) => {
        const was = cents(read, key);
        const changed = changedClass(fields[key] ?? "", was);
        return <div key={key} className={`pos-fix__row${changed}`}>
          <span>{label}</span><span className="pos-fix__read">{key === "payment_out" && was === null ? `${money(opsPaymentOut)} (ops)` : money(was)}</span>
          <input aria-label={label} name={key} inputMode="decimal" value={fields[key] ?? ""} placeholder={key === "payment_out" && opsPaymentOut !== null ? dollars(opsPaymentOut) : ""}
            onChange={(event) => setFields((current) => ({ ...current, [key]: event.target.value }))} />
        </div>;
      })}
      {doc.kind === "till" && <div className="pos-fix__row">
        <span>Short / over</span><span className="pos-fix__read">{shortOverLabel(cents(read, "short_over"))}</span>
        <span className="pos-fix__so">
          <select aria-label="Short or over" name="so_kind" value={soKind} onChange={(event) => setSoKind(event.target.value as "short" | "over")}><option value="short">Short</option><option value="over">Over</option></select>
          <input aria-label="Amount" name="so_amount" inputMode="decimal" value={soAmount} onChange={(event) => setSoAmount(event.target.value)} />
        </span>
      </div>}
      {doc.kind === "day" && grades.map((line, index) => <div key={`${line.name}-${index}`} className={`pos-fix__row pos-fix__row--grade${changedClass(line.cents, readGrades[index]?.cents ?? null)}`}>
        <span>{line.name} →{" "}
          <select aria-label={`${line.name} fuel`} name={`grade_${index}`} value={line.grade} onChange={(event) => setGrades((current) => current.map((item, i) => i === index ? { ...item, grade: event.target.value as Grade } : item))}>
            {(Object.keys(GRADE_LABEL) as Grade[]).map((grade) => <option key={grade} value={grade}>{grade === "not_fuel" ? "Not fuel (ignore this line)" : GRADE_LABEL[grade]}</option>)}</select></span>
        <span className="pos-fix__read">{gallonsText(line.gallons === "" ? null : line.gallons)}</span>
        <input aria-label={`${line.name} dollars`} name={`grade_cents_${index}`} inputMode="decimal" value={line.cents} onChange={(event) => setGrades((current) => current.map((item, i) => i === index ? { ...item, cents: event.target.value } : item))} />
      </div>)}
    </div>
    {check === "adds_up" && <p className="pos-ok">{doc.kind === "day" ? "With the fix it adds up: fuel + merch + taxes = total sales." : "With the fix it adds up: sales + tax = total sales, and fuel + merchandise = total sales."}</p>}
    {check === "does_not_add_up" && <p className="pos-warn">These numbers don’t add up yet.</p>}
    <label className="form-field">Note (optional)<input name="note" value={fixNote} maxLength={500} onChange={(event) => setFixNote(event.target.value)} /></label>
    <button className="module-button pos-wide" disabled={busy}>{busy ? "Saving…" : "Save the fix"}</button>
    <button type="button" className="module-button module-button--secondary pos-wide" onClick={() => { kept.cancel(); void onDone(false); }}>Cancel</button>
    <p className="field-note">Both values are kept: the number read and your fix, with your name and the time.{doc.kind === "day" ? " A wrong grade fixed here is remembered for this station." : ""}</p>
    {message !== null && <p className="module-message module-message--error" role="alert">{message}</p>}
  </form>;
}
