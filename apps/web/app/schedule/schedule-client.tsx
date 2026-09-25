"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { apiGet, apiSend, displayDateTime, idleState, idempotencyKey, shortId, today, toInstant, type ApiRecord, type ApiState, type PageResult } from "../module-client-utils";
import { DiscoveryControls, useDiscovery } from "../discovery-client";

interface ScheduleClientProps {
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

export function ScheduleClient({ locationId, locationName }: ScheduleClientProps) {
  const [assignments, setAssignments] = useState<readonly ApiRecord[]>([]);
  const [personal, setPersonal] = useState<readonly ApiRecord[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [draft, setDraft] = useState<ApiRecord | null>(null);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);
  const employeeDiscovery=useDiscovery(`${endpoint}/discovery`,"schedule_person");
  const employees=employeeDiscovery.items;

  async function load() {
    try {
      const [assignmentPage, personalPage] = await Promise.all([
        apiGet<PageResult>(`${endpoint}/assignments?limit=100`),
        apiGet<PageResult>("/api/v1/me/schedule?limit=100")
      ]);
      setAssignments(assignmentPage.items ?? []);
      setPersonal(personalPage.items ?? []);
      setStatus(idleState);
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Schedule data could not be loaded." });
    }
  }

  useEffect(() => {
    const handle = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint]);

  async function createTemplate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(`${endpoint}/shift-templates`, "POST", {
        name: String(form.get("name") ?? "").trim(),
        local_start: String(form.get("local_start") ?? ""),
        local_end: String(form.get("local_end") ?? ""),
        end_day_offset: Number(form.get("end_day_offset") ?? 0),
        grace_before_minutes: Number(form.get("grace_before_minutes") ?? 30),
        grace_after_minutes: Number(form.get("grace_after_minutes") ?? 60)
      }, idempotencyKey("shift-template"));
      setTemplateId(String(result.id ?? ""));
      setStatus({ tone: "success", message: `Shift template accepted. Template ${shortId(result.id)} is ready for a draft.` });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Template was not saved." });
    } finally {
      setBusy(false);
    }
  }

  async function createDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const subject = employees.find((item) => String(item.id) === String(form.get("employee_location_id")));
    const subjectMembershipId = typeof subject?.membership_id === "string" ? subject.membership_id : "";
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(`${endpoint}/schedules`, "POST", {
        from_date: String(form.get("from_date") ?? ""),
        through_date: String(form.get("through_date") ?? ""),
        timezone: String(form.get("timezone") ?? "America/New_York"),
        assignments: [{
          subject_membership_id: subjectMembershipId,
          shift_template_id: String(form.get("shift_template_id") ?? templateId),
          weekdays: [Number(form.get("weekday") ?? 1)]
        }]
      }, idempotencyKey("schedule-draft"));
      setDraft(result);
      setStatus({ tone: "success", message: `Schedule draft ${shortId(result.id)} created.` });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Draft was not created." });
    } finally {
      setBusy(false);
    }
  }

  async function publishDraft() {
    if (draft === null) return;
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(`${endpoint}/schedules/${String(draft.id)}/publish`, "POST", {
        expected_version: Number(draft.version)
      }, idempotencyKey("schedule-publish"));
      setDraft(result);
      setStatus({ tone: "success", message: "Schedule published. Assignment list refreshed." });
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Schedule was not published." });
    } finally {
      setBusy(false);
    }
  }

  async function applyOverride(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (draft === null) return;
    const form = new FormData(event.currentTarget);
    const startsAt = toInstant(String(form.get("starts_at") ?? ""));
    const endsAt = toInstant(String(form.get("ends_at") ?? ""));
    const employee = employees.find((item) => String(item.id) === String(form.get("employee_location_id")));
    if (startsAt === null || endsAt === null || typeof employee?.membership_id !== "string") {
      return setStatus({ tone: "error", message: "Choose an employee and enter a valid override window." });
    }
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(`${endpoint}/schedules/${String(draft.id)}/overrides`, "POST", {
        assignment_id: String(form.get("assignment_id") ?? ""),
        expected_version: Number(draft.version),
        starts_at: startsAt,
        ends_at: endsAt,
        subject_membership_id: employee.membership_id,
        notes: String(form.get("notes") ?? "")
      }, idempotencyKey("schedule-override"));
      setDraft(result);
      setStatus({ tone: "success", message: "Schedule override saved in the current draft. Publish the draft to make it active." });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Schedule override was not saved." });
    } finally { setBusy(false); }
  }

  const draftAssignments = Array.isArray(draft?.assignments) ? draft.assignments.filter((item): item is ApiRecord => item !== null && typeof item === "object") : [];

  return (
    <div className="module-stack">
      <section className="module-hero" aria-labelledby="schedule-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="schedule-heading">Schedules And Access Windows</h1>
        <p>Published shifts drive live access windows. These screens show assignments and schedule setup without claiming physical attendance.</p>
      </section>
      <Notice state={status} />

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void createTemplate(event)}>
          <h2>Shift Template</h2>
          <Field label="Name"><input name="name" placeholder="Opening" /></Field>
          <Field label="Local start"><input name="local_start" type="time" defaultValue="08:00" /></Field>
          <Field label="Local end"><input name="local_end" type="time" defaultValue="16:00" /></Field>
          <Field label="End day offset"><select name="end_day_offset"><option value="0">Same day</option><option value="1">Next day</option></select></Field>
          <Field label="Grace before minutes"><input name="grace_before_minutes" inputMode="numeric" defaultValue="30" /></Field>
          <Field label="Grace after minutes"><input name="grace_after_minutes" inputMode="numeric" defaultValue="60" /></Field>
          <button className="module-button" disabled={busy} type="submit">Save Template</button>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void createDraft(event)}>
          <h2>Schedule Draft</h2>
          <Field label="Shift template"><input name="shift_template_id" value={templateId === "" ? "Create a template first" : `Template ${shortId(templateId)}`} readOnly disabled /></Field>
          <DiscoveryControls controller={employeeDiscovery} label="Search employees" />
          <Field label="Employee"><select name="employee_location_id"><option value="">Choose an employee</option>{employees.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.label)}</option>)}</select></Field>
          <Field label="From date"><input name="from_date" type="date" defaultValue={today()} /></Field>
          <Field label="Through date"><input name="through_date" type="date" defaultValue={today()} /></Field>
          <Field label="Weekday"><select name="weekday"><option value="1">Monday</option><option value="2">Tuesday</option><option value="3">Wednesday</option><option value="4">Thursday</option><option value="5">Friday</option><option value="6">Saturday</option><option value="7">Sunday</option></select></Field>
          <Field label="Timezone"><input name="timezone" defaultValue="America/New_York" /></Field>
          <button className="module-button" disabled={busy} type="submit">Create Draft</button>
          <button className="module-button module-button--secondary" disabled={busy || draft === null} type="button" onClick={() => void publishDraft()}>Publish Current Draft</button>
        </form>
      </div>

      {draft === null ? null : (
        <form className="module-card module-form" onSubmit={(event) => void applyOverride(event)}>
          <h2>Schedule Override</h2>
          <p className="field-note">Change a draft assignment while preserving the published schedule history. This changes planned access, not attendance.</p>
          <Field label="Draft assignment"><select name="assignment_id" required><option value="">Choose an assignment</option>{draftAssignments.map((item) => <option key={String(item.id)} value={String(item.id)}>{displayDateTime(item.starts_at)} to {displayDateTime(item.ends_at)}</option>)}</select></Field>
          <DiscoveryControls controller={employeeDiscovery} label="Search employees" />
          <Field label="Employee"><select name="employee_location_id" required><option value="">Choose an employee</option>{employees.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.label)}</option>)}</select></Field>
          <div className="segmented-fields"><Field label="New start"><input name="starts_at" type="datetime-local" required /></Field><Field label="New end"><input name="ends_at" type="datetime-local" required /></Field></div>
          <Field label="Reason or note"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy || draftAssignments.length === 0} type="submit">Save Override</button>
        </form>
      )}

      <div className="module-grid module-grid--two">
        <section className="record-panel">
          <h3>Own Schedule</h3>
          {personal.length === 0 ? <p className="empty-inline">No personal assignments.</p> : personal.map((item) => <div className="record-row record-row--static" key={String(item.id)}><span><strong>{String(item.location_label ?? "Assignment")}</strong><small>{displayDateTime(item.starts_at)} to {displayDateTime(item.ends_at)}</small></span><span>{String(item.state ?? "")}</span></div>)}
        </section>
        <section className="record-panel">
          <h3>Location Assignments</h3>
          {assignments.length === 0 ? <p className="empty-inline">No published assignments.</p> : assignments.map((item) => <div className="record-row record-row--static" key={String(item.id)}><span><strong>{String(item.local_date ?? "Assignment")}</strong><small>{displayDateTime(item.starts_at)} to {displayDateTime(item.ends_at)}</small></span><span>{String(item.state ?? "")}</span></div>)}
        </section>
      </div>
    </div>
  );
}
