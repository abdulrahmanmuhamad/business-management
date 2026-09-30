"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { apiGet, apiSend, displayDateTime, idleState, idempotencyKey, shortId, today, toInstant, type ApiRecord, type ApiState, type PageResult } from "../module-client-utils";
import { DiscoveryControls, useDiscovery } from "../discovery-client";

interface ScheduleClientProps {
  readonly locationId: string;
  readonly locationName: string;
  readonly timezone: string;
  readonly canViewLocation: boolean;
  readonly canManage: boolean;
}

type TemplateOption={readonly id:string;readonly name:string;readonly localStart:string;readonly localEnd:string;readonly endDayOffset:number;readonly graceBefore:number;readonly graceAfter:number};
type DraftSummary={readonly employeeLabel:string;readonly template:TemplateOption;readonly weekdays:readonly number[];readonly fromDate:string;readonly throughDate:string};
const weekdayLabels=["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday","Sunday"] as const;

function Field({ label, children }: { readonly label: string; readonly children: React.ReactNode }) {
  return <label className="form-field"><span>{label}</span>{children}</label>;
}

function Notice({ state }: { readonly state: ApiState }) {
  if (state.message === "") return null;
  return <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p>;
}

export function ScheduleClient({ locationId, locationName,timezone,canViewLocation,canManage }: ScheduleClientProps) {
  const [assignments, setAssignments] = useState<readonly ApiRecord[]>([]);
  const [personal, setPersonal] = useState<readonly ApiRecord[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [templates,setTemplates]=useState<readonly TemplateOption[]>([]);
  const [weekdays,setWeekdays]=useState<readonly number[]>([1,2,3,4,5,6,7]);
  const [draft, setDraft] = useState<ApiRecord | null>(null);
  const [draftSummary,setDraftSummary]=useState<DraftSummary|null>(null);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);
  const employeeDiscovery=useDiscovery(`${endpoint}/discovery`,"schedule_person");
  const employees=employeeDiscovery.items;

  async function load() {
    try {
      const [assignmentResult,personalResult,templateResult]=await Promise.allSettled([
        canViewLocation?apiGet<PageResult>(`${endpoint}/assignments?limit=100`):Promise.resolve({items:[]}),
        apiGet<PageResult>("/api/v1/me/schedule?limit=100"),
        canManage?apiGet<PageResult>(`${endpoint}/shift-templates`):Promise.resolve({items:[]})
      ]);
      if(assignmentResult.status==="fulfilled")setAssignments(assignmentResult.value.items??[]);
      if(personalResult.status==="fulfilled")setPersonal(personalResult.value.items??[]);
      if(templateResult.status==="fulfilled"){
        const loaded=(templateResult.value.items??[]).map((item):TemplateOption=>({
          id:String(item.id??""),name:String(item.name??""),localStart:String(item.local_start??""),
          localEnd:String(item.local_end??""),endDayOffset:Number(item.end_day_offset??0),
          graceBefore:Number(item.grace_before_seconds??0)/60,graceAfter:Number(item.grace_after_seconds??0)/60
        })).filter(item=>item.id!=="");
        setTemplates(loaded);setTemplateId(current=>current||loaded[0]?.id||"");
      }
      const results=[assignmentResult,personalResult,...(canManage?[templateResult]:[])];
      const failures=results.filter(result=>result.status==="rejected");
      setStatus(failures.length===results.length?{tone:"error",message:"Schedule data could not be loaded."}:
        failures.length>0?{tone:"error",message:"Some schedule data could not be loaded. Refresh to retry."}:idleState);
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
      const option:TemplateOption={id:String(result.id??""),name:String(form.get("name")??"").trim(),
        localStart:String(form.get("local_start")??""),localEnd:String(form.get("local_end")??""),
        endDayOffset:Number(form.get("end_day_offset")??0),graceBefore:Number(form.get("grace_before_minutes")??30),
        graceAfter:Number(form.get("grace_after_minutes")??60)};
      setTemplates(current=>[...current.filter(item=>item.id!==option.id),option]);setTemplateId(option.id);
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
    const selectedTemplate=templates.find(item=>item.id===String(form.get("shift_template_id")??templateId));
    if(!subjectMembershipId||!selectedTemplate||weekdays.length===0)return setStatus({tone:"error",message:"Choose an employee, a shift template, and at least one weekday."});
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(`${endpoint}/schedules`, "POST", {
        from_date: String(form.get("from_date") ?? ""),
        through_date: String(form.get("through_date") ?? ""),
        timezone: String(form.get("timezone") ?? "America/New_York"),
        assignments: [{
          subject_membership_id: subjectMembershipId,
          shift_template_id: selectedTemplate.id,
          weekdays
        }]
      }, idempotencyKey("schedule-draft"));
      setDraft(result);
      setDraftSummary({employeeLabel:String(subject?.label??"Employee"),template:selectedTemplate,weekdays,
        fromDate:String(form.get("from_date")??""),throughDate:String(form.get("through_date")??"")});
      setStatus({ tone: "success", message: `Schedule draft ${shortId(result.id)} created.` });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Draft was not created." });
    } finally {
      setBusy(false);
    }
  }

  async function publishDraft() {
    if (draft === null || draft.state==="published") return;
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
  const everyDay=weekdays.length===7;
  function toggleWeekday(day:number,checked:boolean){setWeekdays(current=>checked?[...new Set([...current,day])].sort():current.filter(item=>item!==day));}

  return (
    <div className="module-stack">
      <section className="module-hero" aria-labelledby="schedule-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="schedule-heading">Schedules And Access Windows</h1>
        <p>Published shifts drive live access windows. These screens show assignments and schedule setup without claiming physical attendance.</p>
      </section>
      <Notice state={status} />
      {!canManage?<p className="module-message module-message--idle">Schedule setup permission missing. Your published personal schedule remains available below.</p>:null}

      {canManage?<div className="module-grid module-grid--two">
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
          <Field label="Shift template"><select name="shift_template_id" value={templateId} onChange={event=>setTemplateId(event.target.value)} required><option value="">Create or choose a template</option>{templates.map(item=><option key={item.id} value={item.id}>{item.name} · {item.localStart}–{item.localEnd}{item.endDayOffset===1?" next day":""}</option>)}</select></Field>
          <DiscoveryControls controller={employeeDiscovery} label="Search employees" />
          <Field label="Employee"><select name="employee_location_id"><option value="">Choose an employee</option>{employees.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.label)}</option>)}</select></Field>
          <Field label="From date"><input name="from_date" type="date" defaultValue={today()} /></Field>
          <Field label="Through date"><input name="through_date" type="date" defaultValue={today()} /></Field>
          <fieldset className="module-form"><legend>Recurring weekdays</legend><label className="toggle-field"><input type="checkbox" checked={everyDay} onChange={event=>setWeekdays(event.target.checked?[1,2,3,4,5,6,7]:[])}/><span>Every day</span></label>{weekdayLabels.map((label,index)=><label className="toggle-field" key={label}><input type="checkbox" checked={weekdays.includes(index+1)} onChange={event=>toggleWeekday(index+1,event.target.checked)}/><span>{label}</span></label>)}</fieldset>
          <Field label="Timezone"><input name="timezone" value={timezone} readOnly /></Field>
          <button className="module-button" disabled={busy} type="submit">Create Draft</button>
          <button className="module-button module-button--secondary" disabled={busy || draft === null||draft.state==="published"} type="button" onClick={() => void publishDraft()}>{draft?.state==="published"?"Published":"Publish Current Draft"}</button>
        </form>
      </div>:null}

      {draft&&draftSummary?<section className="module-card"><div className="section-heading-row"><div><p className="module-eyebrow">Draft review</p><h2>{draft.state==="published"?"Published Schedule":"Schedule Remains Draft"}</h2></div><span className={`status-pill ${draft.state==="published"?"status-pill--ok":""}`}>{String(draft.state)}</span></div><dl className="detail-grid"><div><dt>Employee</dt><dd>{draftSummary.employeeLabel}</dd></div><div><dt>Location</dt><dd>{locationName}</dd></div><div><dt>Local dates</dt><dd>{draftSummary.fromDate} through {draftSummary.throughDate}</dd></div><div><dt>Timezone</dt><dd>{timezone}</dd></div><div><dt>Shift</dt><dd>{draftSummary.template.localStart} to {draftSummary.template.localEnd}{draftSummary.template.endDayOffset===1?" next day":""}</dd></div><div><dt>Grace</dt><dd>{draftSummary.template.graceBefore} min before · {draftSummary.template.graceAfter} min after</dd></div><div className="detail-grid__wide"><dt>Weekdays</dt><dd>{draftSummary.weekdays.map(day=>weekdayLabels[day-1]).join(", ")}</dd></div></dl>{draft.state!=="published"?<p className="module-message module-message--idle">This draft is not active authorization. Review it, then publish explicitly.</p>:<div className="record-list">{draftAssignments.map(item=><div className="record-row record-row--static" key={String(item.id)}><span><strong>{String(item.local_date??"Resolved shift")}</strong><small>{displayDateTime(item.starts_at)} to {displayDateTime(item.ends_at)} · {String(item.timezone??timezone)}</small></span><span>Published</span></div>)}</div>}</section>:null}

      {!canManage||draft === null||draft.state==="published" ? null : (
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
