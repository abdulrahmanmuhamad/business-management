import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";

export interface ScheduleSessionContext {
  readonly sessionId: string;
  readonly supportGrantId?: string;
}

export interface ScheduleSettingsResult {
  readonly locationId: string;
  readonly version: number;
  readonly graceBeforeSeconds: number;
  readonly graceAfterSeconds: number;
}

export interface ScheduleVersionResult {
  readonly scheduleVersionId: string;
  readonly version: number;
  readonly status: "draft" | "published";
  readonly configurationSnapshotId: string;
  readonly timezone: string;
  readonly graceBeforeSeconds: number;
  readonly graceAfterSeconds: number;
}

export interface ShiftTemplateResult {
  readonly shiftTemplateId: string;
  readonly templateVersion: number;
  readonly scheduleVersion: number;
}

export interface LocationShiftTemplateResult {
  readonly locationShiftTemplateId: string;
  readonly version: number;
  readonly locationId: string;
  readonly name: string;
  readonly localStartTime: string;
  readonly localEndTime: string;
  readonly endDayOffset: 0 | 1;
  readonly graceBeforeSeconds: number;
  readonly graceAfterSeconds: number;
}

export type LocationShiftTemplateProjection = LocationShiftTemplateResult;

export interface LocationShiftTemplatePage {
  readonly items: readonly LocationShiftTemplateProjection[];
  readonly hasMore: boolean;
}

export interface ScheduleDraftAssignmentIntentInput {
  readonly subjectMembershipId: string;
  readonly locationShiftTemplateId: string;
  readonly weekdays: readonly number[];
}

export interface ScheduleDraftAssignmentIntent {
  readonly assignmentIntentId: string;
  readonly subjectMembershipId: string;
  readonly locationShiftTemplateId: string;
  readonly weekdays: readonly number[];
}

export interface ScheduleDraftIntentResult {
  readonly scheduleVersionId: string;
  readonly version: number;
  readonly state: "draft";
  readonly fromDate: string;
  readonly throughDate: string;
  readonly timezone: string;
  readonly assignmentIntents: readonly ScheduleDraftAssignmentIntent[];
}

export interface ScheduleDraftIntent {
  readonly scheduleVersionId: string;
  readonly locationId: string;
  readonly version: number;
  readonly state: "draft" | "published" | "superseded";
  readonly fromDate: string;
  readonly throughDate: string;
  readonly timezone: string;
  readonly assignmentIntents: readonly (ScheduleDraftAssignmentIntent & {
    readonly template: {
      readonly name: string;
      readonly localStartTime: string;
      readonly localEndTime: string;
      readonly endDayOffset: 0 | 1;
      readonly graceBeforeSeconds: number;
      readonly graceAfterSeconds: number;
      readonly version: number;
    };
  })[];
}

export interface SchedulingSubjectDate {
  readonly subjectMembershipId: string;
  readonly localDate: string;
}

export interface SchedulingEmployeeLocationResolution extends SchedulingSubjectDate {
  readonly employeeLocationId: string;
}

export interface PublishedDraftAssignmentInput {
  readonly subjectMembershipId: string;
  readonly employeeLocationId: string;
  readonly locationShiftTemplateId: string;
  readonly localDate: string;
  readonly localStartAt: string;
  readonly localEndAt: string;
  readonly resolvedStartAt: string;
  readonly resolvedEndAt: string;
  readonly startUtcOffsetSeconds: number;
  readonly endUtcOffsetSeconds: number;
  readonly overlapApproved: boolean;
}

export interface ScheduleAssignmentContext {
  readonly assignmentId: string;
  readonly version: number;
  readonly state: "published" | "superseded" | "revoked";
  readonly scheduleVersionId: string;
  readonly scheduleVersion: number;
  readonly scheduleState: "draft" | "published" | "superseded";
  readonly locationId: string;
  readonly subjectMembershipId: string;
  readonly employeeLocationId: string;
  readonly localDate: string;
  readonly localStartAt: string;
  readonly localEndAt: string;
  readonly resolvedStartAt: string;
  readonly resolvedEndAt: string;
  readonly timezone: string;
  readonly startUtcOffsetSeconds: number;
  readonly endUtcOffsetSeconds: number;
  readonly graceBeforeSeconds: number;
  readonly graceAfterSeconds: number;
  readonly sourceShiftTemplateId: string | null;
  readonly sourceLocationShiftTemplateId: string | null;
  readonly supersededByAssignmentId: string | null;
  readonly responsibilities: readonly string[];
}

export interface CurrentPublishedScheduleProjectionAssignment {
  readonly assignmentId: string;
  readonly version: number;
  readonly scheduleVersionId: string;
  readonly subjectMembershipId: string;
  readonly locationId: string;
  readonly locationLabel: string;
  readonly timezone: string;
  readonly localDate: string;
  readonly localStartAt: string;
  readonly localEndAt: string;
  readonly resolvedStartAt: string;
  readonly resolvedEndAt: string;
  readonly graceBeforeSeconds: number;
  readonly graceAfterSeconds: number;
  readonly responsibilities: readonly string[];
  readonly state: "published";
}

export interface CurrentPublishedScheduleProjection {
  readonly locationId: string;
  readonly locationLabel: string;
  readonly timezone: string;
  readonly currentScheduleVersionId: string | null;
  readonly currentScheduleVersion: number | null;
  readonly scheduleStatus: "published" | null;
  readonly fromDate: string | null;
  readonly throughDate: string | null;
  readonly assignments: readonly CurrentPublishedScheduleProjectionAssignment[];
}

export interface PublishedAssignmentInput {
  readonly employeeLocationId: string;
  readonly shiftTemplateId?: string;
  readonly localDate: string;
  readonly localStartAt: string;
  readonly localEndAt: string;
  readonly resolvedStartAt: string;
  readonly resolvedEndAt: string;
  readonly startUtcOffsetSeconds: number;
  readonly endUtcOffsetSeconds: number;
  readonly responsibilities: readonly string[];
  readonly overlapApproved: boolean;
}

export interface PublishScheduleResult {
  readonly scheduleVersionId: string;
  readonly version: number;
  readonly status: "published";
  readonly assignmentIds: readonly string[];
  readonly outboxEventId: string;
}

export interface ScheduleReplacementOverrideImpact {
  readonly overrideId: string;
  readonly overrideVersion: number;
  readonly localDate: string;
  readonly targetAssignmentId: string;
  readonly targetAssignmentVersion: number;
  readonly effectiveAssignmentId: string;
  readonly effectiveAssignmentVersion: number;
  readonly effectiveSubjectMembershipId: string;
  readonly effectiveStartsAt: string;
  readonly effectiveEndsAt: string;
  readonly proposedAssignments: readonly {
    readonly subjectMembershipId: string;
    readonly employeeLocationId: string;
    readonly locationShiftTemplateId: string;
    readonly startsAt: string;
    readonly endsAt: string;
  }[];
  readonly disposition: "effect_preserved" | "superseded";
  readonly historyRetained: true;
}

export interface ScheduleReplacementOverrideReview {
  readonly reviewReceiptId: string;
  readonly reviewExpiresAt: string;
  readonly publishedScheduleId: string | null;
  readonly publishedScheduleVersion: number | null;
  readonly draftScheduleId: string;
  readonly draftScheduleVersion: number;
  readonly impacts: readonly ScheduleReplacementOverrideImpact[];
}

export interface ScheduleAssignmentReplacement {
  readonly employeeLocationId: string;
  readonly localStartAt: string;
  readonly localEndAt: string;
  readonly resolvedStartAt: string;
  readonly resolvedEndAt: string;
  readonly startUtcOffsetSeconds: number;
  readonly endUtcOffsetSeconds: number;
  readonly responsibilities: readonly string[];
  readonly overlapApproved: boolean;
}

export interface ScheduleOverrideResult {
  readonly overrideId: string;
  readonly version: number;
  readonly targetAssignmentId: string;
  readonly resultingAssignmentId: string;
  readonly scheduleVersion: number;
  readonly outboxEventId: string;
}

export interface AssignmentMutationResult {
  readonly assignmentId: string;
  readonly assignmentVersion: number;
  readonly scheduleVersion: number;
  readonly state: "revoked";
  readonly outboxEventId: string;
}

export interface TemporaryCoverageResult {
  readonly temporaryCoverageGrantId: string;
  readonly version: number;
  readonly status: "active" | "revoked";
  readonly outboxEventId: string;
  readonly responsibilityAuthority?: "descriptive_labels_only";
}

export const temporaryCoverageActions = [
  "view", "create", "edit", "cancel", "approve", "export", "settings"
] as const;

export type TemporaryCoverageAction = typeof temporaryCoverageActions[number];

export interface SubjectTemporaryCoverageResult extends TemporaryCoverageResult {
  readonly subjectMembershipId: string;
  readonly actions: readonly TemporaryCoverageAction[];
  readonly fields: readonly string[];
}

export type TemporaryCoverageEffectiveStatus = "scheduled" | "active" | "expired" | "revoked";

export interface TemporaryCoverageProjection {
  readonly temporaryCoverageGrantId: string;
  readonly version: number;
  readonly subjectMembershipId: string;
  readonly employeeLabel?: string;
  readonly locationId: string;
  readonly locationLabel: string;
  readonly timezone: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly actions: readonly TemporaryCoverageAction[];
  readonly fields: readonly string[];
  readonly status: TemporaryCoverageEffectiveStatus;
  readonly canRevoke?: boolean;
  readonly responsibilityAuthority: "descriptive_labels_only";
}

export interface TemporaryCoveragePage {
  readonly items: readonly TemporaryCoverageProjection[];
  readonly hasMore: boolean;
}

export interface PersonalTemporaryCoveragePage extends TemporaryCoveragePage {
  readonly snapshot: {
    readonly membershipId: string;
    readonly membershipVersion: number;
    readonly projectionVersion: number;
  };
}

export interface LiveLocationAccessDecision {
  readonly allowed: boolean;
  readonly authority: "published_assignment" | "temporary_coverage" | null;
  readonly authorityId: string | null;
  readonly employeeLocationId: string | null;
}

export interface PersonalScheduleKeyset {
  readonly localDate: string;
  readonly resolvedStartAt: string;
  readonly assignmentId: string;
}

export interface PersonalScheduleAssignment {
  readonly assignmentId: string;
  readonly version: number;
  readonly scheduleVersionId: string;
  readonly subjectMembershipId: string;
  readonly locationId: string;
  readonly locationLabel: string;
  readonly timezone: string;
  readonly localDate: string;
  readonly localStartAt: string;
  readonly localEndAt: string;
  readonly resolvedStartAt: string;
  readonly resolvedEndAt: string;
  readonly graceBeforeSeconds: number;
  readonly graceAfterSeconds: number;
  readonly responsibilities: readonly string[];
  readonly state: "published" | "superseded" | "revoked";
}

export interface PersonalSchedulePage {
  readonly snapshot: {
    readonly membershipId: string;
    readonly membershipVersion: number;
    readonly projectionVersion: number;
  };
  readonly items: readonly PersonalScheduleAssignment[];
  readonly hasMore: boolean;
  readonly nextKey: PersonalScheduleKeyset | null;
}

export interface WorkCoverageDecision {
  readonly covered: boolean;
  readonly authority: "published_assignment" | "temporary_coverage" | null;
  readonly authorityId: string | null;
  readonly employeeLocationId: string | null;
}

export interface DatedShiftAssignment {
  readonly assignmentId: string;
  readonly employeeLocationId: string;
  readonly scheduleVersionId: string;
  readonly configurationSnapshotId: string;
  readonly sourceShiftTemplateId: string | null;
  readonly localDate: string;
  readonly localStartAt: string;
  readonly localEndAt: string;
  readonly resolvedStartAt: string;
  readonly resolvedEndAt: string;
  readonly timezone: string;
  readonly startUtcOffsetSeconds: number;
  readonly endUtcOffsetSeconds: number;
  readonly graceBeforeSeconds: number;
  readonly graceAfterSeconds: number;
  readonly state: "published" | "superseded" | "revoked";
  readonly version: number;
  readonly supersedesAssignmentId: string | null;
  readonly supersededByAssignmentId: string | null;
  readonly responsibilities: readonly string[];
}

export interface OwnPublishedShiftAssignment {
  readonly assignmentId: string;
  readonly employeeLocationId: string;
  readonly locationId: string;
  readonly locationName: string;
  readonly localDate: string;
  readonly localStartAt: string;
  readonly localEndAt: string;
  readonly resolvedStartAt: string;
  readonly resolvedEndAt: string;
  readonly timezone: string;
  readonly graceBeforeSeconds: number;
  readonly graceAfterSeconds: number;
  readonly responsibilities: readonly string[];
}

export interface ScheduleOverlapResult {
  readonly assignments: readonly {
    readonly assignmentId: string;
    readonly startsAt: string;
    readonly endsAt: string;
    readonly state: "published";
    readonly scheduleVersionId: string;
  }[];
  readonly temporaryCoverageGrants: readonly {
    readonly temporaryCoverageGrantId: string;
    readonly startsAt: string;
    readonly endsAt: string;
    readonly allowedActions: readonly string[];
    readonly responsibilities: readonly string[];
    readonly status: "active";
  }[];
  readonly authorityRule: "separate_records_no_implicit_union";
  readonly responsibilityAuthority: "descriptive_labels_only";
}

function supportId(context: ScheduleSessionContext): string | null {
  return context.supportGrantId ?? null;
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${label} must be a positive integer.`);
}

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label} must be a non-negative integer.`);
}

function assertNonBlank(value: string, label: string): void {
  if (value.trim().length === 0) throw new TypeError(`${label} must not be blank.`);
}

function assertUniqueNonBlank(values: readonly string[], label: string): void {
  if (values.some((value) => value.trim().length === 0) ||
      new Set(values.map((value) => value.trim())).size !== values.length) {
    throw new TypeError(`${label} must contain unique non-blank values.`);
  }
}

function normalizeTemporaryCoverageActions(
  values: readonly TemporaryCoverageAction[]
): readonly TemporaryCoverageAction[] {
  if (values.length === 0 || new Set(values).size !== values.length ||
      values.some((value) => !temporaryCoverageActions.includes(value))) {
    throw new TypeError("Temporary coverage actions must be unique, non-empty contract actions.");
  }
  return temporaryCoverageActions.filter((action) => values.includes(action));
}

function normalizeCoverageFields(values: readonly string[]): readonly string[] {
  const normalized = values.map((value) => value.trim());
  if (normalized.some((value) => value.length === 0 || value.length > 100) ||
      new Set(normalized).size !== normalized.length) {
    throw new TypeError("Coverage fields must contain unique non-blank values of at most 100 characters.");
  }
  return [...normalized].sort((left, right) => left.localeCompare(right, "en"));
}

function assertIsoWeekdays(values: readonly number[], label: string): void {
  if (values.length === 0 || values.length > 7 || new Set(values).size !== values.length ||
      values.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
    throw new TypeError(`${label} must contain unique ISO weekdays from 1 through 7.`);
  }
}

async function selectJson<T>(
  client: TenantClient,
  statement: string,
  parameters: readonly unknown[]
): Promise<T> {
  const query = await client.query<{ result: T }>(statement, [...parameters]);
  const row = query.rows[0];
  if (row === undefined) throw new Error("Schedule database capability returned no result.");
  return row.result;
}

export function updateScheduleLocationSettings(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly expectedVersion: number;
    readonly graceBeforeSeconds: number;
    readonly graceAfterSeconds: number;
    readonly idempotencyKey: string;
  }
): Promise<ScheduleSettingsResult> {
  assertNonNegativeInteger(input.expectedVersion, "Expected settings version");
  assertNonNegativeInteger(input.graceBeforeSeconds, "Grace before seconds");
  assertNonNegativeInteger(input.graceAfterSeconds, "Grace after seconds");
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.update_schedule_location_settings($1,$2,$3,$4,$5,$6,$7) AS result",
    [input.sessionId, supportId(input), input.locationId, input.expectedVersion,
      input.graceBeforeSeconds, input.graceAfterSeconds, input.idempotencyKey]
  ));
}

export function createScheduleVersion(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly label: string;
    readonly idempotencyKey: string;
  }
): Promise<ScheduleVersionResult> {
  assertNonBlank(input.label, "Schedule label");
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.create_schedule_version($1,$2,$3,$4,$5) AS result",
    [input.sessionId, supportId(input), input.locationId, input.label, input.idempotencyKey]
  ));
}

export function putShiftTemplate(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly scheduleVersionId: string;
    readonly expectedScheduleVersion: number;
    readonly shiftTemplateId?: string;
    readonly expectedTemplateVersion: number;
    readonly label: string;
    readonly roleLabel?: string;
    readonly localStartTime: string;
    readonly localEndTime: string;
    readonly endDayOffset: 0 | 1;
    readonly recurrenceDays: readonly number[];
    readonly recurrenceStartDate: string;
    readonly recurrenceEndDate: string;
    readonly responsibilities: readonly string[];
    readonly idempotencyKey: string;
  }
): Promise<ShiftTemplateResult> {
  assertPositiveInteger(input.expectedScheduleVersion, "Expected schedule version");
  assertNonNegativeInteger(input.expectedTemplateVersion, "Expected template version");
  assertNonBlank(input.label, "Shift template label");
  assertUniqueNonBlank(input.responsibilities, "Responsibilities");
  assertIsoWeekdays(input.recurrenceDays, "Recurrence days");
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.put_shift_template($1,$2,$3,$4,$5,$6,$7,$8,$9::time,$10::time,$11::smallint,$12::smallint[],$13::date,$14::date,$15::text[],$16) AS result",
    [input.sessionId, supportId(input), input.scheduleVersionId,
      input.expectedScheduleVersion, input.shiftTemplateId ?? null,
      input.expectedTemplateVersion, input.label, input.roleLabel ?? null,
      input.localStartTime, input.localEndTime, input.endDayOffset,
      [...input.recurrenceDays], input.recurrenceStartDate, input.recurrenceEndDate,
      [...input.responsibilities], input.idempotencyKey]
  ));
}


export function createLocationShiftTemplate(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly name: string;
    readonly localStartTime: string;
    readonly localEndTime: string;
    readonly endDayOffset: 0 | 1;
    readonly graceBeforeMinutes: number;
    readonly graceAfterMinutes: number;
    readonly idempotencyKey: string;
  }
): Promise<LocationShiftTemplateResult> {
  assertNonBlank(input.name, "Shift template name");
  if (input.name.trim().length > 100) throw new TypeError("Shift template name must be at most 100 characters.");
  assertNonNegativeInteger(input.graceBeforeMinutes, "Grace before minutes");
  assertNonNegativeInteger(input.graceAfterMinutes, "Grace after minutes");
  if (input.graceBeforeMinutes > 240 || input.graceAfterMinutes > 240) {
    throw new TypeError("Template grace must be at most 240 minutes.");
  }
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.create_location_shift_template($1,$2,$3,$4,$5::time,$6::time,$7::smallint,$8,$9,$10) AS result",
    [input.sessionId, supportId(input), input.locationId, input.name,
      input.localStartTime, input.localEndTime, input.endDayOffset,
      input.graceBeforeMinutes, input.graceAfterMinutes, input.idempotencyKey]
  ));
}

export interface CurrentPublishedSchedulePage {
  readonly locationId: string;
  readonly locationLabel: string;
  readonly timezone: string;
  readonly currentScheduleVersionId: string | null;
  readonly currentScheduleVersion: number | null;
  readonly scheduleStatus: "published" | null;
  readonly fromDate: string | null;
  readonly throughDate: string | null;
  readonly items: readonly CurrentPublishedScheduleProjectionAssignment[];
  readonly hasMore: boolean;
}

export function listLocationShiftTemplates(
  pool: DatabasePool,
  input: ScheduleSessionContext & { readonly locationId: string }
): Promise<readonly LocationShiftTemplateProjection[] | null> {
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.list_location_shift_templates($1,$2) AS result",
    [input.sessionId, input.locationId]
  ));
}

export function pageLocationShiftTemplates(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly afterId?: string;
    readonly limit?: number;
  }
): Promise<LocationShiftTemplatePage | null> {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("Template page limit must be 1 through 100.");
  }
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.page_location_shift_templates($1,$2,$3,$4) AS result",
    [input.sessionId, input.locationId, input.afterId ?? null, limit]
  ));
}

export function createScheduleDraftIntent(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly fromDate: string;
    readonly throughDate: string;
    readonly timezone: string;
    readonly assignments: readonly ScheduleDraftAssignmentIntentInput[];
    readonly idempotencyKey: string;
  }
): Promise<ScheduleDraftIntentResult> {
  assertNonBlank(input.timezone, "Schedule timezone");
  if (input.assignments.length === 0 || input.assignments.length > 1000) {
    throw new TypeError("Schedule draft requires one to 1000 assignment intents.");
  }
  for (const assignment of input.assignments) assertIsoWeekdays(assignment.weekdays, "Assignment weekdays");
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.create_schedule_draft_intent($1,$2,$3,$4::date,$5::date,$6,$7::jsonb,$8) AS result",
    [input.sessionId, supportId(input), input.locationId, input.fromDate,
      input.throughDate, input.timezone, JSON.stringify(input.assignments), input.idempotencyKey]
  ));
}

export function getScheduleDraftIntent(
  pool: DatabasePool,
  input: ScheduleSessionContext & { readonly scheduleVersionId: string }
): Promise<ScheduleDraftIntent | null> {
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.get_schedule_draft_intent($1,$2,$3) AS result",
    [input.sessionId, supportId(input), input.scheduleVersionId]
  ));
}

export function resolveSchedulingEmployeeLocations(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly subjects: readonly SchedulingSubjectDate[];
  }
): Promise<readonly SchedulingEmployeeLocationResolution[] | null> {
  if (input.subjects.length === 0 || input.subjects.length > 1000) {
    throw new TypeError("Scheduling resolution requires one to 1000 subject dates.");
  }
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.resolve_scheduling_employee_locations($1,$2,$3,$4::jsonb) AS result",
    [input.sessionId, supportId(input), input.locationId, JSON.stringify(input.subjects)]
  ));
}

export function publishScheduleDraftIntent(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly scheduleVersionId: string;
    readonly expectedScheduleVersion: number;
    readonly assignments: readonly PublishedDraftAssignmentInput[];
    readonly reviewReceiptId?: string | null;
    readonly idempotencyKey: string;
  }
): Promise<PublishScheduleResult> {
  assertPositiveInteger(input.expectedScheduleVersion, "Expected schedule version");
  if (input.assignments.length === 0 || input.assignments.length > 1000) {
    throw new TypeError("Publish requires one to 1000 dated assignments.");
  }
  for (const assignment of input.assignments) {
    assertNonNegativeInteger(Math.abs(assignment.startUtcOffsetSeconds), "Start UTC offset magnitude");
    assertNonNegativeInteger(Math.abs(assignment.endUtcOffsetSeconds), "End UTC offset magnitude");
  }
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.publish_schedule_draft_intent_reviewed($1,$2,$3,$4,$5::jsonb,$6::uuid,$7) AS result",
    [input.sessionId, supportId(input), input.scheduleVersionId,
      input.expectedScheduleVersion, JSON.stringify(input.assignments),
      input.reviewReceiptId ?? null, input.idempotencyKey]
  ));
}

export function reviewScheduleReplacementOverrides(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly scheduleVersionId: string;
    readonly assignments: readonly PublishedDraftAssignmentInput[];
  }
): Promise<ScheduleReplacementOverrideReview | null> {
  if (input.assignments.length === 0 || input.assignments.length > 1000) {
    throw new TypeError("Replacement review requires one to 1000 dated assignments.");
  }
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.review_schedule_replacement_overrides($1,$2,$3,$4::jsonb) AS result",
    [input.sessionId, supportId(input), input.scheduleVersionId, JSON.stringify(input.assignments)]
  ));
}

export function getScheduleAssignmentContext(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly scheduleVersionId: string;
    readonly assignmentId: string;
  }
): Promise<ScheduleAssignmentContext | null> {
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.get_schedule_assignment_context($1,$2,$3,$4,$5) AS result",
    [input.sessionId, supportId(input), input.locationId,
      input.scheduleVersionId, input.assignmentId]
  ));
}

export function getCurrentPublishedScheduleProjection(
  pool: DatabasePool,
  input: ScheduleSessionContext & { readonly locationId: string }
): Promise<CurrentPublishedScheduleProjection | null> {
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.get_current_published_schedule_projection($1,$2,$3) AS result",
    [input.sessionId, supportId(input), input.locationId]
  ));
}

export function pageCurrentPublishedScheduleAssignments(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly expectedScheduleId?: string;
    readonly expectedScheduleVersion?: number;
    readonly afterId?: string;
    readonly limit?: number;
  }
): Promise<CurrentPublishedSchedulePage | null> {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("Assignment page limit must be 1 through 100.");
  }
  if ((input.expectedScheduleId === undefined) !== (input.expectedScheduleVersion === undefined)) {
    throw new TypeError("Assignment page snapshot identity must be complete.");
  }
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.page_current_published_schedule_assignments($1,$2,$3,$4,$5,$6,$7) AS result",
    [input.sessionId, supportId(input), input.locationId,
      input.expectedScheduleId ?? null, input.expectedScheduleVersion ?? null,
      input.afterId ?? null, limit]
  ));
}

export function publishScheduleVersion(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly scheduleVersionId: string;
    readonly expectedScheduleVersion: number;
    readonly assignments: readonly PublishedAssignmentInput[];
    readonly idempotencyKey: string;
  }
): Promise<PublishScheduleResult> {
  assertPositiveInteger(input.expectedScheduleVersion, "Expected schedule version");
  if (input.assignments.length === 0 || input.assignments.length > 1000) {
    throw new TypeError("Publish requires one to 1000 dated assignments.");
  }
  for (const assignment of input.assignments) {
    assertUniqueNonBlank(assignment.responsibilities, "Assignment responsibilities");
    assertNonNegativeInteger(Math.abs(assignment.startUtcOffsetSeconds), "Start UTC offset magnitude");
    assertNonNegativeInteger(Math.abs(assignment.endUtcOffsetSeconds), "End UTC offset magnitude");
  }
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.publish_schedule_version($1,$2,$3,$4,$5::jsonb,$6) AS result",
    [input.sessionId, supportId(input), input.scheduleVersionId,
      input.expectedScheduleVersion, JSON.stringify(input.assignments), input.idempotencyKey]
  ));
}

export function applyScheduleOverride(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly targetAssignmentId: string;
    readonly expectedTargetVersion: number;
    readonly expectedScheduleVersion: number;
    readonly replacement: ScheduleAssignmentReplacement;
    readonly reason?: string;
    readonly idempotencyKey: string;
  }
): Promise<ScheduleOverrideResult> {
  assertPositiveInteger(input.expectedTargetVersion, "Expected assignment version");
  assertPositiveInteger(input.expectedScheduleVersion, "Expected schedule version");
  assertUniqueNonBlank(input.replacement.responsibilities, "Override responsibilities");
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.apply_schedule_override($1,$2,$3,$4,$5,$6::jsonb,$7,$8) AS result",
    [input.sessionId, supportId(input), input.targetAssignmentId,
      input.expectedTargetVersion, input.expectedScheduleVersion,
      JSON.stringify(input.replacement), input.reason ?? null, input.idempotencyKey]
  ));
}

export function revokeShiftAssignment(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly assignmentId: string;
    readonly expectedAssignmentVersion: number;
    readonly expectedScheduleVersion: number;
    readonly reason: string;
    readonly idempotencyKey: string;
  }
): Promise<AssignmentMutationResult> {
  assertPositiveInteger(input.expectedAssignmentVersion, "Expected assignment version");
  assertPositiveInteger(input.expectedScheduleVersion, "Expected schedule version");
  assertNonBlank(input.reason, "Revocation reason");
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.revoke_shift_assignment($1,$2,$3,$4,$5,$6,$7) AS result",
    [input.sessionId, supportId(input), input.assignmentId,
      input.expectedAssignmentVersion, input.expectedScheduleVersion,
      input.reason, input.idempotencyKey]
  ));
}

export function createTemporaryCoverageGrant(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly employeeLocationId: string;
    readonly startsAt: string;
    readonly endsAt: string;
    readonly allowedActions: readonly ("view" | "create" | "edit" | "cancel" | "approve" | "export")[];
    readonly responsibilities: readonly string[];
    readonly supersedesGrantId?: string;
    readonly overlapApproved: boolean;
    readonly reason?: string;
    readonly idempotencyKey: string;
  }
): Promise<TemporaryCoverageResult> {
  if (input.allowedActions.length === 0 || new Set(input.allowedActions).size !== input.allowedActions.length) {
    throw new TypeError("Temporary coverage actions must be unique and non-empty.");
  }
  assertUniqueNonBlank(input.responsibilities, "Temporary coverage responsibilities");
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.create_temporary_coverage_grant($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7::text[],$8::text[],$9,$10,$11,$12) AS result",
    [input.sessionId, supportId(input), input.locationId, input.employeeLocationId,
      input.startsAt, input.endsAt, [...input.allowedActions], [...input.responsibilities],
      input.supersedesGrantId ?? null, input.overlapApproved, input.reason ?? null,
      input.idempotencyKey]
  ));
}

export function revokeTemporaryCoverageGrant(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly temporaryCoverageGrantId: string;
    readonly expectedVersion: number;
    readonly reason: string;
    readonly idempotencyKey: string;
  }
): Promise<TemporaryCoverageResult> {
  assertPositiveInteger(input.expectedVersion, "Expected coverage version");
  assertNonBlank(input.reason, "Coverage revocation reason");
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.revoke_temporary_coverage_grant($1,$2,$3,$4,$5,$6) AS result",
    [input.sessionId, supportId(input), input.temporaryCoverageGrantId,
      input.expectedVersion, input.reason, input.idempotencyKey]
  ));
}

export function createTemporaryCoverageGrantForSubject(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly subjectMembershipId: string;
    readonly startsAt: string;
    readonly endsAt: string;
    readonly actions: readonly TemporaryCoverageAction[];
    readonly fields: readonly string[];
    readonly supersedesGrantId?: string;
    readonly overlapApproved?: boolean;
    readonly reason?: string;
    readonly idempotencyKey: string;
  }
): Promise<SubjectTemporaryCoverageResult> {
  const actions = normalizeTemporaryCoverageActions(input.actions);
  const fields = normalizeCoverageFields(input.fields);
  if (input.reason !== undefined) assertNonBlank(input.reason, "Coverage reason");
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.create_subject_temporary_coverage_grant($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7::text[],$8::text[],$9,$10,$11,$12) AS result",
    [input.sessionId, supportId(input), input.locationId, input.subjectMembershipId,
      input.startsAt, input.endsAt, [...actions], [...fields],
      input.supersedesGrantId ?? null, input.overlapApproved ?? false,
      input.reason ?? null, input.idempotencyKey]
  ));
}

export function revokeTemporaryCoverageGrantForSubject(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly temporaryCoverageGrantId: string;
    readonly expectedVersion: number;
    readonly reason: string;
    readonly idempotencyKey: string;
  }
): Promise<TemporaryCoverageResult> {
  assertPositiveInteger(input.expectedVersion, "Expected coverage version");
  assertNonBlank(input.reason, "Coverage revocation reason");
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.revoke_subject_temporary_coverage_grant($1,$2,$3,$4,$5,$6,$7) AS result",
    [input.sessionId, supportId(input), input.locationId,
      input.temporaryCoverageGrantId, input.expectedVersion,
      input.reason, input.idempotencyKey]
  ));
}

export function listTemporaryCoverageGrants(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly status: "all" | TemporaryCoverageEffectiveStatus;
    readonly afterId?: string;
    readonly limit: number;
  }
): Promise<TemporaryCoveragePage | null> {
  assertPositiveInteger(input.limit, "Coverage page limit");
  if (input.limit > 100) throw new TypeError("Coverage page limit must be at most 100.");
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.list_temporary_coverage_grants($1,$2,$3,$4,$5,$6) AS result",
    [input.sessionId, supportId(input), input.locationId, input.status, input.afterId ?? null, input.limit]
  ));
}

export function listOwnTemporaryCoverageGrants(
  pool: DatabasePool,
  input: { readonly sessionId: string; readonly afterId?: string; readonly limit: number }
): Promise<PersonalTemporaryCoveragePage | null> {
  assertPositiveInteger(input.limit, "Personal coverage page limit");
  if (input.limit > 100) throw new TypeError("Personal coverage page limit must be at most 100.");
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.list_own_temporary_coverage_grants($1,$2,$3) AS result",
    [input.sessionId, input.afterId ?? null, input.limit]
  ));
}

export function evaluateLiveLocationAccess(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly action: TemporaryCoverageAction;
    readonly fields: readonly string[];
  }
): Promise<LiveLocationAccessDecision> {
  const actions = normalizeTemporaryCoverageActions([input.action]);
  const fields = normalizeCoverageFields(input.fields);
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.evaluate_live_location_access($1,$2,$3,$4,$5::text[]) AS result",
    [input.sessionId, supportId(input), input.locationId, actions[0], [...fields]]
  ));
}

export function listPersonalSchedulePage(
  pool: DatabasePool,
  input: {
    readonly sessionId: string;
    readonly after?: PersonalScheduleKeyset;
    readonly limit: number;
  }
): Promise<PersonalSchedulePage | null> {
  assertPositiveInteger(input.limit, "Personal schedule page limit");
  if (input.limit > 100) throw new TypeError("Personal schedule page limit must be at most 100.");
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.list_personal_schedule_page($1,$2::date,$3::timestamptz,$4,$5) AS result",
    [input.sessionId, input.after?.localDate ?? null,
      input.after?.resolvedStartAt ?? null, input.after?.assignmentId ?? null,
      input.limit]
  ));
}

export function evaluateWorkCoverage(
  pool: DatabasePool,
  input: {
    readonly sessionId: string;
    readonly locationId: string;
    readonly workStartAt: string;
    readonly workEndAt: string;
    readonly action: TemporaryCoverageAction;
    readonly fields: readonly string[];
  }
): Promise<WorkCoverageDecision> {
  const actions = normalizeTemporaryCoverageActions([input.action]);
  const fields = normalizeCoverageFields(input.fields);
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.evaluate_work_coverage($1,$2,$3::timestamptz,$4::timestamptz,$5,$6::text[]) AS result",
    [input.sessionId, input.locationId, input.workStartAt, input.workEndAt,
      actions[0], [...fields]]
  ));
}

export function getScheduleVersionState<T = unknown>(
  pool: DatabasePool,
  input: ScheduleSessionContext & { readonly scheduleVersionId: string }
): Promise<T | null> {
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.get_schedule_version_state($1,$2,$3) AS result",
    [input.sessionId, supportId(input), input.scheduleVersionId]
  ));
}

export function listDatedShiftAssignments(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly fromDate: string;
    readonly throughDate: string;
    readonly includeHistory?: boolean;
  }
): Promise<readonly DatedShiftAssignment[] | null> {
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.list_dated_shift_assignments($1,$2,$3,$4::date,$5::date,$6) AS result",
    [input.sessionId, supportId(input), input.locationId,
      input.fromDate, input.throughDate, input.includeHistory ?? false]
  ));
}

export function listOwnPublishedShiftAssignments(
  pool: DatabasePool,
  input: { readonly sessionId: string; readonly fromDate: string; readonly throughDate: string }
): Promise<readonly OwnPublishedShiftAssignment[] | null> {
  return withApplicationTransaction(pool, (client) => selectJson(
    client, "SELECT bm.list_own_published_shift_assignments($1,$2::date,$3::date) AS result",
    [input.sessionId, input.fromDate, input.throughDate]
  ));
}

export function inspectScheduleOverlaps(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly employeeLocationId: string;
    readonly startsAt: string;
    readonly endsAt: string;
  }
): Promise<ScheduleOverlapResult | null> {
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.inspect_schedule_overlaps($1,$2,$3,$4,$5::timestamptz,$6::timestamptz) AS result",
    [input.sessionId, supportId(input), input.locationId, input.employeeLocationId,
      input.startsAt, input.endsAt]
  ));
}
