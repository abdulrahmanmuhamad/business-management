"use client";

import "../virtual/virtual.css";
import { KeptNotice, useKeptForm, writeFields } from "../form-session";
import type { PayAdvance, PayAdvances, PayFrequency, PayLocation, PayPerson, PayRangeQuote, PayRow, PaySettings, PayTeam } from "@bm/database";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ModalDialog } from "../modal-dialog";
import { apiGet, apiSend, intentAt, idempotencyKey } from "../module-client-utils";
import { EntryPhotoField, EntryPhotoGallery, useEntryPhoto } from "../operations/entry-photo-field";
import { useToast } from "../toast";
import { addDays, dollars, hoursText, localToday, mondayOfDate, periodText, plainAmount, rateText, scheduleText, shortDate, splitEarliestFirst, statusText, statusTone, toMinor, todayIn, weekdays } from "./pay-format";
import { personLabels } from '../people-picker';
import { csvText } from "../../lib/csv-text";
import "../hours-pay.css";

type Period = "payday" | "current" | "last" | "month" | "custom";
const keyOf = (row: PayRow) => `${row.employee_location_id}:${row.period_end}`;
const sumMinor = (rows: readonly PayRow[], pick: (row: PayRow) => string) => rows.reduce((total, row) => total + BigInt(pick(row)), 0n).toString();

function Status({ row }: { readonly row: PayRow }) {
  return <span className={`hours-badge hours-badge--${statusTone[row.status] ?? "quiet"}`}>{statusText[row.status] ?? row.status}</span>;
}
function problemText(error: unknown, fallback: string) { return error instanceof Error ? error.message : fallback; }

function csv(rows: readonly PayRow[]): string {
  const quote = csvText;
  const plain = (minor: string) => plainAmount(minor);
  const lines = [["Person", "Location", "Period start", "Period end", "Rate", "Hours", "Overtime hours", "Earned", "Paid", "Still due", "Status"].join(",")];
  for (const row of rows) lines.push([quote(row.name), quote(row.location_name), row.period_start, row.period_end, row.rate ?? "", (Number(row.paid_seconds) / 3600).toFixed(2),
    (Number(row.overtime_seconds) / 3600).toFixed(2), plain(row.earned_minor), plain(row.paid_minor), plain(row.due_minor), statusText[row.status] ?? row.status].join(","));
  return lines.join("\n");
}

/** Pay someone: all of what is due or part of it, with the photo of the slip or check (required). */
function PayDialog({ row, owner, onClose, onDone }: { readonly row: PayRow; readonly owner: boolean; readonly onClose: () => void; readonly onDone: () => void }) {
  const toast = useToast();
  const photo = useEntryPhoto(row.location_id);
  const [amount, setAmount] = useState(plainAmount(row.due_minor));
  const [method, setMethod] = useState<"Cash" | "Check">("Cash");
  const [check, setCheck] = useState("");
  const [advances, setAdvances] = useState<readonly PayAdvance[]>([]);
  const [takeBack, setTakeBack] = useState<{ id: string; amount: string } | null>(null);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  // FX-06: unsent typing is kept in this app session only (private pay values are never drafted online). Close keeps it; Cancel discards.
  const formRef = useRef<HTMLFormElement>(null);
  const kept = useKeptForm(formRef, { kind: "pay.record", path: `/api/v1/locations/${row.location_id}`, date: row.period_end, record: row.employee_location_id, label: `Pay ${row.name}` });
  const chooseAmount = (value: string) => {
    setAmount(value);
    // Capture the chip's choice now: Escape can unmount the form before its deferred click capture runs.
    if (formRef.current !== null) writeFields(formRef.current, { amount: value });
  };
  // The row follows the team list (see TeamPay), so an advance approved just before opening appears once the list refreshes.
  const { employee_location_id: person, period_start: from, period_end: through, advance_left_minor: advanceLeft } = row;
  useEffect(() => {
    if (!owner || advanceLeft === null || advanceLeft === "0") return;
    let live = true;
    apiGet<PayPerson>(`/api/v1/pay/person?employee_location=${person}&from=${from}&through=${through}`)
      .then((detail) => { if (live) setAdvances((detail.advances ?? []).filter((item) => item.state === "approved" && item.left_minor !== "0")); }).catch(() => undefined);
    return () => { live = false; };
  }, [owner, person, from, through, advanceLeft]);
  const cash = toMinor(amount), back = takeBack ? toMinor(takeBack.amount) : "0";
  const total = cash !== null && back !== null ? BigInt(cash) + BigInt(back) : null;
  const after = total === null ? null : BigInt(row.paid_minor) + total;
  const over = total !== null && total > BigInt(row.due_minor);
  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (cash === null || back === null || total === null || total <= 0n) return setProblem("Enter the amount to pay.");
    if (over) return setProblem("That is more than is still due.");
    if (cash !== "0" && !photo.ready) return setProblem("Add the photo of the signed slip or the check first.");
    if (cash !== "0" && method === "Check" && check.trim() === "") return setProblem("Enter the check number.");
    setBusy(true); setProblem(null);
    try {
      await apiSend("/api/v1/pay/record", "POST", { employee_location_id: row.employee_location_id, from: row.period_start, through: row.period_end,
        amount_minor: cash, method: cash === "0" ? null : method, check_number: method === "Check" && cash !== "0" ? check.trim() : null,
        evidence_ids: cash !== "0" && photo.photo.evidenceId ? [photo.photo.evidenceId] : [], advance_id: takeBack && back !== "0" ? takeBack.id : null,
        advance_minor: takeBack && back !== "0" ? back : null }, idempotencyKey("pay-record"), undefined, undefined, intentAt('pay.record', row.location_id));
      kept.saved(); toast.success(`Paid ${dollars(cash)} to ${row.name}.`);
      onDone();
    } catch (error) { setProblem(problemText(error, "The payment was not saved.")); }
    finally { setBusy(false); }
  };
  return <ModalDialog panel title={`Pay ${row.name}`} sub={`${row.location_name} · ${periodText(row.period_start, row.period_end)} · pay day ${shortDate(row.period_end, true)}`} onClose={onClose}>
    <form ref={formRef} className="module-stack" onSubmit={(event) => void send(event)}>
      <KeptNotice session={kept.session} discardable={false} />
      <div className="pay-sum"><span>{hoursText(row.paid_seconds)} × {rateText(row.rate)}{Number(row.overtime_seconds) > 0 ? ` + overtime` : ""}</span><span>{dollars(row.earned_minor)}</span>
        <span>Already paid</span><span>{dollars(row.paid_minor)}</span><strong>Still due</strong><strong>{dollars(row.due_minor)}</strong></div>
      <label className="form-field"><span>Amount to pay now</span><input name="amount" data-request-field="amount_minor" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} required /></label>
      <div className="pay-chips"><button type="button" className="pay-chip" onClick={() => chooseAmount(plainAmount(row.due_minor))}>All due · {dollars(row.due_minor)}</button>
        <button type="button" className="pay-chip" onClick={() => chooseAmount(plainAmount(String(BigInt(row.due_minor) / 2n)))}>Half · {dollars(String(BigInt(row.due_minor) / 2n))}</button></div>
      {owner && advances.map((advance) => <label key={advance.id} className="pay-advance-take">
        <input type="checkbox" name="advance" value={advance.id} checked={takeBack?.id === advance.id} onChange={(event) => setTakeBack(event.target.checked ? { id: advance.id, amount: plainAmount(advance.left_minor) } : null)} />
        <span>Take money back for the advance from {advance.decided_at ? shortDate(advance.decided_at.slice(0, 10)) : shortDate(advance.requested_date)}<small>Advance {dollars(advance.given_minor)} · {dollars(advance.left_minor)} left to pay back · owner only</small></span>
      </label>)}
      {takeBack && <label className="form-field"><span>Take back for the advance</span><input name="advance_amount" inputMode="decimal" value={takeBack.amount} onChange={(event) => setTakeBack({ ...takeBack, amount: event.target.value })} /></label>}
      <div className="pay-two">
        <label className="form-field"><span>Method</span><select name="method" value={method} onChange={(event) => setMethod(event.target.value as "Cash" | "Check")}><option>Cash</option><option>Check</option></select></label>
        {method === "Check" && <label className="form-field"><span>Check number</span><input name="check_number" value={check} maxLength={40} onChange={(event) => setCheck(event.target.value)} /></label>}
      </div>
      <EntryPhotoField label="Photo of the signed slip or check" required photo={photo.photo} onChoose={(file) => void photo.choose(file)} onClear={photo.clear} />
      {total !== null && total > 0n && !over && <p className="hp-summary">{row.name} gets <strong>{dollars(cash ?? "0")}{cash !== "0" ? ` ${method.toLowerCase()}` : ""}</strong>{takeBack && back !== null && back !== "0" ? ` · ${dollars(back)} goes to the advance` : ""} · {dollars((BigInt(row.due_minor) - total).toString())} still due after this.</p>}
      {after !== null && !over && <p className="pay-after">After this: <strong>{dollars(after.toString())} paid of {dollars(row.earned_minor)}</strong>, {dollars((BigInt(row.earned_minor) - after).toString())} still due · <strong>{after >= BigInt(row.earned_minor) ? "Paid" : "Part paid"}</strong></p>}
      {problem && <p role="alert" className="module-message module-message--error">{problem}</p>}
      <button type="button" className="module-button module-button--secondary" onClick={() => { kept.cancel(); onClose(); }}>Cancel</button>
      <button type="submit" className="module-button" disabled={busy || (cash !== "0" && !photo.ready)}>Pay {cash === null ? "" : dollars(cash)}</button>
      <p className="field-note">This records one {method.toLowerCase()} payout at {row.location_name} today. On Operations everyone sees “Employee payment”; only the owner and the managers of {row.location_name} see the amount, the name and the photo.</p>
    </form>
  </ModalDialog>;
}

/**
 * Pay for chosen dates (owner, 15 Dec 2026). The dates may cross pay periods: for each period, what the chosen days
 * earned less what was already paid for them (an earlier payment counts against the period's earliest days first).
 * One payout and one photo; the server splits it over the periods, earliest first.
 */
function RangePayDialog({ row, onClose, onDone }: { readonly row: PayRow; readonly onClose: () => void; readonly onDone: () => void }) {
  const toast = useToast();
  const photo = useEntryPhoto(row.location_id);
  const today = todayIn(row.timezone);
  const [from, setFrom] = useState(row.period_start), [through, setThrough] = useState(row.period_end > today ? today : row.period_end);
  const [loaded, setLoaded] = useState<{ readonly key: string; readonly quote: PayRangeQuote | null; readonly error: string | null } | null>(null);
  const [amount, setAmount] = useState(""), [method, setMethod] = useState<"Cash" | "Check">("Cash"), [check, setCheck] = useState("");
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const kept = useKeptForm(formRef, { kind: "pay.record-range", path: `/api/v1/locations/${row.location_id}`, record: row.employee_location_id, label: `Pay ${row.name} for dates` });
  const valid = from !== "" && through !== "" && from <= through, quoteKey = `${from}:${through}`;
  useEffect(() => {
    if (!valid) return;
    let live = true;
    apiGet<PayRangeQuote>(`/api/v1/pay/range?employee_location=${row.employee_location_id}&from=${from}&through=${through}`)
      .then((value) => { if (live) { setLoaded({ key: quoteKey, quote: value, error: null }); setAmount(plainAmount(value.due_minor)); } })
      .catch((error: unknown) => { if (live) setLoaded({ key: quoteKey, quote: null, error: problemText(error, "What is due could not be worked out.") }); });
    return () => { live = false; };
  }, [row.employee_location_id, from, through, valid, quoteKey]);
  const current = valid && loaded?.key === quoteKey ? loaded : null;
  const quote = current?.quote ?? null, loading = valid && current === null, quoteProblem = current?.error ?? null;
  const cash = toMinor(amount);
  const due = quote ? BigInt(quote.due_minor) : 0n;
  const over = cash !== null && BigInt(cash) > due;
  const split = quote && cash !== null && !over ? splitEarliestFirst(quote.parts, BigInt(cash)) : null;
  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (quote === null) return setProblem("Pick the dates first.");
    if (cash === null || cash === "0") return setProblem("Enter the amount to pay.");
    if (over) return setProblem("That is more than is due for these dates.");
    if (!photo.ready || !photo.photo.evidenceId) return setProblem("Add the photo of the signed slip or the check first.");
    if (method === "Check" && check.trim() === "") return setProblem("Enter the check number.");
    setBusy(true); setProblem(null);
    try {
      await apiSend("/api/v1/pay/range", "POST", { employee_location_id: row.employee_location_id, from, through, amount_minor: cash, method,
        check_number: method === "Check" ? check.trim() : null, evidence_ids: [photo.photo.evidenceId] }, idempotencyKey("pay-range"), undefined, undefined, intentAt('pay.record', row.location_id));
      kept.saved(); toast.success(`Paid ${dollars(cash)} to ${row.name} for ${periodText(from, through)}.`);
      onDone();
    } catch (error) { setProblem(problemText(error, "The payment was not saved.")); }
    finally { setBusy(false); }
  };
  const crosses = (quote?.parts.length ?? 0) > 1;
  return <ModalDialog panel title={`Pay ${row.name} for chosen dates`} sub={`${row.location_name} · ${scheduleText(row.schedule)}`} onClose={onClose}>
    <form ref={formRef} className="module-stack" onSubmit={(event) => void send(event)}>
      <KeptNotice session={kept.session} discardable={false} />
      <div className="pay-two">
        <label className="form-field"><span>From</span><input name="from" data-request-field="from" type="date" value={from} max={through || undefined} onChange={(event) => setFrom(event.target.value)} required /></label>
        <label className="form-field"><span>To</span><input name="through" data-request-field="through" type="date" value={through} min={from || undefined} onChange={(event) => setThrough(event.target.value)} required /></label>
      </div>
      {loading && <p role="status" className="field-note">Working out what is due…</p>}
      {quote && crosses && <p className="module-message pay-change-waiting">These dates cross {quote.parts.length} pay periods. Each part is taken off that period&apos;s still due.</p>}
      {quote && <ul className="pay-range-parts" aria-label="By pay period">
        {quote.parts.map((part) => <li key={part.period_end}>
          <p className="pay-total-line"><strong>{periodText(part.period_start, part.period_end)}</strong><span className="field-note">payday {shortDate(part.period_end, true)}</span></p>
          <p className="pay-total-line field-note"><span>{periodText(part.from, part.through)} · {hoursText(part.paid_seconds)} earned</span><span>{dollars(part.earned_minor)}</span></p>
          <p className="pay-total-line field-note"><span>Already paid for these days</span><span>−{dollars(part.already_paid_minor)}</span></p>
          <p className="pay-total-line"><span>Due for these days</span><strong>{dollars(part.due_minor)}</strong></p>
          {part.rate_missing && Number(part.paid_seconds) > 0 && <p className="field-note" role="alert">A day here has no hourly rate. Set the rate first.</p>}
        </li>)}
        <li className="pay-range-total"><p className="pay-total-line"><strong>Due for {periodText(quote.from, quote.through)}</strong><strong>{dollars(quote.due_minor)}</strong></p></li>
      </ul>}
      {quote && due > 0n && <>
        <label className="form-field"><span>Amount to pay now</span><input name="amount" data-request-field="amount_minor" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} required /></label>
        <div className="pay-two">
          <label className="form-field"><span>Method</span><select name="method" value={method} onChange={(event) => setMethod(event.target.value as "Cash" | "Check")}><option>Cash</option><option>Check</option></select></label>
          {method === "Check" && <label className="form-field"><span>Check number</span><input name="check_number" data-request-field="check_number" value={check} maxLength={40} onChange={(event) => setCheck(event.target.value)} /></label>}
        </div>
        <EntryPhotoField label="Photo of the signed slip or check" required photo={photo.photo} onChoose={(file) => void photo.choose(file)} onClear={photo.clear} />
        {split && cash !== null && cash !== "0" && <div className="module-message module-message--success"><strong>After this payment</strong>
          {quote.parts.map((part, index) => { const take = split[index] ?? 0n, left = BigInt(part.period_due_minor) - take;
            return <p key={part.period_end} className="field-note">{periodText(part.period_start, part.period_end)}: {dollars(take.toString())} paid now · {dollars((left > 0n ? left : 0n).toString())} still due for the period</p>; })}
          {crosses && BigInt(cash) < due && <p className="field-note">A part payment pays the earliest pay period first.</p>}
        </div>}
      </>}
      {quote && due === 0n && <p className="field-note">Nothing is due for these dates.</p>}
      {(problem ?? quoteProblem) && <p role="alert" className="module-message module-message--error">{problem ?? quoteProblem}</p>}
      <button type="button" className="module-button module-button--secondary" onClick={() => { kept.cancel(); onClose(); }}>Cancel</button>
      <button type="submit" className="module-button" disabled={busy || loading || quote === null || due === 0n || !photo.ready || over}>Pay {cash === null || quote === null ? "" : dollars(cash)}</button>
      <p className="field-note">This records one {method.toLowerCase()} payout at {row.location_name} today, split over the pay periods above.</p>
    </form>
  </ModalDialog>;
}

/** Rate and pay schedule for one person (owner, or a manager the owner allowed here). */
function SetupForm({ row, detail, onSaved }: { readonly row: PayRow; readonly detail: PayPerson; readonly onSaved: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const kept = useKeptForm(formRef, { kind: "pay.person-setup", path: `/api/v1/locations/${row.location_id}`, record: row.employee_location_id, label: `Pay setup for ${row.name}` });
  const [own, setOwn] = useState(detail.own_schedule !== null);
  const [frequency, setFrequency] = useState<PayFrequency>(detail.own_schedule?.frequency ?? "weekly");
  // A rate can commit before a separate schedule command is refused. Retrying that
  // schedule must not append the already acknowledged rate to history again.
  const acknowledgedRate = useRef<{ rate: string; effective_from: string } | null>(null);
  // Owner, 15 Dec 2026: a change of rate starts today unless another date is picked. The old rate's start date was
  // filled in before, so a change could land in a closed month and be refused, and looked as if it could not be changed.
  const today = todayIn(row.timezone);
  const [fromTouched, setFromTouched] = useState(false);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget), rate = String(form.get("rate") ?? "").trim(), from = String(form.get("from") ?? "");
    setBusy(true); setProblem(null);
    try {
      const currentRate = acknowledgedRate.current ?? detail.rates?.[0];
      const rateChanged = rate !== "" && (currentRate?.rate === undefined || Number(rate) !== Number(currentRate.rate));
      const dateChanged = rate !== "" && fromTouched && from !== currentRate?.effective_from;
      if (rateChanged || dateChanged) {
        if (!/^\d{1,5}(\.\d{1,4})?$/u.test(rate)) throw new Error("Enter the hourly rate, like 14.50.");
        if (from === "") throw new Error("Pick the day the new rate starts.");
        await apiSend("/api/v1/pay/rate", "POST", { employee_location_id: row.employee_location_id, hourly_rate: rate, effective_from: from }, idempotencyKey("pay-rate"));
        acknowledgedRate.current = { rate, effective_from: from };
      }
      const weekday = Number(form.get("weekday") ?? 0) || null, anchor = String(form.get("anchor") ?? "") || null;
      await apiSend("/api/v1/pay/schedule", "POST", { employee_location_ids: [row.employee_location_id], frequency: own ? frequency : null,
        pay_weekday: own && (frequency === "weekly" || frequency === "biweekly") ? weekday : null, anchor: own && frequency === "biweekly" ? anchor : null }, idempotencyKey("pay-schedule"));
      kept.saved();
      toast.success(`Pay setup saved for ${row.name}.`);
      onSaved();
    } catch (error) { setProblem(`${acknowledgedRate.current ? "Hourly rate saved. " : ""}${problemText(error, "The pay schedule was not saved.")}`); }
    finally { setBusy(false); }
  };
  return <form ref={formRef} className="module-stack pay-setup" onSubmit={(event) => void save(event)} aria-label="Pay setup">
    <KeptNotice session={kept.session} />
    <div className="pay-two">
      <label className="form-field"><span>Hourly rate</span><input name="rate" data-request-field="hourly_rate" inputMode="decimal" defaultValue={detail.rates?.[0]?.rate ? Number(detail.rates[0].rate).toString() : ""} placeholder="14.50" /></label>
      <label className="form-field"><span>Starting</span><input name="from" data-request-field="effective_from" type="date" required defaultValue={(detail.rates ?? []).length === 0 ? row.period_start : today} onChange={() => setFromTouched(true)} /></label>
    </div>
    <p className="field-note">A new rate starts on the date you pick (today unless you change it); earlier days keep the old rate. A date in a closed month needs the owner to reopen that month first. {row.virtual ? "" : `${row.name} sees their own rate on My pay.`}</p>
    <fieldset className="vendors-locations"><legend>Pay schedule</legend>
      <label className="vendors-locations__row"><input type="radio" name="schedule_type" value="usual" checked={!own} onChange={() => setOwn(false)} /> The location&apos;s usual schedule</label>
      <label className="vendors-locations__row"><input type="radio" name="schedule_type" value="own" checked={own} onChange={() => setOwn(true)} /> Their own schedule</label>
      {own && <div className="pay-two">
        <label className="form-field"><span>How often</span><select name="frequency" value={frequency} onChange={(event) => setFrequency(event.target.value as PayFrequency)}>
          <option value="weekly">Weekly</option><option value="biweekly">Every 2 weeks</option><option value="semimonthly">Twice a month</option><option value="monthly">Monthly</option></select></label>
        {(frequency === "weekly" || frequency === "biweekly") && <label className="form-field"><span>Pay day</span><select name="weekday" data-request-field="pay_weekday" defaultValue={detail.own_schedule?.pay_weekday ?? 4}>
          {weekdays.map((day, index) => <option key={day} value={index + 1}>{day}</option>)}</select></label>}
        {frequency === "biweekly" && <label className="form-field"><span>One pay day (date)</span><input name="anchor" type="date" required defaultValue={detail.own_schedule?.anchor ?? ""} /></label>}
      </div>}
      <p className="field-note">A new pay schedule starts after the current pay period ends. Periods already started or paid never move.</p>
    </fieldset>
    {problem && <p role="alert" className="module-message module-message--error">{problem}</p>}
    <button type="submit" className="module-button" disabled={busy}>Save pay setup</button>
  </form>;
}

/** Tap a person: their days, payments, advances (owner), rate and schedule. */
function PersonDialog({ row, onClose, onPay, onPayDates, onChanged }: { readonly row: PayRow; readonly onClose: () => void; readonly onPay: (row: PayRow) => void; readonly onPayDates: (row: PayRow) => void; readonly onChanged: () => void }) {
  const [detail, setDetail] = useState<PayPerson | null>(null), [error, setError] = useState<string | null>(null), [reload, setReload] = useState(0);
  const [setup, setSetup] = useState(row.status === "needs_rate" || row.status === "needs_schedule");
  useEffect(() => {
    let live = true;
    apiGet<PayPerson>(`/api/v1/pay/person?employee_location=${row.employee_location_id}&from=${row.period_start}&through=${row.period_end}`)
      .then((value) => { if (live) setDetail(value); }).catch((problem: unknown) => { if (live) setError(problemText(problem, "Could not load.")); });
    return () => { live = false; };
  }, [row, reload]);
  const current = detail?.row ?? row;
  const scheduleNow = detail?.schedule_now !== undefined ? detail.schedule_now : current.schedule;
  const change = detail?.schedule_change ?? null;
  return <ModalDialog panel title={`${row.name} · ${row.location_name}`} sub={`${scheduleText(scheduleNow)}${current.rate ? ` · ${rateText(current.rate)} an hour` : ""}`} onClose={onClose}>
    {error && <p role="alert">{error}</p>}
    <p className="field-note">{current.is_period ? `${periodText(current.period_start, current.period_end)} · pay day ${shortDate(current.period_end, true)}` : `${shortDate(current.period_start)} – ${shortDate(current.period_end)}`}</p>
    <div className="pnc-trio"><div className="pay-due-box"><span>Still due</span><strong>{dollars(current.due_minor)}</strong></div><div><span>Earned</span><strong>{dollars(current.earned_minor)}</strong></div>
      <div><span>Paid</span><strong>{dollars(current.paid_minor)}</strong></div></div>
    {detail && <section className="pnc-section" aria-label="Hours"><h3>Hours</h3>
      {detail.days.length === 0 ? <p className="field-note">No hours in this period.</p> : <ul className="my-pay__days">{detail.days.map((day) =>
        <li key={day.date}><span>{shortDate(day.date, true)}</span><span>{hoursText(day.paid_seconds)}</span><strong>{dollars(day.earned_minor)}</strong></li>)}</ul>}
      <p className="pay-total-line"><span>{hoursText(current.paid_seconds)}{Number(current.overtime_seconds) > 0 ? ` (overtime ${hoursText(current.overtime_seconds)})` : ""}</span><strong>{dollars(current.earned_minor)}</strong></p></section>}
    {detail && <section className="pnc-section" aria-label="Payments"><h3>Payments</h3>
      {detail.payments.length === 0 ? <p className="field-note">Nothing paid for this period yet.</p> : <ul className="vendors-payouts">{detail.payments.map((payment, index) =>
        <li key={`${payment.at}-${index}`}><span><strong>{shortDate(payment.at.slice(0, 10), true)} · {payment.method}{payment.check_number ? ` #${payment.check_number}` : ""}</strong><small>{payment.recorded_by ? `Recorded by ${payment.recorded_by}` : ""}</small>
          {payment.evidence_ids.length > 0 && <EntryPhotoGallery compact evidenceIds={payment.evidence_ids} canView />}</span><strong>{dollars(payment.amount_minor)}</strong></li>)}</ul>}
      {detail.can_pay && current.is_period && current.due_minor !== "0" && <button type="button" className="module-button" onClick={() => onPay(current)}>Pay the {dollars(current.due_minor)} left</button>}
      {detail.can_pay && <button type="button" className="module-button module-button--secondary" onClick={() => onPayDates(current)}>Pay for chosen dates</button>}
    </section>}
    {detail?.advances && <section className="pnc-section" aria-label="Advances"><h3>Advances <small className="field-note">· owner only</small></h3>
      {detail.advances.length === 0 ? <p className="field-note">None open.</p> : detail.advances.map((advance) => <p key={advance.id} className="pay-total-line">
        <span>{advance.state === "requested" ? `Asked ${dollars(advance.requested_minor)} on ${shortDate(advance.requested_date)}` : `${dollars(advance.given_minor)} given · ${dollars(advance.repaid_minor)} paid back`}</span>
        <strong>{advance.state === "approved" ? `${dollars(advance.left_minor)} left` : "Waiting"}</strong></p>)}
      <p className="field-note">Record money paid back under the Advances tab.</p></section>}
    {detail?.can_rate && <section className="pnc-section" aria-label="Rate and schedule"><h3>Rate and schedule</h3>
      {change && <p role="status" className="module-message pay-change-waiting"><strong>Change waiting:</strong> {change.frequency === null ? "no pay schedule" : scheduleText({ frequency: change.frequency, pay_weekday: change.pay_weekday }).toLowerCase()}, from {shortDate(change.starts, true)}, after the current pay period ends.</p>}
      {(detail.rates ?? []).length > 0 && <ul className="vendors-payouts">{(detail.rates ?? []).slice(0, 4).map((rate) => <li key={`${rate.effective_from}-${rate.rate}`}><span>{rateText(rate.rate)} an hour</span><span>from {shortDate(rate.effective_from)}</span></li>)}</ul>}
      {setup ? <SetupForm row={current} detail={detail} onSaved={() => { setSetup(false); setReload((value) => value + 1); onChanged(); }} />
        : <button type="button" className="module-button module-button--secondary" onClick={() => setSetup(true)}>Change rate or schedule</button>}
    </section>}
  </ModalDialog>;
}

/** Location selection never renders an editor using another location's reply. */
function SettingsPanel({ locations, rows, initial, onChanged, onOpen }: { readonly locations: readonly PayLocation[]; readonly rows: readonly PayRow[]; readonly initial: string; readonly onChanged: () => void; readonly onOpen: (row: PayRow) => void }) {
  const usable = locations.filter((item) => item.can_settings || item.can_rate);
  const [location, setLocation] = useState(usable.some((item) => item.id === initial) ? initial : usable[0]?.id ?? "");
  const [loaded, setLoaded] = useState<{ location: string; settings: PaySettings } | null>(null), [problem, setProblem] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (location === "") return;
    let live = true;
    apiGet<PaySettings>(`/api/v1/locations/${location}/pay-settings`).then((settings) => { if (live) { setLoaded({ location, settings }); setProblem(null); } })
      .catch((error: unknown) => { if (live) setProblem(problemText(error, "Settings could not be loaded.")); });
    return () => { live = false; };
  }, [location, reload]);
  const people = useMemo(() => [...new Map(rows.filter((row) => row.location_id === location).map((row) => [row.employee_location_id, row])).values()], [rows, location]);
  const place = usable.find((item) => item.id === location);
  if (usable.length === 0) return <p className="field-note">Only the owner, or a manager allowed to change settings, can change pay settings.</p>;
  return <section className="module-stack pay-settings" aria-label="Pay setup">
    {usable.length > 1 && <label className="form-field"><span>Location</span><select value={location} onChange={(event) => setLocation(event.target.value)}>{usable.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
    {problem && <p role="alert" className="module-message module-message--error">{problem}</p>}
    <div className="hp-grid-2">
      <div className="hp-card"><h2>Pay at {place?.name ?? "this location"}</h2>
        {loaded?.location === location && place ? <SettingsEditor key={`${location}:${loaded.settings.version}`} location={location} place={place} people={people} settings={loaded.settings}
          onSaved={() => { setReload((value) => value + 1); onChanged(); }} /> : !problem && <p role="status">Loading pay settings…</p>}
      </div>
      <section className="hp-card" aria-label="Rates"><div className="hp-card__head"><h2>Rates</h2><span className="hp-muted">{people.length} {people.length === 1 ? "person" : "people"}</span></div>
        {people.length === 0 ? <p className="field-note">Nobody works here yet.</p> : <table className="hp-table">
          <thead><tr><th scope="col">Person</th><th scope="col" className="hp-num">Rate</th><th scope="col">Pay schedule</th><th scope="col"><span className="visually-hidden">Action</span></th></tr></thead>
          <tbody>{people.map((row) => <tr key={row.employee_location_id}>
            <th scope="row"><span className="hp-person"><span className="hp-avatar" aria-hidden="true">{initials(row.name)}</span><span><strong>{row.name}</strong></span></span></th>
            <td className="hp-num">{row.rate ? rateText(row.rate) : row.has_rate ? "Set by owner" : <span className="hp-chip hp-chip--warn">No rate</span>}</td>
            <td>{row.schedule ? scheduleText(row.schedule) : <span className="hp-chip hp-chip--warn">No schedule</span>}</td>
            <td>{place?.can_rate && <button type="button" className="hp-link" onClick={() => onOpen(row)}>Edit<span className="visually-hidden"> {row.name}</span></button>}</td>
          </tr>)}</tbody></table>}
        <p className="hp-muted">To change several people at once, tick them in “Use these settings for” and save.</p>
      </section>
    </div>
  </section>;
}

/** All editor state belongs to the loaded location; the shared hook keeps unsent choices across tabs and locations. */
function SettingsEditor({ location, place, people, settings, onSaved }: { readonly location: string; readonly place: PayLocation; readonly people: readonly PayRow[]; readonly settings: PaySettings; readonly onSaved: () => void }) {
  const toast = useToast();
  const settingsForm = useRef<HTMLFormElement>(null);
  const keptSettings = useKeptForm(settingsForm, { kind: "pay.settings", path: `/api/v1/locations/${location}`, label: "Pay settings" });
  const [problem, setProblem] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [frequency, setFrequency] = useState<PayFrequency | "">(settings.default_frequency ?? "");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const expectedVersion = useRef(settings.version);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const submittedPeople = new Set(chosen);
    setBusy(true); setProblem(null);
    let configurationSaved = false;
    try {
      const weekday = Number(form.get("weekday") ?? 0) || null, anchor = String(form.get("anchor") ?? "") || null;
      if (settings.can_change) {
        const saved = await apiSend<PaySettings>(`/api/v1/locations/${location}/pay-settings`, "POST", { overtime_enabled: form.get("overtime") === "on",
          overtime_after_hours: String(form.get("after") ?? "40"), overtime_multiplier: String(form.get("multiplier") ?? "1.5"),
          default_frequency: frequency === "" ? null : frequency, default_pay_weekday: frequency === "weekly" || frequency === "biweekly" ? weekday : null,
          default_anchor: frequency === "biweekly" ? anchor : null,
          rate_managers: settings.owner && settings.managers ? form.getAll("rate_manager").map(String) : null, expected_version: expectedVersion.current }, idempotencyKey("pay-settings"));
        // Applying schedules is a separate acknowledged command. A refusal there must not strand a retry on the old settings version.
        expectedVersion.current = saved.version;
        configurationSaved = true;
      }
      if (submittedPeople.size > 0) await apiSend("/api/v1/pay/schedule", "POST", { employee_location_ids: [...submittedPeople], frequency: null, pay_weekday: null, anchor: null }, idempotencyKey("pay-schedule-all"));
      keptSettings.saved();
      toast.success(submittedPeople.size > 0 ? `Saved, and applied to ${submittedPeople.size} ${submittedPeople.size === 1 ? "person" : "people"}.` : "Pay settings saved.");
      // A late acknowledgement clears only the selection it submitted. New
      // choices stay visible, including when the following refresh is refused.
      setChosen((current) => current.size === submittedPeople.size && [...current].every((id) => submittedPeople.has(id)) ? new Set() : current);
      onSaved();
    } catch (error) {
      const message = problemText(error, "The changes could not be confirmed.");
      setProblem(configurationSaved ? `Pay settings saved. ${message}` : message);
    }
    finally { setBusy(false); }
  };
  return (
    <form ref={settingsForm} key={`${location}:${settings.version}`} className="module-stack" onSubmit={(event) => void save(event)}>
      {problem && <p role="alert" className="module-message module-message--error">{problem}</p>}
      <KeptNotice session={keptSettings.session} />
      <fieldset className="vendors-locations" disabled={!settings.can_change}><legend>Usual pay schedule at {place?.name}</legend>
        <div className="pay-two">
          <label className="form-field"><span>How often</span><select name="frequency" value={frequency} onChange={(event) => setFrequency(event.target.value as PayFrequency | "")}>
            <option value="">Not set</option><option value="weekly">Weekly</option><option value="biweekly">Every 2 weeks</option><option value="semimonthly">Twice a month</option><option value="monthly">Monthly</option></select></label>
          {(frequency === "weekly" || frequency === "biweekly") && <label className="form-field"><span>Pay day</span><select name="weekday" data-request-field="default_pay_weekday" defaultValue={settings.default_pay_weekday ?? 4}>
            {weekdays.map((day, index) => <option key={day} value={index + 1}>{day}</option>)}</select></label>}
          {frequency === "biweekly" && <label className="form-field"><span>One pay day (date)</span><input name="anchor" data-request-field="default_anchor" type="date" required defaultValue={settings.default_anchor ?? ""} /></label>}
        </div>
        <p className="field-note">A pay period ends on its pay day: weekly with a Thursday payday runs Friday to Thursday.</p>
      </fieldset>
      {people.length > 0 && place?.can_rate && <fieldset className="vendors-locations"><legend>Use the usual schedule for</legend>
        <label className="vendors-locations__row"><input type="checkbox" checked={chosen.size === people.length} onChange={(event) => setChosen(new Set(event.target.checked ? people.map((row) => row.employee_location_id) : []))} /> <strong>Everyone at {place.name}</strong></label>
        {people.map((row) => <label key={row.employee_location_id} className="vendors-locations__row"><input type="checkbox" name="apply_to" value={row.employee_location_id} checked={chosen.has(row.employee_location_id)}
          onChange={(event) => { const checked = event.target.checked; setChosen((current) => { const next = new Set(current); if (checked) next.add(row.employee_location_id); else next.delete(row.employee_location_id); return next; }); }} />
          {row.name}<small className="field-note">{row.schedule?.source === "own" ? ` · own: ${scheduleText(row.schedule)}` : ""}</small></label>)}
        <p className="field-note">Someone with their own schedule keeps it unless ticked here. Payments already made stay with their pay period.</p>
      </fieldset>}
      <fieldset className="vendors-locations" disabled={!settings.can_change}><legend>Overtime</legend>
        <label className="vendors-locations__row"><input type="checkbox" name="overtime" defaultChecked={settings.overtime_enabled} /> Pay overtime at this location</label>
        <div className="pay-two">
          <label className="form-field"><span>After (hours a week)</span><input name="after" data-request-field="overtime_after_hours" inputMode="decimal" defaultValue={Number(settings.overtime_after_hours).toString()} /></label>
          <label className="form-field"><span>Paid at (× the rate)</span><input name="multiplier" data-request-field="overtime_multiplier" inputMode="decimal" defaultValue={Number(settings.overtime_multiplier).toString()} /></label>
        </div>
        <p className="field-note">Weeks run Monday to Sunday. A change counts from the next Monday; weeks already worked keep the overtime they had.</p>
      </fieldset>
      {settings.owner && settings.managers && <fieldset className="vendors-locations"><legend>Managers who can set rates here</legend>
        {settings.managers.length === 0 ? <p className="field-note">No managers work at this location.</p> : settings.managers.map((manager) =>
          <label key={manager.membership_id} className="vendors-locations__row"><input type="checkbox" name="rate_manager" value={manager.membership_id} defaultChecked={manager.can_set_rates} /> {manager.name}</label>)}
        <p className="field-note">Only you see this. A manager who is not ticked does not see rates.</p></fieldset>}
      <button type="submit" className="module-button" disabled={busy || (!settings.can_change && chosen.size === 0)}>{chosen.size > 0 ? `Save and apply to ${chosen.size} ${chosen.size === 1 ? "person" : "people"}` : "Save pay settings"}</button>
    </form>
  );
}

/** Advances (owner only): approve or decline requests, and record money paid back with its date. */
function AdvancesPanel({ onChanged }: { readonly onChanged: () => void }) {
  const toast = useToast();
  const [data, setData] = useState<PayAdvances | null>(null), [error, setError] = useState<string | null>(null), [reload, setReload] = useState(0);
  const [back, setBack] = useState<PayAdvance | null>(null), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    apiGet<PayAdvances>("/api/v1/pay/advances").then((value) => { if (live) setData(value); }).catch((problem: unknown) => { if (live) setError(problemText(problem, "Advances could not be loaded.")); });
    return () => { live = false; };
  }, [reload]);
  const decide = async (advance: PayAdvance, approve: boolean) => {
    setBusy(true);
    try { await apiSend("/api/v1/pay/advances/decide", "POST", { advance_id: advance.id, approve, expected_version: advance.version }, idempotencyKey("advance-decide"), undefined, undefined, intentAt('pay.advance-decision', advance.location_id)); toast.success(approve ? "Advance approved." : "Advance declined."); setReload((value) => value + 1); onChanged(); }
    catch (problem) { setError(problemText(problem, "That did not work.")); }
    finally { setBusy(false); }
  };
  const saveBack = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (back === null) return;
    const form = new FormData(event.currentTarget), amount = toMinor(String(form.get("amount") ?? ""));
    if (amount === null || amount === "0") return setProblem("Enter the amount paid back.");
    setBusy(true); setProblem(null);
    try {
      await apiSend("/api/v1/pay/advances/paid-back", "POST", { advance_id: back.id, amount_minor: amount, paid_on: String(form.get("paid_on")),
        how: String(form.get("how")) === "pay" ? "pay" : "cash", note: String(form.get("note") ?? "").trim() || null }, idempotencyKey("advance-back"), undefined, undefined, intentAt('pay.advance', back.location_id));
      keptRepayment.saved(); toast.success(`Saved ${dollars(amount)} paid back.`); setBack(null); setReload((value) => value + 1); onChanged();
    } catch (problem) { setProblem(problemText(problem, "Not saved.")); }
    finally { setBusy(false); }
  };
  const repaymentForm = useRef<HTMLFormElement>(null);
  const keptRepayment = useKeptForm(repaymentForm, { kind: "pay.advance-back", path: `/api/v1/locations/${back?.location_id ?? ""}`, record: back?.id ?? "none", label: "Advance repayment" });
  const line = (advance: PayAdvance) => `${advance.name} · ${advance.location_name}`;
  const openRepayment = async (id: string) => {
    setBusy(true); setError(null); setProblem(null);
    try {
      // A just-confirmed repayment may precede the panel's background refresh.
      // Establish its current balance before mounting a form whose Discard defaults
      // must reflect the confirmed ledger rather than an older list snapshot.
      const fresh = await apiGet<PayAdvances>("/api/v1/pay/advances");
      const advance = fresh.open.find(item => item.id === id);
      setData(fresh);
      if (advance === undefined) throw new Error("This advance is no longer open. Refresh the list.");
      setBack(advance);
    } catch (error) { setError(problemText(error, "The current advance could not be loaded.")); }
    finally { setBusy(false); }
  };
  return <section className="module-stack" aria-label="Advances">
    {error && <p role="alert">{error}</p>}
    {data === null && error === null && <p role="status">Loading advances…</p>}
    {data && <>
      <div className="hp-grid-3">
      <section className="hp-col" aria-label="Waiting for you"><h2>Waiting for you{data.waiting.length > 0 ? ` · ${data.waiting.length}` : ""}</h2>
        {data.waiting.length === 0 ? <p className="field-note">No advance requests are waiting.</p> : data.waiting.map((advance) => <div key={advance.id} className="pay-advance hp-card">
          <div className="pay-total-line"><strong>{line(advance)}</strong><strong>{dollars(advance.requested_minor)}</strong></div>
          <p className="field-note">Asked {shortDate(advance.requested_date, true)}{advance.reason ? ` · “${advance.reason}”` : ""}</p>
          <div className="module-toolbar"><button type="button" className="module-button" disabled={busy} onClick={() => void decide(advance, true)}>Approve</button>
            <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void decide(advance, false)}>Decline</button></div></div>)}
      </section>
      <section className="hp-col" aria-label="Not paid back yet"><h2>Not paid back yet{data.open.length > 0 ? ` · ${data.open.length}` : ""}</h2>
        {data.open.length === 0 ? <p className="field-note">Every advance is paid back.</p> : data.open.map((advance) => <div key={advance.id} className="pay-advance hp-card">
          <div className="pay-total-line"><strong>{line(advance)}</strong><strong>{dollars(advance.left_minor)} left</strong></div>
          <div className="hp-progress" aria-hidden="true"><span style={{ width: `${advance.given_minor === "0" ? 0 : Math.min(100, Number(BigInt(advance.repaid_minor) * 100n / BigInt(advance.given_minor)))}%` }} /></div>
          <p className="field-note">{dollars(advance.given_minor)} given {advance.decided_at ? shortDate(advance.decided_at.slice(0, 10), true) : ""}{advance.repaid_minor !== "0" ? ` · ${dollars(advance.repaid_minor)} paid back` : ""}</p>
          {advance.repayments.length > 0 && <ul className="vendors-payouts">{advance.repayments.map((item) => <li key={item.id}><span>{shortDate(item.date.slice(0, 10), true)} · {item.how === "pay" ? "taken out of pay" : "handed back"}{item.note ? ` · ${item.note}` : ""}</span><span>{dollars(item.amount_minor)}</span></li>)}</ul>}
          <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void openRepayment(advance.id)}>Record money paid back</button></div>)}
      </section>
      <section className="hp-col" aria-label="Paid back"><h2>Paid back</h2>{data.closed.length === 0 ? <p className="field-note">Nothing paid back yet.</p> : data.closed.map((advance) => <div key={advance.id} className="hp-card"><p className="pay-total-line"><span>{line(advance)} · {dollars(advance.given_minor)}</span><span className="hp-chip hp-chip--ok">Paid back</span></p></div>)}</section>
      </div>
    </>}
    {back && <ModalDialog panel title={`Money paid back · ${back.name}`} sub={`Advance ${dollars(back.given_minor)} · ${dollars(back.left_minor)} left`} onClose={() => setBack(null)}>
      <form ref={repaymentForm} className="module-stack" onSubmit={(event) => void saveBack(event)}>
        <KeptNotice session={keptRepayment.session} />
        <div className="pay-two"><label className="form-field"><span>Amount</span><input name="amount" data-request-field="amount_minor" inputMode="decimal" defaultValue={plainAmount(back.left_minor)} required /></label>
          <label className="form-field"><span>Paid back on</span><input name="paid_on" type="date" required max={localToday()} defaultValue={localToday()} /></label></div>
        <fieldset className="vendors-locations"><legend>How</legend>
          <label className="vendors-locations__row"><input type="radio" name="how" value="cash" defaultChecked /> Handed the money back</label>
          <label className="vendors-locations__row"><input type="radio" name="how" value="pay" /> Taken out of a pay</label></fieldset>
        <label className="form-field"><span>Note (optional)</span><input name="note" maxLength={400} /></label>
        {problem && <p role="alert" className="module-message module-message--error">{problem}</p>}
        <button type="submit" className="module-button" disabled={busy}>Save</button>
        <p className="field-note">Each entry keeps its date and who recorded it.</p>
      </form>
    </ModalDialog>}
  </section>;
}

const initials = (name: string) => { const parts = name.trim().split(/\s+/u).filter(Boolean); const first = parts[0] ?? "", last = parts[parts.length - 1] ?? ""; return (parts.length > 1 ? `${first.slice(0, 1)}${last.slice(0, 1)}` : first.slice(0, 2)).toUpperCase() || "?"; };

/** Pay for owners and managers (owner, 14 Nov 2026; redesigned 19 Dec 2026): Pay day · Advances · Setup, like Schedule. */
export function TeamPay({ initialLocationId }: { readonly initialLocationId: string }) {
  const [today] = useState(() => localToday());
  const [tab, setTab] = useState<"team" | "advances" | "setup">("team");
  const [period, setPeriod] = useState<Period>("payday");
  const [weekShift, setWeekShift] = useState(0);
  const [custom, setCustom] = useState(() => ({ from: today.slice(0, 8) + "01", through: today }));
  const [location, setLocation] = useState(initialLocationId);
  const [show, setShow] = useState<"all" | "due" | "setup">("all");
  const [data, setData] = useState<PayTeam | null>(null), [error, setError] = useState<string | null>(null), [reload, setReload] = useState(0);
  const [advanceCount, setAdvanceCount] = useState(0);
  const [open, setOpen] = useState<PayRow | null>(null), [paying, setPaying] = useState<PayRow | null>(null), [payingDates, setPayingDates] = useState<PayRow | null>(null);
  const refresh = useCallback(() => setReload((value) => value + 1), []);
  const query = useMemo(() => {
    if (period === "payday") { const from = addDays(mondayOfDate(today), 7 * weekShift); return { mode: "payday", from, through: addDays(from, 6) }; }
    if (period === "current" || period === "last") return { mode: period, from: today, through: today };
    if (period === "month") return { mode: "range", from: today.slice(0, 8) + "01", through: today };
    return { mode: "range", from: custom.from, through: custom.through };
  }, [period, today, custom, weekShift]);
  useEffect(() => {
    let live = true;
    apiGet<PayTeam>(`/api/v1/pay/team?mode=${query.mode}&from=${query.from}&through=${query.through}`).then((value) => { if (live) { setData(value); setError(null); } })
      .catch((problem: unknown) => { if (live) setError(problemText(problem, "Team pay could not be loaded.")); });
    return () => { live = false; };
  }, [query, reload]);
  useEffect(() => {
    if (!data?.owner) return;
    let live = true;
    apiGet<PayAdvances>("/api/v1/pay/advances").then((value) => { if (live) setAdvanceCount(value.waiting.length); }).catch(() => undefined);
    return () => { live = false; };
  }, [data?.owner, reload]);
  const locations = useMemo(() => data?.locations ?? [], [data]);
  const scoped = (data?.rows ?? []).filter((row) => location === "" || !locations.some((item) => item.id === location) || row.location_id === location);
  // FIN-06: people are chosen by id; two people with the same name are two choices.
  const labels = personLabels(data?.rows ?? []);
  const needsSetup = (row: PayRow) => row.status === "needs_rate" || row.status === "needs_schedule";
  const rows = scoped.filter((row) => show === "all" || (show === "due" ? row.due_minor !== "0" : needsSetup(row)));
  const can = (row: PayRow) => locations.find((item) => item.id === row.location_id);
  const setupRows = scoped.filter((row) => needsSetup(row) && Number(row.paid_seconds) > 0);
  const range = data && (data.mode === "range" || data.mode === "payday") ? `${shortDate(data.from)} – ${shortDate(data.through)}` : "";
  const caption = period === "payday" ? `Pay day this week · ${range}` : period === "current" ? "Current pay period" : period === "last" ? "Last pay period" : `Hours and pay, ${range}`;
  const advanceLeft = scoped.reduce((total, row) => total + BigInt(row.advance_left_minor ?? "0"), 0n).toString();
  const download = () => {
    const blob = new Blob([csv(rows)], { type: "text/csv" }), link = document.createElement("a");
    link.href = URL.createObjectURL(blob); link.download = `team-pay-${query.from}-${query.through}.csv`; link.click(); URL.revokeObjectURL(link.href);
  };
  const tabs = ([["team", "Pay day"], ...(data?.owner ? [["advances", advanceCount > 0 ? `Advances · ${advanceCount}` : "Advances"]] : []), ...(locations.some((item) => item.can_settings || item.can_rate) ? [["setup", "Setup"]] : [])] as [typeof tab, string][]);
  const action = (row: PayRow) => {
    const place = can(row);
    if (place?.can_pay && row.is_period && row.due_minor !== "0" && row.status !== "needs_rate")
      return <button type="button" className="hp-button hp-button--small" onClick={() => setPaying(row)}>Pay<span className="visually-hidden"> {row.name}</span></button>;
    if (place?.can_pay && !row.is_period && row.schedule !== null && Number(row.paid_seconds) > 0 && row.status !== "needs_rate")
      return <button type="button" className="hp-button hp-button--small" onClick={() => setPayingDates(row)}>Pay dates<span className="visually-hidden"> for {row.name}</span></button>;
    if (place?.can_rate && needsSetup(row)) return <button type="button" className="hp-button hp-button--small hp-button--secondary" onClick={() => setOpen(row)}>Set up<span className="visually-hidden"> {row.name}</span></button>;
    return null;
  };
  return <section className="team-pay hp-page" aria-labelledby="team-pay-h">
    <div className="hp-head">
      <div><h1 id="team-pay-h">Pay</h1><p>Hours × rate for each pay period, what was paid and what is still due.</p></div>
      {tab === "team" && <div className="hp-head__actions hp-desk-only"><button type="button" className="hp-button hp-button--secondary" onClick={download}>Download CSV</button></div>}
    </div>
    <nav className="hp-tabs" aria-label="Pay sections">{tabs.map(([id, label]) =>
      <button key={id} type="button" aria-current={tab === id ? "page" : undefined} onClick={() => setTab(id)}>{label}</button>)}</nav>
    {error && <p role="alert" className="module-message module-message--error">{error}</p>}
    {tab === "advances" && data?.owner && <AdvancesPanel onChanged={refresh} />}
    {tab === "setup" && data && <SettingsPanel locations={locations} rows={data.rows} initial={location} onChanged={refresh} onOpen={setOpen} />}
    {tab === "team" && <>
      <div className="hp-bar">
        {period === "payday" ? <div className="hp-nav">
          <button type="button" className="hp-square" aria-label="Previous week" onClick={() => setWeekShift((value) => value - 1)}>‹</button>
          <strong>Pay days {shortDate(query.from)} – {shortDate(query.through)}<span className="hp-nav__sub">{weekShift === 0 ? "This week" : weekShift < 0 ? `${-weekShift} week${weekShift === -1 ? "" : "s"} ago` : "Coming up"}</span></strong>
          <button type="button" className="hp-square" aria-label="Next week" onClick={() => setWeekShift((value) => value + 1)}>›</button>
          {weekShift !== 0 && <button type="button" className="hp-link" onClick={() => setWeekShift(0)}>This week</button>}
        </div> : <strong>{caption}</strong>}
        <div className="hp-pills" role="group" aria-label="Show">
          <button type="button" className="hp-pill" aria-pressed={show === "all"} onClick={() => setShow("all")}>Everyone</button>
          <button type="button" className="hp-pill" aria-pressed={show === "due"} onClick={() => setShow("due")}>Still due · {scoped.filter((row) => row.due_minor !== "0").length}</button>
          {scoped.some(needsSetup) && <button type="button" className="hp-pill" aria-pressed={show === "setup"} onClick={() => setShow("setup")}>Needs setup · {scoped.filter(needsSetup).length}</button>}
        </div>
      </div>
      <div className="vendors-filters hours-filters">
        <label className="form-field"><span>Location</span><select value={locations.some((item) => item.id === location) ? location : ""} onChange={(event) => setLocation(event.target.value)}>
          <option value="">All my locations</option>{locations.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label className="form-field"><span>Period</span><select value={period} onChange={(event) => { setPeriod(event.target.value as Period); setWeekShift(0); }}>
          <option value="payday">Pay day this week</option><option value="current">Current pay period</option><option value="last">Last pay period</option><option value="month">This month</option><option value="custom">Custom dates…</option></select></label>
        {period === "custom" && <><label className="form-field"><span>From</span><input type="date" value={custom.from} max={custom.through} onChange={(event) => event.target.value && setCustom({ ...custom, from: event.target.value })} /></label>
          <label className="form-field"><span>To</span><input type="date" value={custom.through} min={custom.from} onChange={(event) => event.target.value && setCustom({ ...custom, through: event.target.value })} /></label></>}
      </div>
      {data === null && error === null && <p role="status">Loading team pay…</p>}
      {data && <div className="hp-tiles" aria-label="Pay totals">
        <div className="hp-tile hp-tile--accent"><span>Still due</span><strong>{dollars(sumMinor(rows, (row) => row.due_minor))}</strong><small>{rows.filter((row) => row.due_minor !== "0").length} people</small></div>
        <div className="hp-tile"><span>Earned</span><strong>{dollars(sumMinor(rows, (row) => row.earned_minor))}</strong><small>{hoursText(rows.reduce((total, row) => total + Number(row.paid_seconds), 0))}</small></div>
        <div className="hp-tile"><span>Paid</span><strong>{dollars(sumMinor(rows, (row) => row.paid_minor))}</strong><small>so far</small></div>
        <div className="hp-tile hp-tile--warn"><span>Advances to take back</span><strong>{dollars(advanceLeft)}</strong><small>{data.owner ? "owner only" : ""}</small></div>
      </div>}
      {setupRows.slice(0, 1).map((row) => <div key={keyOf(row)} className="hp-banner"><span><strong>{row.name}</strong> worked {hoursText(row.paid_seconds)} but {row.status === "needs_rate" ? "has no rate yet" : "has no pay schedule yet"}.</span>
        {can(row)?.can_rate && <button type="button" className="hp-button hp-button--small hp-button--secondary" onClick={() => setOpen(row)}>{row.status === "needs_rate" ? "Set rate" : "Set schedule"}</button>}</div>)}
      {data && (rows.length === 0 ? <p className="field-note">{scoped.length === 0 ? "Nobody has a pay day in this period." : "Nobody matches these filters."}</p> : <div className="hp-table-wrap">
        <table className="hp-table hp-table--pay pay-table">
          <caption className="visually-hidden">{caption}</caption>
          <thead><tr><th scope="col" style={{ width: "26%" }}>Person</th><th scope="col" className="hp-num">Hours</th><th scope="col" className="hp-num">Rate</th>
            <th scope="col" className="hp-num">Earned</th><th scope="col" className="hp-num">Paid</th><th scope="col" className="hp-num">Still due</th><th scope="col">Status</th><th scope="col"><span className="visually-hidden">Action</span></th></tr></thead>
          <tbody>{rows.map((row) => <tr key={keyOf(row)}>
            <th scope="row"><button type="button" className="hp-person" onClick={() => setOpen(row)} aria-label={`${labels.get(row.person_id) ?? row.name} at ${row.location_name}: pay`}>
              <span className="hp-avatar" aria-hidden="true">{initials(row.name)}</span>
              <span><strong>{labels.get(row.person_id) ?? row.name}</strong>{row.virtual && <> <span className="ve-tag">Virtual</span></>}
                <small className="hp-desk-only">{locations.length > 1 ? `${row.location_name} · ` : ""}{row.is_period ? `${periodText(row.period_start, row.period_end)} · pay day ${shortDate(row.period_end, true)}` : scheduleText(row.schedule)}</small>
                <small className="hp-phone-only">{hoursText(row.paid_seconds)}{row.rate ? ` × ${rateText(row.rate)}` : ""} = {dollars(row.earned_minor)}{row.paid_minor !== "0" ? ` · paid ${dollars(row.paid_minor)}` : ""}</small></span>
            </button></th>
            <td data-label="Hours" className="hp-num hp-desk-only">{hoursText(row.paid_seconds)}</td>
            <td data-label="Rate" className="hp-num hp-desk-only">{row.rate ? rateText(row.rate) : row.has_rate ? "Set by owner" : "—"}</td>
            <td data-label="Earned" className="hp-num hp-desk-only">{dollars(row.earned_minor)}</td>
            <td data-label="Paid" className="hp-num hp-desk-only">{dollars(row.paid_minor)}</td>
            <td data-label="Still due" className="hp-num hp-desk-only"><strong>{dollars(row.due_minor)}</strong></td>
            <td data-label="Status"><Status row={row} /></td>
            <td className="hp-pay-action pay-row__action">{action(row)}</td>
          </tr>)}</tbody>
          <tfoot><tr><th scope="row">Total · {rows.length} {rows.length === 1 ? "row" : "rows"}</th><td className="hp-num">{hoursText(rows.reduce((total, row) => total + Number(row.paid_seconds), 0))}</td><td><br /></td>
            <td className="hp-num">{dollars(sumMinor(rows, (row) => row.earned_minor))}</td><td className="hp-num">{dollars(sumMinor(rows, (row) => row.paid_minor))}</td>
            <td className="hp-num">{dollars(sumMinor(rows, (row) => row.due_minor))}</td><td /><td /></tr></tfoot>
        </table>
      </div>)}
      {data && <p className="hp-muted">Hours come from Hours with the on-time rule applied. Someone who works at two locations gets a row for each (the rate can differ). Overtime is added only where a location turns it on. Click a name for days, payments and advances.</p>}
    </>}
    {open && <PersonDialog key={keyOf(open)} row={open} onClose={() => setOpen(null)} onPay={(row) => { setOpen(null); setPaying(row); }} onPayDates={(row) => { setOpen(null); setPayingDates(row); }} onChanged={refresh} />}
    {payingDates && <RangePayDialog key={`${keyOf(payingDates)}:dates`} row={payingDates} onClose={() => setPayingDates(null)} onDone={() => { setPayingDates(null); refresh(); }} />}
    {paying && <PayDialog key={keyOf(paying)} row={data?.rows.find((item) => keyOf(item) === keyOf(paying)) ?? paying} owner={data?.owner ?? false} onClose={() => setPaying(null)} onDone={() => { setPaying(null); refresh(); }} />}
  </section>;
}
