"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { ShellRole } from "../../lib/ui-shell";
import { apiGet, apiSend, displayDateTime, displayMoney, idleState, idempotencyKey, moneyMinorUnits, today, toInstant, valueOf, type ApiRecord, type ApiState, type PageResult } from "../module-client-utils";
import { DiscoveryControls, useDiscovery } from "../discovery-client";

import { authorityLost } from '../use-authorized-read';

interface PayClientProps {
  readonly locationId: string;
  readonly locationName: string;
  readonly role: ShellRole;
  readonly personalOnly?: boolean;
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

export function PayClient({ locationId, locationName, role, personalOnly = false }: PayClientProps) {
  const personal = personalOnly || role === "employee";
  const [ownPay, setOwnPay] = useState<readonly ApiRecord[]>([]);
  const [ownAdvances, setOwnAdvances] = useState<readonly ApiRecord[]>([]);
  const [ownEmployeeLocations, setOwnEmployeeLocations] = useState<readonly ApiRecord[]>([]);
  const [authorizedAdvances, setAuthorizedAdvances] = useState<readonly ApiRecord[]>([]);
  const [selected, setSelected] = useState<ApiRecord | null>(null);
  const [selectedIsOwn, setSelectedIsOwn] = useState(false);
  const [repayments, setRepayments] = useState<readonly ApiRecord[]>([]);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const [denied, setDenied] = useState(false);
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);
  const managerDiscovery=!personal;
  const peopleDiscovery=useDiscovery(`${endpoint}/discovery`,"person",25,managerDiscovery);
  const payoutDiscovery=useDiscovery(`${endpoint}/discovery`,"payment_event",25,managerDiscovery);
  const periodDiscovery=useDiscovery(`${endpoint}/discovery`,"pay_period",25,managerDiscovery);
  const employeeLocations=peopleDiscovery.items,payrollPayouts=payoutDiscovery.items,payPeriods=periodDiscovery.items;

  const listEpoch = useRef(0), detailEpoch = useRef(0);
  function deny(error: unknown) {
    if (!authorityLost(error)) return;
    setDenied(true);
    listEpoch.current++; detailEpoch.current++; setOwnPay([]); setOwnAdvances([]); setOwnEmployeeLocations([]); setAuthorizedAdvances([]); setSelected(null); setRepayments([]);
  }
  async function load() {
    const g = ++listEpoch.current;
    try {
      const [payPage, ownAdvancePage, ownEmployeePage] = await Promise.all([
        apiGet<PageResult>("/api/v1/me/pay?limit=50"),
        apiGet<PageResult>("/api/v1/me/advances?limit=50"),
        apiGet<PageResult>("/api/v1/me/employee-locations?limit=100")
      ]);
      if (g !== listEpoch.current) return;
      setOwnPay(payPage.items ?? []);
      setOwnAdvances(ownAdvancePage.items ?? []);
      setOwnEmployeeLocations(ownEmployeePage.items ?? []);
      if (personal) {
        setAuthorizedAdvances([]);
        setSelected(null);
        setRepayments([]);
        setStatus(idleState);
        return;
      }
      const [authorizedPage] = await Promise.all([
        apiGet<PageResult>("/api/v1/advances?limit=50")
      ]);
      if (g !== listEpoch.current) return;
      setAuthorizedAdvances(authorizedPage.items ?? []);
      setSelected(null);
      setRepayments([]);
      setStatus(idleState);
    } catch (error) {
      if (g !== listEpoch.current) return;
      deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Pay records could not be loaded." });
    }
  }

  useEffect(() => {
    const handle = window.setTimeout(() => { void load(); }, 0);
    const list = listEpoch, detail = detailEpoch;
    return () => { window.clearTimeout(handle); list.current++; detail.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint, role, personal]);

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
      deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Advance request was not submitted." });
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
      deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Manager advance was not saved." });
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
      deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Decision was not saved." });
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
      deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Repayment was not recorded." });
    } finally {
      setBusy(false);
    }
  }

  async function openAdvance(item: ApiRecord, isOwn: boolean) {
    const g = ++detailEpoch.current;
    setStatus({ tone: "idle", message: "Loading private advance detail..." });
    try {
      const detail = isOwn ? item : await apiGet<ApiRecord>(`/api/v1/advances/${String(item.id)}`);
      if (g !== detailEpoch.current) return;
      setSelected(detail); setSelectedIsOwn(isOwn); setRepayments([]);
      const page = await apiGet<PageResult>(`/api/v1/advances/${String(item.id)}/repayments?limit=100`);
      if (g !== detailEpoch.current) return;
      setRepayments(page.items ?? []); setStatus(idleState);
    } catch (error) { if (g !== detailEpoch.current) return; deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Advance detail could not be loaded." }); }
  }

  async function cancelOwn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (selected === null || !selectedIsOwn || !window.confirm("Cancel this advance request?")) return;
    setBusy(true);
    try {
      await apiSend(`/api/v1/me/advances/${String(selected.id)}/cancellation`, "POST", { expected_version: Number(selected.version), notes: String(new FormData(event.currentTarget).get("notes") ?? "") }, idempotencyKey("advance-cancellation"));
      await load(); setStatus({ tone: "success", message: "Advance request cancelled." });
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
    const payout = payrollPayouts.find((item) => String(item.payment_event_id) === String(form.get("payout_id")));
    const amount = moneyMinorUnits(String(form.get("amount") ?? "")); const target = String(form.get("target") ?? "");
    const payPeriod = payPeriods.find((item) => target === `period:${String(item.id)}`);
    const advance = authorizedAdvances.find((item) => target === `advance:${String(item.id)}`);
    if (payout === undefined || amount === null || (payPeriod === undefined) === (advance === undefined)) return setStatus({ tone: "error", message: "Choose a payroll payout, one allocation target, and a valid amount." });
    setBusy(true);
    try {
      await apiSend(`${endpoint}/pay-allocations`, "POST", { payment_event_id: payout.payment_event_id, expected_payment_version: Number(payout.version), employee_location_id: String(payout.employee_location_id), amount: { currency: "USD", minor_units: amount }, pay_period_id: payPeriod?.id ?? null, advance_id: advance?.id ?? null }, idempotencyKey("pay-allocation"));
      await load(); setStatus({ tone: "success", message: "Recorded payroll payment allocated. This records a payment event; it does not send money." });
    } catch (error) { setStatus({ tone: "error", message: error instanceof Error ? error.message : "Payment allocation was not saved." }); }
    finally { setBusy(false); }
  }

  if (denied) return <section className="module-card"><h1>{role === 'employee' ? 'My Pay & Advances' : 'Pay, Advances And Repayments'}</h1><p role="alert">Access denied or revoked. Protected pay information and submission controls have been cleared.</p><a className="text-link" href="/pay">Reload current pay access</a></section>;
  return (
    <div className="module-stack">
      <section className="module-hero" aria-labelledby="pay-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="pay-heading">{role === 'employee' ? "My Pay & Advances" : "Pay, Advances And Repayments"}</h1>
        <p>{personal ? "Your pay periods, recorded payments and private advance requests." : "Review own pay, request advances, make authorized decisions and record manual repayments."} Payment recorded means an entry was saved. The app does not transfer money or initiate paycheck deductions.</p>
      </section>
      <div className="module-toolbar"><button className="module-button module-button--secondary" type="button" onClick={() => void load()}>Refresh Payroll Options</button></div>
      <Notice state={status} />

      <section className="record-panel">
        <h3>Own Pay</h3>
        {ownPay.length === 0 ? <p className="empty-inline">No pay periods are available, or configuration is required.</p> : ownPay.map((item) => <article className="employee-pay-period" key={String(item.employee_location_id)}><div className="section-heading-row"><h3>{String(ownEmployeeLocations.find(location => location.id === item.employee_location_id)?.location_name ?? 'Own work location')}</h3><span className="status-pill">{item.status === 'configuration_required' ? 'Configuration required' : valueOf(item, 'status')}</span></div><p>{valueOf(item, 'period_start')} – {valueOf(item, 'period_end')} · Next payday: {valueOf(item, 'next_pay_date') || 'Not configured'}</p><dl className="metric-list">{(['earned', 'paid', 'due'] as const).map(key => <div key={key}><dt>{key === 'paid' ? 'Payment recorded' : key === 'earned' ? 'Earned' : 'Due'}</dt><dd>{item[key] ? displayMoney(item[key]) : 'Configuration required'}</dd></div>)}</dl><p className="field-note">Own recorded work: {valueOf(item, 'worked_seconds')} seconds. Estimates use the configured rates and server calculation.</p><details><summary>Recorded payment references</summary>{Array.isArray(item.payment_event_ids) && item.payment_event_ids.length > 0 ? <ul>{item.payment_event_ids.map(id => <li key={String(id)}>Payment recorded · {String(id)}</li>)}</ul> : <p>No allocated payment recorded for this period.</p>}<p className="field-note">The current personal pay source provides payment references and the period total; individual payment dates and amounts are not available here.</p></details></article>)}

      </section>

      <div className={personal ? "module-grid" : "module-grid module-grid--two"}>
        <form className="module-card module-form" onSubmit={(event) => void requestAdvance(event)}>
          <h2>Own Advance Request</h2>
          <Field label="Work location"><select name="employee_location_id">{ownEmployeeLocations.map((item, index) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item, "location_name") || `Authorized work assignment ${index + 1}`}</option>)}</select></Field>
          <Field label="Amount"><input name="amount" inputMode="decimal" placeholder="200.00" /></Field>
          <Field label="Requested date"><input name="requested_date" type="date" defaultValue={today()} /></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Request Advance</button>
        </form>

        {personal ? null : <form className="module-card module-form" onSubmit={(event) => void managerAdvance(event)}>
          <h2>Manager-Recorded Advance</h2>
          <DiscoveryControls controller={peopleDiscovery} label="Search employees" />
          <Field label="Employee"><select name="employee_location_id">{employeeLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item,"label")}</option>)}</select></Field>
          <Field label="Amount"><input name="amount" inputMode="decimal" placeholder="50.00" /></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Record Advance</button>
        </form>}
      </div>

      {personal ? null : <form className="module-card module-form" onSubmit={(event) => void allocatePayment(event)}>
        <h2>Allocate Recorded Payroll Payment</h2>
        <p className="field-note">Uses the selected day&apos;s authorized payroll payout and current pay/advance projections. A payout record is not itself proof that an employee was paid.</p>
        <DiscoveryControls controller={payoutDiscovery} label="Search payroll payouts" />
        <Field label="Payroll payout"><select name="payout_id" required><option value="">Choose a payout</option>{payrollPayouts.map((item) => <option key={String(item.id)} value={String(item.payment_event_id)}>{valueOf(item,"label")} · {displayMoney(item.remaining_amount)} remaining</option>)}</select></Field>
        <DiscoveryControls controller={periodDiscovery} label="Search pay periods" />
        <Field label="Allocation target"><select name="target" required><option value="">Choose a target</option>{payPeriods.map((item) => <option key={`period:${String(item.id)}`} value={`period:${String(item.id)}`}>{valueOf(item,"label")}</option>)}{authorizedAdvances.filter((item) => item.state === "approved").map((item) => <option key={`advance:${String(item.id)}`} value={`advance:${String(item.id)}`}>Advance {displayMoney(item.amount)} · {valueOf(item, "payment_status")}</option>)}</select></Field>
        <Field label="Amount to allocate"><input name="amount" inputMode="decimal" required /></Field>
        <button className="module-button" disabled={busy || payrollPayouts.length === 0}>Save Allocation</button>
      </form>}

      {personal ? null : <div className="module-grid module-grid--two">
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

      <div className={personal ? "module-grid" : "module-grid module-grid--two"}>
        <AdvanceList title="Own Advances" items={ownAdvances} onSelect={(item) => void openAdvance(item, true)} />
        {personal ? null : <AdvanceList title="Authorized Advance Queue" items={authorizedAdvances} onSelect={(item) => void openAdvance(item, false)} />}
      </div>

      {selected === null ? null : <section className="module-card record-detail">
        <div className="section-heading-row"><div><p className="module-eyebrow">Private payroll record</p><h2>Advance Detail</h2></div><button className="module-button module-button--secondary" type="button" onClick={() => { detailEpoch.current++; setSelected(null); setRepayments([]); }}>Close</button></div>
        <dl className="detail-grid"><div><dt>Amount</dt><dd>{displayMoney(selected.amount)}</dd></div><div><dt>State</dt><dd>{valueOf(selected, "state")}</dd></div><div><dt>Payment status</dt><dd>{valueOf(selected, "payment_status")}</dd></div><div><dt>Requested date</dt><dd>{valueOf(selected, "requested_date")}</dd></div><div><dt>Outstanding</dt><dd>{selected.outstanding_amount ? displayMoney(selected.outstanding_amount) : "Not recorded"}</dd></div><div><dt>Repaid</dt><dd>{selected.net_repaid_amount ? displayMoney(selected.net_repaid_amount) : "Not recorded"}</dd></div><div className="detail-grid__wide"><dt>Notes</dt><dd>{valueOf(selected, "notes") || "None"}</dd></div></dl>
        {selectedIsOwn && selected.state === "requested" ? <form className="module-form consequential-action" onSubmit={(event) => void cancelOwn(event)}><h3>Cancel Request</h3><Field label="Reason"><textarea name="notes" rows={3} /></Field><button className="module-button module-button--danger" disabled={busy}>Cancel Advance Request</button></form> : null}
        <div className="revision-list"><h3>Repayment History</h3>{repayments.length === 0 ? <p className="empty-inline">No repayments recorded.</p> : repayments.map((item) => <div className="repayment-row" key={String(item.id)}><span><strong>{displayMoney(item.amount)}</strong><small>{displayDateTime(item.actual_repayment_at)}{item.reversed_at ? " · Reversed" : ""}</small></span>{item.reversed_at || personal ? null : <button className="module-button module-button--danger" type="button" disabled={busy} onClick={() => void reverseRepayment(item)}>Reverse</button>}</div>)}</div>
      </section>}
    </div>
  );
}
