"use client";
import { KeptForm } from "../form-session";
import { editedWorkInstant, workInstantInput } from "../../lib/work-record-edit";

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
  apiGet, apiSend, ApiRequestError, idleState, idempotencyKey, shortId, today,
  type ApiRecord, type ApiState, type PageResult
} from "../module-client-utils";
import { DiscoveryControls, useDiscovery } from "../discovery-client";
import { CoverageTab } from './coverage-tab';
import { SetupTab } from './setup-tab';
import './schedule.css';
import { ShiftCalendar } from './shift-calendar';
import { localDate } from '../../lib/employee-presentation';
import { authorityLost } from '../use-authorized-read';
import {
  locationLocalDateTimeToInstant
} from "../../lib/location-local-time";

interface ScheduleClientProps {
  readonly initialDate?: string;
  /** Owner, 18 Dec 2026: which tab a manager's Schedule opens on. */
  readonly initialTab?: 'calendar' | 'coverage' | 'setup';
  readonly managerPresentation?: boolean;
  /** Owner or partner (not support): sees and removes shifts outside the calendar. */
  readonly canCleanSchedule?: boolean;
  /** The retired weekday-pattern template builder; reachable only with ?builder=legacy. */
  readonly showLegacyBuilder?: boolean;
  readonly locationId: string;
  readonly locationName: string;
  readonly timezone: string;
  readonly canViewLocation: boolean;
  readonly canBuildSchedule: boolean;
  readonly canPublishSchedule: boolean;
  readonly canOverrideAssignment: boolean;
  readonly canGrantCoverage: boolean;
  readonly canViewCoverage: boolean;
  readonly canRevokeCoverage: boolean;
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

type ReplacementImpactReview = {
  readonly reviewReceiptId: string;
  readonly reviewExpiresAt: string;
  readonly publishedScheduleId: string | null;
  readonly publishedScheduleVersion: number | null;
  readonly draftScheduleId: string;
  readonly draftScheduleVersion: number;
  readonly impacts: readonly ApiRecord[];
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
  readonly detailUnavailable?: true;
  readonly assignments: readonly ApiRecord[];
  readonly baseline: ScheduleBaseline;
  readonly rows: readonly SchedulePatternRow[];
  readonly scheduleTemplates: readonly TemplateOption[];
  readonly fromDate: string;
  readonly throughDate: string;
  readonly employees: readonly ApiRecord[];
};

const weekdayLabels = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
const coveragePresets = {
  "operations-view": { label: "View Operations", actions: ["view"], fields: ["operations.*"] },
  "operations-entry": { label: "View And Create Operations", actions: ["view", "create"], fields: ["operations.*"] },
  "operations-correction": {
    label: "View, Create, Correct And Cancel Operations",
    actions: ["view", "create", "edit", "cancel"], fields: ["operations.*"]
  }
} as const;

function displayInTimezone(value: unknown, timezone: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short"
  }).format(new Date(value));
}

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

export function ScheduleClient({
  initialDate = "", initialTab = "calendar", managerPresentation = false, showLegacyBuilder = false, canCleanSchedule = false,
  locationId, locationName, timezone, canViewLocation, canBuildSchedule, canPublishSchedule,
  canOverrideAssignment, canGrantCoverage, canViewCoverage, canRevokeCoverage
}: ScheduleClientProps) {
  const [assignments, setAssignments] = useState<readonly ApiRecord[]>([]);
  const [denied, setDenied] = useState(false);
  const [panel, setPanel] = useState<'calendar' | 'coverage' | 'setup' | 'change'>(initialTab);
  // Owner, 18 Dec 2026: Calendar, Coverage and Setup tabs; the tab is kept in the address so a refresh stays on it.
  function openTab(next: 'calendar' | 'coverage' | 'setup' | 'change') {
    setPanel(next);
    if (next !== 'change' && typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (next === 'calendar') url.searchParams.delete('tab'); else url.searchParams.set('tab', next);
      window.history.replaceState(window.history.state, '', url);
    }
  }
  const [detailUnavailable, setDetailUnavailable] = useState(false);
  const loadEpoch = useRef(0);
  const [calendarKey, setCalendarKey] = useState(0);
  const [personal, setPersonal] = useState<readonly ApiRecord[]>([]);
  const [coverage, setCoverage] = useState<readonly ApiRecord[]>([]);
  const [personalCoverage, setPersonalCoverage] = useState<readonly ApiRecord[]>([]);
  const [templates, setTemplates] = useState<readonly TemplateOption[]>([]);
  const [patterns, setPatterns] = useState<readonly SchedulePatternRow[]>(() => [blankPattern(1)]);
  const [draft, setDraft] = useState<ApiRecord | null>(null);
  const [draftSummary, setDraftSummary] = useState<DraftSummary | null>(null);
  const [baseline, setBaseline] = useState<ScheduleBaseline>({ scheduleId: null, version: null, fromDate: null, throughDate: null });
  const [baselinePatterns, setBaselinePatterns] = useState<readonly SchedulePatternRow[]>([]);
  const [fromDate, setFromDate] = useState(today(timezone));
  const [throughDate, setThroughDate] = useState(today(timezone));
  const [replacementReview, setReplacementReview] = useState<ReturnType<typeof scheduleReplacementCounts> | null>(null);
  const [removalsConfirmed, setRemovalsConfirmed] = useState(false);
  const [assignmentProgress, setAssignmentProgress] = useState("");
  const [draftBaselineKey, setDraftBaselineKey] = useState<string | null>(null);
  const [replacementImpact, setReplacementImpact] = useState<ReplacementImpactReview | null>(null);
  const [replacementImpactAcknowledged, setReplacementImpactAcknowledged] = useState(false);
  const [employeeCatalog, setEmployeeCatalog] = useState<readonly ApiRecord[]>([]);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const [overrideTarget, setOverrideTarget] = useState<ApiRecord | null>(null);
  const [overrideEmployee, setOverrideEmployee] = useState("");
  const [overrideStart, setOverrideStart] = useState("");
  const [overrideEnd, setOverrideEnd] = useState("");
  const [overrideNote, setOverrideNote] = useState("");
  const [overrideReviewed, setOverrideReviewed] = useState(false);
  const [overrideRecoveryDate, setOverrideRecoveryDate] = useState<string | null>(null);
  const [coverageEmployee, setCoverageEmployee] = useState("");
  const [coverageStart, setCoverageStart] = useState("");
  const [coverageEnd, setCoverageEnd] = useState("");
  const [coveragePreset, setCoveragePreset] = useState("operations-entry");
  const [coveragePurpose, setCoveragePurpose] = useState("");
  const [coverageReviewed, setCoverageReviewed] = useState(false);
  const [coverageFilter, setCoverageFilter] = useState("all");
  const [revokeTarget, setRevokeTarget] = useState<ApiRecord | null>(null);
  const [revokeReason, setRevokeReason] = useState("");
  const nextPatternId = useRef(2);
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);
  const employeeDiscovery = useDiscovery(`${endpoint}/discovery`, "schedule_person");
  const employees = useMemo(() => [...new Map([...employeeCatalog, ...employeeDiscovery.items]
    .map((item) => [String(item.membership_id ?? item.id ?? ""), item])).values()],
  [employeeCatalog, employeeDiscovery.items]);
  const needsEmployees = canBuildSchedule || canOverrideAssignment || canGrantCoverage;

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
    const loadedEmployeePage = needsEmployees ? await loadAllCursorPages<ApiRecord>({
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
    if (!canBuildSchedule || scheduleId === null) {
      return {
        assignments: loaded.items, baseline: nextBaseline, rows: [], scheduleTemplates: [],
        fromDate: snapshotFrom ?? today(timezone), throughDate: snapshotThrough ?? today(timezone),
        employees: loadedEmployees.items
      };
    }
    let schedule: ApiRecord;
    try {
      schedule = await apiGet<ApiRecord>(`${endpoint}/schedules/${scheduleId}`);
    } catch (error) {
      if (!(error instanceof ApiRequestError) || error.status !== 404) throw error;
      // Older publications can expose assignments without a builder projection.
      // Confirm current assignment authority before retaining any readable data.
      const current = await apiGet<AssignmentPage>(`${endpoint}/assignments?limit=1`);
      if (JSON.stringify(current.snapshot) !== JSON.stringify(snapshot)) {
        throw new Error("The published schedule changed. Refresh before editing.");
      }
      return {
        detailUnavailable: true, assignments: loaded.items, baseline: nextBaseline,
        rows: [], scheduleTemplates: [], employees: loadedEmployees.items,
        fromDate: snapshotFrom ?? today(timezone), throughDate: snapshotThrough ?? today(timezone)
      };
    }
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
      fromDate: String(schedule.from_date ?? snapshotFrom ?? today(timezone)),
      throughDate: String(schedule.through_date ?? snapshotThrough ?? today(timezone)),
      employees: loadedEmployees.items
    };
  }

  async function load() {
    const epoch = ++loadEpoch.current;
    try {
      const [baselineResult, personalResult, templateResult, coverageResult, personalCoverageResult] = await Promise.allSettled([
        readPublishedBaseline(),
        apiGet<PageResult>("/api/v1/me/schedule?limit=100"),
        canBuildSchedule ? loadAllCursorPages<ApiRecord>({
          fetchPage: (cursor) => {
            const parameters = new URLSearchParams({ limit: "100" });
            if (cursor !== null) parameters.set("cursor", cursor);
            return apiGet<PageResult>(`${endpoint}/shift-templates?${parameters.toString()}`);
          }
        }) : Promise.resolve({ items: [], pages: 0 }),
        canViewCoverage ? loadAllCursorPages<ApiRecord>({
          fetchPage: (cursor) => {
            const parameters = new URLSearchParams({ limit: "100", status: coverageFilter });
            if (cursor !== null) parameters.set("cursor", cursor);
            return apiGet<PageResult>(`${endpoint}/coverage-grants?${parameters.toString()}`);
          }
        }) : Promise.resolve({ items: [], pages: 0 }),
        loadAllCursorPages<ApiRecord>({
          fetchPage: (cursor) => {
            const parameters = new URLSearchParams({ limit: "100" });
            if (cursor !== null) parameters.set("cursor", cursor);
            return apiGet<PageResult>(`/api/v1/me/coverage-grants?${parameters.toString()}`);
          }
        })
      ]);
      if (epoch !== loadEpoch.current) return;
      if ([baselineResult, ...(canBuildSchedule ? [templateResult] : []), ...(canViewCoverage ? [coverageResult] : [])].some(result => result.status === 'rejected' && authorityLost(result.reason))) {
        setDenied(true); loadEpoch.current++; setAssignments([]); setEmployeeCatalog([]); setPersonal([]); setCoverage([]); setPersonalCoverage([]); setDraft(null); setDraftSummary(null); setPatterns([blankPattern(1)]); setTemplates([]);
        return;
      }
      if (baselineResult.status === "fulfilled") {
        setDetailUnavailable(baselineResult.value.detailUnavailable === true);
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
      if (coverageResult.status === "fulfilled") setCoverage(coverageResult.value.items ?? []);
      if (personalCoverageResult.status === "fulfilled") setPersonalCoverage(personalCoverageResult.value.items ?? []);
      const results = [baselineResult, personalResult, personalCoverageResult,
        ...(canBuildSchedule ? [templateResult] : []), ...(canViewCoverage ? [coverageResult] : [])];
      const failures = results.filter((result) => result.status === "rejected");
      setStatus(failures.length === results.length
        ? { tone: "error", message: "Schedule data could not be loaded." }
        : failures.length > 0
          ? { tone: "error", message: "Some schedule data could not be loaded. Refresh to retry." }
          : idleState);
    } catch (error) {
      if (authorityLost(error)) { setDenied(true); loadEpoch.current++; }
      if (epoch !== loadEpoch.current) return;
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Schedule data could not be loaded." });
    }
  }

  useEffect(() => {
    const handle = window.setTimeout(() => { void load(); }, 0);
    const epoch = loadEpoch;
    return () => { window.clearTimeout(handle); epoch.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint, coverageFilter]);

  useEffect(() => {
    const handle = window.setTimeout(() => {
      setReplacementReview(null);
      setRemovalsConfirmed(false);
      setDraft(null);
      setDraftSummary(null);
      setDraftBaselineKey(null);
      setReplacementImpact(null);
      setReplacementImpactAcknowledged(false);
    }, 0);
    return () => window.clearTimeout(handle);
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
    setDraft(null);
    setDraftSummary(null);
    setDraftBaselineKey(null);
    setReplacementImpact(null);
    setReplacementImpactAcknowledged(false);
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
    setRemovalsConfirmed(false);
    setDraft(null);
    setDraftSummary(null);
    setDraftBaselineKey(null);
    setReplacementImpact(null);
    setReplacementImpactAcknowledged(false);
  }

  function removePattern(id: number) {
    setPatterns((current) => current.length === 1 ? current : current.filter((row) => row.id !== id));
    setReplacementReview(null);
    setRemovalsConfirmed(false);
    setDraft(null);
    setDraftSummary(null);
    setDraftBaselineKey(null);
    setReplacementImpact(null);
    setReplacementImpactAcknowledged(false);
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
      if (authorityLost(error)) { setDenied(true); loadEpoch.current++; }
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
      const impact = await apiGet<ReplacementImpactReview>(
        `${endpoint}/schedules/${String(result.id)}/replacement-impact`
      );
      setReplacementImpact(impact);
      setReplacementImpactAcknowledged(false);
      setStatus({
        tone: "success",
        message: impact.impacts.length === 0
          ? `Schedule draft ${shortId(result.id)} created with ${patterns.length} employee patterns. No effective dated override is in the replacement range.`
          : `Schedule draft ${shortId(result.id)} created. Review ${impact.impacts.length} affected dated override${impact.impacts.length === 1 ? "" : "s"} before publication.`
      });
    } catch (error) {
      if (authorityLost(error)) { setDenied(true); loadEpoch.current++; }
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
        setAssignments(refreshed.assignments);
        setBaseline(refreshed.baseline);
        setBaselinePatterns(refreshed.rows);
        setEmployeeCatalog(refreshed.employees);
        setReplacementImpact(null);
        setReplacementImpactAcknowledged(false);
        setStatus({ tone: "error", message: "The published schedule changed after this draft was created. Publication was stopped; review and build a new replacement." });
        return;
      }
      if (replacementImpact === null ||
          (replacementImpact.impacts.length > 0 && !replacementImpactAcknowledged)) {
        setStatus({ tone: "error", message: "Review the current dated override impact before publication." });
        return;
      }
      const result = await apiSend<ApiRecord>(`${endpoint}/schedules/${String(draft.id)}/publish`, "POST", {
        expected_version: Number(draft.version),
        review_receipt_id: replacementImpact.reviewReceiptId
      }, idempotencyKey("schedule-publish"));
      setDraft(result);
      await load();
      setStatus({ tone: "success", message: "Schedule published. Assignment list refreshed." });
    } catch (error) {
      if (authorityLost(error)) { setDenied(true); loadEpoch.current++; }
      setReplacementImpact(null);
      setReplacementImpactAcknowledged(false);
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Schedule was not published." });
    } finally {
      setBusy(false);
    }
  }

  async function refreshPublicationReview() {
    if (draft === null || draft.state === "published") return;
    setBusy(true);
    try {
      const impact = await apiGet<ReplacementImpactReview>(
        `${endpoint}/schedules/${String(draft.id)}/replacement-impact`
      );
      setReplacementImpact(impact);
      setReplacementImpactAcknowledged(false);
      setStatus({
        tone: "idle",
        message: impact.impacts.length === 0
          ? "Publication review refreshed. No effective dated override is in the replacement range."
          : "Publication review refreshed. Acknowledge the current before/after results before publishing."
      });
    } catch (error) {
      if (authorityLost(error)) { setDenied(true); loadEpoch.current++; }
      setReplacementImpact(null);
      setReplacementImpactAcknowledged(false);
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Publication review could not be refreshed." });
    } finally {
      setBusy(false);
    }
  }

  function beginOverride(item: ApiRecord) {
    setOverrideTarget(item);
    if (overrideRecoveryDate !== null) {
      setOverrideRecoveryDate(null);
      setOverrideReviewed(false);
      setStatus({ tone: "idle", message: "Current assignment selected. Your proposed employee, interval, and note were retained; review the new before/after state." });
      return;
    }
    setOverrideEmployee(String(item.subject_membership_id ?? ""));
    setOverrideStart(workInstantInput(item.starts_at, timezone));
    setOverrideEnd(workInstantInput(item.ends_at, timezone));
    setOverrideNote("");
    setOverrideReviewed(false);
  }

  function localInterval(startValue: string, endValue: string) {
    const start = locationLocalDateTimeToInstant(startValue, timezone);
    const end = locationLocalDateTimeToInstant(endValue, timezone);
    if (!start.ok || !end.ok) {
      const reason = !start.ok ? start.reason : !end.ok ? end.reason : "malformed";
      throw new Error(reason === "ambiguous"
        ? "That local time occurs twice because of daylight saving time. Choose an unambiguous time."
        : reason === "nonexistent"
          ? "That local time does not exist because of daylight saving time. Choose another time."
          : "Enter valid local date and time values for this location.");
    }
    if (Date.parse(end.instant) <= Date.parse(start.instant)) {
      throw new Error("End must be after start; overnight intervals must use the next local date.");
    }
    return { start: start.instant, end: end.instant };
  }

  async function saveOverride() {
    if (overrideTarget === null || baseline.scheduleId === null || baseline.version === null) return;
    if (!overrideReviewed) {
      setStatus({ tone: "error", message: "Review the before and after shift details before confirming." });
      return;
    }
    setBusy(true);
    try {
      if (overrideEmployee === "" || overrideNote.trim() === "") throw new Error("Choose an employee and enter an explanatory note.");
      const interval = { start: editedWorkInstant(overrideStart, overrideTarget.starts_at, timezone),
        end: editedWorkInstant(overrideEnd, overrideTarget.ends_at, timezone) };
      if (Date.parse(interval.end) <= Date.parse(interval.start)) throw new Error('End must be after start; overnight intervals must use the next local date.');
      await apiSend(`${endpoint}/schedules/${baseline.scheduleId}/overrides`, "POST", {
        expected_version: baseline.version,
        assignment_id: String(overrideTarget.id ?? ""),
        starts_at: interval.start,
        ends_at: interval.end,
        subject_membership_id: overrideEmployee,
        notes: overrideNote.trim()
      }, idempotencyKey("schedule-override"));
      await load();
      setOverrideTarget(null);
      setOverrideReviewed(false);
      openTab('calendar');
      setStatus({ tone: "success", message: "This shift was changed by someone else, so the schedule was reloaded." });
    } catch (error) {
      if (authorityLost(error)) { setDenied(true); loadEpoch.current++; }
      const stale = error instanceof ApiRequestError && error.status === 409;
      if (stale) setOverrideRecoveryDate(String(overrideTarget.local_date ?? ""));
      setStatus({
        tone: "error",
        message: stale
          ? "The schedule changed concurrently. Your proposed employee, times, and note are retained; refresh the assignment list and review again."
          : error instanceof Error ? error.message : "The shift was not changed."
      });
    } finally {
      setBusy(false);
    }
  }

  async function refreshOverrideBaseline() {
    setBusy(true);
    try {
      const refreshed = await readPublishedBaseline();
      setAssignments(refreshed.assignments);
      setBaseline(refreshed.baseline);
      setEmployeeCatalog(refreshed.employees);
      setOverrideReviewed(false);
      const recoveryDate = overrideRecoveryDate ?? String(overrideTarget?.local_date ?? "");
      setOverrideTarget(null);
      setOverrideRecoveryDate(recoveryDate);
      const eligible = refreshed.assignments.filter((item) => String(item.local_date ?? "") === recoveryDate);
      setStatus({
        tone: eligible.length === 0 ? "error" : "idle",
        message: eligible.length === 0
          ? "The original date no longer has an eligible current assignment. The proposal was not applied; choose another date by starting a new change."
          : "The schedule was reloaded. Reselect the current assignment on the original date; your proposed employee, interval, and note are retained."
      });
    } catch (error) {
      if (authorityLost(error)) { setDenied(true); loadEpoch.current++; }
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "The schedule could not be refreshed." });
    } finally {
      setBusy(false);
    }
  }

  async function saveCoverage() {
    if (!coverageReviewed) {
      setStatus({ tone: "error", message: "Review the employee, location, interval, and granted scope before confirming." });
      return;
    }
    setBusy(true);
    try {
      const interval = localInterval(coverageStart, coverageEnd);
      const preset = coveragePresets[coveragePreset as keyof typeof coveragePresets];
      if (preset === undefined || coveragePurpose.trim() === "") throw new Error("Choose a supported scope and enter a purpose.");
      await apiSend(`${endpoint}/coverage-grants`, "POST", {
        subject_membership_id: coverageEmployee,
        starts_at: interval.start,
        ends_at: interval.end,
        actions: preset.actions,
        fields: preset.fields,
        notes: coveragePurpose.trim()
      }, idempotencyKey("temporary-coverage"));
      setCoverageReviewed(false);
      setCoveragePurpose("");
      await load();
      setStatus({ tone: "success", message: "Temporary coverage was granted and persisted." });
    } catch (error) {
      if (authorityLost(error)) { setDenied(true); loadEpoch.current++; }
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Temporary coverage was not granted." });
    } finally {
      setBusy(false);
    }
  }

  async function revokeCoverage() {
    if (revokeTarget === null || revokeReason.trim() === "") {
      setStatus({ tone: "error", message: "Enter a human-readable revocation reason." });
      return;
    }
    setBusy(true);
    try {
      await apiSend(`${endpoint}/coverage-grants/${String(revokeTarget.id)}/revoke`, "POST", {
        expected_version: Number(revokeTarget.version), notes: revokeReason.trim()
      }, idempotencyKey("temporary-coverage-revoke"));
      setRevokeTarget(null);
      setRevokeReason("");
      await load();
      setStatus({ tone: "success", message: "The selected coverage grant was revoked. Other valid authority may still apply." });
    } catch (error) {
      if (authorityLost(error)) { setDenied(true); loadEpoch.current++; }
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Coverage was not revoked." });
    } finally {
      setBusy(false);
    }
  }

  const draftAssignments = Array.isArray(draft?.assignments)
    ? draft.assignments.filter((item): item is ApiRecord => item !== null && typeof item === "object") : [];

  if (denied) return <section className="module-card"><h1>Team schedule</h1><p role="alert">Schedule access denied or revoked. Protected assignments and actions have been cleared.</p><a href={`/schedule?location=${locationId}`}>Reload current schedule access</a></section>;
  if (managerPresentation && !canViewLocation) return <section className="module-card"><h1>Team schedule</h1><p>Team schedule view is not authorized at this location.</p><a className="text-link" href="/workspace?view=schedule">Open my personal schedule →</a></section>;
  const changeScreen = managerPresentation && panel === 'change';
  /** The older list blocks stay for employees, and for managers who open the legacy builder (?builder=legacy). */
  const legacyBlocks = !managerPresentation || (showLegacyBuilder && panel === 'calendar');
  return (
    <div className={managerPresentation ? "module-stack sched-page" : "module-stack"}>
      {managerPresentation ? <header className="sched-head">
        <div><h1 id="schedule-heading">{changeScreen ? 'Change one shift' : 'Schedule'}</h1>
          {changeScreen ? <p suppressHydrationWarning>{new Intl.DateTimeFormat('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: timezone }).format(new Date())} · {locationName}</p>
            : <p>{locationName} · {timezone.replace(/_/gu, ' ')} · a published shift opens the person&apos;s access for that time</p>}</div>
        {!changeScreen ? <nav className="sched-tabs" aria-label="Schedule sections">
          {([['calendar', 'Calendar'], ['coverage', 'Coverage'], ['setup', 'Setup']] as const).map(([id, name]) => <a key={id} href={`/schedule?location=${locationId}${id === 'calendar' ? '' : `&tab=${id}`}`}
            aria-current={panel === id ? 'page' : undefined} onClick={(event) => { event.preventDefault(); openTab(id); }}>{name}</a>)}
        </nav> : null}
      </header> : <section className="module-hero" aria-labelledby="schedule-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="schedule-heading">Schedule</h1>
        <p>{locationName} · Published shifts open each person’s access for their shift. They don’t record who was physically there.</p>
      </section>}
      {changeScreen ? <p><button type="button" className="module-button module-button--quiet" onClick={() => { openTab('calendar'); setOverrideTarget(null); setOverrideRecoveryDate(null); setOverrideReviewed(false); }}>← Back to the shift calendar</button></p> : null}
      <Notice state={status} />
      {managerPresentation && canViewLocation && panel === 'calendar' && <ShiftCalendar key={calendarKey} locationId={locationId} timezone={timezone} initialDate={initialDate || localDate(new Date(), timezone)} locationName={locationName}
        {...(canGrantCoverage ? { onCoverShift: (interval: { readonly start: string; readonly end: string }) => {
          setCoverageStart(interval.start); setCoverageEnd(interval.end); setCoverageReviewed(false); openTab('coverage');
        } } : {})}
        {...(canOverrideAssignment && !detailUnavailable ? { onChangeShift: (assignmentId: string) => {
          const item = assignments.find((entry) => String(entry.id) === assignmentId);
          openTab('change'); if (item) beginOverride(item);
        } } : {})} />}
      {managerPresentation && canViewLocation && panel === 'coverage' ? <CoverageTab locationId={locationId} timezone={timezone}
        coverage={coverage} filter={coverageFilter} onFilter={setCoverageFilter} canRevoke={canRevokeCoverage} onRevoke={(item) => { setRevokeTarget(item); setRevokeReason(''); }}
        employeeLabel={(item) => employeeDisplayLabel(item)} display={(value) => displayInTimezone(value, timezone)} onChanged={async () => { await load(); setCalendarKey(value => value + 1); }}
        revoke={revokeTarget === null ? null : <section className="sched-card" aria-label="Confirm coverage revocation">
          <h2>Remove extra help</h2>
          <p className="sched-muted">This removes only this person&apos;s extra time. Their own shifts stay.</p>
          <label className="sched-field"><span>Reason</span><textarea value={revokeReason} maxLength={4000} onChange={(event) => setRevokeReason(event.target.value)} required /></label>
          <div className="sched-wrap"><button className="sched-button" type="button" disabled={busy || revokeReason.trim() === ""} onClick={() => void revokeCoverage()}>Confirm Revocation</button>
            <button className="sched-button sched-button--secondary" type="button" disabled={busy} onClick={() => setRevokeTarget(null)}>Cancel</button></div>
        </section>}
        form={canGrantCoverage ? <aside className="sched-card" id="temporary-coverage" aria-label="Grant temporary coverage">
          <h2>Add extra help</h2>
          <p className="sched-muted">One more person for a set time. Nobody on the schedule is replaced; to take over part of someone&apos;s shift, use Split.</p>
          <DiscoveryControls controller={employeeDiscovery} label="Search authorized employees" />
          <label className="sched-field"><span>Who</span><select value={coverageEmployee} onChange={(event) => { setCoverageEmployee(event.target.value); setCoverageReviewed(false); }}>
            <option value="">Choose someone…</option>
            {employees.map((item) => <option key={String(item.membership_id)} value={String(item.membership_id)}>{employeeDisplayLabel(item)}</option>)}
          </select></label>
          <div className="sched-two">
            <label className="sched-field"><span>Starts</span><input type="datetime-local" value={coverageStart} onChange={(event) => { setCoverageStart(event.target.value); setCoverageReviewed(false); }} required /></label>
            <label className="sched-field"><span>Ends</span><input type="datetime-local" value={coverageEnd} onChange={(event) => { setCoverageEnd(event.target.value); setCoverageReviewed(false); }} required /></label>
          </div>
          <label className="sched-field"><span>What they can do</span><select value={coveragePreset} onChange={(event) => { setCoveragePreset(event.target.value); setCoverageReviewed(false); }}>
            {Object.entries(coveragePresets).map(([value, preset]) => <option key={value} value={value}>{preset.label}</option>)}
          </select></label>
          <label className="sched-field"><span>Why</span><textarea value={coveragePurpose} maxLength={4000} onChange={(event) => { setCoveragePurpose(event.target.value); setCoverageReviewed(false); }} required /></label>
          {coverageReviewed ? <div className="sched-callout" aria-label="Temporary coverage confirmation">
            <strong>Check before saving</strong><br />{employeeDisplayLabel(employees.find((item) => String(item.membership_id) === coverageEmployee) ?? {})} · {locationName} · {coverageStart.replace("T", " ")} – {coverageEnd.replace("T", " ")} · {coveragePresets[coveragePreset as keyof typeof coveragePresets]?.label}
          </div> : null}
          {coverageReviewed
            ? <button className="sched-button" type="button" disabled={busy} onClick={() => void saveCoverage()}>Add extra help</button>
            : <button className="sched-button sched-button--secondary" type="button" disabled={busy || coverageEmployee === "" || coverageStart === "" || coverageEnd === "" || coveragePurpose.trim() === ""} onClick={() => {
              try { localInterval(coverageStart, coverageEnd); setCoverageReviewed(true); setStatus(idleState); }
              catch (error) { setStatus({ tone: "error", message: error instanceof Error ? error.message : "Coverage interval is invalid." }); }
            }}>Check before saving</button>}
        </aside> : null} /> : null}
      {managerPresentation && canViewLocation && panel === 'setup' ? <SetupTab locationId={locationId} canClean={canCleanSchedule} timezone={timezone}
        initialDate={initialDate || localDate(new Date(), timezone)} onChanged={async () => { await load(); setCalendarKey(value => value + 1); }} /> : null}
      {!canBuildSchedule && !canOverrideAssignment && !canGrantCoverage
        ? <p className="module-message module-message--idle">Schedule management permission is not active. Your published shifts and temporary coverage remain available below.</p>
        : null}

      {detailUnavailable && (!managerPresentation || showLegacyBuilder) && <p className="module-message" role="status">Published assignments remain readable. Builder details are unavailable for this older publication, so replacement and shift editing are disabled. Separately authorized temporary coverage remains available.</p>}
      {canBuildSchedule && showLegacyBuilder && panel !== 'change' ? <div className="module-grid module-grid--two">
        <KeptForm kind="schedule.template" locationId={locationId} label="Shift template" className="module-card module-form" onSubmit={(event) => void createTemplate(event)}>
          <h2>Shift Template</h2>
          <Field label="Name"><input name="name" placeholder="Opening" required /></Field>
          <Field label="Local start"><input name="local_start" type="time" defaultValue="08:00" required /></Field>
          <Field label="Local end"><input name="local_end" type="time" defaultValue="16:00" required /></Field>
          <Field label="End day offset"><select name="end_day_offset"><option value="0">Same day</option><option value="1">Next day</option></select></Field>
          <Field label="Grace before minutes"><input name="grace_before_minutes" inputMode="numeric" defaultValue="30" required /></Field>
          <Field label="Grace after minutes"><input name="grace_after_minutes" inputMode="numeric" defaultValue="60" required /></Field>
          <button className="module-button" disabled={busy} type="submit">Save Template</button>
          <p className="field-note">Templates are immutable in the current scheduling backend. Rename, archive, and delete are not available.</p>
        </KeptForm>

        {!detailUnavailable && <form className="module-card module-form" onSubmit={reviewReplacement}>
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
          <Field label="From date"><input name="from_date" type="date" value={fromDate} onChange={(event) => { setFromDate(event.target.value); setReplacementReview(null); setRemovalsConfirmed(false); setDraft(null); setDraftSummary(null); setDraftBaselineKey(null); setReplacementImpact(null); setReplacementImpactAcknowledged(false); }} required /></Field>
          <Field label="Through date"><input name="through_date" type="date" value={throughDate} onChange={(event) => { setThroughDate(event.target.value); setReplacementReview(null); setRemovalsConfirmed(false); setDraft(null); setDraftSummary(null); setDraftBaselineKey(null); setReplacementImpact(null); setReplacementImpactAcknowledged(false); }} required /></Field>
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
          {replacementImpact !== null ? <section className="module-card" aria-label="Dated override impact review">
            <h3>Dated Override Impact</h3>
            {replacementImpact.impacts.length === 0
              ? <p>No effective dated overrides fall inside this replacement range.</p>
              : <>
                <p>Publication retains override history, but replaces the current schedule. Review what each affected local date will produce.</p>
                <div className="record-list">{replacementImpact.impacts.map((impact) => {
                  const proposed = Array.isArray(impact.proposedAssignments)
                    ? impact.proposedAssignments.filter((item): item is ApiRecord => item !== null && typeof item === "object") : [];
                  return <div className="record-row record-row--static" key={String(impact.overrideId)}><span>
                    <strong>{String(impact.localDate)} · {String(impact.disposition) === "effect_preserved" ? "effective result preserved" : "override superseded"}</strong>
                    <small>Effective: {employeeDisplayLabel(employees.find((item) => String(item.membership_id) === String(impact.effectiveSubjectMembershipId)) ?? { label: `Employee ${shortId(impact.effectiveSubjectMembershipId)}` })} · {displayInTimezone(impact.effectiveStartsAt, timezone)} to {displayInTimezone(impact.effectiveEndsAt, timezone)}</small>
                    <small>Replacement: {proposed.length === 0 ? "no assignment" : proposed.map((item) => `${employeeDisplayLabel(employees.find((employee) => String(employee.membership_id) === String(item.subjectMembershipId)) ?? { label: `Employee ${shortId(item.subjectMembershipId)}` })} · ${displayInTimezone(item.startsAt, timezone)} to ${displayInTimezone(item.endsAt, timezone)}`).join("; ")}</small>
                    <small>Override history is retained.</small>
                  </span></div>;
                })}</div>
                <label className="toggle-field">
                  <input type="checkbox" checked={replacementImpactAcknowledged} onChange={(event) => setReplacementImpactAcknowledged(event.target.checked)} />
                  <span>I acknowledge the dated override results shown above.</span>
                </label>
              </>}
          </section> : null}
          {canPublishSchedule && draft !== null && draft.state !== "published" ? <button className="module-button module-button--secondary" disabled={busy} type="button" onClick={() => void refreshPublicationReview()}>Refresh Publication Review</button> : null}
          {canPublishSchedule ? <button className="module-button module-button--secondary" disabled={busy || draft === null || draft.state === "published" || replacementImpact === null || (replacementImpact.impacts.length > 0 && !replacementImpactAcknowledged)} type="button" onClick={() => void publishDraft()}>{draft?.state === "published" ? "Published" : "Publish Current Draft"}</button> : null}
        </form>}
      </div> : null}

      {changeScreen && canOverrideAssignment && !detailUnavailable ? <section className="module-card module-form change-shift" aria-label="Change one published shift">
        <h2>Change an existing published shift</h2>
        <div className="change-shift__grid">
          <div className="form-field"><label htmlFor="change-assignment">Published assignment</label>
            <select id="change-assignment" value={overrideTarget === null ? "" : String(overrideTarget.id ?? "")} disabled={busy}
              onChange={(event) => { const item = assignments.find((entry) => String(entry.id) === event.target.value); if (item) beginOverride(item); else { setOverrideTarget(null); setOverrideReviewed(false); } }}>
              <option value="">{overrideRecoveryDate === null ? "Choose a published shift" : `Choose the current shift on ${overrideRecoveryDate}`}</option>
              {assignments.filter((item) => overrideRecoveryDate === null || String(item.local_date ?? "") === overrideRecoveryDate).map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.local_date ?? "")} · {displayInTimezone(item.starts_at, timezone)} to {displayInTimezone(item.ends_at, timezone)} · {employeeDisplayLabel(employees.find((entry) => String(entry.membership_id) === String(item.subject_membership_id)) ?? item)}</option>)}
            </select></div>
          <div className="form-field"><label htmlFor="change-employee">Replacement employee</label>
            <select id="change-employee" value={overrideEmployee} disabled={busy || overrideTarget === null} onChange={(event) => { setOverrideEmployee(event.target.value); setOverrideReviewed(false); }}>
              <option value="">Choose an employee</option>
              {employees.map((item) => <option key={String(item.membership_id)} value={String(item.membership_id)}>{employeeDisplayLabel(item)}</option>)}
            </select></div>
        </div>
        <Field label="Explanatory note"><textarea value={overrideNote} maxLength={4000} disabled={overrideTarget === null} onChange={(event) => { setOverrideNote(event.target.value); setOverrideReviewed(false); }} required /></Field>
        <div className="info-panel" role="note"><strong>Review the current version</strong><p>The replacement takes over the calendar spot. Existing work records keep their historical assignment references.</p></div>
        {overrideReviewed && overrideTarget !== null ? <section className="module-card" aria-label="Shift change confirmation">
          <h3>Confirm One-Shift Change</h3>
          <p><strong>Before:</strong> {displayInTimezone(overrideTarget.starts_at, timezone)} to {displayInTimezone(overrideTarget.ends_at, timezone)} · {employeeDisplayLabel(employees.find((item) => String(item.membership_id) === String(overrideTarget.subject_membership_id)) ?? overrideTarget)}</p>
          <p><strong>After:</strong> {displayInTimezone(overrideTarget.starts_at, timezone)} to {displayInTimezone(overrideTarget.ends_at, timezone)} · {employeeDisplayLabel(employees.find((item) => String(item.membership_id) === overrideEmployee) ?? {})}</p>
          <p><strong>Note:</strong> {overrideNote}</p>
          <button className="module-button" type="button" disabled={busy} onClick={() => void saveOverride()}>Confirm shift change</button>
        </section> : null}
        <div className="form-actions">
          <button className="module-button" type="button" disabled={busy || overrideTarget === null || overrideEmployee === "" || overrideNote.trim() === ""} onClick={() => setOverrideReviewed(true)}>Review shift change</button>
          <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => { openTab('calendar'); setOverrideTarget(null); setOverrideRecoveryDate(null); setOverrideReviewed(false); }}>Cancel</button>
          {overrideTarget !== null ? <button className="module-button module-button--quiet" type="button" disabled={busy} onClick={() => void refreshOverrideBaseline()}>Refresh current schedule</button> : null}
          <small className="field-note">The shift’s times stay as published; only the person changes.</small>
        </div>
      </section> : null}

      {!managerPresentation && overrideTarget !== null && canOverrideAssignment && !detailUnavailable ? <section className="module-card module-form" aria-label="Change one published shift">
        <h2>Change This Shift</h2>
        <dl className="detail-grid">
          <div><dt>Location</dt><dd>{locationName}</dd></div>
          <div><dt>Local date</dt><dd>{String(overrideTarget.local_date ?? "")}</dd></div>
          <div><dt>Timezone</dt><dd>{timezone}</dd></div>
          <div><dt>Current employee</dt><dd>{employeeDisplayLabel(employees.find((item) => String(item.membership_id) === String(overrideTarget.subject_membership_id)) ?? overrideTarget)}</dd></div>
          <div><dt>Current interval</dt><dd>{displayInTimezone(overrideTarget.starts_at, timezone)} to {displayInTimezone(overrideTarget.ends_at, timezone)}</dd></div>
        </dl>
        <Field label="Replacement employee"><select value={overrideEmployee} onChange={(event) => { setOverrideEmployee(event.target.value); setOverrideReviewed(false); }}>
          <option value="">Choose an employee</option>
          {employees.map((item) => <option key={String(item.membership_id)} value={String(item.membership_id)}>{employeeDisplayLabel(item)}</option>)}
        </select></Field>
        <Field label={`Local start · ${timezone}`}><input type="datetime-local" step="any" value={overrideStart} onChange={(event) => { setOverrideStart(event.target.value); setOverrideReviewed(false); }} required /></Field>
        <Field label={`Local end · ${timezone}`}><input type="datetime-local" step="any" value={overrideEnd} onChange={(event) => { setOverrideEnd(event.target.value); setOverrideReviewed(false); }} required /></Field>
        <Field label="Explanatory note"><textarea value={overrideNote} maxLength={4000} onChange={(event) => { setOverrideNote(event.target.value); setOverrideReviewed(false); }} required /></Field>
        <button className="module-button module-button--secondary" type="button" disabled={busy || overrideEmployee === "" || overrideNote.trim() === ""} onClick={() => setOverrideReviewed(true)}>Review Shift Change</button>
        <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => void refreshOverrideBaseline()}>Refresh Current Schedule</button>
        {overrideReviewed ? <section className="module-card" aria-label="Shift change confirmation">
          <h3>Confirm One-Shift Change</h3>
          <p><strong>Before:</strong> {displayInTimezone(overrideTarget.starts_at, timezone)} to {displayInTimezone(overrideTarget.ends_at, timezone)}</p>
          <p><strong>After:</strong> {overrideStart.replace("T", " ")} to {overrideEnd.replace("T", " ")} · {timezone}</p>
          <p><strong>Employee:</strong> {employeeDisplayLabel(employees.find((item) => String(item.membership_id) === overrideEmployee) ?? {})}</p>
          <p><strong>Note:</strong> {overrideNote}</p>
          <button className="module-button" type="button" disabled={busy} onClick={() => void saveOverride()}>Confirm Shift Change</button>
        </section> : null}
        <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => { setOverrideTarget(null); setOverrideRecoveryDate(null); }}>Cancel</button>
      </section> : null}

      {!managerPresentation && overrideRecoveryDate !== null && overrideTarget === null ? <section className="module-card" aria-label="Reselect current assignment">
        <h2>Reselect Current Assignment</h2>
        <p>The previous assignment was superseded. Select a current assignment dated <strong>{overrideRecoveryDate}</strong>. Your proposed employee, interval, and note remain unchanged until you cancel or select the replacement target.</p>
        <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => setOverrideRecoveryDate(null)}>Cancel Recovery</button>
      </section> : null}

      {canGrantCoverage && !managerPresentation ? <section id="temporary-coverage" className="module-card module-form" aria-label="Grant temporary coverage">
        <h2>Temporary Coverage</h2>
        <p className="field-note">Coverage is one separate, time-bounded authority record. Overlapping grants do not combine into broader permission, and responsibilities remain descriptive.</p>
        <DiscoveryControls controller={employeeDiscovery} label="Search authorized employees" />
        <Field label="Employee"><select value={coverageEmployee} onChange={(event) => { setCoverageEmployee(event.target.value); setCoverageReviewed(false); }}>
          <option value="">Choose an employee</option>
          {employees.map((item) => <option key={String(item.membership_id)} value={String(item.membership_id)}>{employeeDisplayLabel(item)}</option>)}
        </select></Field>
        <Field label="Location"><input value={locationName} readOnly /></Field>
        <Field label={`Local start · ${timezone}`}><input type="datetime-local" value={coverageStart} onChange={(event) => { setCoverageStart(event.target.value); setCoverageReviewed(false); }} required /></Field>
        <Field label={`Local end · ${timezone}`}><input type="datetime-local" value={coverageEnd} onChange={(event) => { setCoverageEnd(event.target.value); setCoverageReviewed(false); }} required /></Field>
        <Field label="Supported scope"><select value={coveragePreset} onChange={(event) => { setCoveragePreset(event.target.value); setCoverageReviewed(false); }}>
          {Object.entries(coveragePresets).map(([value, preset]) => <option key={value} value={value}>{preset.label}</option>)}
        </select></Field>
        <Field label="Purpose"><textarea value={coveragePurpose} maxLength={4000} onChange={(event) => { setCoveragePurpose(event.target.value); setCoverageReviewed(false); }} required /></Field>
        <button className="module-button module-button--secondary" type="button" disabled={busy || coverageEmployee === "" || coverageStart === "" || coverageEnd === "" || coveragePurpose.trim() === ""} onClick={() => {
          try { localInterval(coverageStart, coverageEnd); setCoverageReviewed(true); setStatus(idleState); }
          catch (error) { setStatus({ tone: "error", message: error instanceof Error ? error.message : "Coverage interval is invalid." }); }
        }}>Review Coverage</button>
        {coverageReviewed ? <section className="module-card" aria-label="Temporary coverage confirmation">
          <h3>Confirm Temporary Coverage</h3>
          <dl className="detail-grid">
            <div><dt>Employee</dt><dd>{employeeDisplayLabel(employees.find((item) => String(item.membership_id) === coverageEmployee) ?? {})}</dd></div>
            <div><dt>Location</dt><dd>{locationName}</dd></div>
            <div><dt>Interval</dt><dd>{coverageStart.replace("T", " ")} to {coverageEnd.replace("T", " ")} · {timezone}</dd></div>
            <div><dt>Granted actions</dt><dd>{coveragePresets[coveragePreset as keyof typeof coveragePresets]?.actions.join(", ")}</dd></div>
            <div><dt>Granted fields</dt><dd>{coveragePresets[coveragePreset as keyof typeof coveragePresets]?.fields.join(", ")}</dd></div>
            <div><dt>Purpose</dt><dd>{coveragePurpose}</dd></div>
          </dl>
          <button className="module-button" type="button" disabled={busy} onClick={() => void saveCoverage()}>Confirm Coverage Grant</button>
        </section> : null}
      </section> : null}

      {draft !== null && draftSummary !== null ? <section className="module-card">
        <div className="section-heading-row"><div><p className="module-eyebrow">Draft review</p><h2>{draft.state === "published" ? "Published Schedule" : "Schedule Remains Draft"}</h2></div><span className={`status-pill ${draft.state === "published" ? "status-pill--ok" : ""}`}>{String(draft.state)}</span></div>
        <dl className="detail-grid"><div><dt>Location</dt><dd>{locationName}</dd></div><div><dt>Local dates</dt><dd>{draftSummary.fromDate} through {draftSummary.throughDate}</dd></div><div><dt>Timezone</dt><dd>{timezone}</dd></div><div><dt>Employee patterns</dt><dd>{draftSummary.patterns.length}</dd></div></dl>
        <div className="record-list">{draftSummary.patterns.map((pattern, index) => <div className="record-row record-row--static" key={`${pattern.employeeLabel}-${pattern.template.id}-${index}`}><span><strong>Pattern {index + 1} · {pattern.employeeLabel}</strong><small>{pattern.template.name}: {pattern.template.localStart} to {pattern.template.localEnd}{pattern.template.endDayOffset === 1 ? " next day" : ""} · {pattern.weekdays.map((day) => weekdayLabels[day - 1]).join(", ")}</small></span><span>{pattern.template.graceBefore}/{pattern.template.graceAfter} min grace</span></div>)}</div>
        {draft.state !== "published" ? <>
          <p className="module-message module-message--idle">This draft is not active authorization. Review it, then publish explicitly.</p>
          <p className="field-note">Existing draft patterns cannot be edited by the current backend. If this draft is incorrect, update the builder rows and create a replacement before publication.</p>
        </> : <div className="record-list">{draftAssignments.map((item) => <div className="record-row record-row--static" key={String(item.id)}><span><strong>{String(item.local_date ?? "Resolved shift")}</strong><small>{displayInTimezone(item.starts_at, String(item.timezone ?? timezone))} to {displayInTimezone(item.ends_at, String(item.timezone ?? timezone))}</small></span><span>Published</span></div>)}</div>}
      </section> : null}

      <div className="module-grid module-grid--two">
        {legacyBlocks && <section className="record-panel">
          <h3>Own Schedule</h3>
          {personal.filter((item) => item.state === "published").length === 0 ? <p className="empty-inline">No effective published assignments.</p> : personal.filter((item) => item.state === "published").map((item) => <div className="record-row record-row--static" key={String(item.id)}><span><strong>{String(item.location_label ?? "Assignment")}</strong><small>{displayInTimezone(item.starts_at, String(item.timezone ?? timezone))} to {displayInTimezone(item.ends_at, String(item.timezone ?? timezone))}</small></span><span>published</span></div>)}
          {personal.some((item) => item.state !== "published") ? <p className="field-note">Superseded and revoked shifts remain in the authorized history API but are not shown as upcoming effective work.</p> : null}
        </section>}
        {legacyBlocks && <section id="location-assignments" className="record-panel">
          <h3>Location Assignments</h3>
          {assignments.length === 0 ? <p className="empty-inline">No published assignments.</p> : assignments.map((item) => {
            const eligibleRecoveryTarget = overrideRecoveryDate === null || String(item.local_date ?? "") === overrideRecoveryDate;
            return <div className="record-row record-row--static" key={String(item.id)}><span><strong>{String(item.local_date ?? "Assignment")}</strong><small>{displayInTimezone(item.starts_at, timezone)} to {displayInTimezone(item.ends_at, timezone)}</small></span>{canOverrideAssignment && !detailUnavailable && !managerPresentation ? <button className="module-button module-button--secondary" type="button" disabled={busy || !eligibleRecoveryTarget} onClick={() => beginOverride(item)}>{overrideRecoveryDate === null ? "Change This Shift" : eligibleRecoveryTarget ? "Reselect This Assignment" : "Different Date"}</button> : <span>{String(item.state ?? "")}</span>}</div>;
          })}
        </section>}
      </div>

      <div className="module-grid module-grid--two">
        {legacyBlocks && <section className="record-panel">
          <h3>My Temporary Coverage</h3>
          {personalCoverage.length === 0 ? <p className="empty-inline">No temporary coverage records.</p> : personalCoverage.map((item) => <div className="record-row record-row--static" key={String(item.id)}><span><strong>{String(item.location_label ?? "Coverage")}</strong><small>{displayInTimezone(item.starts_at, String(item.timezone ?? timezone))} to {displayInTimezone(item.ends_at, String(item.timezone ?? timezone))} · {Array.isArray(item.actions) ? item.actions.join(", ") : ""}</small></span><span>{String(item.status ?? "")}</span></div>)}
        </section>}
        {canViewCoverage && legacyBlocks ? <section className="record-panel">
          <div className="section-heading-row"><div><h3>Coverage Management</h3></div><label className="form-field"><span>Status</span><select value={coverageFilter} onChange={(event) => setCoverageFilter(event.target.value)}><option value="all">All</option><option value="scheduled">Scheduled</option><option value="active">Active</option><option value="expired">Expired</option><option value="revoked">Revoked</option></select></label></div>
          {coverage.length === 0 ? <p className="empty-inline">No coverage grants match this filter.</p> : coverage.map((item) => <div className="record-row" key={String(item.id)}><span><strong>{String(item.employee_label ?? "Employee")}</strong><small>{displayInTimezone(item.starts_at, String(item.timezone ?? timezone))} to {displayInTimezone(item.ends_at, String(item.timezone ?? timezone))} · {Array.isArray(item.actions) ? item.actions.join(", ") : ""} · {Array.isArray(item.fields) ? item.fields.join(", ") : ""}</small></span>{canRevokeCoverage && item.can_revoke === true ? <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => { setRevokeTarget(item); setRevokeReason(""); }}>Revoke</button> : <span>{String(item.status ?? "")}</span>}</div>)}
        </section> : null}
      </div>

      {revokeTarget !== null && !managerPresentation ? <section className="module-card module-form" aria-label="Confirm coverage revocation">
        <h2>Revoke Temporary Coverage</h2>
        <p>This revokes only this grant. Another assignment or grant may still provide authority.</p>
        <Field label="Reason"><textarea value={revokeReason} maxLength={4000} onChange={(event) => setRevokeReason(event.target.value)} required /></Field>
        <button className="module-button" type="button" disabled={busy || revokeReason.trim() === ""} onClick={() => void revokeCoverage()}>Confirm Revocation</button>
        <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => setRevokeTarget(null)}>Cancel</button>
      </section> : null}
    </div>
  );
}
