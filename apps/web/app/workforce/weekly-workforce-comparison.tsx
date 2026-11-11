"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { apiGet, type ApiRecord } from "../module-client-utils";
import type { WorkSelection } from "./workforce-client";

const WEEKLY_STATUSES = [
  "upcoming", "in_progress", "no_submitted_log", "recorded", "late_start",
  "extra_recorded_time", "temporary_coverage", "approved_exception",
  "plan_context_changed", "pending", "approved", "rejected", "cancelled"
] as const;
type WeeklyStatus = typeof WEEKLY_STATUSES[number];

interface WeeklyResponse {
  readonly location: { readonly id: string; readonly name: string; readonly timezone: string };
  readonly week: {
    readonly start_date: string;
    readonly end_date_exclusive: string;
    readonly starts_at: string;
    readonly ends_at: string;
  };
  readonly as_of: string;
  readonly scope: "self" | "management";
  readonly employees: readonly {
    readonly employee_location_id: string;
    readonly label: string;
    readonly status: "active" | "inactive";
  }[];
  readonly summary: {
    readonly planned_seconds: string;
    readonly recorded_gross_seconds: string;
    readonly break_seconds: string;
    readonly recorded_net_seconds: string;
    readonly gross_variance_seconds: string;
    readonly net_variance_seconds: string;
    readonly row_count: number;
    readonly complete: true;
    readonly attendance_claim: false;
  };
  readonly items: readonly WeeklyItem[];
  readonly next_cursor: string | null;
}

interface WeeklyItem extends ApiRecord {
  readonly row_id: string;
  readonly kind: "planned" | "recorded" | "unscheduled_request";
  readonly employee_location_id: string;
  readonly employee_label: string;
  readonly employee_status: string;
  readonly statuses: readonly WeeklyStatus[];
  readonly planned?: ApiRecord | null;
  readonly recorded?: (ApiRecord & { readonly records?: readonly ApiRecord[] }) | null;
  readonly differences?: ApiRecord | null;
  readonly request?: ApiRecord | null;
}

interface Props {
  readonly initialDate?: string;
  readonly locationId: string;
  readonly timezone: string;
  readonly managementScope: boolean;
  readonly onOpenRecord: (selection: WorkSelection) => void;
  /** Management view: the one button that opens the manager entry form (rendered in the heading row). */
  readonly headerAction?: ReactNode;
}

function dateInTimezone(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function shiftDate(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function mondayFor(value: string): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  const day = date.getUTCDay();
  return shiftDate(value, -(day === 0 ? 6 : day - 1));
}

function validMonday(value: string | null): value is string {
  if (value === null || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value && date.getUTCDay() === 1;
}

function exactDuration(value: unknown, signed = false): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/u.exec(String(value ?? "0"));
  if (match === null) return "Unavailable";
  const negative = match[1] === "-";
  let seconds = BigInt(match[2] ?? "0");
  const hours = seconds / 3600n;
  seconds %= 3600n;
  const minutes = seconds / 60n;
  seconds %= 60n;
  const fraction = (match[3] ?? "").replace(/0+$/u, "");
  const pieces = [
    ...(hours === 0n ? [] : [`${hours}h`]),
    ...(minutes === 0n ? [] : [`${minutes}m`]),
    ...(seconds === 0n && fraction === "" ? [] : [`${seconds}${fraction === "" ? "" : `.${fraction}`}s`])
  ];
  const zero = pieces.length === 0;
  const prefix = negative ? "−" : signed && !zero ? "+" : "";
  return `${prefix}${zero ? "0s" : pieces.join(" ")}`;
}

function displayInstant(value: unknown, timezone: string): string {
  const date = new Date(String(value ?? ""));
  if (!Number.isFinite(date.valueOf())) return "Not recorded";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, weekday: "short", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short"
  }).format(date);
}

function humanStatus(value: string): string {
  return value.replaceAll("_", " ");
}

function queryFor(
  locationId: string,
  managementScope: boolean,
  week: string,
  employee: string,
  status: string,
  cursor?: string
): string {
  const query = new URLSearchParams({ week, limit: "25" });
  if (!managementScope) query.set("location_id", locationId);
  if (managementScope && employee !== "") query.set("employee_location_id", employee);
  if (status !== "") query.append("status", status);
  if (cursor !== undefined) query.set("cursor", cursor);
  const base = managementScope
    ? `/api/v1/locations/${locationId}/workforce-week`
    : "/api/v1/me/workforce-week";
  return `${base}?${query.toString()}`;
}

export function WeeklyWorkforceComparison({ locationId, timezone, managementScope, onOpenRecord, headerAction, initialDate = "" }: Props) {
  const currentMonday = mondayFor(dateInTimezone(new Date(), timezone));
  const [week, setWeek] = useState(() => initialDate ? mondayFor(initialDate) : currentMonday);
  const [employee, setEmployee] = useState("");
  const [status, setStatus] = useState("");
  const [data, setData] = useState<WeeklyResponse | null>(null);
  const [message, setMessage] = useState("Loading weekly comparison…");
  const [loading, setLoading] = useState(false);
  const [ready, setReady] = useState(false);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const requestSequence = useRef(0);

  useEffect(() => {
    const handle = window.setTimeout(() => {
      const query = new URLSearchParams(window.location.search);
      const storedWeek = query.get("workforce_week");
      const storedEmployee = query.get("workforce_employee") ?? "";
      const storedStatus = query.get("workforce_status") ?? "";
      if (validMonday(storedWeek)) setWeek(storedWeek);
      setEmployee(managementScope ? storedEmployee : "");
      if (WEEKLY_STATUSES.includes(storedStatus as WeeklyStatus)) setStatus(storedStatus);
      setReady(true);
    }, 0);
    return () => window.clearTimeout(handle);
  }, [managementScope]);

  useEffect(() => {
    if (!ready) return;
    const handle = window.setTimeout(() => {
      const query = new URLSearchParams(window.location.search);
      query.set("workforce_week", week);
      if (!managementScope || employee === "") query.delete("workforce_employee");
      else query.set("workforce_employee", employee);
      if (status === "") query.delete("workforce_status"); else query.set("workforce_status", status);
      window.history.replaceState(null, "", `${window.location.pathname}?${query.toString()}`);
      const sequence = ++requestSequence.current;
      setLoading(true);
      setMessage("Loading weekly comparison…");
      setData(null);
      void apiGet<WeeklyResponse>(queryFor(locationId, managementScope, week, employee, status))
        .then((result) => {
          if (sequence !== requestSequence.current) return;
          setData(result);
          setMessage("");
        })
        .catch((error: unknown) => {
          if (sequence !== requestSequence.current) return;
          setData(null);
          setMessage(error instanceof Error ? error.message : "Weekly comparison could not be loaded.");
        })
        .finally(() => { if (sequence === requestSequence.current) setLoading(false); });
    }, 0);
    return () => window.clearTimeout(handle);
  }, [employee, locationId, managementScope, ready, refreshRevision, status, week]);

  async function loadMore() {
    if (data?.next_cursor === null || data === null) return;
    const sequence = requestSequence.current;
    setLoading(true);
    setMessage("Loading more weekly rows…");
    try {
      const next = await apiGet<WeeklyResponse>(queryFor(
        locationId, managementScope, week, employee, status, data.next_cursor
      ));
      if (sequence !== requestSequence.current) return;
      setData(current => current === data ? { ...next, items: [...data.items, ...next.items] } : current);
      setMessage("");
    } catch (error) {
      if (sequence !== requestSequence.current) return;
      setData(null);
      setMessage(error instanceof Error
        ? `${error.message} Refresh the comparison to restart from a current snapshot.`
        : "The comparison changed. Refresh to restart.");
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }

  function openLog(record: ApiRecord) {
    onOpenRecord({ kind: managementScope ? "manager-log" : "own-log", record });
  }

  function openRequest(record: ApiRecord) {
    onOpenRecord({ kind: managementScope ? "review-exception" : "own-exception", record });
  }

  const displayTimezone = data?.location.timezone ?? timezone;
  const weekEnd = shiftDate(week, 6);
  return (
    <section className="module-card weekly-workforce" aria-labelledby="weekly-workforce-heading" data-testid="weekly-workforce">
      <div className="section-heading-row weekly-workforce__heading">
        <div>
          <p className="module-eyebrow">{managementScope ? "Location comparison" : "Personal comparison"}</p>
          <h2 id="weekly-workforce-heading">Planned versus recorded week</h2>
          <p className="field-note">Monday {week} through Sunday {weekEnd} · {displayTimezone}. {managementScope ? 'Recorded means submitted time, not verified attendance.' : 'Recorded is the time you submitted.'}</p>
        </div>
        <div className="weekly-workforce__actions">{headerAction}<span className="status-pill status-pill--ok">Exact time</span></div>
      </div>

      <div className="weekly-workforce__controls" aria-label="Weekly comparison controls">
        <div className="weekly-workforce__week-buttons">
          <button className="module-button module-button--secondary" type="button" onClick={() => setWeek(shiftDate(week, -7))}>Previous</button>
          <button className="module-button module-button--secondary" type="button" onClick={() => setWeek(currentMonday)}>Current week</button>
          <button className="module-button module-button--secondary" type="button" onClick={() => setWeek(shiftDate(week, 7))}>Next</button>
          <button className="module-button module-button--secondary" type="button" disabled={loading}
            onClick={() => setRefreshRevision(value => value + 1)}>Refresh comparison</button>
        </div>
        <label className="form-field"><span>Week starting Monday</span><input type="date" value={week}
          onChange={(event) => { if (validMonday(event.target.value)) setWeek(event.target.value); }} /></label>
        {managementScope ? <label className="form-field"><span>Employee</span><select value={employee} onChange={(event) => setEmployee(event.target.value)}>
          <option value="">All employees</option>
          {employee !== "" && !(data?.employees ?? []).some(option => option.employee_location_id === employee)
            ? <option value={employee}>Selected employee</option> : null}
          {(data?.employees ?? []).map((option) => <option key={option.employee_location_id} value={option.employee_location_id}>{option.label}{option.status === "inactive" ? " · inactive" : ""}</option>)}
        </select></label> : null}
        <label className="form-field"><span>Status</span><select value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">All statuses</option>
          {WEEKLY_STATUSES.map((option) => <option key={option} value={option}>{humanStatus(option)}</option>)}
        </select></label>
      </div>

      {message === "" ? null : <p className={`module-message ${data === null && !loading ? "module-message--error" : "module-message--idle"}`} role={data === null && !loading ? "alert" : "status"}>{message}</p>}
      {data === null || !managementScope ? null : (() => {
        const review = data.items.filter(item => item.statuses.includes("pending")).length, more = data.next_cursor !== null;
        return <section className="metric-grid weekly-cards" aria-label="Week at a glance">
          <div className="metric-card"><div className="metric-card__label">Planned</div><strong>{exactDuration(data.summary.planned_seconds)}</strong><small>Published shifts</small></div>
          <div className="metric-card"><div className="metric-card__label">Recorded</div><strong>{exactDuration(data.summary.recorded_net_seconds)}</strong><small>Actual time minus breaks</small></div>
          <div className="metric-card"><div className="metric-card__label">Needs review</div><strong>{review}{more ? "+" : ""} {review === 1 && !more ? "record" : "records"}</strong><small>Pending work stays separate</small></div>
        </section>;
      })()}
      {data === null ? null : <>
        <dl className="weekly-summary" aria-label="Complete filtered weekly totals">
          <div><dt>Planned</dt><dd>{exactDuration(data.summary.planned_seconds)}</dd></div>
          <div><dt>Recorded gross</dt><dd>{exactDuration(data.summary.recorded_gross_seconds)}</dd></div>
          <div><dt>Breaks</dt><dd>{exactDuration(data.summary.break_seconds)}</dd></div>
          <div><dt>Recorded net</dt><dd>{exactDuration(data.summary.recorded_net_seconds)}</dd></div>
          <div><dt>Gross difference</dt><dd>{exactDuration(data.summary.gross_variance_seconds, true)}</dd></div>
          <div><dt>Net difference</dt><dd>{exactDuration(data.summary.net_variance_seconds, true)}</dd></div>
        </dl>
        <p className="field-note weekly-workforce__snapshot">Complete totals for {data.summary.row_count} filtered rows · classified {displayInstant(data.as_of, displayTimezone)}. Times crossing a week boundary are clipped to the exact local Monday–Monday window.</p>
        {data.items.length === 0 ? <p className="empty-inline">No planned shifts, submitted time, or unscheduled-work requests match this week and filter.</p> :
          <div className="weekly-rows" role="list" aria-label="Weekly planned and recorded rows">
            {data.items.map((item) => {
              const planned = item.planned ?? null;
              const recorded = item.recorded ?? null;
              const differences = item.differences ?? null;
              const records = recorded?.records ?? [];
              const request = item.request ?? null;
              return <article className="weekly-row" key={`${item.kind}-${item.row_id}`} role="listitem">
                <div className="weekly-row__identity">
                  <strong>{item.employee_label}</strong>
                  <span>{item.kind === "planned" ? "Effective planned shift" : item.kind === "recorded" ? "Recorded time outside current effective plan" : "Unscheduled-work request"}</span>
                  <div className="weekly-row__badges">{item.statuses.map((flag) => <span className={`status-pill ${flag === "no_submitted_log" || flag === "rejected" || flag === "cancelled" ? "status-pill--danger" : "status-pill--ok"}`} key={flag}>{humanStatus(flag)}</span>)}</div>
                </div>
                <dl className="weekly-row__times">
                  <div><dt>Planned</dt><dd>{planned === null ? "No current effective plan" : <>{displayInstant(planned.starts_at, displayTimezone)}<br />to {displayInstant(planned.ends_at, displayTimezone)}<br /><strong>{exactDuration(planned.duration_seconds)}</strong></>}</dd></div>
                  <div><dt>Recorded</dt><dd>{recorded === null ? "No submitted log" : <>{displayInstant(recorded.starts_at, displayTimezone)}<br />to {displayInstant(recorded.ends_at, displayTimezone)}<br /><strong>{exactDuration(recorded.gross_seconds)} gross · {exactDuration(recorded.break_seconds)} breaks · {exactDuration(recorded.net_seconds)} net</strong></>}</dd></div>
                  <div><dt>Difference</dt><dd>{differences === null ? "Not calculated without recorded time and plan context" : <>{exactDuration(differences.start_seconds, true)} start · {exactDuration(differences.end_seconds, true)} end<br /><strong>{exactDuration(differences.gross_variance_seconds, true)} gross · {exactDuration(differences.net_variance_seconds, true)} net</strong></>}</dd></div>
                </dl>
                <div className="weekly-row__actions">
                  {records.map((record, index) => <button className="module-button module-button--secondary" type="button" key={String(record.id)} onClick={() => openLog(record)}>Open time log{records.length > 1 ? ` ${index + 1}` : ""}</button>)}
                  {request === null ? null : <button className="module-button module-button--secondary" type="button" onClick={() => openRequest(request)}>{(request.capabilities as ApiRecord | undefined)?.review === true ? "Review request" : "Open request"}</button>}
                </div>
              </article>;
            })}
          </div>}
        {data.next_cursor === null ? null : <button className="module-button module-button--secondary weekly-workforce__more" type="button" disabled={loading} onClick={() => void loadMore()}>Load more rows</button>}
      </>}
    </section>
  );
}
