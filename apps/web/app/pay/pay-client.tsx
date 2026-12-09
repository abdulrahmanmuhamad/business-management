"use client";

import { useConfirm } from "../confirm-dialog";
import { Field, focusFirstInvalid } from "../form-field";
import { KeptForm, resetSubmittedForm, usePendingFinalization, finalizationUnconfirmed } from "../form-session";
import { AwaitingOwnerApproval } from '../owner-confirmation-queue';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { ShellRole } from "../../lib/ui-shell";
import { apiGet, apiSend, intentAt, displayDateTime, displayMoney, idleState, idempotencyKey, moneyMinorUnits, today, toInstant, valueOf, type ApiRecord, type ApiState, type PageResult } from "../module-client-utils";
import { DiscoveryControls, useDiscovery } from "../discovery-client";
import { TeamPaySummary } from "./team-pay-summary";

import { authorityLost } from '../use-authorized-read';

interface PayClientProps {
  readonly locationId: string;
  readonly locationName: string;
  readonly role: ShellRole;
  readonly timezone?: string;
  readonly personalOnly?: boolean; readonly embedded?: boolean; readonly managerAuthority?: { readonly view: boolean; readonly create: boolean; readonly approve: boolean; readonly discoverPeople: boolean; readonly recordPayment: boolean };
}

function Notice({ state }: { readonly state: ApiState }) {
  if (state.message === "") return null;
  return <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p>;
}

/** Whole hours and minutes, e.g. "7h 30m". */
function hoursLabel(seconds: unknown): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0)), hours = Math.floor(total / 3600), minutes = Math.floor((total % 3600) / 60);
  return hours === 0 && minutes === 0 ? "none yet" : `${hours}h${minutes ? ` ${minutes}m` : ""}`;
}

function AdvanceList({ title, items, onSelect, describe }: { readonly title: string; readonly items: readonly ApiRecord[]; readonly onSelect: (item: ApiRecord) => void; readonly describe?: (item: ApiRecord) => string }) {
  return (
    <section className="record-panel">
      <h3>{title}</h3>
      {items.length === 0 ? <p className="empty-inline">No advances are available.</p> : (
        <div className="record-list">
          {items.map((item) => (
            <button className="record-row" type="button" key={String(item.id)} onClick={() => onSelect(item)}>
              <span>
                <strong>{displayMoney(item.amount)}</strong>
                <small>{describe && <>{describe(item)} · </>}{valueOf(item, "state")} · {valueOf(item, "payment_status")} · {valueOf(item, "source")}</small>
              </span>
              <span>Open</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function hasRecordedAdvancePayment(item: ApiRecord): boolean {
  return Array.isArray(item.payment_event_ids) && item.payment_event_ids.length > 0 || typeof item.payment_event_id === 'string' && item.payment_event_id.length > 0;
}

export function PayClient({ locationId, locationName, role, timezone, personalOnly = false, embedded = false, managerAuthority }: PayClientProps) {
  const confirm = useConfirm();
  const personal = personalOnly || role === "employee";
  const [ownPay, setOwnPay] = useState<readonly ApiRecord[]>([]);
  const [ownAdvances, setOwnAdvances] = useState<readonly ApiRecord[]>([]);
  const [ownEmployeeLocations, setOwnEmployeeLocations] = useState<readonly ApiRecord[]>([]);
  const [authorizedAdvances, setAuthorizedAdvances] = useState<readonly ApiRecord[]>([]);
  const [selected, setSelected] = useState<ApiRecord | null>(null);
  const ownCancellationPending = usePendingFinalization("pay.own-cancel", "", String(selected?.id ?? "none"));
  const [selectedIsOwn, setSelectedIsOwn] = useState(false);
  const [repayments, setRepayments] = useState<readonly ApiRecord[]>([]);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const [denied, setDenied] = useState(false);
  const [creationDenied, setCreationDenied] = useState(false);
  const [allocationPayment, setAllocationPayment] = useState('');
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);
  const listEpoch = useRef(0), detailEpoch = useRef(0);
  const deny = useCallback((error: unknown) => {
    if (!authorityLost(error)) return;
    setDenied(true);
    listEpoch.current++; detailEpoch.current++; setOwnPay([]); setOwnAdvances([]); setOwnEmployeeLocations([]); setAuthorizedAdvances([]); setSelected(null); setRepayments([]);
  }, []);
  const managerMode = managerAuthority !== undefined;
  const peopleFailure = useCallback((error: unknown) => { if (authorityLost(error)) setCreationDenied(true); }, []);
  const managerDiscovery=!personal && !denied && (managerAuthority?.view ?? true);
  const canDiscoverPeople = !creationDenied && (managerAuthority?.discoverPeople ?? true);
  const peopleDiscovery=useDiscovery(`${endpoint}/discovery`,"person",25,managerDiscovery && canDiscoverPeople,managerMode ? peopleFailure : undefined,managerMode);
  const payoutDiscovery=useDiscovery(`${endpoint}/discovery`,"payment_event",25,managerDiscovery,managerMode ? deny : undefined,managerMode);
  const periodDiscovery=useDiscovery(`${endpoint}/discovery`,"pay_period",25,managerDiscovery,managerMode ? deny : undefined,managerMode);
  const employeeLocations=peopleDiscovery.items,payrollPayouts=payoutDiscovery.items,payPeriods=periodDiscovery.items;
  const allocationSubject = payrollPayouts.find(item => item.payment_event_id === allocationPayment)?.employee_location_id;
  const allocationPeriods = managerMode ? payPeriods.filter(item => allocationSubject && item.employee_location_id === allocationSubject) : payPeriods;
  const allocationAdvances = authorizedAdvances.filter(item => item.state === 'approved' && (!managerMode || allocationSubject && item.employee_location_id === allocationSubject));
  const repayableAdvances = managerMode ? authorizedAdvances.filter(item => item.state === 'approved' && hasRecordedAdvancePayment(item)) : authorizedAdvances;
  const advanceLabel = (item: ApiRecord) => `${canDiscoverPeople ? String(employeeLocations.find(person => person.employee_location_id === item.employee_location_id)?.label ?? `Employee ${String(item.subject_membership_id).slice(0, 8)}`) : `Employee ${String(item.subject_membership_id).slice(0, 8)}`} · ${String(item.id).slice(0, 8)}`;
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
      if (personal || managerAuthority?.view === false) {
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
      setAuthorizedAdvances((authorizedPage.items ?? []).filter(item => !managerAuthority || item.location_id === locationId));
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

  const [advanceErrors, setAdvanceErrors] = useState<Record<string, { amount?: string }>>({});
  async function requestAdvance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const amount = moneyMinorUnits(String(form.get("amount") ?? ""));
    setAdvanceErrors((current) => ({ ...current, own: amount === null ? { amount: "Enter a valid advance amount, like 200.00." } : {} }));
    if (amount === null) return focusFirstInvalid(formElement, { amount: "x" });
    setBusy(true);
    try {
      await apiSend("/api/v1/me/advances", "POST", {
        employee_location_id: String(form.get("employee_location_id") ?? ""),
        requested_amount: { currency: "USD", minor_units: amount },
        requested_date: String(form.get("requested_date") ?? today(timezone)),
        ...(role === 'manager' ? {} : { notes: String(form.get("notes") ?? "") })
      }, idempotencyKey("own-advance"), undefined, undefined, intentAt('pay.advance', locationId));
      setStatus({ tone: "success", message: "Advance request submitted. Approval is not a paid status." });
      resetSubmittedForm(formElement, form);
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
    setAdvanceErrors((current) => ({ ...current, manager: amount === null ? { amount: "Enter a valid advance amount, like 200.00." } : {} }));
    if (amount === null) return focusFirstInvalid(formElement, { amount: "x" });
    setBusy(true);
    try {
      await apiSend(`${endpoint}/manager-advances`, "POST", {
        employee_location_id: String(form.get("employee_location_id") ?? ""),
        amount: { currency: "USD", minor_units: amount },
        ...(managerMode ? {} : { notes: String(form.get("notes") ?? "") })
      }, idempotencyKey("manager-advance"), undefined, undefined, intentAt('pay.advance', locationId));
      setStatus({ tone: "success", message: "Manager-recorded advance saved as approved but unpaid unless payment is separately allocated." });
      resetSubmittedForm(formElement, form);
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
      }, idempotencyKey("advance-decision"), undefined, undefined, intentAt('pay.advance-decision', locationId));
      setStatus({ tone: "success", message: "Advance decision saved. Payment status remains separate." });
      resetSubmittedForm(formElement, form);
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
      }, idempotencyKey("advance-repayment"), undefined, undefined, intentAt('pay.advance', locationId));
      setStatus({ tone: "success", message: "Manual repayment recorded. This does not initiate any external payment." });
      resetSubmittedForm(formElement, form);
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
    event.preventDefault(); if (selected === null || !selectedIsOwn) return;
    const notes = String(new FormData(event.currentTarget).get("notes") ?? "");
    if (!(await confirm({ title: "Cancel this advance request?", message: "The request stays in your history as cancelled.", confirmLabel: "Cancel request", cancelLabel: "Keep it", tone: "danger" })).confirmed) return;
    const pendingToken = ownCancellationPending.begin(); if (pendingToken === null) return;
    setBusy(true);
    try {
      await apiSend(`/api/v1/me/advances/${String(selected.id)}/cancellation`, "POST", { expected_version: Number(selected.version), notes }, idempotencyKey("advance-cancellation"), undefined, undefined, intentAt('pay.advance', locationId));
      await load(); setStatus({ tone: "success", message: "Advance request cancelled." });
    } catch (error) { ownCancellationPending.fail(pendingToken); deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Advance request was not cancelled." }); }
    finally { ownCancellationPending.end(pendingToken); setBusy(false); }
  }

  async function reverseRepayment(repayment: ApiRecord) {
    const answer = await confirm({ title: "Reverse this repayment?", message: "The original record stays in history.", confirmLabel: "Reverse repayment", cancelLabel: "Keep it", tone: "danger", reason: { label: "Reason for reversing this repayment", required: true } });
    if (!answer.confirmed) return;
    const reason = answer.reason;
    setBusy(true);
    try {
      await apiSend(`/api/v1/repayments/${String(repayment.id)}/reversal`, "POST", { reason }, idempotencyKey("repayment-reversal"), undefined, undefined, intentAt('pay.advance', locationId));
      setStatus({ tone: "success", message: "Repayment reversed once. The original record remains in history." });
      if (selected) await openAdvance(selected, selectedIsOwn);
    } catch (error) { deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Repayment was not reversed." }); }
    finally { setBusy(false); }
  }

  async function allocatePayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const formElement = event.currentTarget, form = new FormData(formElement);
    const payout = payrollPayouts.find((item) => String(item.payment_event_id) === String(form.get("payout_id")));
    const amount = moneyMinorUnits(String(form.get("amount") ?? "")); const target = String(form.get("target") ?? "");
    const payPeriod = payPeriods.find((item) => target === `period:${String(item.id)}`);
    const advance = authorizedAdvances.find((item) => target === `advance:${String(item.id)}`);
    if (payout === undefined || amount === null || (payPeriod === undefined) === (advance === undefined)) return setStatus({ tone: "error", message: "Choose a payroll payout, one allocation target, and a valid amount." });
    setBusy(true);
    try {
      await apiSend(`${endpoint}/pay-allocations`, "POST", { payment_event_id: payout.payment_event_id, expected_payment_version: Number(payout.version), employee_location_id: String(payout.employee_location_id), amount: { currency: "USD", minor_units: amount }, pay_period_id: payPeriod?.id ?? null, advance_id: advance?.id ?? null }, idempotencyKey("pay-allocation"), undefined, undefined, intentAt('pay.record', locationId));
      if (managerMode) { if (resetSubmittedForm(formElement, form)) setAllocationPayment(''); payoutDiscovery.refresh(); periodDiscovery.refresh(); }
      await load(); setStatus({ tone: "success", message: "Recorded payroll payment allocated. This records a payment event; it does not send money." });
    } catch (error) { deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Payment allocation was not saved." }); }
    finally { setBusy(false); }
  }

  const [tab, setTab] = useState<'team' | 'advances' | 'apply'>('team');
  const on = (name: typeof tab) => personal || tab === name;
  if (denied) return <section className="module-card"><h1>{role === 'employee' ? 'My Pay & Advances' : 'Pay & advances'}</h1><p role="alert">Access denied or revoked. Protected pay information and submission controls have been cleared.</p><a className="text-link" href="/pay">Reload current pay access</a></section>;
  return (
    <div className="module-stack">
      {embedded ? null : <AwaitingOwnerApproval />}
      {embedded ? <h2 id="pay-heading">Advances</h2> : <section className="module-hero" aria-labelledby="pay-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="pay-heading">{personal ? "My pay" : "Pay & advances"}</h1>
        <p>{personal ? "Your pay periods, payments and advance requests." : `${managerAuthority ? "Review authorized team pay periods, recorded payment allocations and approved advances." : "Review own pay, request advances, make authorized decisions and record manual repayments."} Payment recorded means an entry was saved. The app does not transfer money or initiate paycheck deductions.`}</p>
      </section>}
      <div className="module-toolbar"><button className="module-button module-button--secondary" type="button" onClick={() => { if (managerDiscovery) { if (canDiscoverPeople) peopleDiscovery.refresh(); payoutDiscovery.refresh(); periodDiscovery.refresh(); } void load(); }}>{personal ? "Refresh" : "Refresh Payroll Options"}</button></div>
      {!personal ? <nav className="daily-navigation hours-tabs" aria-label="Pay sections">{([['team', 'Team pay', true], ['apply', 'Apply a payment', managerAuthority?.create !== false], ['advances', 'Advances', true]] as const).filter(([, , visible]) => visible).map(([id, label]) => <button key={id} type="button" className="module-button module-button--secondary" aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>{label}</button>)}</nav> : null}
      <Notice state={status} />{on('team') && managerAuthority && <section className="module-card"><h2>Team pay access</h2><p>Team pay is scoped to {locationName}. <a href="/workspace?view=pay">Open my private pay and advances →</a></p>{!managerAuthority.view && <p>Team payroll view is not delegated at this location.</p>}{!managerAuthority.create && <p>Recording payments or advances requires separate payroll creation authority.</p>}<p>Pending advance requests are not available for manager review. You can view authorized approved advances and record repayments.</p><button className="module-button module-button--secondary" disabled>Review pending advances · Unavailable</button>{managerAuthority.recordPayment && canDiscoverPeople && <p><a className="button-link" href={`/operations?location=${locationId}&module=cash&purpose=Payroll#new-payout`}>Record employee payment</a></p>}{managerAuthority.recordPayment && canDiscoverPeople && <p className="field-note">Opens the New payout form in Daily Transactions with Employee payment selected. A payment is recorded once there, then applied to a pay period or approved advance below.</p>}</section>}

      {!personal && on('team') && (managerAuthority?.view ?? true) && <TeamPaySummary locationId={locationId} />}
      {on('team') && managerAuthority?.view && <section className="module-card"><h2>Team pay periods</h2><DiscoveryControls controller={periodDiscovery} label="Search team pay periods" />{payPeriods.map(item => <p key={String(item.id)}>{valueOf(item, 'label')}</p>)}{payPeriods.length === 0 && <p>No authorized pay periods in the loaded results.</p>}<p className="field-note">Pay periods for each person. Apply a recorded payment to one from Apply a payment.</p><a className="text-link" href={`/workforce?location=${locationId}`}>Authorized rates, paydays and work review →</a></section>}
      {!personal && on('team') && !managerAuthority ? <section className="module-card" aria-labelledby="one-place-heading"><h2 id="one-place-heading">One place to record employee payments</h2>
        <p>Record the actual employee payout in Daily Transactions. Then apply that same recorded payment to a pay period or approved advance. Applying it never creates another payout.</p>
        <div className="button-cluster"><a className="button-link" href={`/operations?location=${locationId}&module=cash&purpose=Payroll#new-payout`}>Record employee payment</a><button type="button" className="module-button module-button--secondary" onClick={() => setTab('apply')}>Apply recorded payment</button></div></section> : null}
      {on('team') && !managerAuthority && !embedded && <section className="record-panel">
        <h3>{personal ? "Your pay" : "Own Pay"}</h3>
        {ownPay.length === 0 ? <p className="empty-inline">{personal ? "Your pay isn’t set up yet." : "No pay periods are available, or configuration is required."}</p> : ownPay.map((item) => <article className="employee-pay-period" key={String(item.employee_location_id)}><div className="section-heading-row"><h3>{String(ownEmployeeLocations.find(location => location.id === item.employee_location_id)?.location_name ?? 'Own work location')}</h3><span className="status-pill">{item.status === 'configuration_required' ? personal ? 'Not set up yet' : 'Configuration required' : valueOf(item, 'status')}</span></div><p>{valueOf(item, 'period_start')} – {valueOf(item, 'period_end')} · Next payday: {valueOf(item, 'next_pay_date') || (personal ? 'Not set yet' : 'Not configured')}</p><dl className="metric-list">{(['earned', 'paid', 'due'] as const).map(key => <div key={key}><dt>{key === 'paid' ? 'Payment recorded' : key === 'earned' ? 'Earned' : 'Due'}</dt><dd>{item[key] ? displayMoney(item[key]) : personal ? 'Not set up yet' : 'Configuration required'}</dd></div>)}</dl><p className="field-note">{personal ? `Recorded work: ${hoursLabel(item.worked_seconds)}.` : `Own recorded work: ${valueOf(item, 'worked_seconds')} seconds. Estimates use the configured rates and server calculation.`}</p><details><summary>{personal ? "Payments for this period" : "Recorded payment references"}</summary>{Array.isArray(item.payment_event_ids) && item.payment_event_ids.length > 0 ? <ul>{item.payment_event_ids.map(id => <li key={String(id)}>Payment recorded · {String(id)}</li>)}</ul> : <p>No allocated payment recorded for this period.</p>}{personal ? null : <p className="field-note">The current personal pay source provides payment references and the period total; individual payment dates and amounts are not available here.</p>}</details></article>)}

      </section>}

      <div className={personal ? "module-grid" : "module-grid module-grid--two"} hidden={!on('advances')}>
        {!managerAuthority && <KeptForm kind="pay.own-advance" locationId="" label="Advance request" className="module-card module-form" onSubmit={(event) => void requestAdvance(event)}>
          <h2>{personal ? "Request an advance" : "Own Advance Request"}</h2>
          <Field label="Work location"><select name="employee_location_id">{ownEmployeeLocations.map((item, index) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item, "location_name") || `Authorized work assignment ${index + 1}`}</option>)}</select></Field>
          <Field label="Amount" error={advanceErrors.own?.amount}><input name="amount" data-request-field="requested_amount" inputMode="decimal" placeholder="200.00" /></Field>
          <Field label="Requested date"><input name="requested_date" type="date" defaultValue={today(timezone)} /></Field>
          {role !== 'manager' && <Field label="Notes"><textarea name="notes" rows={3} /></Field>}
          <button className="module-button" disabled={busy} type="submit">{personal ? "Send request" : "Request Advance"}</button>
        </KeptForm>}

        {personal || managerAuthority?.create === false || !canDiscoverPeople ? null : <KeptForm kind="pay.manager-advance" locationId="" label="Recorded advance" className="module-card module-form" onSubmit={(event) => void managerAdvance(event)}>
          <h2>Manager-Recorded Advance</h2>
          <DiscoveryControls controller={peopleDiscovery} label="Search employees" />
          <Field label="Employee"><select name="employee_location_id">{employeeLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item,"label")}</option>)}</select></Field>
          <Field label="Amount" error={advanceErrors.manager?.amount}><input name="amount" inputMode="decimal" placeholder="50.00" /></Field>
          {!managerMode && <Field label="Notes"><textarea name="notes" rows={3} /></Field>}
          <button className="module-button" disabled={busy} type="submit">Record Advance</button>
        </KeptForm>}
      </div>

      {personal || managerAuthority?.create === false || !on('apply') ? null : <KeptForm kind="pay.allocation" locationId="" label="Payment allocation" className="module-card module-form" onSubmit={(event) => void allocatePayment(event)}>
        <h2>Allocate Recorded Payroll Payment</h2>
        <p className="field-note">{managerMode ? 'Choose an authorized recorded payroll payment and a target for the same employee.' : "Uses the selected day’s authorized payroll payout and current pay/advance projections."} Applying links the payout already recorded in Daily Transactions; it never creates another payout. A payout record is not itself proof that an employee was paid.</p>
        <DiscoveryControls controller={payoutDiscovery} label="Search payroll payouts" />
        <Field label="Payroll payout"><select name="payout_id" required value={managerMode ? allocationPayment : undefined} onChange={event => { if (managerMode) setAllocationPayment(event.target.value); }}><option value="">Choose a payout</option>{payrollPayouts.map((item) => <option key={String(item.id)} value={String(item.payment_event_id)}>{managerMode ? `${valueOf(item, 'employee_label')} · ${displayMoney(item.amount)} · ${String(item.payment_event_id).slice(0, 8)}` : `${valueOf(item,"employee_label")} · ${displayMoney(item.amount)} · ${displayMoney(item.remaining_amount)} remaining`}</option>)}</select></Field>
        <DiscoveryControls controller={periodDiscovery} label="Search pay periods" />
        <Field label="Allocation target"><select name="target" key={managerMode ? allocationPayment : 'all-payments'} required><option value="">Choose a target</option>{allocationPeriods.map((item) => <option key={`period:${String(item.id)}`} value={`period:${String(item.id)}`}>{valueOf(item,"label")}</option>)}{allocationAdvances.map((item) => <option key={`advance:${String(item.id)}`} value={`advance:${String(item.id)}`}>{managerMode ? `${advanceLabel(item)} · ` : ''}Advance {displayMoney(item.amount)} · {valueOf(item, "payment_status")}</option>)}</select></Field>
        {managerMode && <p className="field-note">Choose a recorded payment first. Targets belong to that payment&apos;s employee. This list does not verify remaining allocation amounts; the server checks limits when you save.</p>}
        <Field label="Amount to allocate"><input name="amount" inputMode="decimal" required /></Field>
        <button className="module-button" disabled={busy || payrollPayouts.length === 0 || managerMode && (!allocationPayment || payoutDiscovery.status === 'loading')}>Save Allocation</button>
      </KeptForm>}

      {personal || managerAuthority?.create === false || !on('advances') ? null : <div className="module-grid module-grid--two">
        {!managerAuthority && <KeptForm kind="pay.advance-decision" locationId="" label="Advance decision" className="module-card module-form" onSubmit={(event) => void decideAdvance(event)}>
          <h2>Advance Decision</h2>
          <Field label="Advance"><select name="advance_id">{authorizedAdvances.map((item) => <option key={String(item.id)} value={String(item.id)}>{displayMoney(item.amount)} · {valueOf(item, "state")}</option>)}</select></Field>
          <Field label="Decision"><select name="decision"><option value="approve">Approve</option><option value="reject">Reject</option></select></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button module-button--secondary" disabled={busy} type="submit">Save Decision</button>
        </KeptForm>}

        <KeptForm kind="pay.repayment" locationId="" label="Manual repayment" className="module-card module-form" onSubmit={(event) => void recordRepayment(event)}>
          <h2>Manual Repayment</h2>
          {managerMode && <p className="field-note">Choose an advance with a recorded payment. Remaining balances are unavailable in this view; review repayment history. The server validates the repayment amount.</p>}
          <Field label="Advance"><select name="advance_id">{repayableAdvances.map((item) => <option key={String(item.id)} value={String(item.id)}>{managerMode ? `${advanceLabel(item)} · ` : ''}{displayMoney(item.amount)} · {valueOf(item, "state")}</option>)}</select></Field>
          <Field label="Amount"><input name="amount" inputMode="decimal" placeholder="40.00" /></Field>
          <Field label="Actual repayment time"><input name="actual_repayment_at" type="datetime-local" /></Field>
          <button className="module-button module-button--secondary" disabled={busy || managerMode && repayableAdvances.length === 0} type="submit">Record Repayment</button>
        </KeptForm>
      </div>}

      <div className={personal ? "module-grid" : "module-grid module-grid--two"} hidden={!on('advances')}>
        {!managerAuthority && <AdvanceList title={personal ? "Your advances" : "Own Advances"} items={ownAdvances} onSelect={(item) => void openAdvance(item, true)} />}
        {personal || managerAuthority?.view === false ? null : <AdvanceList title="Authorized Advance Queue" items={authorizedAdvances} onSelect={(item) => void openAdvance(item, false)} {...(managerMode ? { describe: advanceLabel } : {})} />}
      </div>

      {selected === null ? null : <section className="module-card record-detail">
        <div className="section-heading-row"><div><p className="module-eyebrow">Private payroll record</p><h2>Advance Detail</h2></div><button className="module-button module-button--secondary" type="button" onClick={() => { detailEpoch.current++; setSelected(null); setRepayments([]); }}>Close</button></div>
        <dl className="detail-grid"><div><dt>Amount</dt><dd>{displayMoney(selected.amount)}</dd></div><div><dt>State</dt><dd>{valueOf(selected, "state")}</dd></div><div><dt>Payment status</dt><dd>{valueOf(selected, "payment_status")}</dd></div><div><dt>Requested date</dt><dd>{valueOf(selected, "requested_date")}</dd></div><div><dt>Outstanding</dt><dd>{selected.outstanding_amount ? displayMoney(selected.outstanding_amount) : role === 'manager' ? "Unavailable in this view" : "Not recorded"}</dd></div><div><dt>Repaid</dt><dd>{selected.net_repaid_amount ? displayMoney(selected.net_repaid_amount) : role === 'manager' ? "Unavailable in this view" : "Not recorded"}</dd></div><div className="detail-grid__wide"><dt>Notes</dt><dd>{valueOf(selected, "notes") || "None"}</dd></div></dl>
        {selectedIsOwn && selected.state === "requested" ? <KeptForm kind="pay.own-cancel" locationId="" record={String(selected.id)} label="Advance cancellation" className="module-form consequential-action" onSubmit={(event) => void cancelOwn(event)}><h3>Cancel Request</h3>{ownCancellationPending.failed && <p role="alert" className="module-message module-message--error">{finalizationUnconfirmed}</p>}<Field label="Reason"><textarea name="notes" rows={3} readOnly={busy || ownCancellationPending.pending} /></Field><button className="module-button module-button--danger" disabled={busy || ownCancellationPending.pending}>Cancel Advance Request</button></KeptForm> : null}
        <div className="revision-list"><h3>Repayment History</h3>{repayments.length === 0 ? <p className="empty-inline">No repayments recorded.</p> : repayments.map((item) => <div className="repayment-row" key={String(item.id)}><span><strong>{displayMoney(item.amount)}</strong><small>{displayDateTime(item.actual_repayment_at)}{item.reversed_at ? " · Reversed" : ""}</small></span>{item.reversed_at || personal || managerAuthority?.approve === false ? null : <button className="module-button module-button--danger" type="button" disabled={busy} onClick={() => void reverseRepayment(item)}>Reverse</button>}</div>)}</div>
      </section>}
    </div>
  );
}
