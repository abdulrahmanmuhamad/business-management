"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  apiGet,
  apiSend,
  displayDateTime,
  idleState,
  idempotencyKey,
  quantityText,
  shortId,
  today,
  toInstant,
  valueOf,
  type ApiRecord,
  type ApiState,
  type PageResult
} from "../module-client-utils";

interface WorkforceClientProps {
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

function WorkList({ title, items }: { readonly title: string; readonly items: readonly ApiRecord[] }) {
  return (
    <section className="record-panel">
      <h3>{title}</h3>
      {items.length === 0 ? <p className="empty-inline">No records are available.</p> : (
        <div className="record-list">
          {items.map((item) => (
            <div className="record-row record-row--static" key={String(item.id)}>
              <span><strong>{shortId(item.id)}</strong><small>{displayDateTime(item.starts_at)} to {displayDateTime(item.ends_at)}</small></span>
              <span>{valueOf(item, "state") || valueOf(item, "status") || `${valueOf(item, "worked_seconds")}s`}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function WorkforceClient({ locationId, locationName }: WorkforceClientProps) {
  const [assignments, setAssignments] = useState<readonly ApiRecord[]>([]);
  const [employeeLocations, setEmployeeLocations] = useState<readonly ApiRecord[]>([]);
  const [ownLocations, setOwnLocations] = useState<readonly ApiRecord[]>([]);
  const [ownTimeLogs, setOwnTimeLogs] = useState<readonly ApiRecord[]>([]);
  const [locationTimeLogs, setLocationTimeLogs] = useState<readonly ApiRecord[]>([]);
  const [ownExceptions, setOwnExceptions] = useState<readonly ApiRecord[]>([]);
  const [reviewExceptions, setReviewExceptions] = useState<readonly ApiRecord[]>([]);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);

  const endpoints = useMemo(() => ({
    assignments: `/api/v1/locations/${locationId}/assignments`,
    employeeLocations: `/api/v1/locations/${locationId}/employee-locations`,
    timeLogs: `/api/v1/locations/${locationId}/time-logs`,
    unscheduled: `/api/v1/locations/${locationId}/unscheduled-work`,
    rates: `/api/v1/locations/${locationId}/rates`,
    paydays: `/api/v1/locations/${locationId}/paydays`
  }), [locationId]);

  async function load() {
    setStatus({ tone: "idle", message: "Loading workforce records..." });
    try {
      const [assignmentPage, employeePage, ownEmployeePage, ownLogPage, locationLogPage, ownExceptionPage, reviewPage] = await Promise.all([
        apiGet<PageResult>(`${endpoints.assignments}?limit=100`),
        apiGet<PageResult>(`${endpoints.employeeLocations}?limit=100`),
        apiGet<PageResult>("/api/v1/me/employee-locations?limit=100"),
        apiGet<PageResult>("/api/v1/me/time-logs?limit=25"),
        apiGet<PageResult>(`${endpoints.timeLogs}?limit=25`),
        apiGet<PageResult>("/api/v1/me/unscheduled-work?limit=25"),
        apiGet<PageResult>("/api/v1/unscheduled-work?limit=25")
      ]);
      setAssignments(assignmentPage.items ?? []);
      setEmployeeLocations(employeePage.items ?? []);
      setOwnLocations(ownEmployeePage.items ?? []);
      setOwnTimeLogs(ownLogPage.items ?? []);
      setLocationTimeLogs(locationLogPage.items ?? []);
      setOwnExceptions(ownExceptionPage.items ?? []);
      setReviewExceptions(reviewPage.items ?? []);
      setStatus(idleState);
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Workforce records could not be loaded." });
    }
  }

  useEffect(() => {
    const handle = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoints.assignments, endpoints.employeeLocations, endpoints.timeLogs]);

  async function submitTimeLog(event: FormEvent<HTMLFormElement>, scope: "own" | "location") {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const startsAt = toInstant(String(form.get("starts_at") ?? ""));
    const endsAt = toInstant(String(form.get("ends_at") ?? ""));
    if (startsAt === null || endsAt === null) return setStatus({ tone: "error", message: "Enter valid start and end times." });
    const body = {
      employee_location_id: String(form.get("employee_location_id") ?? ""),
      shift_assignment_id: String(form.get("shift_assignment_id") ?? ""),
      starts_at: startsAt,
      ends_at: endsAt,
      breaks: [],
      notes: String(form.get("notes") ?? "")
    };
    setBusy(true);
    try {
      await apiSend(scope === "own" ? "/api/v1/me/time-logs" : endpoints.timeLogs, "POST", body, idempotencyKey(`${scope}-time-log`));
      setStatus({ tone: "success", message: scope === "own" ? "Own time log submitted." : "Selected-employee time log submitted." });
      event.currentTarget.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Time log was not submitted." });
    } finally {
      setBusy(false);
    }
  }

  async function submitUnscheduled(event: FormEvent<HTMLFormElement>, scope: "own" | "location") {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const startsAt = toInstant(String(form.get("starts_at") ?? ""));
    const endsAt = toInstant(String(form.get("ends_at") ?? ""));
    if (startsAt === null || endsAt === null) return setStatus({ tone: "error", message: "Enter valid start and end times." });
    const body = {
      employee_location_id: String(form.get("employee_location_id") ?? ""),
      starts_at: startsAt,
      ends_at: endsAt,
      breaks: [],
      reason: String(form.get("reason") ?? "").trim()
    };
    setBusy(true);
    try {
      await apiSend(scope === "own" ? "/api/v1/me/unscheduled-work" : endpoints.unscheduled, "POST", body, idempotencyKey(`${scope}-unscheduled`));
      setStatus({ tone: "success", message: scope === "own" ? "Unscheduled-work request submitted for review." : "Manager unscheduled work submitted." });
      event.currentTarget.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Unscheduled work was not submitted." });
    } finally {
      setBusy(false);
    }
  }

  async function configureRate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const rate = quantityText(String(form.get("hourly_rate") ?? ""));
    const effectiveFrom = toInstant(String(form.get("effective_from") ?? ""));
    if (rate === null || effectiveFrom === null) return setStatus({ tone: "error", message: "Enter a valid rate and effective time." });
    setBusy(true);
    try {
      await apiSend(endpoints.rates, "POST", {
        employee_location_id: String(form.get("employee_location_id") ?? ""),
        hourly_rate: rate,
        currency: "USD",
        effective_from: effectiveFrom,
        effective_until: null,
        calculation_policy_id: globalThis.crypto.randomUUID()
      }, idempotencyKey("rate"));
      setStatus({ tone: "success", message: "Rate configuration accepted." });
      event.currentTarget.reset();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Rate was not configured." });
    } finally {
      setBusy(false);
    }
  }

  async function configurePayday(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      await apiSend(endpoints.paydays, "POST", {
        employee_location_id: String(form.get("employee_location_id") ?? ""),
        period_start: String(form.get("period_start") ?? ""),
        period_end: String(form.get("period_end") ?? ""),
        pay_date: String(form.get("pay_date") ?? ""),
        workweek_policy_id: null,
        schedule_label: String(form.get("schedule_label") ?? "").trim()
      }, idempotencyKey("payday"));
      setStatus({ tone: "success", message: "Payday configuration accepted." });
      event.currentTarget.reset();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Payday was not configured." });
    } finally {
      setBusy(false);
    }
  }

  const employeeOptions = employeeLocations.length > 0 ? employeeLocations : ownLocations;

  return (
    <div className="module-stack">
      <section className="module-hero" aria-labelledby="workforce-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="workforce-heading">Schedule And Workforce</h1>
        <p>Use published assignments and employee-location records to submit time, unscheduled work, rates and payday configuration. These records are not physical attendance claims.</p>
      </section>
      <div className="module-toolbar">
        <button className="module-button module-button--secondary" type="button" onClick={() => void load()}>Refresh</button>
      </div>
      <Notice state={status} />

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void submitTimeLog(event, "own")}>
          <h2>Own Time Log</h2>
          <Field label="Employee-location"><select name="employee_location_id">{ownLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item, "location_name") || shortId(item.id)}</option>)}</select></Field>
          <Field label="Shift assignment"><select name="shift_assignment_id">{assignments.map((item) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item, "local_date")} {displayDateTime(item.starts_at)}</option>)}</select></Field>
          <Field label="Start"><input name="starts_at" type="datetime-local" /></Field>
          <Field label="End"><input name="ends_at" type="datetime-local" /></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Submit Own Time</button>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void submitTimeLog(event, "location")}>
          <h2>Manager Time Entry</h2>
          <Field label="Employee-location"><select name="employee_location_id">{employeeLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{shortId(item.id)} {valueOf(item, "payroll_state")}</option>)}</select></Field>
          <Field label="Shift assignment"><select name="shift_assignment_id">{assignments.map((item) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item, "local_date")} {displayDateTime(item.starts_at)}</option>)}</select></Field>
          <Field label="Start"><input name="starts_at" type="datetime-local" /></Field>
          <Field label="End"><input name="ends_at" type="datetime-local" /></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Submit Selected Employee Time</button>
        </form>
      </div>

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void submitUnscheduled(event, "own")}>
          <h2>Own Unscheduled Work</h2>
          <Field label="Employee-location"><select name="employee_location_id">{ownLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item, "location_name") || shortId(item.id)}</option>)}</select></Field>
          <Field label="Start"><input name="starts_at" type="datetime-local" /></Field>
          <Field label="End"><input name="ends_at" type="datetime-local" /></Field>
          <Field label="Reason"><textarea name="reason" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Submit For Review</button>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void submitUnscheduled(event, "location")}>
          <h2>Manager Unscheduled Entry</h2>
          <Field label="Employee-location"><select name="employee_location_id">{employeeOptions.map((item) => <option key={String(item.id)} value={String(item.id)}>{shortId(item.id)}</option>)}</select></Field>
          <Field label="Start"><input name="starts_at" type="datetime-local" /></Field>
          <Field label="End"><input name="ends_at" type="datetime-local" /></Field>
          <Field label="Reason"><textarea name="reason" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Submit Manager Entry</button>
        </form>
      </div>

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void configureRate(event)}>
          <h2>Rate Configuration</h2>
          <Field label="Employee-location"><select name="employee_location_id">{employeeLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{shortId(item.id)}</option>)}</select></Field>
          <Field label="Hourly rate"><input name="hourly_rate" inputMode="decimal" placeholder="18.125000" /></Field>
          <Field label="Effective from"><input name="effective_from" type="datetime-local" /></Field>
          <button className="module-button module-button--secondary" disabled={busy} type="submit">Save Rate</button>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void configurePayday(event)}>
          <h2>Payday Configuration</h2>
          <Field label="Employee-location"><select name="employee_location_id">{employeeLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{shortId(item.id)}</option>)}</select></Field>
          <Field label="Period start"><input name="period_start" type="date" defaultValue={today()} /></Field>
          <Field label="Period end"><input name="period_end" type="date" defaultValue={today()} /></Field>
          <Field label="Pay date"><input name="pay_date" type="date" defaultValue={today()} /></Field>
          <Field label="Schedule label"><input name="schedule_label" placeholder="Weekly payroll" /></Field>
          <button className="module-button module-button--secondary" disabled={busy} type="submit">Save Payday</button>
        </form>
      </div>

      <div className="module-grid module-grid--two">
        <WorkList title="Own Time Logs" items={ownTimeLogs} />
        <WorkList title="Location Time Logs" items={locationTimeLogs} />
        <WorkList title="Own Unscheduled Work" items={ownExceptions} />
        <WorkList title="Review Queue" items={reviewExceptions} />
      </div>
    </div>
  );
}
