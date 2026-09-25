"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { ShellRole } from "../../lib/ui-shell";
import { apiGet, apiSend, displayDateTime, displayMoney, idleState, idempotencyKey, moneyMinorUnits, today, toInstant, valueOf, type ApiRecord, type ApiState, type PageResult } from "../module-client-utils";

interface PayClientProps {
  readonly locationId: string;
  readonly locationName: string;
  readonly role: ShellRole;
}

function Field({ label, children }: { readonly label: string; readonly children: React.ReactNode }) {
  return <label className="form-field"><span>{label}</span>{children}</label>;
}

function Notice({ state }: { readonly state: ApiState }) {
  if (state.message === "") return null;
  return <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p>;
}

function AdvanceList({ title, items, onSelect }: { readonly title: string; readonly items: readonly ApiRecord[]; readonly onSelect: (item: ApiRecord) => void }) {
  return (
    <section className="record-panel">
      <h3>{title}</h3>
      {items.length === 0 ? <p className="empty-inline">No advances are available.</p> : (
        <div className="record-list">
          {items.map((item) => (
            <button className="record-row" type="button" key={String(item.id)} onClick={() => onSelect(item)}>
              <span>
                <strong>{displayMoney(item.amount)}</strong>
                <small>{valueOf(item, "state")} · {valueOf(item, "payment_status")} · {valueOf(item, "source")}</small>
              </span>
              <span>Open</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

export function PayClient({ locationId, locationName, role }: PayClientProps) {
  const [ownPay, setOwnPay] = useState<readonly ApiRecord[]>([]);
  const [ownAdvances, setOwnAdvances] = useState<readonly ApiRecord[]>([]);
  const [ownEmployeeLocations, setOwnEmployeeLocations] = useState<readonly ApiRecord[]>([]);
  const [authorizedAdvances, setAuthorizedAdvances] = useState<readonly ApiRecord[]>([]);
  const [employeeLocations, setEmployeeLocations] = useState<readonly ApiRecord[]>([]);
  const [selected, setSelected] = useState<ApiRecord | null>(null);
  const [selectedIsOwn, setSelectedIsOwn] = useState(false);
  const [repayments, setRepayments] = useState<readonly ApiRecord[]>([]);
  const [payrollPayouts, setPayrollPayouts] = useState<readonly ApiRecord[]>([]);
  const [businessDate, setBusinessDate] = useState(today());
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);

  async function load() {
    try {
      const [payPage, ownAdvancePage, ownEmployeePage] = await Promise.all([
        apiGet<PageResult>("/api/v1/me/pay?limit=50"),
        apiGet<PageResult>("/api/v1/me/advances?limit=50"),
        apiGet<PageResult>("/api/v1/me/employee-locations?limit=100")
      ]);
      setOwnPay(payPage.items ?? []);
      setOwnAdvances(ownAdvancePage.items ?? []);
      setOwnEmployeeLocations(ownEmployeePage.items ?? []);
      if (role === "employee") {
        setAuthorizedAdvances([]);
        setEmployeeLocations([]);
        setPayrollPayouts([]);
        setSelected(null);
        setRepayments([]);
        setStatus(idleState);
        return;
      }
      const [authorizedPage, employeePage, payoutPage] = await Promise.all([
        apiGet<PageResult>("/api/v1/advances?limit=50"),
        apiGet<PageResult>(`${endpoint}/employee-locations?limit=100`),
        apiGet<PageResult>(`${endpoint}/payouts?business_date=${businessDate}&limit=100`)
      ]);
      setAuthorizedAdvances(authorizedPage.items ?? []);
      setEmployeeLocations(employeePage.items ?? []);
      setPayrollPayouts((payoutPage.items ?? []).filter((item) => item.purpose === "Payroll" && typeof item.economic_event_id === "string"));
      setSelected(null);
      setRepayments([]);
      setStatus(idleState);
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Pay records could not be loaded." });
    }
  }

  useEffect(() => {
    const handle = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint, businessDate, role]);

  async function requestAdvance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const amount = moneyMinorUnits(String(form.get("amount") ?? ""));
    if (amount === null) return setStatus({ tone: "error", message: "Enter a valid advance amount." });
    setBusy(true);
    try {
      await apiSend("/api/v1/me/advances", "POST", {
        employee_location_id: String(form.get("employee_location_id") ?? ""),
        requested_amount: { currency: "USD", minor_units: amount },
        requested_date: String(form.get("requested_date") ?? today()),
        notes: String(form.get("notes") ?? "")
      }, idempotencyKey("own-advance"));
      setStatus({ tone: "success", message: "Advance request submitted. Approval is not a paid status." });
      formElement.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Advance request was not submitted." });
    } finally {
      setBusy(false);
    }
  }

  async function managerAdvance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const amount = moneyMinorUnits(String(form.get("amount") ?? ""));
    if (amount === null) return setStatus({ tone: "error", message: "Enter a valid advance amount." });
    setBusy(true);
    try {
      await apiSend(`${endpoint}/manager-advances`, "POST", {
        employee_location_id: String(form.get("employee_location_id") ?? ""),
        amount: { currency: "USD", minor_units: amount },
        notes: String(form.get("notes") ?? "")
      }, idempotencyKey("manager-advance"));
      setStatus({ tone: "success", message: "Manager-recorded advance saved as approved but unpaid unless payment is separately allocated." });
      formElement.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Manager advance was not saved." });
    } finally {
      setBusy(false);
    }
  }

  async function decideAdvance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    setBusy(true);
    try {
      const advance = authorizedAdvances.find((item) => String(item.id) === String(form.get("advance_id")));
      if (advance === undefined) throw new Error("Choose an advance from the authorized queue.");
      await apiSend(`/api/v1/advances/${String(advance.id)}/decision`, "POST", {
        expected_version: Number(advance.version),
        decision: String(form.get("decision") ?? "approve"),
        notes: String(form.get("notes") ?? "")
      }, idempotencyKey("advance-decision"));
      setStatus({ tone: "success", message: "Advance decision saved. Payment status remains separate." });
      formElement.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Decision was not saved." });
    } finally {
      setBusy(false);
    }
  }

  async function recordRepayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const amount = moneyMinorUnits(String(form.get("amount") ?? ""));
    const actual = toInstant(String(form.get("actual_repayment_at") ?? ""));
    if (amount === null || actual === null) return setStatus({ tone: "error", message: "Enter a valid repayment amount and time." });
    setBusy(true);
    try {
      await apiSend(`/api/v1/advances/${String(form.get("advance_id") ?? "")}/repayments`, "POST", {
        amount: { currency: "USD", minor_units: amount },
        actual_repayment_at: actual
      }, idempotencyKey("advance-repayment"));
      setStatus({ tone: "success", message: "Manual repayment recorded. This does not initiate any external payment." });
      formElement.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Repayment was not recorded." });
    } finally {
      setBusy(false);
    }
  }

  async function openAdvance(item: ApiRecord, isOwn: boolean) {
    setStatus({ tone: "idle", message: "Loading private advance detail..." });
    try {
      const detail = isOwn ? item : await apiGet<ApiRecord>(`/api/v1/advances/${String(item.id)}`);
      setSelected(detail); setSelectedIsOwn(isOwn);
      const page = await apiGet<PageResult>(`/api/v1/advances/${String(item.id)}/repayments?limit=100`);
      setRepayments(page.items ?? []); setStatus(idleState);
    } catch (error) { setStatus({ tone: "error", message: error instanceof Error ? error.message : "Advance detail could not be loaded." }); }
  }

  async function cancelOwn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (selected === null || !selectedIsOwn || !window.confirm("Cancel this advance request?")) return;
    setBusy(true);
    try {
      await apiSend(`/api/v1/me/advances/${String(selected.id)}/cancellation`, "POST", { expected_version: Number(selected.version), notes: String(new FormData(event.currentTarget).get("notes") ?? "") }, idempotencyKey("advance-cancellation"));
      setStatus({ tone: "success", message: "Advance request cancelled." }); await load();
    } catch (error) { setStatus({ tone: "error", message: error instanceof Error ? error.message : "Advance request was not cancelled." }); }
    finally { setBusy(false); }
  }

  async function reverseRepayment(repayment: ApiRecord) {
    const reason = window.prompt("Reason for reversing this repayment:");
    if (reason === null || reason.trim() === "") return;
    setBusy(true);
    try {
      await apiSend(`/api/v1/repayments/${String(repayment.id)}/reversal`, "POST", { reason: reason.trim() }, idempotencyKey("repayment-reversal"));
      setStatus({ tone: "success", message: "Repayment reversed once. The original record remains in history." });
      if (selected) await openAdvance(selected, selectedIsOwn);
    } catch (error) { setStatus({ tone: "error", message: error instanceof Error ? error.message : "Repayment was not reversed." }); }
    finally { setBusy(false); }
  }

  async function allocatePayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget);
    const payout = payrollPayouts.find((item) => String(item.id) === String(form.get("payout_id")));
    const amount = moneyMinorUnits(String(form.get("amount") ?? "")); const target = String(form.get("target") ?? "");
    const payPeriod = ownPay.find((item) => target === `period:${String(item.pay_schedule_id)}`);
    const advance = authorizedAdvances.find((item) => target === `advance:${String(item.id)}`);
    if (payout === undefined || amount === null || (payPeriod === undefined) === (advance === undefined)) return setStatus({ tone: "error", message: "Choose a payroll payout, one allocation target, and a valid amount." });
    setBusy(true);
    try {
      await apiSend(`${endpoint}/pay-allocations`, "POST", { payment_event_id: payout.economic_event_id, expected_payment_version: Number(payout.version), employee_location_id: String(payout.pay_subject_id), amount: { currency: "USD", minor_units: amount }, pay_period_id: payPeriod?.pay_schedule_id ?? null, advance_id: advance?.id ?? null }, idempotencyKey("pay-allocation"));
      setStatus({ tone: "success", message: "Recorded payroll payment allocated. This records a payment event; it does not send money." }); await load();
    } catch (error) { setStatus({ tone: "error", message: error instanceof Error ? error.message : "Payment allocation was not saved." }); }
    finally { setBusy(false); }
  }

  return (
    <div className="module-stack">
      <section className="module-hero" aria-labelledby="pay-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="pay-heading">Pay, Advances And Repayments</h1>
        <p>Review own pay, request advances, make authorized decisions and record manual repayments. The app does not initiate payment or automatic paycheck deductions.</p>
      </section>
      <div className="module-toolbar"><Field label="Payroll payout date"><input type="date" value={businessDate} onChange={(event) => setBusinessDate(event.target.value)} /></Field><button className="module-button module-button--secondary" type="button" onClick={() => void load()}>Refresh</button></div>
      <Notice state={status} />

      <section className="record-panel">
        <h3>Own Pay</h3>
        {ownPay.length === 0 ? <p className="empty-inline">No pay periods are available, or configuration is required.</p> : ownPay.map((item) => <div className="record-row record-row--static" key={`${String(item.employee_location_id)}-${String(item.period_start)}`}><span><strong>{valueOf(item, "period_start")} to {valueOf(item, "period_end")}</strong><small>Earned {displayMoney(item.earned)} · Paid {displayMoney(item.paid)} · Due {displayMoney(item.due)}</small></span><span>{valueOf(item, "status")}</span></div>)}
      </section>

      <div className={role === "employee" ? "module-grid" : "module-grid module-grid--two"}>
        <form className="module-card module-form" onSubmit={(event) => void requestAdvance(event)}>
          <h2>Own Advance Request</h2>
          <Field label="Work location"><select name="employee_location_id">{ownEmployeeLocations.map((item, index) => <option key={String(item.id)} value={String(item.id)}>Authorized work assignment {index + 1}</option>)}</select></Field>
          <Field label="Amount"><input name="amount" inputMode="decimal" placeholder="200.00" /></Field>
          <Field label="Requested date"><input name="requested_date" type="date" defaultValue={today()} /></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Request Advance</button>
        </form>

        {role === "employee" ? null : <form className="module-card module-form" onSubmit={(event) => void managerAdvance(event)}>
          <h2>Manager-Recorded Advance</h2>
          <Field label="Employee"><select name="employee_location_id">{employeeLocations.map((item, index) => <option key={String(item.id)} value={String(item.id)}>Authorized employee {index + 1}</option>)}</select></Field>
          <Field label="Amount"><input name="amount" inputMode="decimal" placeholder="50.00" /></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Record Advance</button>
        </form>}
      </div>

      {role === "employee" ? null : <form className="module-card module-form" onSubmit={(event) => void allocatePayment(event)}>
        <h2>Allocate Recorded Payroll Payment</h2>
        <p className="field-note">Uses the selected day&apos;s authorized payroll payout and current pay/advance projections. A payout record is not itself proof that an employee was paid.</p>
        <Field label="Payroll payout"><select name="payout_id" required><option value="">Choose a payout</option>{payrollPayouts.map((item) => <option key={String(item.id)} value={String(item.id)}>{displayMoney(item.amount)} · {valueOf(item, "status") || "active"}</option>)}</select></Field>
        <Field label="Allocation target"><select name="target" required><option value="">Choose a target</option>{ownPay.filter((item) => typeof item.pay_schedule_id === "string").map((item) => <option key={`period:${String(item.pay_schedule_id)}`} value={`period:${String(item.pay_schedule_id)}`}>Pay period {valueOf(item, "period_start")} to {valueOf(item, "period_end")}</option>)}{authorizedAdvances.filter((item) => item.state === "approved").map((item) => <option key={`advance:${String(item.id)}`} value={`advance:${String(item.id)}`}>Advance {displayMoney(item.amount)} · {valueOf(item, "payment_status")}</option>)}</select></Field>
        <Field label="Amount to allocate"><input name="amount" inputMode="decimal" required /></Field>
        <button className="module-button" disabled={busy || payrollPayouts.length === 0}>Save Allocation</button>
      </form>}

      {role === "employee" ? null : <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void decideAdvance(event)}>
          <h2>Advance Decision</h2>
          <Field label="Advance"><select name="advance_id">{authorizedAdvances.map((item) => <option key={String(item.id)} value={String(item.id)}>{displayMoney(item.amount)} · {valueOf(item, "state")}</option>)}</select></Field>
          <Field label="Decision"><select name="decision"><option value="approve">Approve</option><option value="reject">Reject</option></select></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button module-button--secondary" disabled={busy} type="submit">Save Decision</button>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void recordRepayment(event)}>
          <h2>Manual Repayment</h2>
          <Field label="Advance"><select name="advance_id">{authorizedAdvances.map((item) => <option key={String(item.id)} value={String(item.id)}>{displayMoney(item.amount)} · {valueOf(item, "state")}</option>)}</select></Field>
          <Field label="Amount"><input name="amount" inputMode="decimal" placeholder="40.00" /></Field>
          <Field label="Actual repayment time"><input name="actual_repayment_at" type="datetime-local" /></Field>
          <button className="module-button module-button--secondary" disabled={busy} type="submit">Record Repayment</button>
        </form>
      </div>}

      <div className={role === "employee" ? "module-grid" : "module-grid module-grid--two"}>
        <AdvanceList title="Own Advances" items={ownAdvances} onSelect={(item) => void openAdvance(item, true)} />
        {role === "employee" ? null : <AdvanceList title="Authorized Advance Queue" items={authorizedAdvances} onSelect={(item) => void openAdvance(item, false)} />}
      </div>

      {selected === null ? null : <section className="module-card record-detail">
        <div className="section-heading-row"><div><p className="module-eyebrow">Private payroll record</p><h2>Advance Detail</h2></div><button className="module-button module-button--secondary" type="button" onClick={() => setSelected(null)}>Close</button></div>
        <dl className="detail-grid"><div><dt>Amount</dt><dd>{displayMoney(selected.amount)}</dd></div><div><dt>State</dt><dd>{valueOf(selected, "state")}</dd></div><div><dt>Payment status</dt><dd>{valueOf(selected, "payment_status")}</dd></div><div><dt>Requested date</dt><dd>{valueOf(selected, "requested_date")}</dd></div><div><dt>Outstanding</dt><dd>{displayMoney(selected.outstanding_amount)}</dd></div><div><dt>Repaid</dt><dd>{displayMoney(selected.net_repaid_amount)}</dd></div><div className="detail-grid__wide"><dt>Notes</dt><dd>{valueOf(selected, "notes") || "None"}</dd></div></dl>
        {selectedIsOwn && selected.state === "requested" ? <form className="module-form consequential-action" onSubmit={(event) => void cancelOwn(event)}><h3>Cancel Request</h3><Field label="Reason"><textarea name="notes" rows={3} /></Field><button className="module-button module-button--danger" disabled={busy}>Cancel Advance Request</button></form> : null}
        <div className="revision-list"><h3>Repayment History</h3>{repayments.length === 0 ? <p className="empty-inline">No repayments recorded.</p> : repayments.map((item) => <div className="repayment-row" key={String(item.id)}><span><strong>{displayMoney(item.amount)}</strong><small>{displayDateTime(item.actual_repayment_at)}{item.reversed_at ? " · Reversed" : ""}</small></span>{item.reversed_at || role === "employee" ? null : <button className="module-button module-button--danger" type="button" disabled={busy} onClick={() => void reverseRepayment(item)}>Reverse</button>}</div>)}</div>
      </section>}
    </div>
  );
}
