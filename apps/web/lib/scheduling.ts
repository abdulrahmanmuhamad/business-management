import {
  applyScheduleOverride,
  getCurrentPublishedScheduleProjection,
  getScheduleAssignmentContext,
  getScheduleDraftIntent,
  listDatedShiftAssignments,
  publishScheduleDraftIntent,
  reviewScheduleReplacementOverrides,
  resolveSchedulingEmployeeLocations,
  type DatabasePool,
  type CurrentPublishedScheduleProjectionAssignment,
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

export interface PublicCurrentScheduleProjection {
  readonly locationId: string;
  readonly locationLabel: string;
  readonly timezone: string;
  readonly currentScheduleVersionId: string | null;
  readonly currentScheduleVersion: number | null;
  readonly scheduleStatus: "published" | null;
  readonly fromDate: string | null;
  readonly throughDate: string | null;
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
    readonly reviewedPublishedScheduleVersion?: number | null;
    readonly acknowledgedOverrideIds?: readonly string[];
    readonly idempotencyKey: string;
  }
) {
  return publishScheduleDraftIntent(pool, {
    ...sessionInput(input),
    scheduleVersionId: input.prepared.draft.scheduleVersionId,
    expectedScheduleVersion: input.expectedScheduleVersion,
    assignments: input.prepared.assignments,
    ...(input.reviewedPublishedScheduleVersion === undefined ? {} : {
      reviewedPublishedScheduleVersion: input.reviewedPublishedScheduleVersion
    }),
    acknowledgedOverrideIds: input.acknowledgedOverrideIds ?? [],
    idempotencyKey: input.idempotencyKey
  });
}

export async function publishPersistedSchedule(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly scheduleVersionId: string;
    readonly expectedScheduleVersion: number;
    readonly reviewedPublishedScheduleVersion?: number | null;
    readonly acknowledgedOverrideIds?: readonly string[];
    readonly idempotencyKey: string;
  }
) {
  const prepared = await prepareSchedulePublication(pool, input);
  const published = await commitSchedulePublication(pool, {
    ...sessionInput(input), prepared,
    expectedScheduleVersion: input.expectedScheduleVersion,
    ...(input.reviewedPublishedScheduleVersion === undefined ? {} : {
      reviewedPublishedScheduleVersion: input.reviewedPublishedScheduleVersion
    }),
    acknowledgedOverrideIds: input.acknowledgedOverrideIds ?? [],
    idempotencyKey: input.idempotencyKey
  });
  return { prepared, published };
}

export async function reviewPersistedScheduleReplacement(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
    readonly scheduleVersionId: string;
  }
) {
  const prepared = await prepareSchedulePublication(pool, input);
  const review = await reviewScheduleReplacementOverrides(pool, {
    ...sessionInput(input),
    scheduleVersionId: input.scheduleVersionId,
    assignments: prepared.assignments
  });
  if (review === null || review.draftScheduleId !== input.scheduleVersionId) {
    throw new SchedulingNotFoundError();
  }
  return review;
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
  let expectedTargetVersion: number;
  let replacement: Parameters<typeof applyScheduleOverride>[1]["replacement"];
  if (context.state === "published" && context.supersededByAssignmentId === null) {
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
    expectedTargetVersion = context.version;
    replacement = {
      employeeLocationId,
      ...interval,
      responsibilities: context.responsibilities,
      overlapApproved: false
    };
  } else if (context.state === "superseded" && context.supersededByAssignmentId !== null &&
      context.version > 1) {
    const resulting = await getScheduleAssignmentContext(pool, {
      ...session,
      locationId: input.locationId,
      scheduleVersionId: input.scheduleVersionId,
      assignmentId: context.supersededByAssignmentId
    });
    if (resulting === null || resulting.locationId !== input.locationId ||
        resulting.scheduleVersionId !== input.scheduleVersionId) throw new SchedulingNotFoundError();
    const requestedInterval = materializeOverrideInterval({
      localDate: context.localDate,
      timezone: context.timezone,
      startsAt: input.startsAt,
      endsAt: input.endsAt
    });
    if (resulting.subjectMembershipId !== input.subjectMembershipId ||
        resulting.resolvedStartAt !== requestedInterval.resolvedStartAt ||
        resulting.resolvedEndAt !== requestedInterval.resolvedEndAt) {
      throw new SchedulingStateConflictError();
    }
    expectedTargetVersion = context.version - 1;
    replacement = {
      employeeLocationId: resulting.employeeLocationId,
      localStartAt: resulting.localStartAt,
      localEndAt: resulting.localEndAt,
      resolvedStartAt: resulting.resolvedStartAt,
      resolvedEndAt: resulting.resolvedEndAt,
      startUtcOffsetSeconds: resulting.startUtcOffsetSeconds,
      endUtcOffsetSeconds: resulting.endUtcOffsetSeconds,
      responsibilities: resulting.responsibilities,
      overlapApproved: false
    };
  } else {
    throw new SchedulingStateConflictError();
  }
  const result = await applyScheduleOverride(pool, {
    ...session,
    targetAssignmentId: input.assignmentId,
    expectedTargetVersion,
    expectedScheduleVersion: input.expectedScheduleVersion,
    replacement,
    ...(input.notes === undefined ? {} : { reason: input.notes }),
    idempotencyKey: input.idempotencyKey
  });
  return { context, result };
}

export function publicCurrentScheduleAssignment(
  context: ScheduleAssignmentContext | CurrentPublishedScheduleProjectionAssignment,
  locationLabel: string
): PublicScheduleAssignment {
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
    .map((context) => publicCurrentScheduleAssignment(context, input.locationLabel))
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
  const rows: readonly DatedShiftAssignment[] | null = await listDatedShiftAssignments(pool, {
    ...session,
    locationId: input.locationId,
    fromDate: input.fromDate,
    throughDate: input.throughDate
  });
  if (rows === null) throw new SchedulingNotFoundError();
  const contexts = await Promise.all(rows.map((row) => getScheduleAssignmentContext(pool, {
    ...session,
    locationId: input.locationId,
    scheduleVersionId: row.scheduleVersionId,
    assignmentId: row.assignmentId
  })));
  if (contexts.some((context) => context === null)) throw new SchedulingNotFoundError();
  return (contexts as ScheduleAssignmentContext[]).map((context) =>
    publicCurrentScheduleAssignment(context, input.locationLabel)
  );
}

export async function listLocationScheduleAssignments(
  pool: DatabasePool,
  input: ScheduleSessionContext & {
    readonly locationId: string;
  }
): Promise<PublicCurrentScheduleProjection> {
  const session = sessionInput(input);
  const projection = await getCurrentPublishedScheduleProjection(pool, {
    ...session,
    locationId: input.locationId
  });
  if (projection === null || projection.locationId !== input.locationId) throw new SchedulingNotFoundError();
  const empty = projection.currentScheduleVersionId === null && projection.currentScheduleVersion === null &&
    projection.scheduleStatus === null && projection.fromDate === null && projection.throughDate === null &&
    projection.assignments.length === 0;
  const populated = projection.currentScheduleVersionId !== null && projection.currentScheduleVersion !== null &&
    projection.scheduleStatus === "published" && projection.fromDate !== null && projection.throughDate !== null &&
    projection.assignments.every((assignment) => assignment.locationId === projection.locationId &&
      assignment.locationLabel === projection.locationLabel && assignment.timezone === projection.timezone &&
      assignment.scheduleVersionId === projection.currentScheduleVersionId && assignment.state === "published");
  if (!empty && !populated) {
    throw new SchedulingStateConflictError();
  }
  return {
    locationId: projection.locationId,
    locationLabel: projection.locationLabel,
    timezone: projection.timezone,
    currentScheduleVersionId: projection.currentScheduleVersionId,
    currentScheduleVersion: projection.currentScheduleVersion,
    scheduleStatus: projection.scheduleStatus,
    fromDate: projection.fromDate,
    throughDate: projection.throughDate,
    assignments: projection.assignments
      .map((assignment) => publicCurrentScheduleAssignment(assignment, assignment.locationLabel))
      .sort((left, right) => left.id.localeCompare(right.id))
  };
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
