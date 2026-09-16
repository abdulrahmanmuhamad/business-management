import {
  applyScheduleOverride,
  getScheduleAssignmentContext,
  getScheduleDraftIntent,
  listDatedShiftAssignments,
  publishScheduleDraftIntent,
  resolveSchedulingEmployeeLocations,
  type DatabasePool,
  type DatedShiftAssignment,
  type PublishedDraftAssignmentInput,
  type ScheduleAssignmentContext,
  type ScheduleDraftIntent,
  type ScheduleSessionContext
} from "@bm/database";
import { materializeOverrideInterval, materializeScheduleDraft } from "@bm/domain";

export class SchedulingNotFoundError extends Error {
  public constructor() {
    super("Schedule scope was not found.");
    this.name = "SchedulingNotFoundError";
  }
}

export class SchedulingStateConflictError extends Error {
  public constructor() {
    super("The current schedule projection changed while it was being read.");
    this.name = "SchedulingStateConflictError";
  }
}

export interface PreparedSchedulePublication {
  readonly draft: ScheduleDraftIntent;
  readonly assignments: readonly PublishedDraftAssignmentInput[];
}

export interface PublicScheduleAssignment {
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

export interface PublicSchedule {
  readonly id: string;
  readonly version: number;
  readonly state: "draft" | "published" | "superseded";
  readonly from_date: string;
  readonly through_date: string;
  readonly assignments: readonly PublicScheduleAssignment[];
}

function sessionInput(context: ScheduleSessionContext): ScheduleSessionContext {
  return context.supportGrantId === undefined
    ? { sessionId: context.sessionId }
    : { sessionId: context.sessionId, supportGrantId: context.supportGrantId };
}

function subjectDateKey(subjectMembershipId: string, localDate: string): string {
  return `${subjectMembershipId}:${localDate}`;
}

export async function prepareSchedulePublication(
  pool: DatabasePool,
  input: ScheduleSessionContext & { readonly locationId: string; readonly scheduleVersionId: string }
): Promise<PreparedSchedulePublication> {
  const session = sessionInput(input);
  const draft = await getScheduleDraftIntent(pool, { ...session, scheduleVersionId: input.scheduleVersionId });
  if (draft === null || draft.locationId !== input.locationId) throw new SchedulingNotFoundError();
  const materialized = materializeScheduleDraft(draft);
  const uniqueSubjects = new Map(materialized.map((assignment) => [
    subjectDateKey(assignment.subjectMembershipId, assignment.localDate),
    { subjectMembershipId: assignment.subjectMembershipId, localDate: assignment.localDate }
  ]));
  const resolutions = await resolveSchedulingEmployeeLocations(pool, {
    ...session,
    locationId: input.locationId,
    subjects: [...uniqueSubjects.values()]
  });
  if (resolutions === null || resolutions.length !== uniqueSubjects.size) throw new SchedulingNotFoundError();
  const employeeLocations = new Map(resolutions.map((resolution) => [
    subjectDateKey(resolution.subjectMembershipId, resolution.localDate), resolution.employeeLocationId
  ]));
  const assignments = materialized.map((assignment): PublishedDraftAssignmentInput => {
    const employeeLocationId = employeeLocations.get(
      subjectDateKey(assignment.subjectMembershipId, assignment.localDate)
    );
    if (employeeLocationId === undefined) throw new SchedulingNotFoundError();
    return { ...assignment, employeeLocationId };
  });
  return { draft, assignments };
}

export async function commitSchedulePublication(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly prepared: PreparedSchedulePublication;
    readonly expectedScheduleVersion: number;
    readonly idempotencyKey: string;
  }
) {
  return publishScheduleDraftIntent(pool, {
    ...sessionInput(input),
    scheduleVersionId: input.prepared.draft.scheduleVersionId,
    expectedScheduleVersion: input.expectedScheduleVersion,
    assignments: input.prepared.assignments,
    idempotencyKey: input.idempotencyKey
  });
}

export async function publishPersistedSchedule(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly scheduleVersionId: string;
    readonly expectedScheduleVersion: number;
    readonly idempotencyKey: string;
  }
) {
  const prepared = await prepareSchedulePublication(pool, input);
  const published = await commitSchedulePublication(pool, {
    ...sessionInput(input), prepared,
    expectedScheduleVersion: input.expectedScheduleVersion,
    idempotencyKey: input.idempotencyKey
  });
  return { prepared, published };
}

export async function applyPersistedScheduleOverride(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly scheduleVersionId: string;
    readonly assignmentId: string;
    readonly expectedScheduleVersion: number;
    readonly startsAt: string;
    readonly endsAt: string;
    readonly subjectMembershipId: string;
    readonly notes?: string;
    readonly idempotencyKey: string;
  }
) {
  const session = sessionInput(input);
  const context = await getScheduleAssignmentContext(pool, {
    ...session,
    locationId: input.locationId,
    scheduleVersionId: input.scheduleVersionId,
    assignmentId: input.assignmentId
  });
  if (context === null || context.locationId !== input.locationId ||
      context.scheduleVersionId !== input.scheduleVersionId) throw new SchedulingNotFoundError();
  const resolution = await resolveSchedulingEmployeeLocations(pool, {
    ...session,
    locationId: input.locationId,
    subjects: [{ subjectMembershipId: input.subjectMembershipId, localDate: context.localDate }]
  });
  const employeeLocationId = resolution?.[0]?.employeeLocationId;
  if (resolution?.length !== 1 || employeeLocationId === undefined ||
      resolution[0]?.subjectMembershipId !== input.subjectMembershipId ||
      resolution[0]?.localDate !== context.localDate) throw new SchedulingNotFoundError();
  const interval = materializeOverrideInterval({
    localDate: context.localDate,
    timezone: context.timezone,
    startsAt: input.startsAt,
    endsAt: input.endsAt
  });
  const result = await applyScheduleOverride(pool, {
    ...session,
    targetAssignmentId: input.assignmentId,
    expectedTargetVersion: context.state === "superseded" && context.version > 1
      ? context.version - 1 : context.version,
    expectedScheduleVersion: input.expectedScheduleVersion,
    replacement: {
      employeeLocationId,
      ...interval,
      responsibilities: context.responsibilities,
      overlapApproved: false
    },
    ...(input.notes === undefined ? {} : { reason: input.notes }),
    idempotencyKey: input.idempotencyKey
  });
  return { context, result };
}

function publicAssignment(context: ScheduleAssignmentContext, locationLabel: string): PublicScheduleAssignment {
  if (context.graceBeforeSeconds % 60 !== 0 || context.graceAfterSeconds % 60 !== 0) {
    throw new TypeError("Assignment grace cannot be represented by the public minute contract.");
  }
  return {
    id: context.assignmentId,
    version: context.version,
    schedule_version_id: context.scheduleVersionId,
    subject_membership_id: context.subjectMembershipId,
    location_id: context.locationId,
    location_label: locationLabel,
    timezone: context.timezone,
    local_date: context.localDate,
    starts_at: context.resolvedStartAt,
    ends_at: context.resolvedEndAt,
    grace_before_minutes: context.graceBeforeSeconds / 60,
    grace_after_minutes: context.graceAfterSeconds / 60,
    responsibilities: context.responsibilities,
    state: context.state
  };
}

export async function projectScheduleAssignments(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly locationLabel: string;
    readonly scheduleVersionId: string;
    readonly assignmentIds: readonly string[];
  }
): Promise<readonly PublicScheduleAssignment[]> {
  const session = sessionInput(input);
  const contexts = await Promise.all(input.assignmentIds.map((assignmentId) =>
    getScheduleAssignmentContext(pool, {
      ...session, locationId: input.locationId,
      scheduleVersionId: input.scheduleVersionId, assignmentId
    })
  ));
  if (contexts.some((context) => context === null)) throw new SchedulingNotFoundError();
  return (contexts as ScheduleAssignmentContext[])
    .map((context) => publicAssignment(context, input.locationLabel))
    .sort((left, right) => left.starts_at.localeCompare(right.starts_at) || left.id.localeCompare(right.id));
}

export async function listLocationScheduleAssignmentsForRange(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly locationLabel: string;
    readonly fromDate: string;
    readonly throughDate: string;
  }
): Promise<readonly PublicScheduleAssignment[]> {
  const session = sessionInput(input);
  const rows: DatedShiftAssignment[] = [];
  let chunkStart = isoDateMilliseconds(input.fromDate);
  const finalDate = isoDateMilliseconds(input.throughDate);
  if (finalDate < chunkStart) throw new TypeError("Assignment date range is reversed.");
  while (chunkStart <= finalDate) {
    const chunkEnd = Math.min(chunkStart + 366 * 86_400_000, finalDate);
    const chunk = await listDatedShiftAssignments(pool, {
      ...session,
      locationId: input.locationId,
      fromDate: millisecondsIsoDate(chunkStart),
      throughDate: millisecondsIsoDate(chunkEnd)
    });
    if (chunk === null) throw new SchedulingNotFoundError();
    rows.push(...chunk);
    chunkStart = chunkEnd + 86_400_000;
  }
  const contexts = await Promise.all(rows.map((row) => getScheduleAssignmentContext(pool, {
    ...session,
    locationId: input.locationId,
    scheduleVersionId: row.scheduleVersionId,
    assignmentId: row.assignmentId
  })));
  if (contexts.some((context) => context === null)) throw new SchedulingNotFoundError();
  return (contexts as ScheduleAssignmentContext[]).map((context) =>
    publicAssignment(context, input.locationLabel)
  );
}

const FIRST_SUPPORTED_SCHEDULE_YEAR = 1;
const LAST_SUPPORTED_SCHEDULE_YEAR = 9999;
const SCHEDULE_SEARCH_BATCH_SIZE = 16;

function scheduleSearchYears(referenceYear: number): readonly number[] {
  const years: number[] = [];
  for (let distance = 0; years.length < LAST_SUPPORTED_SCHEDULE_YEAR; distance += 1) {
    const earlier = referenceYear - distance;
    const later = referenceYear + distance;
    if (earlier >= FIRST_SUPPORTED_SCHEDULE_YEAR) years.push(earlier);
    if (distance > 0 && later <= LAST_SUPPORTED_SCHEDULE_YEAR) years.push(later);
  }
  return years;
}

async function locateCurrentPublishedScheduleId(
  pool: DatabasePool,
  input: ScheduleSessionContext & { readonly locationId: string }
): Promise<string | null> {
  const session = sessionInput(input);
  const referenceYear = Math.min(LAST_SUPPORTED_SCHEDULE_YEAR,
    Math.max(FIRST_SUPPORTED_SCHEDULE_YEAR, new Date().getUTCFullYear()));
  const years = scheduleSearchYears(referenceYear);
  for (let offset = 0; offset < years.length; offset += SCHEDULE_SEARCH_BATCH_SIZE) {
    const batch = years.slice(offset, offset + SCHEDULE_SEARCH_BATCH_SIZE);
    const results = await Promise.all(batch.map((year) => listDatedShiftAssignments(pool, {
      ...session,
      locationId: input.locationId,
      fromDate: `${year.toString().padStart(4, "0")}-01-01`,
      throughDate: `${year.toString().padStart(4, "0")}-12-31`
    })));
    if (results.some((result) => result === null)) throw new SchedulingNotFoundError();
    const row = results.flatMap((result) => result ?? []).at(0);
    if (row !== undefined) return row.scheduleVersionId;
  }
  return null;
}

export async function listLocationScheduleAssignments(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly locationLabel: string;
  }
): Promise<readonly PublicScheduleAssignment[]> {
  const session = sessionInput(input);
  const scheduleVersionId = await locateCurrentPublishedScheduleId(pool, input);
  if (scheduleVersionId === null) return [];
  const before = await getScheduleDraftIntent(pool, { ...session, scheduleVersionId });
  if (before === null || before.locationId !== input.locationId) throw new SchedulingNotFoundError();
  if (before.state !== "published") throw new SchedulingStateConflictError();
  const assignments = await listLocationScheduleAssignmentsForRange(pool, {
    ...session,
    locationId: input.locationId,
    locationLabel: input.locationLabel,
    fromDate: before.fromDate,
    throughDate: before.throughDate
  });
  if (assignments.some((assignment) => assignment.schedule_version_id !== scheduleVersionId)) {
    throw new SchedulingStateConflictError();
  }
  const after = await getScheduleDraftIntent(pool, { ...session, scheduleVersionId });
  if (after === null || after.locationId !== input.locationId) throw new SchedulingNotFoundError();
  if (after.state !== "published" || after.version !== before.version) throw new SchedulingStateConflictError();
  return assignments;
}

function isoDateMilliseconds(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (match === null) throw new TypeError("Assignment date is invalid.");
  const date = new Date(0);
  date.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  date.setUTCHours(0, 0, 0, 0);
  if (millisecondsIsoDate(date.getTime()) !== value) throw new TypeError("Assignment date is invalid.");
  return date.getTime();
}

function millisecondsIsoDate(value: number): string {
  const date = new Date(value);
  return `${date.getUTCFullYear().toString().padStart(4, "0")}-${(date.getUTCMonth() + 1).toString().padStart(2, "0")}-${date.getUTCDate().toString().padStart(2, "0")}`;
}

export function draftScheduleProjection(draft: {
  readonly scheduleVersionId: string;
  readonly version: number;
  readonly state: "draft" | "published" | "superseded";
  readonly fromDate: string;
  readonly throughDate: string;
}, assignments: readonly PublicScheduleAssignment[]): PublicSchedule {
  return {
    id: draft.scheduleVersionId,
    version: draft.version,
    state: draft.state,
    from_date: draft.fromDate,
    through_date: draft.throughDate,
    assignments
  };
}
