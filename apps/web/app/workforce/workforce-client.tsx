"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import {
  apiGet,
  apiSend, intentAt,
  displayDateTime,
  ApiRequestError,
  idleState,
  idempotencyKey,
  today,
  valueOf,
  type ApiRecord,
  type ApiState,
  type PageResult
} from "../module-client-utils";
import { authorizedWorkBreaks, editedWorkInstant } from '../../lib/work-record-edit';
import { WorkCorrectionFields } from './work-correction-fields';
import { ClockPanel, duration } from "./clock-panel";
import { MyWeek } from "./my-week";
import { TeamHours } from "./team-hours";
import { useWorkClock } from "./use-work-clock";
import { ModalDialog } from "../modal-dialog";
import { useConfirm } from "../confirm-dialog";
import { KeptForm, resetSubmittedForm, usePendingFinalization, finalizationUnconfirmed, keptValues, formScopeKey } from "../form-session";
import { Field, focusFirstInvalid } from "../form-field";
import { readDayWorkTimes, readWorkTimes, type DayWorkTimeErrors, type WorkTimeErrors } from "../../lib/work-times-form";
import { ExtraTimeFields } from "./extra-time-fields";
import { FixMyTime, type FixMyTimeBody } from "./fix-my-time";
import { dayLabel } from "./hours-days";
import type { HoursDay, HoursPerson } from "@bm/database";
import { DiscoveryControls, useDiscovery } from "../discovery-client";
import { WeeklyWorkforceComparison } from "./weekly-workforce-comparison";

import { useSupportAuthority } from "../support-context";
import { authorityLost } from '../use-authorized-read';
import { loadAllCursorPages } from '../../lib/schedule-builder';
import { localInputIn, shiftChoices, type ShiftChoices } from '../../lib/shift-choices';

interface WorkforceClientProps { readonly initialDate?: string; readonly teamOnly?: boolean;
  readonly locationId: string;
  readonly locationName: string;
  readonly timezone: string;
  readonly capabilities: WorkforceCapabilities;
  readonly personal?: boolean;
}

export type { WorkforceCapabilities } from "../../lib/workforce-capabilities";
import type { WorkforceCapabilities } from "../../lib/workforce-capabilities";


function Notice({ state }: { readonly state: ApiState }) {
  if (state.message === "") return null;
  return <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p>;
}

export type WorkSelection = { readonly kind: "own-log" | "manager-log" | "own-exception" | "review-exception"; readonly record: ApiRecord };
function WorkList({ title, items, kind, onSelect }: { readonly title: string; readonly items: readonly ApiRecord[]; readonly kind: WorkSelection["kind"]; readonly onSelect: (selection: WorkSelection) => void }) {
  return (
    <section className="record-panel">
      <h3>{title}</h3>
      {items.length === 0 ? <p className="empty-inline">No records are available.</p> : (
        <div className="record-list">
          {items.map((item) => (
            <button className="record-row" type="button" key={String(item.id)} onClick={() => onSelect({ kind, record: item })}>
              <span><strong>{kind.includes("exception") ? "Unscheduled work" : "Time log"}</strong><small>{displayDateTime(item.starts_at)} to {displayDateTime(item.ends_at)}</small></span>
              <span>{valueOf(item, "state") || valueOf(item, "status") || `${valueOf(item, "worked_seconds")}s`}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

const selfCapabilities: WorkforceCapabilities = { canViewAssignments: false, canViewLocationRecords: false, canViewWeeklyManagement: false, canCreateManagerTime: false, canCreateManagerUnscheduled: false, canCorrectLocationRecords: false, canReviewUnscheduled: false, canCorrectUnscheduled: false, canManageEmployeeLocations: false, canManageRates: false, canManagePaydays: false, canDiscoverPeople: false, canDiscoverMemberships: false };


/**
 * One person's shifts, newest first, grouped by week, with today's shift chosen (owner, 15 Dec 2026). Choosing a shift
 * fills Start and End with its times; they are then changed to what was really worked.
 */
function ShiftSelect({ label, choices, required, formKey, onShowEarlier, startError, endError }: {
  readonly label: string; readonly choices: ShiftChoices; readonly required: boolean; readonly formKey: string; readonly onShowEarlier: () => void;
  readonly startError?: string | undefined; readonly endError?: string | undefined;
}) {
  const [picked, setPicked] = useState('');
  const ids = choices.groups.flatMap(group => group.items.map(item => item.id));
  const value = ids.includes(picked) ? picked : choices.defaultId;
  const shift = choices.groups.flatMap(group => group.items).find(item => item.id === value);
  return <>
    <Field label={label}><select name="shift_assignment_id" key={formKey} value={value} required={required} onChange={event => setPicked(event.target.value)}>
      {choices.groups.map(group => <optgroup key={group.label} label={group.label}>{group.items.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</optgroup>)}
    </select></Field>
    {choices.hiddenEarlier > 0 && <button type="button" className="text-link" onClick={onShowEarlier}>Show {choices.hiddenEarlier} earlier {choices.hiddenEarlier === 1 ? 'shift' : 'shifts'}</button>}
    <Field label="Start" error={startError}><input key={`start:${formKey}:${value}`} name="starts_at" type="datetime-local" defaultValue={shift ? localInputIn(shift.startsAt, shift.timezone) : undefined} /></Field>
    <Field label="End" error={endError}><input key={`end:${formKey}:${value}`} name="ends_at" type="datetime-local" defaultValue={shift?.endsAt ? localInputIn(shift.endsAt, shift.timezone) : undefined} /></Field>
  </>;
}

export function WorkforceClient({ locationId, locationName, timezone, capabilities: suppliedCapabilities, personal = false, teamOnly = false, initialDate = "" }: WorkforceClientProps) {
  const confirm = useConfirm();
  const router = useRouter();
  // The personal workspace reads purpose-specific self APIs. A generic Operations
  // grant does not establish management workforce or private detail authority.
  const capabilities = personal ? selfCapabilities : suppliedCapabilities;
  // Server refreshes may replace this object without changing any authority.
  // Reload for actual permission changes, not an equivalent object's identity.
  const capabilityRevision = JSON.stringify(capabilities);
  const [tab, setTab] = useState<'hours' | 'exact' | 'requests' | 'rates'>('hours');
  const [exactOpen, setExactOpen] = useState(false);
  const [ownDialog, setOwnDialog] = useState<'time' | 'extra' | null>(null);
  const [weekKey, setWeekKey] = useState(0);
  const clockControls = useWorkClock(personal && !teamOnly);
  // Old deep links to the exact weekly comparison (?workforce_week=…) open it directly.
  useEffect(() => { const handle = window.setTimeout(() => { if (new URLSearchParams(window.location.search).has('workforce_week')) { setTab('exact'); setExactOpen(true); } }, 0); return () => window.clearTimeout(handle); }, []);
  const [recordOpen, setRecordOpen] = useState(false);
  useEffect(() => { if (recordOpen) document.getElementById('manager-time-entry')?.scrollIntoView({ block: 'center' }); }, [recordOpen]);
  const [selectedScroll, setSelectedScroll] = useState(0);
  useEffect(() => { if (selectedScroll > 0) document.querySelector('.record-detail')?.scrollIntoView({ block: 'start' }); }, [selectedScroll]);
  const tabbed = !personal;
  const on = (name: typeof tab) => !tabbed || tab === name;
  const [assignments, setAssignments] = useState<readonly ApiRecord[]>([]);
  const [ownShifts, setOwnShifts] = useState<readonly ApiRecord[]>([]);
  const [managerEmployeeId, setManagerEmployeeId] = useState('');
  const [showEarlierManager, setShowEarlierManager] = useState(false), [showEarlierOwn, setShowEarlierOwn] = useState(false);
  const [ownLocations, setOwnLocations] = useState<readonly ApiRecord[]>([]);
  const [ownTimeLocationSelection, setOwnTimeLocationSelection] = useState('');
  const [employeeSettingsSelection, setEmployeeSettingsSelection] = useState('');
  const [employeeSettingsRecords, setEmployeeSettingsRecords] = useState<readonly ApiRecord[]>([]);
  const [ownTimeLogs, setOwnTimeLogs] = useState<readonly ApiRecord[]>([]);
  const [locationTimeLogs, setLocationTimeLogs] = useState<readonly ApiRecord[]>([]);
  const [ownExceptions, setOwnExceptions] = useState<readonly ApiRecord[]>([]);
  const [reviewExceptions, setReviewExceptions] = useState<readonly ApiRecord[]>([]);
  const [selected, setSelected] = useState<WorkSelection | null>(null);
  const supportContext = useSupportAuthority();
  const decisionPending = usePendingFinalization("hours.decision", locationId, String(selected?.record.id ?? "none"));
  const cancellationPending = usePendingFinalization("hours.cancel", locationId, String(selected?.record.id ?? "none"));
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const [denied, setDenied] = useState(false);
  // Choosing a shift fills in Start and End, so the forms wait for the shifts: times typed before would be replaced.
  const [shiftsRead, setShiftsRead] = useState(false);

  const endpoints = useMemo(() => ({
    assignments: `/api/v1/locations/${locationId}/assignments`,
    employeeLocations: `/api/v1/locations/${locationId}/employee-locations`,
    timeLogs: `/api/v1/locations/${locationId}/time-logs`,
    unscheduled: `/api/v1/locations/${locationId}/unscheduled-work`,
    rates: `/api/v1/locations/${locationId}/rates`,
    paydays: `/api/v1/locations/${locationId}/paydays`
  }), [locationId]);
  const peopleDiscovery=useDiscovery(`/api/v1/locations/${locationId}/discovery`,"person",25,capabilities.canDiscoverPeople);
  const membershipDiscovery=useDiscovery("/api/v1/administration/discovery","membership",25,capabilities.canDiscoverMemberships);
  const employeeLocations=peopleDiscovery.items,memberships=membershipDiscovery.items;
  const settingsRecord = employeeSettingsRecords.find(item => String(item.id) === employeeSettingsSelection && employeeLocations.some(choice => choice.id === item.id))
    ?? employeeSettingsRecords.find(item => item.id === employeeLocations[0]?.id);

  const listEpoch = useRef(0), detailEpoch = useRef(0);
  function deny(error: unknown) {
    if (!authorityLost(error)) return;
    setDenied(true);
    listEpoch.current++; detailEpoch.current++; setAssignments([]); setOwnShifts([]); setOwnLocations([]); setOwnTimeLogs([]); setLocationTimeLogs([]); setEmployeeSettingsRecords([]); setOwnExceptions([]); setReviewExceptions([]); setSelected(null);
  }
  // A refused save of the person's OWN time (times outside the shift, the 36-hour window passed) is shown on the form;
  // the page is cleared only when they are signed out. Management actions still clear on a refusal (lost authority).
  function submitRefused(error: unknown, own: boolean) {
    if (!own || error instanceof ApiRequestError && error.status === 401) deny(error);
  }
  const refusedText = (error: unknown, fallback: string) => error instanceof ApiRequestError && error.status === 403
    ? "This was refused. Times must be inside the shift, and your own records can be changed for 36 hours after saving. If neither applies, refresh the page."
    : error instanceof Error ? error.message : fallback;
  async function load(preserveDetail = false) {
    const g = ++listEpoch.current; detailEpoch.current++;
    if (!preserveDetail) setSelected(null);
    setStatus({ tone: "idle", message: "Loading workforce records..." });
    try {
      const empty: PageResult = { items: [], next_cursor: null };
      const [assignmentPage, ownEmployeePage, ownLogPage, locationLogPage, ownExceptionPage, reviewPage, employeeSettingsPage, ownSchedulePage] = await Promise.all([
        personal ? loadAllCursorPages<ApiRecord>({ fetchPage: cursor => apiGet<PageResult>(`/api/v1/me/schedule?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`) }) : capabilities.canViewAssignments ? loadAllCursorPages<ApiRecord>({ fetchPage: cursor => apiGet<PageResult>(`${endpoints.assignments}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`) }) : Promise.resolve(empty),
        apiGet<PageResult>("/api/v1/me/employee-locations?limit=100"),
        apiGet<PageResult>("/api/v1/me/time-logs?limit=25"),
        capabilities.canViewLocationRecords ? apiGet<PageResult>(`${endpoints.timeLogs}?limit=25`) : Promise.resolve(empty),
        apiGet<PageResult>("/api/v1/me/unscheduled-work?limit=25"),
        capabilities.canReviewUnscheduled ? loadAllCursorPages<ApiRecord>({ fetchPage: cursor => apiGet<PageResult>(`/api/v1/unscheduled-work?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`) }) : Promise.resolve(empty),
        capabilities.canManageEmployeeLocations && capabilities.canDiscoverPeople ? loadAllCursorPages<ApiRecord>({ fetchPage: cursor => apiGet<PageResult>(`${endpoints.employeeLocations}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`) }) : Promise.resolve(empty),
        // A manager's own time is logged against their own shifts (owner, 15 Dec 2026).
        personal ? Promise.resolve(empty) : loadAllCursorPages<ApiRecord>({ fetchPage: cursor => apiGet<PageResult>(`/api/v1/me/schedule?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`) }).catch(() => empty)
      ]);
      if (g !== listEpoch.current) return;
      setAssignments(assignmentPage.items ?? []);
      setOwnShifts(ownSchedulePage.items ?? []);
      setOwnLocations(ownEmployeePage.items ?? []);
      setOwnTimeLogs(ownLogPage.items ?? []);
      setLocationTimeLogs(locationLogPage.items ?? []);
      setEmployeeSettingsRecords(employeeSettingsPage.items ?? []);
      setOwnExceptions(ownExceptionPage.items ?? []);
      // The server list spans authorized locations; this workspace acts only at the selected location.
      setReviewExceptions((reviewPage.items ?? []).filter(item => item.location_id === locationId));
      // Keep a message the person caused while the records were loading (for example a form error).
      setStatus(current => current.message === "Loading workforce records..." ? idleState : current);
    } catch (error) {
      if (g !== listEpoch.current) return;
      deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Workforce records could not be loaded." });
    } finally { if (g === listEpoch.current) setShiftsRead(true); }
  }

  useEffect(() => {
    const handle = window.setTimeout(() => { void load(); }, 0);
    const list = listEpoch, detail = detailEpoch;
    return () => { window.clearTimeout(handle); list.current++; detail.current++; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- capabilityRevision contains every authority flag
  }, [endpoints.assignments, endpoints.employeeLocations, endpoints.timeLogs, capabilityRevision, personal]);

  async function openWeeklyRecord(selection: WorkSelection) {
    const g = ++detailEpoch.current;
    setSelected(null);
    setBusy(true);
    try {
      const id = String(selection.record.id);
      if (selection.kind.includes("exception")) {
        const path = selection.kind === "own-exception"
          ? `/api/v1/me/unscheduled-work/${id}` : `/api/v1/unscheduled-work/${id}`;
        const record = await apiGet<ApiRecord>(path);
        if (g === detailEpoch.current) setSelected({ ...selection, record });
      } else {
        // Weekly authority never supplies private detail. Follow the existing
        // independently authorized detail-list keyset to the linked record.
        // Only one bounded page is retained; each request rechecks authority.
        const path = selection.kind === "own-log" ? "/api/v1/me/time-logs" : endpoints.timeLogs;
        let cursor: string | null = null;
        do {
          const page: PageResult = await apiGet<PageResult>(`${path}?limit=100${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`);
          const record = (page.items ?? []).find(item => String(item.id) === id);
          if (g !== detailEpoch.current) return;
          if (record) { setSelected({ ...selection, record }); setSelectedScroll((n) => n + 1); return; }
          cursor = page.next_cursor ?? null;
        } while (cursor !== null);
        throw new Error("The linked record is unavailable under the current detail policy.");
      }
    } catch (error) {
      deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Record detail could not be loaded." });
    } finally { setBusy(false); }
  }

  const [ownTimeReason, setOwnTimeReason] = useState<string | undefined>();
  const [timeErrors, setTimeErrors] = useState<Record<string, WorkTimeErrors>>({});
  const [extraErrors, setExtraErrors] = useState<Record<string, DayWorkTimeErrors & { reason?: string }>>({});
  const [fixing, setFixing] = useState<{ day: HoursDay | null; person: HoursPerson | null; people: readonly HoursPerson[] } | null>(null);
  /** "Fix my time" on a day (or for any day from the button under the week): one form, only missing time is sent. */
  function askExtra(day: HoursDay | null, person: HoursPerson | null, people: readonly HoursPerson[]) {
    setFixing({ day, person, people }); setOwnDialog('extra');
  }
  async function sendFix(body: FixMyTimeBody) {
    await apiSend("/api/v1/me/unscheduled-work", "POST", body, idempotencyKey("own-unscheduled"), undefined, undefined, intentAt('hours.unscheduled', locationId));
  }
  /** Reads the start, end and break fields; on a problem shows it beside the field and returns null. */
  function readTimes(form: FormData, zone: string, key: string, element: HTMLFormElement) {
    const result = readWorkTimes({ starts_at: String(form.get("starts_at") ?? ""), ends_at: String(form.get("ends_at") ?? ""),
      break_starts_at: String(form.get("break_starts_at") ?? ""), break_ends_at: String(form.get("break_ends_at") ?? "") }, zone);
    setTimeErrors((current) => ({ ...current, [key]: result.ok ? {} : result.errors }));
    if (result.ok) return result;
    focusFirstInvalid(element, result.errors);
    return null;
  }

  async function submitTimeLog(event: FormEvent<HTMLFormElement>, scope: "own" | "location") {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const zone = scope === 'own' ? String(ownLocations.find(item => String(item.id) === String(form.get('employee_location_id')))?.timezone ?? '') : timezone;
    if (zone === '') return setStatus({ tone: "error", message: "Your work locations are still loading. Try again in a moment." });
    const times = readTimes(form, zone, `time-${scope}`, formElement);
    if (times === null) return;
    if (scope === "own" && personal) {
      // Own time must sit inside the chosen shift; say so on the form instead of letting the server refuse it.
      const shift = ownTimeAssignments.find(item => String(item.id) === String(form.get("shift_assignment_id") ?? ""));
      if (shift !== undefined && (Date.parse(times.startsAt) < Date.parse(String(shift.starts_at)) || Date.parse(times.endsAt) > Date.parse(String(shift.ends_at)))) {
        const text = (value: unknown) => new Date(String(value)).toLocaleString("en-US", { timeZone: zone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
        const message = `Your shift is ${text(shift.starts_at)} to ${text(shift.ends_at)}. Enter times inside it; use Ask for extra time for time outside it.`;
        setTimeErrors(current => ({ ...current, [`time-${scope}`]: Date.parse(times.startsAt) < Date.parse(String(shift.starts_at)) ? { starts_at: message } : { ends_at: message } }));
        return;
      }
    }
    // The person's own forgotten shift is a request: paid only once approved (owner, 23 Dec 2026).
    const reason = String(form.get("reason") ?? "").trim();
    if (scope === "own" && reason === "") { setOwnTimeReason("Say why you could not clock in or out."); focusFirstInvalid(formElement, { reason: "missing" }); return; }
    setOwnTimeReason(undefined);
    const body = scope === "own" ? { employee_location_id: String(form.get("employee_location_id") ?? ""), starts_at: times.startsAt, ends_at: times.endsAt, breaks: times.breaks, reason } : {
      employee_location_id: String(form.get("employee_location_id") ?? ""),
      shift_assignment_id: String(form.get("shift_assignment_id") ?? ""),
      starts_at: times.startsAt,
      ends_at: times.endsAt,
      breaks: times.breaks,
      notes: String(form.get("notes") ?? "")
    };
    setBusy(true);
    try {
      await apiSend(scope === "own" ? "/api/v1/me/unscheduled-work" : endpoints.timeLogs, "POST", body, idempotencyKey(`${scope}-time-log`), undefined, undefined, intentAt(scope === "own" ? 'hours.unscheduled' : 'hours.time-log', locationId));
      const reset = resetSubmittedForm(formElement, form);
      await load();
      setStatus({ tone: "success", message: scope === "own" ? "Sent for approval. It is counted once a manager or the owner approves it." : "Selected-employee time log submitted." });
      if (scope === "own") { if (reset) setOwnDialog(null); setWeekKey((key) => key + 1); void clockControls.refresh(); }
    } catch (error) {
      submitRefused(error, scope === "own"); setStatus({ tone: "error", message: refusedText(error, "Time log was not submitted.") });
    } finally {
      setBusy(false);
    }
  }

  async function submitUnscheduled(event: FormEvent<HTMLFormElement>, scope: "own" | "location") {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const zone = scope === 'own' ? String(ownLocations.find(item => String(item.id) === String(form.get('employee_location_id')))?.timezone ?? '') : timezone;
    if (zone === '') return setStatus({ tone: "error", message: "Your work locations are still loading. Try again in a moment." });
    const errorKey = `unscheduled-${scope}`, reason = String(form.get("reason") ?? "").trim();
    const times = readDayWorkTimes({ work_date: String(form.get("work_date") ?? ""), start_time: String(form.get("start_time") ?? ""), end_time: String(form.get("end_time") ?? ""),
      break_start_time: String(form.get("break_start_time") ?? ""), break_end_time: String(form.get("break_end_time") ?? "") }, zone);
    const errors: DayWorkTimeErrors & { reason?: string } = times.ok ? {} : { ...times.errors };
    // The server refuses an empty reason; say so beside the box instead of a generic refusal (owner, 16 Dec 2026).
    if (reason === "") errors.reason = "Write a few words about what you worked on.";
    setExtraErrors(current => ({ ...current, [errorKey]: errors }));
    if (!times.ok || reason === "") { focusFirstInvalid(formElement, errors); return; }
    const body = {
      employee_location_id: String(form.get("employee_location_id") ?? ""),
      starts_at: times.startsAt,
      ends_at: times.endsAt,
      breaks: times.breaks,
      reason
    };
    setBusy(true);
    try {
      await apiSend(scope === "own" ? "/api/v1/me/unscheduled-work" : endpoints.unscheduled, "POST", body, idempotencyKey(`${scope}-unscheduled`), undefined, undefined, intentAt('hours.unscheduled', locationId));
      const reset = resetSubmittedForm(formElement, form);
      await load();
      setStatus({ tone: "success", message: scope === "own" ? "Unscheduled-work request submitted for review." : "Manager unscheduled work submitted." });
      if (scope === "own") { if (reset) setOwnDialog(null); setWeekKey((key) => key + 1); }
    } catch (error) {
      submitRefused(error, scope === "own"); setStatus({ tone: "error", message: refusedText(error, "Unscheduled work was not submitted.") });
    } finally {
      setBusy(false);
    }
  }

  async function createEmployeeLocation(event:FormEvent<HTMLFormElement>){event.preventDefault();const formElement=event.currentTarget,form=new FormData(formElement);setBusy(true);try{await apiSend(endpoints.employeeLocations,"POST",{subject_membership_id:String(form.get("membership_id")??""),effective_from:String(form.get("effective_from")??today(timezone))},idempotencyKey("employee-location-create"));resetSubmittedForm(formElement,form);await load();peopleDiscovery.refresh();setStatus({tone:"success",message:"Employee work-location relationship created."});}catch(error){setStatus({tone:"error",message:error instanceof Error?error.message:"Employee relationship was not created."});}finally{setBusy(false);}}


  async function updateEmployeeLocation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget);
    const item = employeeSettingsRecords.find((candidate) => String(candidate.id) === String(form.get("employee_location_id")));
    if (item === undefined || !("employer_workweek_group_id" in item)) return setStatus({ tone: "error", message: "Choose a current authorized employee record. Refresh if its settings are still loading." }); setBusy(true);
    try {
      await apiSend(`${endpoints.employeeLocations}/${String(item.id)}`, "PATCH", { expected_version: Number(item.version), status: String(form.get("status")), payroll_state: String(form.get("payroll_state")), employer_workweek_group_id: item.employer_workweek_group_id }, idempotencyKey("employee-location-update"));
      await load(); peopleDiscovery.refresh(); setStatus({ tone: "success", message: "Employee work-location settings updated." });
    } catch (error) { deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Employee work-location settings were not updated." }); }
    finally { setBusy(false); }
  }

  function recordTimezone(record: ApiRecord): string {
    const ownZone = ownLocations.find(item => item.location_id === record.location_id)?.timezone;
    return typeof ownZone === 'string' ? ownZone : record.location_id === locationId ? timezone : '';
  }

  function correctedBody(form: FormData, record: ApiRecord, unscheduled: boolean) {
    if (form.get('complete_work_draft') !== 'yes') throw new Error('Complete work detail is required. Refresh the record.');
    const zone = recordTimezone(record), original = authorizedWorkBreaks(record.breaks);
    const starts = editedWorkInstant(String(form.get('starts_at') ?? ''), record.starts_at, zone);
    const ends = editedWorkInstant(String(form.get('ends_at') ?? ''), record.ends_at, zone);
    const breaks = form.getAll('break_index').map(value => {
      const index = Number(value), prior = original[index];
      return { starts_at: editedWorkInstant(String(form.get('break_start_' + index) ?? ''), prior?.starts_at, zone),
        ends_at: editedWorkInstant(String(form.get('break_end_' + index) ?? ''), prior?.ends_at, zone) };
    });
    return { expected_version: Number(record.version), starts_at: starts, ends_at: ends, breaks,
      ...(unscheduled ? { reason: String(form.get('reason') ?? '').trim() } : { notes: String(form.get('notes') ?? '') }) };
  }

  async function correctSelected(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (selected === null) return; const exception = selected.kind.includes("exception");
    const path = selected.kind === "own-log" ? `/api/v1/me/time-logs/${String(selected.record.id)}/corrections` : selected.kind === "manager-log" ? `${endpoints.timeLogs}/${String(selected.record.id)}/corrections` : selected.kind === "own-exception" ? `/api/v1/me/unscheduled-work/${String(selected.record.id)}/corrections` : `/api/v1/unscheduled-work/${String(selected.record.id)}/corrections`;
    setBusy(true); try { await apiSend(path, "POST", correctedBody(new FormData(event.currentTarget), selected.record, exception), idempotencyKey("workforce-correction"), undefined, undefined, intentAt('hours.time-log', locationId)); await load(true); setSelected(null); setStatus({ tone: "success", message: "Correction saved with the original record retained." }); } catch (error) { submitRefused(error, selected.kind === "own-log" || selected.kind === "own-exception"); setStatus({ tone: "error", message: refusedText(error, "Correction was not saved. Refresh if the record version changed.") }); } finally { setBusy(false); }
  }

  async function decideSelected(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (selected?.kind !== "review-exception") return; const form = new FormData(event.currentTarget); const pendingToken = decisionPending.begin(); if (pendingToken === null) return; setBusy(true);
    try { await apiSend(`/api/v1/unscheduled-work/${String(selected.record.id)}/decision`, "POST", { expected_version: Number(selected.record.version), decision: String(form.get("decision")), notes: String(form.get("notes") ?? "") }, idempotencyKey("unscheduled-decision"), undefined, undefined, intentAt('hours.unscheduled', locationId)); await load(); setStatus({ tone: "success", message: "Review decision saved. Approval creates a time record but does not prove attendance." }); } catch (error) { decisionPending.fail(pendingToken); deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Review decision was not saved." }); } finally { decisionPending.end(pendingToken); setBusy(false); }
  }

  async function cancelSelected(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (selected?.kind !== "own-exception") return;
    const notes = String(new FormData(event.currentTarget).get("notes") ?? "");
    if (!(await confirm({ title: "Cancel this unscheduled-work request?", message: "It stays in your history as cancelled.", confirmLabel: "Cancel request", cancelLabel: "Keep it", tone: "danger" })).confirmed) return;
    const pendingToken = cancellationPending.begin(); if (pendingToken === null) return;
    setBusy(true);
    try { await apiSend(`/api/v1/me/unscheduled-work/${String(selected.record.id)}/cancellation`, "POST", { expected_version: Number(selected.record.version), notes }, idempotencyKey("unscheduled-cancel"), undefined, undefined, intentAt('hours.unscheduled', locationId)); await load(); setStatus({ tone: "success", message: "Unscheduled-work request cancelled." }); } catch (error) { cancellationPending.fail(pendingToken); submitRefused(error, true); setStatus({ tone: "error", message: refusedText(error, "Request was not cancelled.") }); } finally { cancellationPending.end(pendingToken); setBusy(false); }
  }

  const employeeOptions = employeeLocations.length > 0 ? employeeLocations : ownLocations;
  const ownTimeLocation = ownLocations.find(item => String(item.id) === ownTimeLocationSelection)
    ?? ownLocations.find(item => item.location_id === locationId) ?? ownLocations[0];
  const ownTimeAssignments = (personal ? assignments : ownShifts).filter(item => ownTimeLocation !== undefined &&
    item.state === 'published' && item.location_id === ownTimeLocation.location_id);
  // Owner, 15 Dec 2026: the shift lists show one person's started shifts, newest first, today's chosen.
  const ownZone = String(ownTimeLocation?.timezone ?? '') || timezone;
  const ownChoices = shiftChoices(ownTimeAssignments, { membershipId: '*', locationId: null },
    { timezone: ownZone, showEarlier: showEarlierOwn });
  const managerEmployee = employeeLocations.find(item => String(item.id) === managerEmployeeId) ?? employeeLocations[0];
  const managerChoices = shiftChoices(assignments, { membershipId: managerEmployee === undefined ? null : String(managerEmployee.membership_id ?? managerEmployee.subject_membership_id ?? ''), locationId },
    { timezone, showEarlier: showEarlierManager });

  const waiting = <p role="status" className="field-note">Loading your shifts…</p>;
  const ownTimeForm = !shiftsRead ? waiting : (
        <KeptForm kind="hours.own-time" locationId={locationId} label="Time entry" className="module-card module-form" onSubmit={(event) => void submitTimeLog(event, "own")}>
          <h2>{personal ? 'Enter your time' : 'Own Time Log'}</h2>
          {personal && <p className="field-note">Choose your shift, then enter when you started and finished and any break. If you clocked in and only the start is wrong, use Fix my time on that day.</p>}
          <Field label="Work location"><select name="employee_location_id" value={personal ? String(ownTimeLocation?.id ?? '') : undefined} onChange={event => { if (personal) setOwnTimeLocationSelection(event.target.value); }}>{ownLocations.map((item, index) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item, "location_name") || `Authorized location ${index + 1}`}</option>)}</select></Field>
          <ShiftSelect label={personal ? 'Shift' : 'Shift assignment'} choices={ownChoices} required={personal} formKey={personal ? String(ownTimeLocation?.id ?? '') : 'management-own-time'}
            onShowEarlier={() => setShowEarlierOwn(true)} startError={timeErrors["time-own"]?.starts_at} endError={timeErrors["time-own"]?.ends_at} />
          {personal && ownChoices.total === 0 && <p className="field-note">You have no shift to log right now. For time outside your shifts, use Ask for extra time.</p>}
          <div className="segmented-fields"><Field label="Break start (optional)" error={timeErrors["time-own"]?.break_starts_at}><input name="break_starts_at" type="datetime-local" /></Field><Field label="Break end (optional)" error={timeErrors["time-own"]?.break_ends_at}><input name="break_ends_at" type="datetime-local" /></Field></div>
          <Field label="Why?" error={ownTimeReason} required><textarea name="reason" rows={2} maxLength={4000} placeholder="For example: my phone was dead" /></Field>
          <p className="field-note">This time is counted only if a manager or the owner approves it.</p>
          <button className="module-button" disabled={busy || personal && ownTimeAssignments.length === 0} type="submit">Send for approval</button>
        </KeptForm>
  );
  const managerTimeForm = !shiftsRead ? <p role="status" className="field-note">Loading the shifts…</p> : (
        <KeptForm kind="hours.manager-time" locationId={locationId} label="Manager time entry" id="manager-time-entry" className="module-card module-form" onSubmit={(event) => void submitTimeLog(event, "location")}>
          <h2>Manager Time Entry</h2>
          <DiscoveryControls controller={peopleDiscovery} label="Search employees" />
          <Field label="Employee"><select name="employee_location_id" value={String(managerEmployee?.id ?? '')} onChange={event => { setManagerEmployeeId(event.target.value); setShowEarlierManager(false); }}>{employeeLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item,"label")} · {valueOf(item, "payroll_state")}</option>)}</select></Field>
          <ShiftSelect label="Shift" choices={managerChoices} required formKey={`manager:${String(managerEmployee?.id ?? '')}`} onShowEarlier={() => setShowEarlierManager(true)}
            startError={timeErrors["time-location"]?.starts_at} endError={timeErrors["time-location"]?.ends_at} />
          {managerEmployee !== undefined && managerChoices.total === 0 && <p className="field-note">{valueOf(managerEmployee, "label") || "This person"} has no shift that has started at this location. For time outside a shift, use unscheduled work.</p>}
          <div className="segmented-fields"><Field label="Break start (optional)" error={timeErrors["time-location"]?.break_starts_at}><input name="break_starts_at" type="datetime-local" /></Field><Field label="Break end (optional)" error={timeErrors["time-location"]?.break_ends_at}><input name="break_ends_at" type="datetime-local" /></Field></div>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Submit Selected Employee Time</button>
        </KeptForm>
  );
  const ownExtraForm = (
        <KeptForm kind="hours.own-extra" locationId={locationId} label="Extra hours" className="module-card module-form" onSubmit={(event) => void submitUnscheduled(event, "own")}>
          <h2>{personal ? 'Record extra hours' : 'Own Unscheduled Work'}</h2>
          {personal && <p className="field-note">Add hours you worked outside your scheduled shift. They are sent for review.</p>}
          <Field label="Work location"><select name="employee_location_id">{ownLocations.map((item, index) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item, "location_name") || `Authorized location ${index + 1}`}</option>)}</select></Field>
          <ExtraTimeFields errors={extraErrors["unscheduled-own"]} prefill={null}
            defaultDate={today(String(ownLocations[0]?.timezone ?? timezone))} reasonLabel={personal ? 'What did you work on?' : 'Reason'} reasonError={extraErrors["unscheduled-own"]?.reason} />
          <button className="module-button" disabled={busy} type="submit">{personal ? 'Send for review' : 'Submit For Review'}</button>
        </KeptForm>
  );

  const teamWeek = teamOnly && tab === 'hours' && capabilities.canViewWeeklyManagement;
  // Hours redesign: on the week the older tools are a quiet row under it; elsewhere they are the tabs.
  const hoursNav = <nav className={`daily-navigation hours-tabs${teamWeek ? " hours-tabs--quiet" : ""}`} aria-label="Hours sections">{teamWeek && <span className="hp-muted">More tools:</span>}
        {([['hours', 'Weekly hours', true], ['exact', 'Exact times', teamOnly && capabilities.canViewWeeklyManagement], ['requests', 'Work requests', capabilities.canReviewUnscheduled || !teamOnly], ['rates', 'Work locations', capabilities.canManageEmployeeLocations]] as const)
          .filter(([, , visible]) => visible).map(([id, label]) => <button key={id} type="button" className="module-button module-button--secondary" aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>{label}</button>)}
</nav>;
  if (denied) return <section className="module-card"><h1>{personal ? 'My Hours' : 'Hours'}</h1><p role="alert">Access denied or revoked. Protected hours information and submission controls have been cleared.</p><a className="text-link" href="/workforce">Reload current hours access</a></section>;
  return (
    <div className="module-stack">
      {teamWeek ? null : <section className="module-hero" aria-labelledby="workforce-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="workforce-heading">{personal ? 'My hours' : 'Hours'}</h1>
        <p>{personal ? `Your shifts, the time you recorded and your extra-time requests. Times are in ${timezone}.` : 'Use published assignments and employee-location records to submit time, unscheduled work, rates and payday configuration. These records are not physical attendance claims.'}</p>
      </section>}
      {tabbed && !teamWeek ? hoursNav : null}
      {teamWeek || personal ? null : <div className="module-toolbar">
        <button className="module-button module-button--secondary" type="button" onClick={() => void load(true)}>Refresh</button>
      </div>}
      <Notice state={status} />{personal || teamWeek ? null : <p className="field-note">New work and rate times use the selected work location’s timezone ({timezone} for this location). Ambiguous or nonexistent local times are not accepted.</p>}{teamOnly && !teamWeek && <p className="field-note">Review team work at {locationName}. <a href="/workspace?view=hours">Open my personal hours and unscheduled-work requests →</a></p>}
      {teamWeek && <TeamHours initialLocationId={locationId} initialWeek={initialDate} {...(capabilities.canCreateManagerTime ? { addRecord: managerTimeForm } : {})}
        onFix={(where, record) => { if (where === locationId) { setTab('exact'); void openWeeklyRecord({ kind: 'manager-log', record: { id: record.id } }); } else router.push(`/workforce?location=${where}`); }}
        {...(capabilities.canManageEmployeeLocations ? { onPeople: () => setTab('rates') } : {})} />}
      {tabbed && teamWeek ? hoursNav : null}
      {(personal ? exactOpen : teamOnly ? tab === 'exact' : on('hours')) && (!teamOnly || capabilities.canViewWeeklyManagement) && <WeeklyWorkforceComparison initialDate={initialDate} locationId={locationId} timezone={timezone}
        managementScope={!personal && capabilities.canViewWeeklyManagement}
        headerAction={!personal && capabilities.canViewWeeklyManagement && capabilities.canCreateManagerTime
          ? <button type="button" className="module-button module-button--secondary" aria-expanded={recordOpen} aria-controls="manager-time-entry"
              onClick={() => { setRecordOpen(open => !open); }}>Add manager record</button> : undefined}
        onOpenRecord={(selection) => { void openWeeklyRecord(selection); }} />}
      {on('hours') && teamOnly && !capabilities.canViewWeeklyManagement && <p className="field-note">Team comparison requires both Operations and Schedule view at this location.</p>}
      {!personal && !capabilities.canCreateManagerTime && !capabilities.canCreateManagerUnscheduled &&
       !capabilities.canManageEmployeeLocations && !capabilities.canManageRates &&
       !capabilities.canManagePaydays && !capabilities.canReviewUnscheduled ? (
        <section className="module-card"><h2>{teamOnly ? 'Team workforce access' : 'Personal workforce access'}</h2><p className="field-note">Management controls are hidden because the current server policy does not authorize them. {teamOnly ? 'Your own time logs and unscheduled-work requests remain in My Workspace.' : 'Your own time logs and unscheduled-work records remain available below.'}</p></section>
      ) : null}

      {personal && !teamOnly && <>
        <ClockPanel controls={clockControls} onAsked={() => { setWeekKey((key) => key + 1); void load(true); }} />
        <MyWeek reloadKey={weekKey + (clockControls.clock === null ? 0 : 1000)} onAskExtra={askExtra} onForgot={() => setOwnDialog('time')} />
        <div className="my-week__tools"><button type="button" className="text-link pnc-days__csv my-week__exact" aria-expanded={exactOpen} onClick={() => setExactOpen((open) => !open)}>{exactOpen ? 'Hide exact times' : 'Show exact times (to the second)'}</button>
          <button className="module-button module-button--secondary" type="button" onClick={() => { void load(true); setWeekKey((key) => key + 1); void clockControls.refresh(); }}>Refresh</button></div>
        {ownDialog === 'time' && <ModalDialog title="I forgot to clock in or out" sub="Enter when you started and finished a shift." onClose={() => setOwnDialog(null)}><Notice state={status} />{ownTimeForm}</ModalDialog>}
        {ownDialog === 'extra' && fixing && <ModalDialog title="Fix my time" sub={fixing.day && fixing.person ? `${dayLabel(fixing.day.planned_start ?? fixing.day.recorded_start, fixing.person.timezone)} · ${fixing.person.location_name}` : "Pick the day you worked."} onClose={() => setOwnDialog(null)}>
          <FixMyTime locations={ownLocations.map((item, index) => ({ id: String(item.id), name: valueOf(item, "location_name") || `Authorized location ${index + 1}`, timezone: String(item.timezone ?? timezone) }))}
            people={fixing.people} person={fixing.person} day={fixing.day} defaultDate={today(String(fixing.person?.timezone ?? ownLocations[0]?.timezone ?? timezone))} locationId={locationId} onSend={sendFix}
            onSent={(sent, close) => { if (close) { setOwnDialog(null); setFixing(null); } setStatus({ tone: "success", message: `Sent ${duration(String(sent))} for review.` }); setWeekKey((key) => key + 1); void load(); }} /></ModalDialog>}
      </>}
      <div className="module-grid module-grid--two" hidden={!(on('hours') || on('exact'))}>
        {!teamOnly && !personal && ownTimeForm}

        {capabilities.canCreateManagerTime && (recordOpen || personal || !capabilities.canViewWeeklyManagement) ? managerTimeForm : null}
      </div>

      <div className="module-grid module-grid--two" hidden={!on('requests')}>
        {!teamOnly && !personal && ownExtraForm}

        {capabilities.canCreateManagerUnscheduled ? <KeptForm kind="hours.manager-extra" locationId={locationId} label="Manager unscheduled entry" className="module-card module-form" onSubmit={(event) => void submitUnscheduled(event, "location")}>
          <h2>Manager Unscheduled Entry</h2>
          <DiscoveryControls controller={peopleDiscovery} label="Search employees" />
          <Field label="Employee"><select name="employee_location_id">{employeeOptions.map((item, index) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item,"label")||`Own work location ${index+1}`}</option>)}</select></Field>
          <ExtraTimeFields errors={extraErrors["unscheduled-location"]} prefill={null} defaultDate={today(timezone)} reasonLabel="What did they work on?" reasonError={extraErrors["unscheduled-location"]?.reason} />
          <button className="module-button" disabled={busy} type="submit">Submit Manager Entry</button>
        </KeptForm> : null}
      </div>

      <div className="module-grid module-grid--two">
        {on('rates') && capabilities.canManageEmployeeLocations?<KeptForm kind="hours.employee-add" locationId={locationId} label="New employee work location" className="module-card module-form" onSubmit={(event)=>void createEmployeeLocation(event)}><h2>Add Employee To Location</h2><DiscoveryControls controller={membershipDiscovery} label="Search tenant members" /><Field label="Tenant member"><select name="membership_id" required><option value="">Choose a member</option>{memberships.filter((item)=>item.status==="active"&&!item.protected_primary).map((item)=><option key={String(item.id)} value={String(item.id)}>{valueOf(item,"label")} · {valueOf(item,"role")}</option>)}</select></Field><Field label="Effective from"><input name="effective_from" type="date" defaultValue={today(timezone)}/></Field><button className="module-button" disabled={busy||memberships.length===0}>Create Relationship</button></KeptForm>:null}
        {on('rates') && capabilities.canManageEmployeeLocations ? <div className="module-card module-form">
          <h2>Employee Work-Location</h2>
          <DiscoveryControls controller={peopleDiscovery} label="Search employees" />
          <Field label="Employee"><select name="employee_location_id" value={String(settingsRecord?.id ?? '')} onChange={event => setEmployeeSettingsSelection(event.target.value)}>{employeeLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{valueOf(item,"label")}</option>)}</select></Field>
          {settingsRecord ? <KeptForm key={`${String(settingsRecord.id)}:${String(settingsRecord.version)}`} kind="hours.employee-settings" locationId={locationId} record={String(settingsRecord.id)} label="Employee work-location settings" className="module-form" onSubmit={(event) => void updateEmployeeLocation(event)}>
            <input type="hidden" name="employee_location_id" value={String(settingsRecord.id)} />
            <Field label="Assignment status"><select name="status" defaultValue={String(settingsRecord.status)}><option value="active">Active</option><option value="inactive">Inactive</option></select></Field>
            <Field label="Payroll setup"><select name="payroll_state" defaultValue={String(settingsRecord.payroll_state)}><option value="configuration_required">Configuration required</option><option value="configured">Configured</option><option value="inactive">Inactive</option></select></Field>
            <button className="module-button module-button--secondary" disabled={busy} type="submit">Update Assignment</button>
          </KeptForm> : <p className="field-note">No employee work records are available.</p>}
        </div> : null}


        {(on('rates') && (capabilities.canManageRates || capabilities.canManagePaydays)) ? <p className="field-note">Hourly rates and pay schedules are set on the <a href="/pay">Pay page</a> under Pay setup.</p> : null}
      </div>

      <div className="module-grid module-grid--two">
        {on('hours') && !teamOnly && <WorkList title={personal ? 'Your time records' : 'Own Time Logs'} items={ownTimeLogs} kind="own-log" onSelect={selection => { detailEpoch.current++; setSelected(selection); }} />}
        {((on('hours') && !teamWeek) || (teamOnly && tab === 'exact')) && capabilities.canViewLocationRecords ? <WorkList title="Location Time Logs" items={locationTimeLogs} kind="manager-log" onSelect={selection => { detailEpoch.current++; setSelected(selection); }} /> : null}
        {on('requests') && !teamOnly && <WorkList title={personal ? 'Your extra-hours requests' : 'Own Unscheduled Work'} items={ownExceptions} kind="own-exception" onSelect={selection => { void openWeeklyRecord(selection); }} />}
        {on('requests') && capabilities.canReviewUnscheduled ? <WorkList title="Review Queue" items={reviewExceptions} kind="review-exception" onSelect={selection => { void openWeeklyRecord(selection); }} /> : null}
      </div>
      {selected === null ? null : <section className="module-card record-detail"><div className="section-heading-row"><div><p className="module-eyebrow">Workforce record</p><h2>{selected.kind.includes("exception") ? "Unscheduled Work" : "Time Log"}</h2></div><button className="module-button module-button--secondary" type="button" onClick={() => { detailEpoch.current++; setSelected(null); }}>Close</button></div><dl className="detail-grid"><div><dt>Start</dt><dd>{displayDateTime(selected.record.starts_at)}</dd></div><div><dt>End</dt><dd>{displayDateTime(selected.record.ends_at)}</dd></div><div><dt>Status</dt><dd>{valueOf(selected.record, "state") || "Recorded"}</dd></div><div><dt>Worked seconds</dt><dd>{valueOf(selected.record, "worked_seconds") || "Pending review"}</dd></div><div className="detail-grid__wide"><dt>Reason or notes</dt><dd>{valueOf(selected.record, "reason") || valueOf(selected.record, "notes") || "None"}</dd></div></dl><div className="module-grid module-grid--two detail-actions">{(selected.kind.startsWith("own-") || (selected.kind === "review-exception" ? capabilities.canCorrectUnscheduled : capabilities.canCorrectLocationRecords)) ? <KeptForm kind="hours.correction" locationId={locationId} record={String(selected.record.id)} label="Time correction" className="module-form" onSubmit={(event) => void correctSelected(event)}><h3>Correct Record</h3><WorkCorrectionFields key={String(selected.record.id) + ':' + String(selected.record.version)} record={selected.record} locationId={locationId} timezone={recordTimezone(selected.record)} busy={busy} /></KeptForm> : <p className="field-note">This record is read-only under the current server policy.</p>}<div>{selected.kind === "review-exception" && capabilities.canReviewUnscheduled ? <KeptForm kind="hours.decision" locationId={locationId} record={String(selected.record.id)} label="Review decision" className="module-form" onSubmit={(event) => void decideSelected(event)}><h3>Review Decision</h3>{decisionPending.failed && <p role="alert" className="module-message module-message--error">{finalizationUnconfirmed}</p>}<Field label="Decision"><select name="decision" disabled={busy || decisionPending.pending} defaultValue={!supportContext && decisionPending.pending ? String(keptValues(formScopeKey(`hours.decision:${String(selected.record.id)}`, { locationId }))?.decision ?? "approve") : undefined}><option value="approve">Approve</option><option value="reject">Reject</option></select></Field><Field label="Notes"><textarea name="notes" rows={3} readOnly={busy || decisionPending.pending} /></Field><button className="module-button" disabled={busy || decisionPending.pending}>Save Decision</button></KeptForm> : null}{selected.kind === "own-exception" && selected.record.state === "pending" ? <KeptForm kind="hours.cancel" locationId={locationId} record={String(selected.record.id)} label="Request cancellation" className="module-form consequential-action" onSubmit={(event) => void cancelSelected(event)}><h3>Cancel Request</h3>{cancellationPending.failed && <p role="alert" className="module-message module-message--error">{finalizationUnconfirmed}</p>}<Field label="Reason"><textarea name="notes" rows={3} readOnly={busy || cancellationPending.pending} /></Field><button className="module-button module-button--danger" disabled={busy || cancellationPending.pending}>Cancel Request</button></KeptForm> : null}</div></div></section>}
    </div>
  );
}
