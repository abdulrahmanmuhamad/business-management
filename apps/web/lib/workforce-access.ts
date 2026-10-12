import {
  evaluateLiveLocationAccess,
  evaluateWorkCoverage,
  listPersonalSchedulePage,
  listOwnTemporaryCoverageGrants,
  type DatabasePool,
  type LiveLocationAccessDecision,
  type PersonalScheduleAssignment,
  type PersonalScheduleKeyset,
  type PersonalSchedulePage,
  type PersonalTemporaryCoveragePage,
  type TemporaryCoverageProjection,
  type TemporaryCoverageResult,
  type TemporaryCoverageAction,
  type WorkCoverageDecision
} from "@bm/database";

export interface WorkforceRoutePolicy {
  readonly action: TemporaryCoverageAction;
  readonly fields: readonly string[];
}

export interface WorkforceLiveAccessInput {
  readonly sessionId: string;
  readonly supportGrantId?: string;
  readonly locationId: string;
  /** This policy must be selected by the server route, never parsed from client authority input. */
  readonly policy: WorkforceRoutePolicy;
}

export interface WorkforceWorkCoverageInput {
  readonly sessionId: string;
  readonly locationId: string;
  readonly workStartAt: string;
  readonly workEndAt: string;
  /** This policy must be selected by the server command, never parsed from client authority input. */
  readonly policy: WorkforceRoutePolicy;
}

export interface PublicPersonalScheduleAssignment {
  readonly id: string;
  readonly version: number;
  readonly schedule_version_id: string;
  readonly subject_membership_id: string;
  readonly location_id: string;
  readonly location_label: string;
  readonly timezone: string;
  readonly local_date: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly grace_before_minutes: number;
  readonly grace_after_minutes: number;
  readonly responsibilities: readonly string[];
  readonly state: "published" | "superseded" | "revoked";
}

export interface PublicCoverageMutationReceipt {
  readonly id: string;
  readonly version: number;
  readonly status: "active" | "cancelled";
  readonly request_id: string;
}

export interface PublicTemporaryCoverage {
  readonly id: string;
  readonly version: number;
  readonly subject_membership_id: string;
  readonly employee_label?: string;
  readonly location_id: string;
  readonly location_label: string;
  readonly timezone: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly actions: readonly TemporaryCoverageAction[];
  readonly fields: readonly string[];
  readonly status: "scheduled" | "active" | "expired" | "revoked";
  readonly can_revoke?: boolean;
  readonly scope_semantics: "separate_record_no_implicit_union";
  readonly responsibility_semantics: "descriptive_labels_only";
}

export function evaluateWorkforceLiveAccess(
  pool: DatabasePool,
  input: WorkforceLiveAccessInput
): Promise<LiveLocationAccessDecision> {
  return evaluateLiveLocationAccess(pool, {
    sessionId: input.sessionId,
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId }),
    locationId: input.locationId,
    action: input.policy.action,
    fields: input.policy.fields
  });
}

export function evaluateWorkforceWorkCoverage(
  pool: DatabasePool,
  input: WorkforceWorkCoverageInput
): Promise<WorkCoverageDecision> {
  return evaluateWorkCoverage(pool, {
    sessionId: input.sessionId,
    locationId: input.locationId,
    workStartAt: input.workStartAt,
    workEndAt: input.workEndAt,
    action: input.policy.action,
    fields: input.policy.fields
  });
}

export function listWorkforcePersonalSchedulePage(
  pool: DatabasePool,
  input: { readonly sessionId: string; readonly after?: PersonalScheduleKeyset; readonly limit: number }
): Promise<PersonalSchedulePage | null> {
  return listPersonalSchedulePage(pool, input);
}

export function listWorkforcePersonalCoveragePage(
  pool: DatabasePool,
  input: { readonly sessionId: string; readonly afterId?: string; readonly limit: number }
): Promise<PersonalTemporaryCoveragePage | null> {
  return listOwnTemporaryCoverageGrants(pool, input);
}

export function projectTemporaryCoverage(item: TemporaryCoverageProjection): PublicTemporaryCoverage {
  return {
    id: item.temporaryCoverageGrantId,
    version: item.version,
    subject_membership_id: item.subjectMembershipId,
    ...(item.employeeLabel === undefined ? {} : { employee_label: item.employeeLabel }),
    location_id: item.locationId,
    location_label: item.locationLabel,
    timezone: item.timezone,
    starts_at: item.startsAt,
    ends_at: item.endsAt,
    actions: item.actions,
    fields: item.fields,
    status: item.status,
    ...(item.canRevoke === undefined ? {} : { can_revoke: item.canRevoke }),
    scope_semantics: "separate_record_no_implicit_union",
    responsibility_semantics: item.responsibilityAuthority
  };
}

export function projectCoverageMutationReceipt(
  result: TemporaryCoverageResult,
  status: PublicCoverageMutationReceipt["status"],
  requestId: string
): PublicCoverageMutationReceipt {
  return {
    id: result.temporaryCoverageGrantId,
    version: result.version,
    status,
    request_id: requestId
  };
}

export function projectPersonalScheduleAssignment(
  assignment: PersonalScheduleAssignment
): PublicPersonalScheduleAssignment {
  if (assignment.graceBeforeSeconds % 60 !== 0 || assignment.graceAfterSeconds % 60 !== 0) {
    throw new TypeError("Assignment grace cannot be represented by the public minute contract.");
  }
  return {
    id: assignment.assignmentId,
    version: assignment.version,
    schedule_version_id: assignment.scheduleVersionId,
    subject_membership_id: assignment.subjectMembershipId,
    location_id: assignment.locationId,
    location_label: assignment.locationLabel,
    timezone: assignment.timezone,
    local_date: assignment.localDate,
    starts_at: assignment.resolvedStartAt,
    ends_at: assignment.resolvedEndAt,
    grace_before_minutes: assignment.graceBeforeSeconds / 60,
    grace_after_minutes: assignment.graceAfterSeconds / 60,
    responsibilities: assignment.responsibilities,
    state: assignment.state
  };
}
