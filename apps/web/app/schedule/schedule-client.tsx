"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  scheduleDraftAssignments,
  scheduleWeekdays,
  validateSchedulePatterns,
  type SchedulePatternRow
} from "../../lib/schedule-builder";
import {
  apiGet, apiSend, displayDateTime, idleState, idempotencyKey, shortId, today,
  type ApiRecord, type ApiState, type PageResult
} from "../module-client-utils";
import { DiscoveryControls, useDiscovery } from "../discovery-client";

interface ScheduleClientProps {
  readonly locationId: string;
  readonly locationName: string;
  readonly timezone: string;
  readonly canViewLocation: boolean;
  readonly canManage: boolean;
}

type TemplateOption = {
  readonly id: string;
  readonly name: string;
  readonly localStart: string;
  readonly localEnd: string;
  readonly endDayOffset: number;
  readonly graceBefore: number;
  readonly graceAfter: number;
};

type DraftPatternSummary = {
  readonly employeeLabel: string;
  readonly template: TemplateOption;
  readonly weekdays: readonly number[];
};

type DraftSummary = {
  readonly patterns: readonly DraftPatternSummary[];
  readonly fromDate: string;
  readonly throughDate: string;
};

const weekdayLabels = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

function blankPattern(id: number): SchedulePatternRow {
  return {
    id,
    employeeLocationId: "",
    subjectMembershipId: "",
    employeeLabel: "",
    templateId: "",
    weekdays: [...scheduleWeekdays]
  };
}

function Field({ label, children }: { readonly label: string; readonly children: React.ReactNode }) {
  return <label className="form-field"><span>{label}</span>{children}</label>;
}

function Notice({ state }: { readonly state: ApiState }) {
  if (state.message === "") return null;
  return <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p>;
}

export function ScheduleClient({ locationId, locationName, timezone, canViewLocation, canManage }: ScheduleClientProps) {
  const [assignments, setAssignments] = useState<readonly ApiRecord[]>([]);
  const [personal, setPersonal] = useState<readonly ApiRecord[]>([]);
  const [templates, setTemplates] = useState<readonly TemplateOption[]>([]);
  const [patterns, setPatterns] = useState<readonly SchedulePatternRow[]>(() => [blankPattern(1)]);
  const [draft, setDraft] = useState<ApiRecord | null>(null);
  const [draftSummary, setDraftSummary] = useState<DraftSummary | null>(null);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const nextPatternId = useRef(2);
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);
  const employeeDiscovery = useDiscovery(`${endpoint}/discovery`, "schedule_person");
  const employees = employeeDiscovery.items;

  async function load() {
    try {
      const [assignmentResult, personalResult, templateResult] = await Promise.allSettled([
        canViewLocation ? apiGet<PageResult>(`${endpoint}/assignments?limit=100`) : Promise.resolve({ items: [] }),
        apiGet<PageResult>("/api/v1/me/schedule?limit=100"),
        canManage ? apiGet<PageResult>(`${endpoint}/shift-templates`) : Promise.resolve({ items: [] })
      ]);
      if (assignmentResult.status === "fulfilled") setAssignments(assignmentResult.value.items ?? []);
      if (personalResult.status === "fulfilled") setPersonal(personalResult.value.items ?? []);
      if (templateResult.status === "fulfilled") {
        const loaded = (templateResult.value.items ?? []).map((item): TemplateOption => ({
          id: String(item.id ?? ""),
          name: String(item.name ?? ""),
          localStart: String(item.local_start ?? ""),
          localEnd: String(item.local_end ?? ""),
          endDayOffset: Number(item.end_day_offset ?? 0),
          graceBefore: Number(item.grace_before_seconds ?? 0) / 60,
          graceAfter: Number(item.grace_after_seconds ?? 0) / 60
        })).filter((item) => item.id !== "");
        setTemplates(loaded);
        setPatterns((current) => current.map((row) => row.templateId === "" && loaded[0] !== undefined
          ? { ...row, templateId: loaded[0].id } : row));
      }
      const results = [assignmentResult, personalResult, ...(canManage ? [templateResult] : [])];
      const failures = results.filter((result) => result.status === "rejected");
      setStatus(failures.length === results.length
        ? { tone: "error", message: "Schedule data could not be loaded." }
        : failures.length > 0
          ? { tone: "error", message: "Some schedule data could not be loaded. Refresh to retry." }
          : idleState);
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Schedule data could not be loaded." });
    }
  }

  useEffect(() => {
    const handle = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint]);

  function updatePattern(id: number, update: Partial<SchedulePatternRow>) {
    setPatterns((current) => current.map((row) => row.id === id ? { ...row, ...update } : row));
  }

  function chooseEmployee(row: SchedulePatternRow, employeeLocationId: string) {
    const employee = employees.find((item) => String(item.id) === employeeLocationId);
    updatePattern(row.id, {
      employeeLocationId,
      subjectMembershipId: typeof employee?.membership_id === "string" ? employee.membership_id : "",
      employeeLabel: typeof employee?.label === "string" ? employee.label : ""
    });
  }

  function addPattern() {
    const row = blankPattern(nextPatternId.current);
    nextPatternId.current += 1;
    setPatterns((current) => [...current, { ...row, templateId: templates[0]?.id ?? "" }]);
  }

  function removePattern(id: number) {
    setPatterns((current) => current.length === 1 ? current : current.filter((row) => row.id !== id));
  }

  function toggleEveryDay(row: SchedulePatternRow, checked: boolean) {
    updatePattern(row.id, { weekdays: checked ? [...scheduleWeekdays] : [] });
  }

  function toggleWeekday(row: SchedulePatternRow, day: number, checked: boolean) {
    updatePattern(row.id, {
      weekdays: checked
        ? [...new Set([...row.weekdays, day])].sort((left, right) => left - right)
        : row.weekdays.filter((item) => item !== day)
    });
  }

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
      const option: TemplateOption = {
        id: String(result.id ?? ""),
        name: String(form.get("name") ?? "").trim(),
        localStart: String(form.get("local_start") ?? ""),
        localEnd: String(form.get("local_end") ?? ""),
        endDayOffset: Number(form.get("end_day_offset") ?? 0),
        graceBefore: Number(form.get("grace_before_minutes") ?? 30),
        graceAfter: Number(form.get("grace_after_minutes") ?? 60)
      };
      setTemplates((current) => [...current.filter((item) => item.id !== option.id), option]);
      setPatterns((current) => current.map((row, index) => index === 0 && row.templateId === ""
        ? { ...row, templateId: option.id } : row));
      setStatus({ tone: "success", message: `Shift template accepted. Template ${shortId(result.id)} is ready for a draft.` });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Template was not saved." });
    } finally {
      setBusy(false);
    }
  }

  async function createDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const issue = validateSchedulePatterns(patterns, templates);
    if (issue !== null) return setStatus({ tone: "error", message: issue });
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(`${endpoint}/schedules`, "POST", {
        from_date: String(form.get("from_date") ?? ""),
        through_date: String(form.get("through_date") ?? ""),
        timezone: String(form.get("timezone") ?? timezone),
        assignments: scheduleDraftAssignments(patterns)
      }, idempotencyKey("schedule-draft"));
      const summaryPatterns = patterns.map((row): DraftPatternSummary => ({
        employeeLabel: row.employeeLabel,
        template: templates.find((item) => item.id === row.templateId) as TemplateOption,
        weekdays: [...row.weekdays]
      }));
      setDraft(result);
      setDraftSummary({
        patterns: summaryPatterns,
        fromDate: String(form.get("from_date") ?? ""),
        throughDate: String(form.get("through_date") ?? "")
      });
      setStatus({ tone: "success", message: `Schedule draft ${shortId(result.id)} created with ${patterns.length} employee patterns.` });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Draft was not created. Your employee patterns were retained." });
    } finally {
      setBusy(false);
    }
  }

  async function publishDraft() {
    if (draft === null || draft.state === "published") return;
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(`${endpoint}/schedules/${String(draft.id)}/publish`, "POST", {
        expected_version: Number(draft.version)
      }, idempotencyKey("schedule-publish"));
      setDraft(result);
      await load();
      setStatus({ tone: "success", message: "Schedule published. Assignment list refreshed." });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Schedule was not published." });
    } finally {
      setBusy(false);
    }
  }

  const draftAssignments = Array.isArray(draft?.assignments)
    ? draft.assignments.filter((item): item is ApiRecord => item !== null && typeof item === "object") : [];

  return (
    <div className="module-stack">
      <section className="module-hero" aria-labelledby="schedule-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="schedule-heading">Schedules And Access Windows</h1>
        <p>Published shifts drive live access windows. These screens show assignments and schedule setup without claiming physical attendance.</p>
      </section>
      <Notice state={status} />
      {!canManage ? <p className="module-message module-message--idle">Schedule setup permission missing. Your published personal schedule remains available below.</p> : null}

      {canManage ? <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void createTemplate(event)}>
          <h2>Shift Template</h2>
          <Field label="Name"><input name="name" placeholder="Opening" required /></Field>
          <Field label="Local start"><input name="local_start" type="time" defaultValue="08:00" required /></Field>
          <Field label="Local end"><input name="local_end" type="time" defaultValue="16:00" required /></Field>
          <Field label="End day offset"><select name="end_day_offset"><option value="0">Same day</option><option value="1">Next day</option></select></Field>
          <Field label="Grace before minutes"><input name="grace_before_minutes" inputMode="numeric" defaultValue="30" required /></Field>
          <Field label="Grace after minutes"><input name="grace_after_minutes" inputMode="numeric" defaultValue="60" required /></Field>
          <button className="module-button" disabled={busy} type="submit">Save Template</button>
          <p className="field-note">Templates are immutable in the current scheduling backend. Rename, archive, and delete are not available.</p>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void createDraft(event)}>
          <h2>Schedule Draft</h2>
          <DiscoveryControls controller={employeeDiscovery} label="Search employees" />
          <div className="record-list">
            {patterns.map((row, index) => {
              const employeeStillListed = employees.some((item) => String(item.id) === row.employeeLocationId);
              const everyDay = row.weekdays.length === scheduleWeekdays.length;
              return <fieldset className="module-card module-form" key={row.id}>
                <legend>Employee Pattern {index + 1}</legend>
                <Field label="Employee">
                  <select value={row.employeeLocationId} onChange={(event) => chooseEmployee(row, event.target.value)}>
                    <option value="">Choose an employee</option>
                    {row.employeeLocationId !== "" && !employeeStillListed
                      ? <option value={row.employeeLocationId}>{row.employeeLabel}</option> : null}
                    {employees.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.label)}</option>)}
                  </select>
                </Field>
                <Field label="Shift template">
                  <select value={row.templateId} onChange={(event) => updatePattern(row.id, { templateId: event.target.value })}>
                    <option value="">Create or choose a template</option>
                    {templates.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.localStart}–{item.localEnd}{item.endDayOffset === 1 ? " next day" : ""}</option>)}
                  </select>
                </Field>
                <fieldset className="module-form"><legend>Recurring weekdays</legend>
                  <label className="toggle-field"><input type="checkbox" checked={everyDay} onChange={(event) => toggleEveryDay(row, event.target.checked)} /><span>Every day</span></label>
                  {weekdayLabels.map((label, weekdayIndex) => <label className="toggle-field" key={label}><input type="checkbox" checked={row.weekdays.includes(weekdayIndex + 1)} onChange={(event) => toggleWeekday(row, weekdayIndex + 1, event.target.checked)} /><span>{label}</span></label>)}
                </fieldset>
                <button className="module-button module-button--secondary" disabled={busy || patterns.length === 1} type="button" onClick={() => removePattern(row.id)}>Remove Pattern</button>
              </fieldset>;
            })}
          </div>
          <button className="module-button module-button--secondary" disabled={busy} type="button" onClick={addPattern}>Add Employee/Pattern</button>
          <Field label="From date"><input name="from_date" type="date" defaultValue={today()} required /></Field>
          <Field label="Through date"><input name="through_date" type="date" defaultValue={today()} required /></Field>
          <Field label="Timezone"><input name="timezone" value={timezone} readOnly /></Field>
          <p className="module-message module-message--idle">Publishing replaces the current published schedule for this location. Include every employee pattern that should remain active.</p>
          <button className="module-button" disabled={busy} type="submit">Create Draft</button>
          <button className="module-button module-button--secondary" disabled={busy || draft === null || draft.state === "published"} type="button" onClick={() => void publishDraft()}>{draft?.state === "published" ? "Published" : "Publish Current Draft"}</button>
        </form>
      </div> : null}

      {draft !== null && draftSummary !== null ? <section className="module-card">
        <div className="section-heading-row"><div><p className="module-eyebrow">Draft review</p><h2>{draft.state === "published" ? "Published Schedule" : "Schedule Remains Draft"}</h2></div><span className={`status-pill ${draft.state === "published" ? "status-pill--ok" : ""}`}>{String(draft.state)}</span></div>
        <dl className="detail-grid"><div><dt>Location</dt><dd>{locationName}</dd></div><div><dt>Local dates</dt><dd>{draftSummary.fromDate} through {draftSummary.throughDate}</dd></div><div><dt>Timezone</dt><dd>{timezone}</dd></div><div><dt>Employee patterns</dt><dd>{draftSummary.patterns.length}</dd></div></dl>
        <div className="record-list">{draftSummary.patterns.map((pattern, index) => <div className="record-row record-row--static" key={`${pattern.employeeLabel}-${pattern.template.id}-${index}`}><span><strong>Pattern {index + 1} · {pattern.employeeLabel}</strong><small>{pattern.template.name}: {pattern.template.localStart} to {pattern.template.localEnd}{pattern.template.endDayOffset === 1 ? " next day" : ""} · {pattern.weekdays.map((day) => weekdayLabels[day - 1]).join(", ")}</small></span><span>{pattern.template.graceBefore}/{pattern.template.graceAfter} min grace</span></div>)}</div>
        {draft.state !== "published" ? <>
          <p className="module-message module-message--idle">This draft is not active authorization. Review it, then publish explicitly.</p>
          <p className="field-note">Existing draft patterns cannot be edited by the current backend. If this draft is incorrect, update the builder rows and create a replacement before publication.</p>
        </> : <div className="record-list">{draftAssignments.map((item) => <div className="record-row record-row--static" key={String(item.id)}><span><strong>{String(item.local_date ?? "Resolved shift")}</strong><small>{displayDateTime(item.starts_at)} to {displayDateTime(item.ends_at)} · {String(item.timezone ?? timezone)}</small></span><span>Published</span></div>)}</div>}
      </section> : null}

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
