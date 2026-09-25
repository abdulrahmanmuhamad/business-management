"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { apiGet, apiSend, displayMoney, idleState, idempotencyKey, moneyMinorUnits, shortId, today, toInstant, valueOf, type ApiRecord, type ApiState, type PageResult } from "../module-client-utils";

interface PayClientProps {
  readonly locationId: string;
  readonly locationName: string;
}

function Field({ label, children }: { readonly label: string; readonly children: React.ReactNode }) {
  return <label className="form-field"><span>{label}</span>{children}</label>;
}

function Notice({ state }: { readonly state: ApiState }) {
  if (state.message === "") return null;
  return <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p>;
}

function AdvanceList({ title, items }: { readonly title: string; readonly items: readonly ApiRecord[] }) {
  return (
    <section className="record-panel">
      <h3>{title}</h3>
      {items.length === 0 ? <p className="empty-inline">No advances are available.</p> : (
        <div className="record-list">
          {items.map((item) => (
            <div className="record-row record-row--static" key={String(item.id)}>
              <span>
                <strong>{displayMoney(item.amount)}</strong>
                <small>{valueOf(item, "state")} · {valueOf(item, "payment_status")} · {valueOf(item, "source")}</small>
              </span>
              <span>{shortId(item.id)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function PayClient({ locationId, locationName }: PayClientProps) {
  const [ownPay, setOwnPay] = useState<readonly ApiRecord[]>([]);
  const [ownAdvances, setOwnAdvances] = useState<readonly ApiRecord[]>([]);
  const [authorizedAdvances, setAuthorizedAdvances] = useState<readonly ApiRecord[]>([]);
  const [employeeLocations, setEmployeeLocations] = useState<readonly ApiRecord[]>([]);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);

  async function load() {
    try {
      const [payPage, ownAdvancePage, authorizedPage, employeePage] = await Promise.all([
        apiGet<PageResult>("/api/v1/me/pay?limit=50"),
        apiGet<PageResult>("/api/v1/me/advances?limit=50"),
        apiGet<PageResult>("/api/v1/advances?limit=50"),
        apiGet<PageResult>(`${endpoint}/employee-locations?limit=100`)
      ]);
      setOwnPay(payPage.items ?? []);
      setOwnAdvances(ownAdvancePage.items ?? []);
      setAuthorizedAdvances(authorizedPage.items ?? []);
      setEmployeeLocations(employeePage.items ?? []);
      setStatus(idleState);
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Pay records could not be loaded." });
    }
  }

  useEffect(() => {
    const handle = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint]);

  async function requestAdvance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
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
      event.currentTarget.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Advance request was not submitted." });
    } finally {
      setBusy(false);
    }
  }

  async function managerAdvance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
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
      event.currentTarget.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Manager advance was not saved." });
    } finally {
      setBusy(false);
    }
  }

  async function decideAdvance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      await apiSend(`/api/v1/advances/${String(form.get("advance_id") ?? "")}/decision`, "POST", {
        expected_version: Number(form.get("expected_version") ?? 0),
        decision: String(form.get("decision") ?? "approve"),
        notes: String(form.get("notes") ?? "")
      }, idempotencyKey("advance-decision"));
      setStatus({ tone: "success", message: "Advance decision saved. Payment status remains separate." });
      event.currentTarget.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Decision was not saved." });
    } finally {
      setBusy(false);
    }
  }

  async function recordRepayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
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
      event.currentTarget.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Repayment was not recorded." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="module-stack">
      <section className="module-hero" aria-labelledby="pay-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="pay-heading">Pay, Advances And Repayments</h1>
        <p>Review own pay, request advances, make authorized decisions and record manual repayments. The app does not initiate payment or automatic paycheck deductions.</p>
      </section>
      <div className="module-toolbar"><button className="module-button module-button--secondary" type="button" onClick={() => void load()}>Refresh</button></div>
      <Notice state={status} />

      <section className="record-panel">
        <h3>Own Pay</h3>
        {ownPay.length === 0 ? <p className="empty-inline">No pay periods are available, or configuration is required.</p> : ownPay.map((item) => <div className="record-row record-row--static" key={String(item.id ?? item.employee_location_id)}><span><strong>{shortId(item.employee_location_id)}</strong><small>Paid {displayMoney(item.paid)} · Due {displayMoney(item.due)}</small></span><span>{valueOf(item, "payroll_state")}</span></div>)}
      </section>

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void requestAdvance(event)}>
          <h2>Own Advance Request</h2>
          <Field label="Employee-location"><select name="employee_location_id">{employeeLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{shortId(item.id)}</option>)}</select></Field>
          <Field label="Amount"><input name="amount" inputMode="decimal" placeholder="200.00" /></Field>
          <Field label="Requested date"><input name="requested_date" type="date" defaultValue={today()} /></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Request Advance</button>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void managerAdvance(event)}>
          <h2>Manager-Recorded Advance</h2>
          <Field label="Employee-location"><select name="employee_location_id">{employeeLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{shortId(item.id)}</option>)}</select></Field>
          <Field label="Amount"><input name="amount" inputMode="decimal" placeholder="50.00" /></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Record Advance</button>
        </form>
      </div>

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void decideAdvance(event)}>
          <h2>Advance Decision</h2>
          <Field label="Advance"><select name="advance_id">{authorizedAdvances.map((item) => <option key={String(item.id)} value={String(item.id)}>{shortId(item.id)} {valueOf(item, "state")} v{valueOf(item, "version")}</option>)}</select></Field>
          <Field label="Expected version"><input name="expected_version" inputMode="numeric" /></Field>
          <Field label="Decision"><select name="decision"><option value="approve">Approve</option><option value="reject">Reject</option></select></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button module-button--secondary" disabled={busy} type="submit">Save Decision</button>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void recordRepayment(event)}>
          <h2>Manual Repayment</h2>
          <Field label="Advance"><select name="advance_id">{authorizedAdvances.map((item) => <option key={String(item.id)} value={String(item.id)}>{shortId(item.id)} {displayMoney(item.amount)}</option>)}</select></Field>
          <Field label="Amount"><input name="amount" inputMode="decimal" placeholder="40.00" /></Field>
          <Field label="Actual repayment time"><input name="actual_repayment_at" type="datetime-local" /></Field>
          <button className="module-button module-button--secondary" disabled={busy} type="submit">Record Repayment</button>
        </form>
      </div>

      <div className="module-grid module-grid--two">
        <AdvanceList title="Own Advances" items={ownAdvances} />
        <AdvanceList title="Authorized Advance Queue" items={authorizedAdvances} />
      </div>
    </div>
  );
}
