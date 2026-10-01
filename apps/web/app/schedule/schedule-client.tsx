"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  loadAllCursorPages,
  scheduleBaselineKey,
  scheduleDraftAssignments,
  scheduleReplacementCounts,
  scheduleWeekdays,
  validateSchedulePatterns,
  type ScheduleBaseline,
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

type AssignmentPage = PageResult & {
  readonly snapshot?: {
    readonly schedule_id?: unknown;
    readonly version?: unknown;
    readonly from_date?: unknown;
    readonly through_date?: unknown;
  };
};

type LoadedBaseline = {
  readonly assignments: readonly ApiRecord[];
  readonly baseline: ScheduleBaseline;
  readonly rows: readonly SchedulePatternRow[];
  readonly scheduleTemplates: readonly TemplateOption[];
  readonly fromDate: string;
  readonly throughDate: string;
  readonly employees: readonly ApiRecord[];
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
  const [baseline, setBaseline] = useState<ScheduleBaseline>({ scheduleId: null, version: null, fromDate: null, throughDate: null });
  const [baselinePatterns, setBaselinePatterns] = useState<readonly SchedulePatternRow[]>([]);
  const [fromDate, setFromDate] = useState(today());
  const [throughDate, setThroughDate] = useState(today());
  const [replacementReview, setReplacementReview] = useState<ReturnType<typeof scheduleReplacementCounts> | null>(null);
  const [removalsConfirmed, setRemovalsConfirmed] = useState(false);
  const [assignmentProgress, setAssignmentProgress] = useState("");
  const [draftBaselineKey, setDraftBaselineKey] = useState<string | null>(null);
  const [employeeCatalog, setEmployeeCatalog] = useState<readonly ApiRecord[]>([]);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const nextPatternId = useRef(2);
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);
  const employeeDiscovery = useDiscovery(`${endpoint}/discovery`, "schedule_person");
  const employees = useMemo(() => [...new Map([...employeeCatalog, ...employeeDiscovery.items]
    .map((item) => [String(item.membership_id ?? item.id ?? ""), item])).values()],
  [employeeCatalog, employeeDiscovery.items]);

  async function readPublishedBaseline(): Promise<LoadedBaseline> {
    let snapshot: AssignmentPage["snapshot"];
    setAssignmentProgress("Loading published assignments…");
    const loaded = canViewLocation ? await loadAllCursorPages<ApiRecord>({
      fetchPage: async (cursor) => {
        const parameters = new URLSearchParams({ limit: "100" });
        if (cursor !== null) parameters.set("cursor", cursor);
        const page = await apiGet<AssignmentPage>(`${endpoint}/assignments?${parameters.toString()}`);
        if (snapshot === undefined) snapshot = page.snapshot;
        else if (JSON.stringify(snapshot) !== JSON.stringify(page.snapshot)) {
          throw new Error("The published schedule changed while it was loading. Refresh and try again.");
        }
        return page;
      },
      onProgress: (count, pages) => setAssignmentProgress(`Loaded ${count} published assignments across ${pages} page${pages === 1 ? "" : "s"}.`)
    }) : { items: [], pages: 0 };
    const scheduleId = typeof snapshot?.schedule_id === "string" ? snapshot.schedule_id : null;
    const scheduleVersion = typeof snapshot?.version === "number" ? snapshot.version : null;
    const snapshotFrom = typeof snapshot?.from_date === "string" ? snapshot.from_date : null;
    const snapshotThrough = typeof snapshot?.through_date === "string" ? snapshot.through_date : null;
    const nextBaseline: ScheduleBaseline = {
      scheduleId, version: scheduleVersion, fromDate: snapshotFrom, throughDate: snapshotThrough
    };
    const loadedEmployeePage = canManage ? await loadAllCursorPages<ApiRecord>({
      fetchPage: (cursor) => {
        const parameters = new URLSearchParams({ kind: "schedule_person", limit: "25" });
        if (cursor !== null) parameters.set("cursor", cursor);
        return apiGet<PageResult>(`${endpoint}/discovery?${parameters.toString()}`);
      }
    }) : { items: [], pages: 0 };
    const loadedEmployees = {
      ...loadedEmployeePage,
      items: [...new Map(loadedEmployeePage.items.map((item) =>
        [String(item.membership_id ?? item.id ?? ""), item])).values()]
    };
    if (!canManage || scheduleId === null) {
      return {
        assignments: loaded.items, baseline: nextBaseline, rows: [], scheduleTemplates: [],
        fromDate: snapshotFrom ?? today(), throughDate: snapshotThrough ?? today(),
        employees: loadedEmployees.items
      };
    }
    const schedule = await apiGet<ApiRecord>(`${endpoint}/schedules/${scheduleId}`);
    const rawPatterns = Array.isArray(schedule.patterns)
      ? schedule.patterns.filter((item): item is ApiRecord => item !== null && typeof item === "object") : [];
    const scheduleTemplates: TemplateOption[] = [];
    const rows = rawPatterns.map((item, index): SchedulePatternRow => {
      const template = item.template !== null && typeof item.template === "object"
        ? item.template as ApiRecord : {};
      const templateId = String(item.shift_template_id ?? "");
      scheduleTemplates.push({
        id: templateId,
        name: String(template.name ?? "Existing template"),
        localStart: String(template.local_start ?? ""),
        localEnd: String(template.local_end ?? ""),
        endDayOffset: Number(template.end_day_offset ?? 0),
        graceBefore: Number(template.grace_before_seconds ?? 0) / 60,
        graceAfter: Number(template.grace_after_seconds ?? 0) / 60
      });
      const membershipId = String(item.subject_membership_id ?? "");
      const employee = loadedEmployees.items.find((candidate) => String(candidate.membership_id ?? "") === membershipId);
      return {
        id: index + 1,
        employeeLocationId: String(employee?.membership_id ?? `membership:${membershipId}`),
        subjectMembershipId: membershipId,
        employeeLabel: String(employee?.label ?? `Existing employee ${shortId(membershipId)}`),
        templateId,
        weekdays: Array.isArray(item.weekdays) ? item.weekdays.filter((day): day is number => typeof day === "number") : []
      };
    });
    return {
      assignments: loaded.items, baseline: nextBaseline, rows,
      scheduleTemplates: [...new Map(scheduleTemplates.map((item) => [item.id, item])).values()],
      fromDate: String(schedule.from_date ?? snapshotFrom ?? today()),
      throughDate: String(schedule.through_date ?? snapshotThrough ?? today()),
      employees: loadedEmployees.items
    };
  }

  async function load() {
    try {
      const [baselineResult, personalResult, templateResult] = await Promise.allSettled([
        readPublishedBaseline(),
        apiGet<PageResult>("/api/v1/me/schedule?limit=100"),
        canManage ? loadAllCursorPages<ApiRecord>({
          fetchPage: (cursor) => {
            const parameters = new URLSearchParams({ limit: "100" });
            if (cursor !== null) parameters.set("cursor", cursor);
            return apiGet<PageResult>(`${endpoint}/shift-templates?${parameters.toString()}`);
          }
        }) : Promise.resolve({ items: [], pages: 0 })
      ]);
      if (baselineResult.status === "fulfilled") {
        setAssignments(baselineResult.value.assignments);
        setBaseline(baselineResult.value.baseline);
        setBaselinePatterns(baselineResult.value.rows);
        setEmployeeCatalog(baselineResult.value.employees);
        setFromDate(baselineResult.value.fromDate);
        setThroughDate(baselineResult.value.throughDate);
        if (baselineResult.value.rows.length > 0) {
          setPatterns(baselineResult.value.rows);
          nextPatternId.current = baselineResult.value.rows.length + 1;
        }
      }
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
        const inherited = baselineResult.status === "fulfilled" ? baselineResult.value.scheduleTemplates : [];
        const merged = [...new Map([...loaded, ...inherited].map((item) => [item.id, item])).values()];
        setTemplates(merged);
        setPatterns((current) => current.map((row) => row.templateId === "" && loaded[0] !== undefined
          ? { ...row, templateId: loaded[0].id } : row));
      }
      const results = [baselineResult, personalResult, ...(canManage ? [templateResult] : [])];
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

  function employeeDisplayLabel(item: ApiRecord): string {
    const label = String(item.label ?? "Employee");
    const duplicate = employees.filter((candidate) => String(candidate.label ?? "Employee") === label).length > 1;
    return duplicate ? `${label} · ${String(item.membership_id ?? "").slice(0, 8)}` : label;
  }

  function employeeLabelFor(row: SchedulePatternRow): string {
    const employee = employees.find((item) => String(item.membership_id ?? "") === row.subjectMembershipId);
    return employee === undefined ? row.employeeLabel : employeeDisplayLabel(employee);
  }

  function updatePattern(id: number, update: Partial<SchedulePatternRow>) {
    setReplacementReview(null);
    setRemovalsConfirmed(false);
    setPatterns((current) => current.map((row) => row.id === id ? { ...row, ...update } : row));
  }

  function chooseEmployee(row: SchedulePatternRow, membershipId: string) {
    const employee = employees.find((item) => String(item.membership_id) === membershipId);
    updatePattern(row.id, {
      employeeLocationId: membershipId,
      subjectMembershipId: typeof employee?.membership_id === "string" ? employee.membership_id : "",
      employeeLabel: typeof employee?.label === "string" ? employee.label : ""
    });
  }

  function addPattern() {
    const row = blankPattern(nextPatternId.current);
    nextPatternId.current += 1;
    setPatterns((current) => [...current, { ...row, templateId: templates[0]?.id ?? "" }]);
    setReplacementReview(null);
  }

  function removePattern(id: number) {
    setPatterns((current) => current.length === 1 ? current : current.filter((row) => row.id !== id));
    setReplacementReview(null);
    setRemovalsConfirmed(false);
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

  function reviewReplacement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const issue = validateSchedulePatterns(patterns, templates);
    if (issue !== null) return setStatus({ tone: "error", message: issue });
    setReplacementReview(scheduleReplacementCounts({
      baselineRows: baselinePatterns.map((row) => ({ ...row, employeeLabel: employeeLabelFor(row) })),
      currentRows: patterns.map((row) => ({ ...row, employeeLabel: employeeLabelFor(row) })),
      baselineFromDate: baseline.fromDate, baselineThroughDate: baseline.throughDate,
      fromDate, throughDate
    }));
    setRemovalsConfirmed(false);
    setStatus({ tone: "idle", message: "Review the complete replacement summary, then confirm creation." });
  }

  async function createDraft() {
    const issue = validateSchedulePatterns(patterns, templates);
    if (issue !== null) return setStatus({ tone: "error", message: issue });
    if (replacementReview === null || (replacementReview.removed > 0 && !removalsConfirmed)) {
      return setStatus({ tone: "error", message: "Review and explicitly confirm removed employees before creating the draft." });
    }
    setBusy(true);
    try {
      const refreshed = await readPublishedBaseline();
      if (scheduleBaselineKey(refreshed.baseline) !== scheduleBaselineKey(baseline)) {
        setBaseline(refreshed.baseline);
        setAssignments(refreshed.assignments);
        setStatus({ tone: "error", message: "The published schedule changed before submission. The draft was not created; refresh and review the replacement again." });
        setReplacementReview(null);
        return;
      }
      const result = await apiSend<ApiRecord>(`${endpoint}/schedules`, "POST", {
        from_date: fromDate,
        through_date: throughDate,
        timezone,
        assignments: scheduleDraftAssignments(patterns)
      }, idempotencyKey("schedule-draft"));
      const afterSubmission = await readPublishedBaseline();
      if (scheduleBaselineKey(afterSubmission.baseline) !== scheduleBaselineKey(baseline)) {
        setBaseline(afterSubmission.baseline);
        setAssignments(afterSubmission.assignments);
        setReplacementReview(null);
        setStatus({ tone: "error", message: "The published schedule changed during submission. The new draft is blocked from publication; refresh and review a replacement against the latest schedule." });
        return;
      }
      const summaryPatterns = patterns.map((row): DraftPatternSummary => ({
        employeeLabel: employeeLabelFor(row),
        template: templates.find((item) => item.id === row.templateId) as TemplateOption,
        weekdays: [...row.weekdays]
      }));
      setDraft(result);
      setDraftSummary({
        patterns: summaryPatterns,
        fromDate,
        throughDate
      });
      setDraftBaselineKey(scheduleBaselineKey(baseline));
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
      const refreshed = await readPublishedBaseline();
      if (draftBaselineKey === null || scheduleBaselineKey(refreshed.baseline) !== draftBaselineKey) {
        setStatus({ tone: "error", message: "The published schedule changed after this draft was created. Publication was stopped; refresh and build a new replacement." });
        return;
      }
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

        <form className="module-card module-form" onSubmit={reviewReplacement}>
          <h2>Schedule Draft</h2>
          {assignmentProgress !== "" ? <p className="field-note" role="status">{assignmentProgress}</p> : null}
          <DiscoveryControls controller={employeeDiscovery} label="Search employees" />
          <div className="record-list">
            {patterns.map((row, index) => {
              const employeeStillListed = employees.some((item) =>
                String(item.membership_id) === row.employeeLocationId);
              const everyDay = row.weekdays.length === scheduleWeekdays.length;
              return <fieldset className="module-card module-form" key={row.id}>
                <legend>Employee Pattern {index + 1}</legend>
                <Field label="Employee">
                  <select value={row.employeeLocationId} onChange={(event) => chooseEmployee(row, event.target.value)}>
                    <option value="">Choose an employee</option>
                    {row.employeeLocationId !== "" && !employeeStillListed
                      ? <option value={row.employeeLocationId}>{employeeLabelFor(row)}</option> : null}
                    {employees.map((item) => <option key={String(item.membership_id)} value={String(item.membership_id)}>{employeeDisplayLabel(item)}</option>)}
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
          <Field label="From date"><input name="from_date" type="date" value={fromDate} onChange={(event) => { setFromDate(event.target.value); setReplacementReview(null); }} required /></Field>
          <Field label="Through date"><input name="through_date" type="date" value={throughDate} onChange={(event) => { setThroughDate(event.target.value); setReplacementReview(null); }} required /></Field>
          <Field label="Timezone"><input name="timezone" value={timezone} readOnly /></Field>
          <p className="module-message module-message--idle">Publishing replaces the current published schedule for this location. Include every employee pattern that should remain active.</p>
          <button className="module-button" disabled={busy} type="submit">Review Replacement</button>
          {replacementReview !== null ? <section className="module-card" aria-label="Replacement confirmation">
            <h3>Final Replacement Confirmation</h3>
            <p><strong>{fromDate} through {throughDate}</strong></p>
            <dl className="detail-grid">
              <div><dt>Retained employees</dt><dd>{replacementReview.retained}</dd></div>
              <div><dt>New employees</dt><dd>{replacementReview.added}</dd></div>
              <div><dt>Changed employees</dt><dd>{replacementReview.changed}</dd></div>
              <div><dt>Removed employees</dt><dd>{replacementReview.removed}</dd></div>
            </dl>
            {replacementReview.removed > 0 ? <label className="toggle-field">
              <input type="checkbox" checked={removalsConfirmed} onChange={(event) => setRemovalsConfirmed(event.target.checked)} />
              <span>I deliberately remove: {replacementReview.removedLabels.join(", ")}</span>
            </label> : null}
            <button className="module-button" disabled={busy || (replacementReview.removed > 0 && !removalsConfirmed)} type="button" onClick={() => void createDraft()}>Confirm And Create Draft</button>
          </section> : null}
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
