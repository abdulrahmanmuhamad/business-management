import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  approveOrExtendSupportGrant,
  classifyTimekeepingError,
  assignLocation,
  createScheduleVersion,
  createDatabasePool,
  createTemporaryCoverageGrantForSubject,
  createTenantFoundation,
  createTimeLog,
  delegatePermission,
  getOwnPay,
  listEmployeeLocations,
  listTimeLogs,
  listUnscheduledWork,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  requestSupportGrant,
  revokeShiftAssignment,
  revokeTemporaryCoverageGrantForSubject,
  reviewUnscheduledWork,
  setEffectiveRate,
  setPayday,
  submitUnscheduledWork,
  correctTimeLog,
  correctUnscheduledWork,
  withApplicationTransaction,
  type DatabasePool,
  type MutationReceipt,
  type PublishedAssignmentInput,
  type TenantClient,
  type TimeLogCorrectionInput,
  TimekeepingAuthorizationError
} from "@bm/database";
import { clockedWhole } from "../support/own-clock.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) {
  throw new Error("BM-015 integration tests require isolated test database URLs.");
}

const pool = createDatabasePool(runtimeUrl);
const inspector = createDatabasePool(migrationUrl);

interface Actor {
  readonly userId: string;
  readonly membershipId: string;
  readonly sessionId: string;
  readonly employeeLocationId?: string;
}

interface Fixture {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly locationId: string;
  readonly otherLocationId: string;
  readonly owner: Actor;
}

interface WeekTimes {
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly rateStart: string;
  readonly splitAt: string;
  readonly logStart: string;
  readonly breakStart: string;
  readonly breakEnd: string;
  readonly logEnd: string;
  readonly payDate: string;
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`,
    name: `Synthetic ${label}`,
    emailVerified: true
  });
}

async function session(
  userId: string,
  tenantId: string | null,
  supportGrantId: string | null = null,
  authMethod: "email_otp" | "passkey" = "passkey"
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id,selected_support_grant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours',$4,
             statement_timestamp(),$5,$6)`,
    [id, userId, randomUUID().replaceAll("-", ""), authMethod, tenantId, supportGrantId]
  );
  return id;
}

async function fixture(label: string, timezone = "America/New_York"): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const otherLocationId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    legalEntityId,
    locationId,
    tenantName: `Synthetic ${label} tenant`,
    legalEntityName: `Synthetic ${label} entity`,
    locationName: `Synthetic ${label} location`,
    locationType: "gas_station",
    timezone,
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  await inspector.query(
    `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
        currency_precision,pnc_window_cutoff,business_day_cutoff)
       VALUES ($1,$2,$3,$4,'gas_station',$5,'USD',2,'22:00','04:00')`,
    [tenantId, otherLocationId, legalEntityId, `Synthetic ${label} other`, timezone]
  );
  const ownerUserId = await identity(`${label}-owner`);
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  return {
    tenantId,
    legalEntityId,
    locationId,
    otherLocationId,
    owner: {
      userId: ownerUserId,
      membershipId: ownerMembershipId,
      sessionId: await session(ownerUserId, tenantId)
    }
  };
}

async function employee(target: Fixture, label: string, locationId = target.locationId): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role: "employee",
    idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    membershipId,
    locationId,
    role: "employee",
    activeFrom: "2020-01-01",
    idempotencyKey: randomUUID()
  });
  return {
    userId,
    membershipId,
    employeeLocationId,
    sessionId: await session(userId, target.tenantId)
  };
}

async function manager(target: Fixture, label: string, locationId = target.locationId): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role: "manager",
    idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    membershipId,
    locationId,
    role: "manager",
    activeFrom: "2020-01-01",
    idempotencyKey: randomUUID()
  });
  return {
    userId,
    membershipId,
    employeeLocationId,
    sessionId: await session(userId, target.tenantId)
  };
}

async function grantOperations(
  target: Fixture,
  subjectMembershipId: string,
  locationId: string,
  actions: readonly ("view" | "create" | "edit" | "cancel" | "approve" | "manage_settings")[]
): Promise<string> {
  return delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: {
      locationId,
      feature: "operations",
      actions,
      fields: ["operations.*", "payroll"],
      canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
}

async function grantScheduleWorkCoverage(
  target: Fixture,
  subjectMembershipId: string,
  locationId = target.locationId
): Promise<void> {
  await delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: {
      locationId,
      feature: "schedules",
      actions: ["create"],
      fields: ["operations.*"],
      canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
}

function scheduledAssignment(
  employeeLocationId: string,
  overrides: Partial<PublishedAssignmentInput> = {}
): PublishedAssignmentInput {
  return {
    employeeLocationId,
    localDate: "2026-09-17",
    localStartAt: "2026-09-17T06:00:00",
    localEndAt: "2026-09-17T18:00:00",
    resolvedStartAt: "2026-09-17T10:00:00Z",
    resolvedEndAt: "2026-09-17T22:00:00Z",
    startUtcOffsetSeconds: -14400,
    endUtcOffsetSeconds: -14400,
    responsibilities: ["operations"],
    overlapApproved: false,
    ...overrides
  };
}

async function publishSchedule(
  target: Fixture,
  assignments: readonly PublishedAssignmentInput[],
  label = "BM-015 correction schedule"
): Promise<{ readonly version: number; readonly assignmentIds: readonly string[] }> {
  const draft = await createScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    locationId: target.locationId,
    label,
    idempotencyKey: randomUUID()
  });
  const published = await publishScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    scheduleVersionId: draft.scheduleVersionId,
    expectedScheduleVersion: draft.version,
    assignments,
    idempotencyKey: randomUUID()
  });
  return { version: published.version, assignmentIds: published.assignmentIds };
}

async function scheduledLogFixture(
  label: string,
  assignmentOverrides: Partial<PublishedAssignmentInput> = {},
  initial: {
    readonly startsAt?: string;
    readonly endsAt?: string;
    readonly breaks?: readonly { readonly startsAt: string; readonly endsAt: string }[];
  } = {}
) {
  const target = await fixture(label);
  const subject = await employee(target, `${label}-employee`);
  const employeeLocationId = requireEmployeeLocationId(subject, `${label} employee`);
  const operationsPermissionId = await grantOperations(
    target, subject.membershipId, target.locationId, ["view", "create", "edit"]
  );
  await grantScheduleWorkCoverage(target, subject.membershipId);
  const published = await publishSchedule(target, [scheduledAssignment(employeeLocationId, assignmentOverrides)], label);
  const assignmentId = published.assignmentIds[0];
  if (assignmentId === undefined) throw new Error("Published assignment missing.");
  await clockedWhole(inspector, assignmentId);
  const log = await createTimeLog(pool, {
    sessionId: subject.sessionId,
    locationId: target.locationId,
    employeeLocationId,
    shiftAssignmentId: assignmentId,
    startsAt: initial.startsAt ?? "2026-09-17T11:00:00Z",
    endsAt: initial.endsAt ?? "2026-09-17T15:00:00Z",
    breaks: initial.breaks ?? [],
    idempotencyKey: randomUUID()
  });
  return {
    target, subject, employeeLocationId, assignmentId,
    scheduleVersion: published.version, operationsPermissionId, log
  };
}

async function timeLogSideEffects(
  tenantId: string,
  timeLogId: string,
  idempotencyKey?: string,
  actorUserId?: string
) {
  const result = await inspector.query<{
    snapshot_key: string | null;
    current_version: number;
    current_state: string;
    current_revision_id: string;
    revision_count: string;
    break_count: string;
    audit_count: string;
    outbox_count: string;
    idempotency_count: string;
    idempotency_records: unknown;
    current_worked_seconds: string;
  }>(
    `SELECT $3::text AS snapshot_key,
            log.current_version,
            log.current_state,
            log.current_revision_id,
            (SELECT count(*) FROM bm.time_log_revisions WHERE tenant_id=$1 AND time_log_id=$2) AS revision_count,
            (SELECT count(*) FROM bm.time_log_breaks b
              JOIN bm.time_log_revisions r ON r.tenant_id=b.tenant_id AND r.id=b.time_log_revision_id
             WHERE r.tenant_id=$1 AND r.time_log_id=$2) AS break_count,
            (SELECT count(*) FROM bm.audit_events
              WHERE tenant_id=$1 AND record_type='time_log' AND record_id=$2) AS audit_count,
            (SELECT count(*) FROM bm.outbox_events
              WHERE tenant_id=$1 AND aggregate_type='time_log' AND aggregate_id=$2) AS outbox_count,
            (SELECT count(*) FROM bm.idempotency_records
              WHERE tenant_id=$1 AND operation='timekeeping.time_log.correct'
                AND ($3::text IS NULL OR idempotency_key=$3)
                AND ($4::uuid IS NULL OR actor_id=$4)) AS idempotency_count,
            (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'idempotency_key', idempotency_key,
                'request_hash', request_hash,
                'response', response
              ) ORDER BY idempotency_key), '[]'::jsonb)
               FROM bm.idempotency_records
              WHERE tenant_id=$1 AND operation='timekeeping.time_log.correct'
                AND ($3::text IS NULL OR idempotency_key=$3)
                AND ($4::uuid IS NULL OR actor_id=$4)) AS idempotency_records,
            revision.worked_seconds::text AS current_worked_seconds
       FROM bm.time_logs log
       JOIN bm.time_log_revisions revision
         ON revision.tenant_id=log.tenant_id AND revision.id=log.current_revision_id
      WHERE log.tenant_id=$1 AND log.id=$2`,
    [tenantId, timeLogId, idempotencyKey ?? null, actorUserId ?? null]
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Missing time log side-effect snapshot.");
  return row;
}

async function authorizationCatalogSnapshot() {
  const result = await inspector.query<{
    database_acl: string | null;
    policy_count: string;
    membership_count: string;
  }>(
    `SELECT (SELECT datacl::text FROM pg_database WHERE datname=current_database()) AS database_acl,
            (SELECT count(*)::text FROM pg_policy) AS policy_count,
            (SELECT count(*)::text FROM pg_auth_members) AS membership_count`
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Missing authorization catalog snapshot.");
  return row;
}

async function currentWeekTimes(database: DatabasePool): Promise<WeekTimes> {
  const result = await database.query<WeekTimes>(
    `WITH basis AS (
       SELECT (((statement_timestamp() AT TIME ZONE 'America/New_York')::date -
         ((EXTRACT(ISODOW FROM (statement_timestamp() AT TIME ZONE 'America/New_York')::date)::integer - 1) * interval '1 day'))::date) AS period_start
     )
     SELECT to_char(period_start, 'YYYY-MM-DD') AS "periodStart",
            to_char(period_start + 6, 'YYYY-MM-DD') AS "periodEnd",
            bm.operations_utc_text((period_start::timestamp + time '00:00') AT TIME ZONE 'America/New_York') AS "rateStart",
            bm.operations_utc_text((period_start::timestamp + time '11:00') AT TIME ZONE 'America/New_York') AS "splitAt",
            bm.operations_utc_text((period_start::timestamp + time '09:00') AT TIME ZONE 'America/New_York') AS "logStart",
            bm.operations_utc_text((period_start::timestamp + time '10:00') AT TIME ZONE 'America/New_York') AS "breakStart",
            bm.operations_utc_text((period_start::timestamp + time '10:15') AT TIME ZONE 'America/New_York') AS "breakEnd",
            bm.operations_utc_text((period_start::timestamp + time '13:00') AT TIME ZONE 'America/New_York') AS "logEnd",
            to_char(period_start + 10, 'YYYY-MM-DD') AS "payDate"
       FROM basis`
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Could not resolve current test week.");
  return row;
}

async function timeLogState(tenantId: string, timeLogId: string) {
  return (await inspector.query<{ current_state: string; current_version: number }>(
    "SELECT current_state, current_version FROM bm.time_logs WHERE tenant_id=$1 AND id=$2",
    [tenantId, timeLogId]
  )).rows[0];
}

async function timeLogAuthority(tenantId: string, timeLogId: string) {
  const result = await inspector.query<{
    authorization_basis: string;
    schedule_authority_id: string | null;
    shift_assignment_id: string | null;
    employee_location_assignment_id: string;
    subject_membership_id: string;
    current_version: number;
    starts_at: string;
    ends_at: string;
  }>(
    `SELECT log.authorization_basis,
            log.schedule_authority_id,
            revision.shift_assignment_id,
            log.employee_location_assignment_id,
            log.subject_membership_id,
            log.current_version,
            bm.operations_utc_text(revision.starts_at) AS starts_at,
            bm.operations_utc_text(revision.ends_at) AS ends_at
       FROM bm.time_logs AS log
       JOIN bm.time_log_revisions AS revision
         ON revision.tenant_id=log.tenant_id
        AND revision.id=log.current_revision_id
      WHERE log.tenant_id=$1 AND log.id=$2`,
    [tenantId, timeLogId]
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Missing time log authority snapshot.");
  return row;
}

function requireEmployeeLocationId(actor: Actor, label: string): string {
  if (actor.employeeLocationId === undefined) {
    throw new Error(`${label} fixture did not create an employee-location assignment.`);
  }
  return actor.employeeLocationId;
}

function requireApprovedTimeLogId(record: { readonly approved_time_log_id: string | null }, label: string): string {
  if (record.approved_time_log_id === null) {
    throw new Error(`${label} did not link an approved time log.`);
  }
  return record.approved_time_log_id;
}

async function temporaryLogFixture(label: string, options: {
  readonly grantStartsAt?: string;
  readonly grantEndsAt?: string;
  readonly logStartsAt?: string;
  readonly logEndsAt?: string;
} = {}) {
  const target = await fixture(label);
  const subject = await employee(target, `${label}-employee`);
  const employeeLocationId = requireEmployeeLocationId(subject, `${label} employee`);
  const operationsPermissionId = await grantOperations(
    target, subject.membershipId, target.locationId, ["view", "create", "edit"]
  );
  const grant = await createTemporaryCoverageGrantForSubject(pool, {
    sessionId: target.owner.sessionId,
    locationId: target.locationId,
    subjectMembershipId: subject.membershipId,
    startsAt: options.grantStartsAt ?? "2026-09-17T10:00:00Z",
    endsAt: options.grantEndsAt ?? "2026-09-17T18:00:00Z",
    actions: ["create"],
    fields: ["operations.*"],
    reason: `Synthetic ${label} temporary work coverage`,
    idempotencyKey: randomUUID()
  });
  await clockedWhole(inspector, grant.temporaryCoverageGrantId);
  const log = await createTimeLog(pool, {
    sessionId: subject.sessionId,
    locationId: target.locationId,
    employeeLocationId,
    shiftAssignmentId: randomUUID(),
    startsAt: options.logStartsAt ?? "2026-09-17T11:00:00Z",
    endsAt: options.logEndsAt ?? "2026-09-17T12:00:00Z",
    breaks: [],
    idempotencyKey: randomUUID()
  });
  expect(await timeLogAuthority(target.tenantId, log.id)).toMatchObject({
    authorization_basis: "temporary_assignment",
    schedule_authority_id: grant.temporaryCoverageGrantId,
    shift_assignment_id: null,
    employee_location_assignment_id: employeeLocationId,
    subject_membership_id: subject.membershipId
  });
  return { target, subject, employeeLocationId, operationsPermissionId, grant, log };
}

interface ReplayRaceMutation {
  readonly statement: string;
  readonly parameters: readonly unknown[];
}

interface ReplayRaceCase {
  readonly tenantId: string;
  readonly timeLogId: string;
  readonly actorUserId: string;
  readonly paySessionId: string;
  readonly input: TimeLogCorrectionInput;
  readonly storedResponse: MutationReceipt;
  readonly mutation: ReplayRaceMutation;
  readonly restoreAuthority?: () => Promise<void>;
}

async function beginApplication(client: TenantClient): Promise<number> {
  await client.query("BEGIN");
  await client.query("SET LOCAL ROLE bm_app");
  const row = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0];
  if (row === undefined) throw new Error("Replay test session did not expose its backend PID.");
  return row.pid;
}

async function beginInspector(client: TenantClient): Promise<number> {
  await client.query("BEGIN");
  const row = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0];
  if (row === undefined) throw new Error("Invalidation test session did not expose its backend PID.");
  return row.pid;
}

async function replayInsideOpenTransaction(
  client: TenantClient,
  input: TimeLogCorrectionInput
): Promise<MutationReceipt> {
  try {
    const result = await client.query<{ result: MutationReceipt }>(
      `SELECT bm.correct_time_log(
         $1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8::smallint,$9::jsonb,$10,$11
       ) AS result`,
      [input.sessionId, input.supportGrantId ?? null, input.locationId, input.timeLogId,
        input.expectedVersion, input.startsAt, input.endsAt, 0,
        JSON.stringify(input.breaks.map((item) => ({
          starts_at: item.startsAt,
          ends_at: item.endsAt
        }))), input.notes ?? "", input.idempotencyKey]
    );
    const value = result.rows[0]?.result;
    if (value === undefined) throw new Error("Replay transaction returned no result.");
    return value;
  } catch (error) {
    throw classifyTimekeepingError(error) ?? error;
  }
}

async function expectDatabaseBlocking(waitingPid: number, blockerPid: number): Promise<void> {
  let lastState: unknown;
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const row = (await inspector.query<{
      state: string;
      wait_event_type: string | null;
      blockers: number[];
      query: string;
    }>(
      `SELECT activity.state, activity.wait_event_type,
              pg_blocking_pids(activity.pid) AS blockers, activity.query
         FROM pg_stat_activity AS activity
        WHERE activity.pid=$1`,
      [waitingPid]
    )).rows[0];
    lastState = row;
    if (row?.blockers.includes(blockerPid) === true) return;
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
  }
  throw new Error(
    `Backend ${waitingPid} never demonstrably blocked behind ${blockerPid}: ${JSON.stringify(lastState)}`
  );
}

function expectCanonicalAuthorization(error: unknown): void {
  expect(error).toBeInstanceOf(TimekeepingAuthorizationError);
  expect(error).toMatchObject({
    name: "TimekeepingAuthorizationError",
    code: "FORBIDDEN",
    message: "Timekeeping access is not authorized."
  });
  for (const privateField of [
    "detail", "schema", "table", "column", "constraint", "routine", "query", "sql", "where"
  ]) {
    expect(Object.prototype.hasOwnProperty.call(error, privateField)).toBe(false);
  }
}

async function invalidationFirst(race: ReplayRaceCase): Promise<unknown> {
  const replayClient = await pool.connect();
  const invalidatorClient = await inspector.connect();
  let replayOutcome: Promise<
    { readonly status: "fulfilled"; readonly value: MutationReceipt } |
    { readonly status: "rejected"; readonly reason: unknown }
  > | undefined;
  try {
    const invalidatorPid = await beginInspector(invalidatorClient);
    await invalidatorClient.query(race.mutation.statement, [...race.mutation.parameters]);
    const replayPid = await beginApplication(replayClient);
    replayOutcome = replayInsideOpenTransaction(replayClient, race.input).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (reason: unknown) => ({ status: "rejected" as const, reason })
    );
    await expectDatabaseBlocking(replayPid, invalidatorPid);
    await invalidatorClient.query("COMMIT");
    const outcome = await replayOutcome;
    if (outcome.status === "rejected") return outcome.reason;
    throw new Error("Replay unexpectedly succeeded after invalidation committed first.");
  } finally {
    if (replayOutcome !== undefined) await replayOutcome;
    await replayClient.query("ROLLBACK").catch(() => undefined);
    await invalidatorClient.query("ROLLBACK").catch(() => undefined);
    replayClient.release();
    invalidatorClient.release();
  }
}

async function replayFirst(race: ReplayRaceCase): Promise<MutationReceipt> {
  const replayClient = await pool.connect();
  const invalidatorClient = await inspector.connect();
  let mutationPromise: Promise<unknown> | undefined;
  try {
    const replayPid = await beginApplication(replayClient);
    const replayed = await replayInsideOpenTransaction(replayClient, race.input);
    const invalidatorPid = await beginInspector(invalidatorClient);
    mutationPromise = invalidatorClient.query(race.mutation.statement, [...race.mutation.parameters]);
    await expectDatabaseBlocking(invalidatorPid, replayPid);
    await replayClient.query("COMMIT");
    await mutationPromise;
    await invalidatorClient.query("COMMIT");
    return replayed;
  } finally {
    if (mutationPromise !== undefined) await mutationPromise.catch(() => undefined);
    await replayClient.query("ROLLBACK").catch(() => undefined);
    await invalidatorClient.query("ROLLBACK").catch(() => undefined);
    replayClient.release();
    invalidatorClient.release();
  }
}

async function proveBothSerializationOrders(
  makeRace: (ordering: "invalidation-first" | "replay-first") => Promise<ReplayRaceCase>
): Promise<void> {
  const invalidationWinner = await makeRace("invalidation-first");
  const beforeInvalidation = await timeLogSideEffects(
    invalidationWinner.tenantId,
    invalidationWinner.timeLogId,
    invalidationWinner.input.idempotencyKey,
    invalidationWinner.actorUserId
  );
  const payBeforeInvalidation = await getOwnPay(pool, {
    sessionId: invalidationWinner.paySessionId,
    limit: 10
  });
  expectCanonicalAuthorization(await invalidationFirst(invalidationWinner));
  expect(await timeLogSideEffects(
    invalidationWinner.tenantId,
    invalidationWinner.timeLogId,
    invalidationWinner.input.idempotencyKey,
    invalidationWinner.actorUserId
  )).toEqual(beforeInvalidation);
  await invalidationWinner.restoreAuthority?.();
  expect(await getOwnPay(pool, {
    sessionId: invalidationWinner.paySessionId,
    limit: 10
  })).toEqual(payBeforeInvalidation);

  const replayWinner = await makeRace("replay-first");
  const beforeReplay = await timeLogSideEffects(
    replayWinner.tenantId,
    replayWinner.timeLogId,
    replayWinner.input.idempotencyKey,
    replayWinner.actorUserId
  );
  const payBeforeReplay = await getOwnPay(pool, { sessionId: replayWinner.paySessionId, limit: 10 });
  await expect(replayFirst(replayWinner)).resolves.toEqual(replayWinner.storedResponse);
  expect(await timeLogSideEffects(
    replayWinner.tenantId,
    replayWinner.timeLogId,
    replayWinner.input.idempotencyKey,
    replayWinner.actorUserId
  )).toEqual(beforeReplay);
  try {
    await correctTimeLog(pool, replayWinner.input);
    throw new Error("Post-invalidation replay unexpectedly succeeded.");
  } catch (error) {
    expectCanonicalAuthorization(error);
  }
  expect(await timeLogSideEffects(
    replayWinner.tenantId,
    replayWinner.timeLogId,
    replayWinner.input.idempotencyKey,
    replayWinner.actorUserId
  )).toEqual(beforeReplay);
  await replayWinner.restoreAuthority?.();
  expect(await getOwnPay(pool, { sessionId: replayWinner.paySessionId, limit: 10 })).toEqual(payBeforeReplay);
}

function correctionInput(
  fixtureValue: Awaited<ReturnType<typeof scheduledLogFixture>>,
  notes: string,
  support?: { readonly sessionId: string; readonly grantId: string }
): TimeLogCorrectionInput {
  return {
    sessionId: support?.sessionId ?? fixtureValue.subject.sessionId,
    ...(support === undefined ? {} : { supportGrantId: support.grantId }),
    locationId: fixtureValue.target.locationId,
    timeLogId: fixtureValue.log.id,
    expectedVersion: fixtureValue.log.version,
    startsAt: "2026-09-17T12:00:00Z",
    endsAt: "2026-09-17T16:00:00Z",
    breaks: [],
    notes,
    idempotencyKey: randomUUID()
  };
}

async function withIndependentCleanup<T>(
  body: () => Promise<T>,
  stages: readonly { readonly name: string; readonly run: () => Promise<void> }[]
): Promise<T> {
  let outcome: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };
  try {
    outcome = { ok: true, value: await body() };
  } catch (error) {
    outcome = { ok: false, error };
  }

  const cleanupErrors: unknown[] = [];
  const failedStages: string[] = [];
  for (const stage of stages) {
    try {
      await stage.run();
    } catch (error) {
      cleanupErrors.push(error);
      failedStages.push(stage.name);
    }
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      [...(outcome.ok ? [] : [outcome.error]), ...cleanupErrors],
      `Cleanup failed at ${failedStages.join(", ")}; exact-role residual state may remain.`
    );
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

async function supportReplayRace(label: string): Promise<ReplayRaceCase> {
  const scheduled = await scheduledLogFixture(label);
  const administratorUserId = await identity(`${label}-support`);
  await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorUserId]);
  const administratorSessionId = await session(administratorUserId, null, null, "email_otp");
  const startsAt = new Date(Date.now() - 60_000).toISOString();
  const endsAt = new Date(Date.now() + 600_000).toISOString();
  const requested = await requestSupportGrant(pool, {
    sessionId: administratorSessionId,
    administratorId: administratorUserId,
    locationIds: [scheduled.target.locationId],
    actions: ["edit"],
    fields: ["operations.*"],
    startsAt,
    endsAt,
    mode: "FULL",
    recordTypes: ["operations"],
    idempotencyKey: randomUUID()
  });
  const approved = await approveOrExtendSupportGrant(pool, {
    sessionId: scheduled.target.owner.sessionId,
    grantId: requested.id,
    expectedVersion: requested.version,
    startsAt,
    endsAt,
    actions: ["edit"],
    fields: ["operations.*"],
    mode: "FULL",
    recordTypes: ["operations"],
    idempotencyKey: randomUUID()
  });
  const supportSessionId = await session(
    administratorUserId, scheduled.target.tenantId, approved.id, "email_otp"
  );
  const input = correctionInput(scheduled, `${label} support replay`, {
    sessionId: supportSessionId,
    grantId: approved.id
  });
  const storedResponse = await correctTimeLog(pool, input);
  return {
    tenantId: scheduled.target.tenantId,
    timeLogId: scheduled.log.id,
    actorUserId: administratorUserId,
    paySessionId: scheduled.subject.sessionId,
    input,
    storedResponse,
    mutation: {
      statement: `UPDATE bm.support_grants
                    SET status='revoked', revoked_at=transaction_timestamp(),
                        revoked_by_user_id=$2, revoked_actor_kind='support',
                        version=version+1, updated_at=transaction_timestamp()
                  WHERE tenant_id=$1 AND id=$3`,
      parameters: [scheduled.target.tenantId, administratorUserId, approved.id]
    }
  };
}

afterAll(async () => {
  await pool.end();
  await inspector.end();
});

describe("BM-015 timekeeping foundation", () => {
  it.each(["close pool", "terminate sessions"])(
    "attempts every cleanup stage and preserves the test failure when %s fails",
    async (failedStage) => {
      const calls: string[] = [];
      const originalFailure = new Error("original probe failure");
      const cleanupFailure = new Error(`${failedStage} failure`);
      const stages = ["close pool", "terminate sessions", "drop role", "verify residue"];
      const rejected = await withIndependentCleanup(async () => {
        throw originalFailure;
      }, stages.map((name) => ({
        name,
        run: async () => {
          calls.push(name);
          if (name === failedStage) throw cleanupFailure;
        }
      }))).then(() => undefined, (error: unknown) => error);
      expect(rejected).toBeInstanceOf(AggregateError);
      if (!(rejected instanceof AggregateError)) throw new Error("Expected aggregate cleanup failure.");
      expect(rejected.errors).toEqual([originalFailure, cleanupFailure]);
      expect(rejected.message).toContain(failedStage);
      expect(calls).toEqual(stages);
    }
  );

  it.each(["drop role", "verify residue"])("reports %s cleanup failure", async (failedStage) => {
    const calls: string[] = [];
    const cleanupFailure = new Error(`${failedStage} failure`);
    const stages = ["close pool", "terminate sessions", "drop role", "verify residue"];
    const rejected = await withIndependentCleanup(async () => undefined, stages.map((name) => ({
      name,
      run: async () => {
        calls.push(name);
        if (name === failedStage) throw cleanupFailure;
      }
    }))).then(() => undefined, (error: unknown) => error);
    expect(rejected).toBeInstanceOf(AggregateError);
    if (!(rejected instanceof AggregateError)) throw new Error("Expected aggregate cleanup failure.");
    expect(rejected.errors).toEqual([cleanupFailure]);
    expect(rejected.message).toContain(failedStage);
    expect(calls).toEqual(stages);
  });

  it("keeps a real exported-boundary PostgreSQL 42501 on the internal error path", async () => {
    const scheduled = await scheduledLogFixture("bm015-real-acl-42501");
    const input = correctionInput(scheduled, "real PostgreSQL ACL failure");
    const idempotencyKey = input.idempotencyKey;
    const beforeEffects = await timeLogSideEffects(
      scheduled.target.tenantId,
      scheduled.log.id,
      idempotencyKey,
      scheduled.subject.userId
    );
    expect(beforeEffects.snapshot_key).toBe(input.idempotencyKey);
    expect(beforeEffects.idempotency_count).toBe("0");
    expect(beforeEffects.idempotency_records).toEqual([]);
    const beforePay = await getOwnPay(pool, { sessionId: scheduled.subject.sessionId, limit: 10 });
    const beforeCatalog = await authorizationCatalogSnapshot();
    const roleName = `bm015_acl_${randomUUID().replaceAll("-", "")}`;
    const rolePassword = `${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;
    if (!/^bm015_acl_[0-9a-f]{32}$/u.test(roleName) || !/^[0-9a-f]{64}$/u.test(rolePassword)) {
      throw new Error("Generated ephemeral PostgreSQL credentials failed the strict allowlist.");
    }

    let roleCreated = false;
    let ephemeralPool: DatabasePool | undefined;
    await withIndependentCleanup(async () => {
      await inspector.query(
        `CREATE ROLE "${roleName}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${rolePassword}'`
      );
      roleCreated = true;
      const ephemeralUrl = new URL(runtimeUrl);
      ephemeralUrl.username = roleName;
      ephemeralUrl.password = rolePassword;
      ephemeralPool = createDatabasePool(ephemeralUrl.toString());
      let databaseError: unknown;
      try {
        await correctTimeLog(ephemeralPool, input);
      } catch (error) {
        databaseError = error;
      }

      expect(databaseError).toBeDefined();
      expect(databaseError).not.toBeInstanceOf(TimekeepingAuthorizationError);
      expect(databaseError).toMatchObject({ code: "42501" });
      expect(databaseError).not.toMatchObject({ code: "FORBIDDEN" });
      expect(databaseError).not.toMatchObject({ code: "BM403" });
      const afterEffects = await timeLogSideEffects(
        scheduled.target.tenantId, scheduled.log.id, idempotencyKey, scheduled.subject.userId
      );
      expect(afterEffects.snapshot_key).toBe(input.idempotencyKey);
      expect(afterEffects).toEqual(beforeEffects);
      expect(await getOwnPay(pool, { sessionId: scheduled.subject.sessionId, limit: 10 })).toEqual(beforePay);
    }, [
      { name: "close ephemeral pool", run: async () => { await ephemeralPool?.end(); } },
      { name: "terminate exact-role sessions", run: async () => {
        if (!roleCreated) return;
        await inspector.query(
          `SELECT pg_terminate_backend(pid)
             FROM pg_stat_activity
            WHERE usename=$1 AND pid<>pg_backend_pid()`,
          [roleName]
        );
      } },
      { name: "drop exact role", run: async () => {
        if (roleCreated) await inspector.query(`DROP ROLE IF EXISTS "${roleName}"`);
      } },
      { name: "verify exact role and sessions", run: async () => {
        const residue = await inspector.query<{ roles: string; sessions: string }>(
          `SELECT (SELECT count(*)::text FROM pg_roles WHERE rolname=$1) AS roles,
                  (SELECT count(*)::text FROM pg_stat_activity WHERE usename=$1) AS sessions`,
          [roleName]
        );
        expect(residue.rows[0]).toEqual({ roles: "0", sessions: "0" });
      } },
      { name: "verify authorization catalog", run: async () => {
        expect(await authorizationCatalogSnapshot()).toEqual(beforeCatalog);
      } }
    ]);
  });

  it("revalidates scheduled corrections that remain fully contained, including exact boundaries", async () => {
    const { target, subject, log } = await scheduledLogFixture("bm015-correct-contained");

    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T11:00:00Z",
      endsAt: "2026-09-17T15:00:00Z",
      breaks: [],
      notes: "fully contained",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ id: log.id, version: 2, status: "active" });
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: 2,
      startsAt: "2026-09-17T10:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "starts exactly at coverage start",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ id: log.id, version: 3, status: "active" });
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: 3,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T22:00:00Z",
      breaks: [],
      notes: "ends exactly at coverage end",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ id: log.id, version: 4, status: "active" });
  });

  it("rejects scheduled corrections that are partial, outside, grace-only, or cross-fragment", async () => {
    const { target, subject, log } = await scheduledLogFixture("bm015-correct-rejects");
    const rejected: readonly [string, string, string][] = [
      ["partially before the shift", "2026-09-17T09:45:00Z", "2026-09-17T10:15:00Z"],
      ["partially after the shift", "2026-09-17T21:45:00Z", "2026-09-17T22:15:00Z"],
      ["entirely before the shift", "2026-09-17T09:30:00Z", "2026-09-17T09:45:00Z"],
      ["entirely after the shift", "2026-09-17T22:15:00Z", "2026-09-17T22:45:00Z"],
      ["covered only by live-access grace", "2026-09-17T09:40:00Z", "2026-09-17T09:55:00Z"]
    ];
    for (const [notes, startsAt, endsAt] of rejected) {
      const key = randomUUID();
      const before = await timeLogSideEffects(target.tenantId, log.id, key, subject.userId);
      await expect(correctTimeLog(pool, {
        sessionId: subject.sessionId,
        locationId: target.locationId,
        timeLogId: log.id,
        expectedVersion: log.version,
        startsAt,
        endsAt,
        breaks: [],
        notes,
        idempotencyKey: key
      })).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await timeLogSideEffects(target.tenantId, log.id, key, subject.userId)).toEqual(before);
    }

    const second = await scheduledLogFixture("bm015-correct-fragments", {
      localEndAt: "2026-09-17T10:00:00",
      resolvedEndAt: "2026-09-17T14:00:00Z"
    }, {
      startsAt: "2026-09-17T11:00:00Z",
      endsAt: "2026-09-17T13:00:00Z"
    });
    await publishSchedule(second.target, [
      scheduledAssignment(second.employeeLocationId, {
        localDate: "2026-09-18",
        localStartAt: "2026-09-18T06:00:00",
        localEndAt: "2026-09-18T10:00:00",
        resolvedStartAt: "2026-09-18T10:00:00Z",
        resolvedEndAt: "2026-09-18T14:00:00Z"
      }),
      scheduledAssignment(second.employeeLocationId, {
        localDate: "2026-09-18",
        localStartAt: "2026-09-18T10:00:00",
        localEndAt: "2026-09-18T14:00:00",
        resolvedStartAt: "2026-09-18T14:00:00Z",
        resolvedEndAt: "2026-09-18T18:00:00Z"
      })
    ], "BM-015 adjacent fragments");
    await expect(correctTimeLog(pool, {
      sessionId: second.subject.sessionId,
      locationId: second.target.locationId,
      timeLogId: second.log.id,
      expectedVersion: second.log.version,
      startsAt: "2026-09-18T11:00:00Z",
      endsAt: "2026-09-18T17:00:00Z",
      breaks: [],
      notes: "crosses two fragments",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("keeps overnight and DST correction coverage and elapsed seconds exact", async () => {
    const overnight = await scheduledLogFixture("bm015-correct-overnight", {
      localDate: "2026-09-17",
      localStartAt: "2026-09-17T20:00:00",
      localEndAt: "2026-09-18T02:00:00",
      resolvedStartAt: "2026-09-18T00:00:00Z",
      resolvedEndAt: "2026-09-18T06:00:00Z"
    }, { startsAt: "2026-09-18T01:00:00Z", endsAt: "2026-09-18T03:00:00Z" });
    await expect(correctTimeLog(pool, {
      sessionId: overnight.subject.sessionId,
      locationId: overnight.target.locationId,
      timeLogId: overnight.log.id,
      expectedVersion: overnight.log.version,
      startsAt: "2026-09-18T00:30:00Z",
      endsAt: "2026-09-18T05:30:00Z",
      breaks: [],
      notes: "valid overnight correction",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ version: 2 });
    await expect(correctTimeLog(pool, {
      sessionId: overnight.subject.sessionId,
      locationId: overnight.target.locationId,
      timeLogId: overnight.log.id,
      expectedVersion: 2,
      startsAt: "2026-09-17T23:30:00Z",
      endsAt: "2026-09-18T01:00:00Z",
      breaks: [],
      notes: "invalid overnight outside",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });

    const spring = await scheduledLogFixture("bm015-correct-spring", {
      localDate: "2026-03-08",
      localStartAt: "2026-03-08T01:30:00",
      localEndAt: "2026-03-08T03:30:00",
      resolvedStartAt: "2026-03-08T06:30:00Z",
      resolvedEndAt: "2026-03-08T07:30:00Z",
      startUtcOffsetSeconds: -18000,
      endUtcOffsetSeconds: -14400
    }, { startsAt: "2026-03-08T06:45:00Z", endsAt: "2026-03-08T07:15:00Z" });
    await correctTimeLog(pool, {
      sessionId: spring.subject.sessionId,
      locationId: spring.target.locationId,
      timeLogId: spring.log.id,
      expectedVersion: spring.log.version,
      startsAt: "2026-03-08T06:30:00Z",
      endsAt: "2026-03-08T07:30:00Z",
      breaks: [],
      notes: "spring-forward exact elapsed",
      idempotencyKey: randomUUID()
    });
    expect((await timeLogSideEffects(spring.target.tenantId, spring.log.id)).current_worked_seconds).toBe("3600.000000");

    const fall = await scheduledLogFixture("bm015-correct-fall", {
      localDate: "2026-11-01",
      localStartAt: "2026-11-01T00:30:00",
      localEndAt: "2026-11-01T02:30:00",
      resolvedStartAt: "2026-11-01T04:30:00Z",
      resolvedEndAt: "2026-11-01T07:30:00Z",
      startUtcOffsetSeconds: -14400,
      endUtcOffsetSeconds: -18000
    }, { startsAt: "2026-11-01T05:00:00Z", endsAt: "2026-11-01T06:00:00Z" });
    await correctTimeLog(pool, {
      sessionId: fall.subject.sessionId,
      locationId: fall.target.locationId,
      timeLogId: fall.log.id,
      expectedVersion: fall.log.version,
      startsAt: "2026-11-01T04:30:00Z",
      endsAt: "2026-11-01T07:30:00Z",
      breaks: [],
      notes: "fall-back exact elapsed",
      idempotencyKey: randomUUID()
    });
    expect((await timeLogSideEffects(fall.target.tenantId, fall.log.id)).current_worked_seconds).toBe("10800.000000");
  });

  it("revalidates breaks after coverage and deducts valid breaks once", async () => {
    const { target, subject, log } = await scheduledLogFixture("bm015-correct-breaks", {}, {
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      breaks: [{ startsAt: "2026-09-17T13:00:00Z", endsAt: "2026-09-17T13:30:00Z" }]
    });
    const invalidKey = randomUUID();
    const before = await timeLogSideEffects(target.tenantId, log.id, invalidKey, subject.userId);
    await expect(withApplicationTransaction(pool, (client) => client.query(
      `SELECT bm.correct_time_log($1,NULL,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7::smallint,$8::jsonb,$9,$10)`,
      [subject.sessionId, target.locationId, log.id, log.version, "2026-09-17T14:00:00Z",
        "2026-09-17T18:00:00Z", 0, JSON.stringify([{ starts_at: "2026-09-17T13:00:00Z", ends_at: "2026-09-17T13:30:00Z" }]),
        "invalid break now outside corrected interval", invalidKey]
    ))).rejects.toMatchObject({ code: "BM422" });
    expect(await timeLogSideEffects(target.tenantId, log.id, invalidKey, subject.userId)).toEqual(before);

    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T14:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      breaks: [{ startsAt: "2026-09-17T15:00:00Z", endsAt: "2026-09-17T15:30:00Z" }],
      notes: "valid break inside corrected interval",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ version: 2 });
    expect((await timeLogSideEffects(target.tenantId, log.id)).current_worked_seconds).toBe("12600.000000");
  });

  it("allows self, manager, and temporary-authorized corrections only with valid current coverage", async () => {
    const selfCase = await scheduledLogFixture("bm015-correct-self");
    await expect(correctTimeLog(pool, {
      sessionId: selfCase.subject.sessionId,
      locationId: selfCase.target.locationId,
      timeLogId: selfCase.log.id,
      expectedVersion: selfCase.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "self valid coverage",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ version: 2 });

    const managerCase = await scheduledLogFixture("bm015-correct-manager");
    const authorizedManager = await manager(managerCase.target, "bm015-correct-manager-user");
    await grantOperations(managerCase.target, authorizedManager.membershipId, managerCase.target.locationId, ["edit", "view"]);
    await expect(correctTimeLog(pool, {
      sessionId: authorizedManager.sessionId,
      locationId: managerCase.target.locationId,
      timeLogId: managerCase.log.id,
      expectedVersion: managerCase.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "manager valid coverage",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ version: 2 });

    const temporary = await fixture("bm015-correct-temporary");
    const tempSubject = await employee(temporary, "bm015-correct-temporary-employee");
    const tempEmployeeLocationId = requireEmployeeLocationId(tempSubject, "temporary employee");
    await grantOperations(temporary, tempSubject.membershipId, temporary.locationId, ["view", "create", "edit"]);
    const tempGrant = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: temporary.owner.sessionId,
      locationId: temporary.locationId,
      subjectMembershipId: tempSubject.membershipId,
      startsAt: "2026-09-17T10:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      actions: ["create"],
      fields: ["operations.*"],
      reason: "Synthetic BM-015 temporary work coverage",
      idempotencyKey: randomUUID()
    });
    await clockedWhole(inspector, tempGrant.temporaryCoverageGrantId);
    const tempLog = await createTimeLog(pool, {
      sessionId: tempSubject.sessionId,
      locationId: temporary.locationId,
      employeeLocationId: tempEmployeeLocationId,
      shiftAssignmentId: randomUUID(),
      startsAt: "2026-09-17T11:00:00Z",
      endsAt: "2026-09-17T12:00:00Z",
      breaks: [],
      idempotencyKey: randomUUID()
    });
    await expect(correctTimeLog(pool, {
      sessionId: tempSubject.sessionId,
      locationId: temporary.locationId,
      timeLogId: tempLog.id,
      expectedVersion: tempLog.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "temporary valid coverage",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ version: 2 });
    await expect(correctTimeLog(pool, {
      sessionId: tempSubject.sessionId,
      locationId: temporary.locationId,
      timeLogId: tempLog.id,
      expectedVersion: 2,
      startsAt: "2026-09-17T17:30:00Z",
      endsAt: "2026-09-17T18:30:00Z",
      breaks: [],
      notes: "temporary outside coverage",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("binds temporary-authorized corrections to the stored temporary grant identity", async () => {
    const { target, subject, employeeLocationId, grant: grantA, log } =
      await temporaryLogFixture("bm015-temp-grant-identity");

    const retainedA = await correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "still fully contained in grant A",
      idempotencyKey: randomUUID()
    });
    expect(retainedA).toMatchObject({ id: log.id, version: 2, status: "active" });
    expect(await timeLogAuthority(target.tenantId, log.id)).toMatchObject({
      authorization_basis: "temporary_assignment",
      schedule_authority_id: grantA.temporaryCoverageGrantId,
      current_version: 2,
      starts_at: "2026-09-17T12:00:00+00:00",
      ends_at: "2026-09-17T16:00:00+00:00"
    });

    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      subjectMembershipId: subject.membershipId,
      startsAt: "2026-09-17T18:00:00Z",
      endsAt: "2026-09-17T22:00:00Z",
      actions: ["create"],
      fields: ["operations.*"],
      reason: "Synthetic B-only temporary work coverage",
      idempotencyKey: randomUUID()
    });
    await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      hourlyRate: "12.00",
      currency: "USD",
      effectiveFrom: "2026-09-14T00:00:00Z",
      effectiveUntil: null,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await setPayday(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      periodStart: "2026-09-14",
      periodEnd: "2026-09-20",
      payDate: "2026-09-25",
      workweekPolicyId: null,
      scheduleLabel: "Weekly",
      idempotencyKey: randomUUID()
    });
    const rejectedKey = randomUUID();
    const beforeSwitch = await timeLogSideEffects(target.tenantId, log.id, rejectedKey, subject.userId);
    const beforePay = await getOwnPay(pool, { sessionId: subject.sessionId, limit: 10 });
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: retainedA.version,
      startsAt: "2026-09-17T19:00:00Z",
      endsAt: "2026-09-17T20:00:00Z",
      breaks: [{ startsAt: "2026-09-17T19:15:00Z", endsAt: "2026-09-17T19:30:00Z" }],
      notes: "B-only interval cannot replace stored A",
      idempotencyKey: rejectedKey
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await timeLogSideEffects(target.tenantId, log.id, rejectedKey, subject.userId)).toEqual(beforeSwitch);
    expect(await getOwnPay(pool, { sessionId: subject.sessionId, limit: 10 })).toEqual(beforePay);

    const grantBOverlap = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      subjectMembershipId: subject.membershipId,
      startsAt: "2026-09-17T13:00:00Z",
      endsAt: "2026-09-17T17:00:00Z",
      actions: ["create", "edit"],
      fields: ["operations.*", "payroll"],
      overlapApproved: true,
      reason: "Synthetic overlapping temporary work coverage",
      idempotencyKey: randomUUID()
    });
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: retainedA.version,
      startsAt: "2026-09-17T13:30:00Z",
      endsAt: "2026-09-17T14:30:00Z",
      breaks: [],
      notes: "covered by both grants but still bound to A",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ version: 3 });
    expect(await timeLogAuthority(target.tenantId, log.id)).toMatchObject({
      schedule_authority_id: grantA.temporaryCoverageGrantId,
      current_version: 3
    });

    const forgedInput = {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: 3,
      startsAt: "2026-09-17T18:30:00Z",
      endsAt: "2026-09-17T19:00:00Z",
      breaks: [],
      notes: "caller supplied B must be ignored",
      idempotencyKey: randomUUID(),
      scheduleAuthorityId: grantBOverlap.temporaryCoverageGrantId
    };
    const beforeForged = await timeLogSideEffects(target.tenantId, log.id, forgedInput.idempotencyKey, subject.userId);
    await expect(correctTimeLog(pool, forgedInput)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await timeLogSideEffects(target.tenantId, log.id, forgedInput.idempotencyKey, subject.userId)).toEqual(beforeForged);

    await expect(withApplicationTransaction(pool, (client) => client.query(
      "UPDATE bm.time_logs SET schedule_authority_id=$1 WHERE tenant_id=$2 AND id=$3",
      [grantBOverlap.temporaryCoverageGrantId, target.tenantId, log.id]
    ))).rejects.toMatchObject({ code: "42501" });
    expect(await timeLogAuthority(target.tenantId, log.id)).toMatchObject({
      schedule_authority_id: grantA.temporaryCoverageGrantId,
      current_version: 3
    });
  });

  it("rejects replacement temporary grants after revocation, expiry, supersession, or boundary mismatch", async () => {
    const revoked = await temporaryLogFixture("bm015-temp-revoked");
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: revoked.target.owner.sessionId,
      locationId: revoked.target.locationId,
      subjectMembershipId: revoked.subject.membershipId,
      startsAt: "2026-09-17T10:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      actions: ["create", "edit"],
      fields: ["operations.*", "payroll"],
      overlapApproved: true,
      reason: "Synthetic valid replacement that must not substitute",
      idempotencyKey: randomUUID()
    });
    await revokeTemporaryCoverageGrantForSubject(pool, {
      sessionId: revoked.target.owner.sessionId,
      locationId: revoked.target.locationId,
      temporaryCoverageGrantId: revoked.grant.temporaryCoverageGrantId,
      expectedVersion: revoked.grant.version,
      reason: "Synthetic BM-015 revocation",
      idempotencyKey: randomUUID()
    });
    const revokedKey = randomUUID();
    const beforeRevoked = await timeLogSideEffects(revoked.target.tenantId, revoked.log.id, revokedKey, revoked.subject.userId);
    await expect(correctTimeLog(pool, {
      sessionId: revoked.subject.sessionId,
      locationId: revoked.target.locationId,
      timeLogId: revoked.log.id,
      expectedVersion: revoked.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T13:00:00Z",
      breaks: [],
      notes: "revoked A cannot switch to B",
      idempotencyKey: revokedKey
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await timeLogSideEffects(revoked.target.tenantId, revoked.log.id, revokedKey, revoked.subject.userId)).toEqual(beforeRevoked);

    const expired = await temporaryLogFixture("bm015-temp-expired", {
      grantStartsAt: "2026-09-17T10:00:00Z",
      grantEndsAt: "2026-09-17T12:00:00Z",
      logStartsAt: "2026-09-17T10:30:00Z",
      logEndsAt: "2026-09-17T11:00:00Z"
    });
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: expired.target.owner.sessionId,
      locationId: expired.target.locationId,
      subjectMembershipId: expired.subject.membershipId,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      actions: ["create"],
      fields: ["operations.*"],
      reason: "Synthetic later grant",
      idempotencyKey: randomUUID()
    });
    await expect(correctTimeLog(pool, {
      sessionId: expired.subject.sessionId,
      locationId: expired.target.locationId,
      timeLogId: expired.log.id,
      expectedVersion: expired.log.version,
      startsAt: "2026-09-17T13:00:00Z",
      endsAt: "2026-09-17T14:00:00Z",
      breaks: [],
      notes: "expired A cannot switch to later B",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });

    const superseded = await temporaryLogFixture("bm015-temp-superseded");
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: superseded.target.owner.sessionId,
      locationId: superseded.target.locationId,
      subjectMembershipId: superseded.subject.membershipId,
      startsAt: "2026-09-17T10:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      actions: ["create"],
      fields: ["operations.*"],
      supersedesGrantId: superseded.grant.temporaryCoverageGrantId,
      overlapApproved: true,
      reason: "Synthetic superseding grant",
      idempotencyKey: randomUUID()
    });
    await expect(correctTimeLog(pool, {
      sessionId: superseded.subject.sessionId,
      locationId: superseded.target.locationId,
      timeLogId: superseded.log.id,
      expectedVersion: superseded.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T13:00:00Z",
      breaks: [],
      notes: "superseded A cannot switch to successor",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });

    const boundary = await temporaryLogFixture("bm015-temp-boundaries");
    const otherLocationEmployeeLocationId = await assignLocation(pool, {
      tenantId: boundary.target.tenantId,
      actorUserId: boundary.target.owner.userId,
      membershipId: boundary.subject.membershipId,
      locationId: boundary.target.otherLocationId,
      role: "employee",
      activeFrom: "2020-01-01",
      idempotencyKey: randomUUID()
    });
    expect(otherLocationEmployeeLocationId).toEqual(expect.any(String));
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: boundary.target.owner.sessionId,
      locationId: boundary.target.otherLocationId,
      subjectMembershipId: boundary.subject.membershipId,
      startsAt: "2026-09-17T18:00:00Z",
      endsAt: "2026-09-17T22:00:00Z",
      actions: ["create"],
      fields: ["operations.*"],
      reason: "Synthetic cross-location grant",
      idempotencyKey: randomUUID()
    });
    const otherSubject = await employee(boundary.target, "bm015-temp-boundaries-other");
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: boundary.target.owner.sessionId,
      locationId: boundary.target.locationId,
      subjectMembershipId: otherSubject.membershipId,
      startsAt: "2026-09-17T18:00:00Z",
      endsAt: "2026-09-17T22:00:00Z",
      actions: ["create"],
      fields: ["operations.*"],
      reason: "Synthetic other-employee grant",
      idempotencyKey: randomUUID()
    });
    const foreign = await fixture("bm015-temp-boundaries-foreign");
    const foreignSubject = await employee(foreign, "bm015-temp-boundaries-foreign-employee");
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: foreign.owner.sessionId,
      locationId: foreign.locationId,
      subjectMembershipId: foreignSubject.membershipId,
      startsAt: "2026-09-17T18:00:00Z",
      endsAt: "2026-09-17T22:00:00Z",
      actions: ["create"],
      fields: ["operations.*"],
      reason: "Synthetic cross-tenant grant",
      idempotencyKey: randomUUID()
    });
    for (const notes of ["cross-location B", "other-employee B", "cross-tenant B"]) {
      const key = randomUUID();
      const before = await timeLogSideEffects(boundary.target.tenantId, boundary.log.id, key, boundary.subject.userId);
      await expect(correctTimeLog(pool, {
        sessionId: boundary.subject.sessionId,
        locationId: boundary.target.locationId,
        timeLogId: boundary.log.id,
        expectedVersion: boundary.log.version,
        startsAt: "2026-09-17T19:00:00Z",
        endsAt: "2026-09-17T20:00:00Z",
        breaks: [],
        notes,
        idempotencyKey: key
      })).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await timeLogSideEffects(boundary.target.tenantId, boundary.log.id, key, boundary.subject.userId)).toEqual(before);
    }
  });

  it("keeps temporary-grant replay stable after revocation or supersession", async () => {
    const replay = await temporaryLogFixture("bm015-temp-replay");
    const key = randomUUID();
    const input = {
      sessionId: replay.subject.sessionId,
      locationId: replay.target.locationId,
      timeLogId: replay.log.id,
      expectedVersion: replay.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T13:00:00Z",
      breaks: [],
      notes: "successful A-bound correction",
      idempotencyKey: key
    } as const;
    const first = await correctTimeLog(pool, input);
    await expect(correctTimeLog(pool, input)).resolves.toEqual(first);
    expect((await timeLogSideEffects(replay.target.tenantId, replay.log.id, key, replay.subject.userId)).revision_count).toBe("2");
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: replay.target.owner.sessionId,
      locationId: replay.target.locationId,
      subjectMembershipId: replay.subject.membershipId,
      startsAt: "2026-09-17T10:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      actions: ["create", "edit"],
      fields: ["operations.*", "payroll"],
      overlapApproved: true,
      reason: "Synthetic replacement after successful correction",
      idempotencyKey: randomUUID()
    });
    await revokeTemporaryCoverageGrantForSubject(pool, {
      sessionId: replay.target.owner.sessionId,
      locationId: replay.target.locationId,
      temporaryCoverageGrantId: replay.grant.temporaryCoverageGrantId,
      expectedVersion: replay.grant.version,
      reason: "Synthetic replay revocation",
      idempotencyKey: randomUUID()
    });
    const beforeRevokedReplay = await timeLogSideEffects(replay.target.tenantId, replay.log.id, key, replay.subject.userId);
    const beforeRevokedPay = await getOwnPay(pool, { sessionId: replay.subject.sessionId, limit: 10 });
    await expect(correctTimeLog(pool, input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await timeLogSideEffects(replay.target.tenantId, replay.log.id, key, replay.subject.userId)).toEqual(beforeRevokedReplay);
    expect(await getOwnPay(pool, { sessionId: replay.subject.sessionId, limit: 10 })).toEqual(beforeRevokedPay);
    const beforeChangedPayload = await timeLogSideEffects(replay.target.tenantId, replay.log.id, key, replay.subject.userId);
    await expect(correctTimeLog(pool, {
      ...input,
      endsAt: "2026-09-17T14:00:00Z"
    })).rejects.toMatchObject({ conflictKind: "IDEMPOTENCY_CONFLICT" });
    expect(await timeLogSideEffects(replay.target.tenantId, replay.log.id, key, replay.subject.userId)).toEqual(beforeChangedPayload);

    const superseded = await temporaryLogFixture("bm015-temp-replay-superseded");
    const supersededKey = randomUUID();
    const supersededInput = {
      sessionId: superseded.subject.sessionId,
      locationId: superseded.target.locationId,
      timeLogId: superseded.log.id,
      expectedVersion: superseded.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T13:00:00Z",
      breaks: [],
      notes: "successful A-bound correction before supersession",
      idempotencyKey: supersededKey
    } as const;
    await correctTimeLog(pool, supersededInput);
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: superseded.target.owner.sessionId,
      locationId: superseded.target.locationId,
      subjectMembershipId: superseded.subject.membershipId,
      startsAt: "2026-09-17T10:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      actions: ["create", "edit"],
      fields: ["operations.*", "payroll"],
      overlapApproved: true,
      supersedesGrantId: superseded.grant.temporaryCoverageGrantId,
      reason: "Synthetic superseding replacement that must not substitute",
      idempotencyKey: randomUUID()
    });
    const beforeSupersededReplay =
      await timeLogSideEffects(superseded.target.tenantId, superseded.log.id, supersededKey, superseded.subject.userId);
    const beforeSupersededPay = await getOwnPay(pool, { sessionId: superseded.subject.sessionId, limit: 10 });
    await expect(correctTimeLog(pool, supersededInput)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await timeLogSideEffects(superseded.target.tenantId, superseded.log.id, supersededKey, superseded.subject.userId))
      .toEqual(beforeSupersededReplay);
    expect(await getOwnPay(pool, { sessionId: superseded.subject.sessionId, limit: 10 })).toEqual(beforeSupersededPay);

  });

  it("does not let temporary grants rebind published logs or replace the unscheduled-work path", async () => {
    const scheduled = await scheduledLogFixture("bm015-temp-published-unaffected");
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: scheduled.target.owner.sessionId,
      locationId: scheduled.target.locationId,
      subjectMembershipId: scheduled.subject.membershipId,
      startsAt: "2026-09-17T22:00:00Z",
      endsAt: "2026-09-18T02:00:00Z",
      actions: ["create", "edit"],
      fields: ["operations.*", "payroll"],
      reason: "Synthetic temporary grant outside published assignment",
      idempotencyKey: randomUUID()
    });
    await expect(correctTimeLog(pool, {
      sessionId: scheduled.subject.sessionId,
      locationId: scheduled.target.locationId,
      timeLogId: scheduled.log.id,
      expectedVersion: scheduled.log.version,
      startsAt: "2026-09-17T23:00:00Z",
      endsAt: "2026-09-18T00:00:00Z",
      breaks: [],
      notes: "temporary grant cannot expand published assignment",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await timeLogAuthority(scheduled.target.tenantId, scheduled.log.id)).toMatchObject({
      authorization_basis: "published_assignment",
      schedule_authority_id: scheduled.assignmentId,
      shift_assignment_id: scheduled.assignmentId
    });

    const temporary = await temporaryLogFixture("bm015-temp-unscheduled-path");
    const exception = await submitUnscheduledWork(pool, {
      sessionId: temporary.subject.sessionId,
      employeeLocationId: temporary.employeeLocationId,
      startsAt: "2026-09-17T19:00:00Z",
      endsAt: "2026-09-17T20:00:00Z",
      breaks: [],
      reason: "Extra work outside stored temporary grant requires review",
      idempotencyKey: randomUUID()
    });
    expect(exception).toMatchObject({
      state: "pending",
      approved_time_log_id: null,
      grants_live_access: false
    });
  });

  it("keeps rejected outside-coverage corrections side-effect free and preserves unscheduled review path", async () => {
    const { target, subject, employeeLocationId, log } = await scheduledLogFixture("bm015-correct-exploit");
    await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      hourlyRate: "12.00",
      currency: "USD",
      effectiveFrom: "2026-09-14T00:00:00Z",
      effectiveUntil: null,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await setPayday(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      periodStart: "2026-09-14",
      periodEnd: "2026-09-20",
      payDate: "2026-09-25",
      workweekPolicyId: null,
      scheduleLabel: "Weekly",
      idempotencyKey: randomUUID()
    });
    const beforePay = await getOwnPay(pool, { sessionId: subject.sessionId, limit: 10 });
    const key = randomUUID();
    const before = await timeLogSideEffects(target.tenantId, log.id, key, subject.userId);
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T21:45:00Z",
      endsAt: "2026-09-17T22:30:00Z",
      breaks: [],
      notes: "original exploit partial overlap",
      idempotencyKey: key
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await timeLogSideEffects(target.tenantId, log.id, key, subject.userId)).toEqual(before);
    const pendingPay = await getOwnPay(pool, { sessionId: subject.sessionId, limit: 10 });
    expect(pendingPay.items.map((item) => {
      const entry = item as Record<string, unknown>;
      return {
        employee_location_id: entry.employee_location_id,
        worked_seconds: entry.worked_seconds,
        earned: entry.earned,
        due: entry.due
      };
    })).toEqual(beforePay.items.map((item) => {
      const entry = item as Record<string, unknown>;
      return {
        employee_location_id: entry.employee_location_id,
        worked_seconds: entry.worked_seconds,
        earned: entry.earned,
        due: entry.due
      };
    }));

    const exception = await submitUnscheduledWork(pool, {
      sessionId: subject.sessionId,
      employeeLocationId,
      startsAt: "2026-09-17T21:45:00Z",
      endsAt: "2026-09-17T22:30:00Z",
      breaks: [],
      reason: "Extra work requires review",
      idempotencyKey: randomUUID()
    });
    expect(exception.state).toBe("pending");
    expect(exception.approved_time_log_id).toBeNull();
    const afterPendingPay = await getOwnPay(pool, { sessionId: subject.sessionId, limit: 10 });
    expect(afterPendingPay.items.map((item) => {
      const entry = item as Record<string, unknown>;
      return {
        employee_location_id: entry.employee_location_id,
        worked_seconds: entry.worked_seconds,
        earned: entry.earned,
        due: entry.due
      };
    })).toEqual(beforePay.items.map((item) => {
      const entry = item as Record<string, unknown>;
      return {
        employee_location_id: entry.employee_location_id,
        worked_seconds: entry.worked_seconds,
        earned: entry.earned,
        due: entry.due
      };
    }));
  });

  it("preserves idempotency replay, conflict, one-winner concurrency, and current schedule revocation behavior", async () => {
    const { target, subject, assignmentId, scheduleVersion, log } = await scheduledLogFixture("bm015-correct-idempotency");
    const key = randomUUID();
    const input = {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "idempotent valid correction",
      idempotencyKey: key
    } as const;
    const first = await correctTimeLog(pool, input);
    await expect(correctTimeLog(pool, input)).resolves.toEqual(first);
    expect((await timeLogSideEffects(target.tenantId, log.id, key, subject.userId)).revision_count).toBe("2");
    await expect(correctTimeLog(pool, {
      ...input,
      endsAt: "2026-09-17T17:00:00Z"
    })).rejects.toMatchObject({ conflictKind: "IDEMPOTENCY_CONFLICT" });

    const superseded = await scheduledLogFixture("bm015-correct-replay-superseded");
    const supersededKey = randomUUID();
    const supersededInput = {
      sessionId: superseded.subject.sessionId,
      locationId: superseded.target.locationId,
      timeLogId: superseded.log.id,
      expectedVersion: superseded.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "idempotent published correction before supersession",
      idempotencyKey: supersededKey
    } as const;
    const supersededFirst = await correctTimeLog(pool, supersededInput);
    await expect(correctTimeLog(pool, supersededInput)).resolves.toEqual(supersededFirst);
    await publishSchedule(superseded.target, [
      scheduledAssignment(superseded.employeeLocationId, {
        overlapApproved: true
      })
    ], "BM-015 replay replacement schedule");
    const beforeSupersededReplay =
      await timeLogSideEffects(superseded.target.tenantId, superseded.log.id, supersededKey, superseded.subject.userId);
    const beforeSupersededPay = await getOwnPay(pool, { sessionId: superseded.subject.sessionId, limit: 10 });
    await expect(correctTimeLog(pool, supersededInput)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await timeLogSideEffects(superseded.target.tenantId, superseded.log.id, supersededKey, superseded.subject.userId))
      .toEqual(beforeSupersededReplay);
    expect(await getOwnPay(pool, { sessionId: superseded.subject.sessionId, limit: 10 })).toEqual(beforeSupersededPay);

    const actorLoss = await scheduledLogFixture("bm015-correct-replay-actor-loss");
    const actorLossKey = randomUUID();
    const actorLossInput = {
      sessionId: actorLoss.subject.sessionId,
      locationId: actorLoss.target.locationId,
      timeLogId: actorLoss.log.id,
      expectedVersion: actorLoss.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "idempotent correction before actor authority loss",
      idempotencyKey: actorLossKey
    } as const;
    await correctTimeLog(pool, actorLossInput);
    await inspector.query(
      `UPDATE bm.permission_grants
          SET revoked_at=transaction_timestamp(), version=version+1
        WHERE tenant_id=$1 AND membership_id=$2 AND feature='operations' AND revoked_at IS NULL`,
      [actorLoss.target.tenantId, actorLoss.subject.membershipId]
    );
    const beforeActorLossReplay =
      await timeLogSideEffects(actorLoss.target.tenantId, actorLoss.log.id, actorLossKey, actorLoss.subject.userId);
    await expect(correctTimeLog(pool, actorLossInput)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await timeLogSideEffects(actorLoss.target.tenantId, actorLoss.log.id, actorLossKey, actorLoss.subject.userId))
      .toEqual(beforeActorLossReplay);

    const relationshipLoss = await scheduledLogFixture("bm015-correct-replay-relationship-loss");
    const relationshipLossKey = randomUUID();
    const relationshipLossInput = {
      sessionId: relationshipLoss.subject.sessionId,
      locationId: relationshipLoss.target.locationId,
      timeLogId: relationshipLoss.log.id,
      expectedVersion: relationshipLoss.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "idempotent correction before employee-location loss",
      idempotencyKey: relationshipLossKey
    } as const;
    await correctTimeLog(pool, relationshipLossInput);
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status='inactive', active_until='2026-09-16', version=version+1,
              updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [relationshipLoss.target.tenantId, relationshipLoss.employeeLocationId]
    );
    const beforeRelationshipLossReplay =
      await timeLogSideEffects(
        relationshipLoss.target.tenantId,
        relationshipLoss.log.id,
        relationshipLossKey,
        relationshipLoss.subject.userId
      );
    await expect(correctTimeLog(pool, relationshipLossInput)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await timeLogSideEffects(
      relationshipLoss.target.tenantId,
      relationshipLoss.log.id,
      relationshipLossKey,
      relationshipLoss.subject.userId
    )).toEqual(beforeRelationshipLossReplay);

    const race = await scheduledLogFixture("bm015-correct-race");
    const raceA = correctTimeLog(pool, {
      sessionId: race.subject.sessionId,
      locationId: race.target.locationId,
      timeLogId: race.log.id,
      expectedVersion: race.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "race A",
      idempotencyKey: randomUUID()
    });
    const raceB = correctTimeLog(pool, {
      sessionId: race.subject.sessionId,
      locationId: race.target.locationId,
      timeLogId: race.log.id,
      expectedVersion: race.log.version,
      startsAt: "2026-09-17T13:00:00Z",
      endsAt: "2026-09-17T17:00:00Z",
      breaks: [],
      notes: "race B",
      idempotencyKey: randomUUID()
    });
    const settled = await Promise.allSettled([raceA, raceB]);
    expect(settled.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((item) => item.status === "rejected")).toHaveLength(1);
    expect((await timeLogSideEffects(race.target.tenantId, race.log.id)).revision_count).toBe("2");

    await revokeShiftAssignment(pool, {
      sessionId: target.owner.sessionId,
      assignmentId,
      expectedAssignmentVersion: 1,
      expectedScheduleVersion: scheduleVersion,
      reason: "Synthetic BM-015 current coverage revocation",
      idempotencyKey: randomUUID()
    });
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: first.version,
      startsAt: "2026-09-17T13:00:00Z",
      endsAt: "2026-09-17T15:00:00Z",
      breaks: [],
      notes: "current schedule revoked",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("keeps cross-location, removed-assignment, and unauthorized corrections nondisclosing", async () => {
    const { target, subject, assignmentId, scheduleVersion, log } = await scheduledLogFixture("bm015-correct-private");
    const unauthorized = await employee(target, "bm015-correct-private-other");
    await grantOperations(target, unauthorized.membershipId, target.locationId, ["edit", "view"]);

    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.otherLocationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "wrong location",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(correctTimeLog(pool, {
      sessionId: unauthorized.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "not original author",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await revokeShiftAssignment(pool, {
      sessionId: target.owner.sessionId,
      assignmentId,
      expectedAssignmentVersion: 1,
      expectedScheduleVersion: scheduleVersion,
      reason: "Synthetic removed assignment",
      idempotencyKey: randomUUID()
    });
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "removed assignment",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("keeps one unscheduled-work economic log through correction and re-review", async () => {
    const target = await fixture("bm015-rereview");
    const subject = await employee(target, "bm015-rereview-employee");
    const subjectEmployeeLocationId = requireEmployeeLocationId(subject, "rereview employee");
    const submitted = await submitUnscheduledWork(pool, {
      sessionId: subject.sessionId,
      employeeLocationId: subjectEmployeeLocationId,
      startsAt: "2026-09-21T14:00:00Z",
      endsAt: "2026-09-21T18:00:00Z",
      breaks: [],
      reason: "Missed scheduled entry",
      idempotencyKey: randomUUID()
    });
    const approved = await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: submitted.id,
      expectedVersion: submitted.version,
      decision: "approve",
      notes: "approved",
      idempotencyKey: randomUUID()
    });
    const linkedLogId = requireApprovedTimeLogId(approved, "initial approval");
    expect(linkedLogId).toEqual(expect.any(String));
    expect(await timeLogState(target.tenantId, linkedLogId)).toMatchObject({
      current_state: "active",
      current_version: 1
    });

    const corrected = await correctUnscheduledWork(pool, {
      sessionId: subject.sessionId,
      exceptionId: submitted.id,
      expectedVersion: approved.version,
      startsAt: "2026-09-21T15:00:00Z",
      endsAt: "2026-09-21T19:00:00Z",
      breaks: [],
      reason: "Corrected missed scheduled entry",
      idempotencyKey: randomUUID()
    });
    expect(corrected.state).toBe("pending");
    expect(corrected.approved_time_log_id).toBe(linkedLogId);
    expect(await timeLogState(target.tenantId, linkedLogId)).toMatchObject({
      current_state: "cancelled",
      current_version: 2
    });
    expect((await listTimeLogs(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId
    }))?.items.map((item) => item.id)).not.toContain(linkedLogId);

    const reapproved = await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: submitted.id,
      expectedVersion: corrected.version,
      decision: "approve",
      notes: "re-approved after correction",
      idempotencyKey: randomUUID()
    });
    expect(reapproved.approved_time_log_id).toBe(linkedLogId);
    expect(await timeLogState(target.tenantId, linkedLogId)).toMatchObject({
      current_state: "active",
      current_version: 3
    });
    const logCount = await inspector.query<{ count: string }>(
      "SELECT count(*) FROM bm.time_logs WHERE tenant_id=$1 AND unscheduled_work_id=$2",
      [target.tenantId, submitted.id]
    );
    expect(logCount.rows[0]?.count).toBe("1");
    expect((await listTimeLogs(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId
    }))?.items).toContainEqual(expect.objectContaining({
      id: linkedLogId,
      starts_at: "2026-09-21T15:00:00+00:00",
      ends_at: "2026-09-21T19:00:00+00:00"
    }));
  });

  it("checks current operations authority for non-self mutations before reserving commands", async () => {
    const target = await fixture("bm015-authority");
    const subject = await employee(target, "bm015-authority-employee");
    const subjectEmployeeLocationId = requireEmployeeLocationId(subject, "authority employee");
    const ungrantedManager = await manager(target, "bm015-authority-manager");
    const before = await inspector.query<{ exceptions: string; commands: string }>(
      `SELECT
         (SELECT count(*) FROM bm.unscheduled_work WHERE tenant_id=$1) AS exceptions,
         (SELECT count(*) FROM bm.idempotency_records
           WHERE tenant_id=$1 AND operation='timekeeping.unscheduled.submit') AS commands`,
      [target.tenantId]
    );
    await expect(submitUnscheduledWork(pool, {
      sessionId: ungrantedManager.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      startsAt: "2026-09-22T14:00:00Z",
      endsAt: "2026-09-22T18:00:00Z",
      breaks: [],
      reason: "Manager entered without delegation",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const after = await inspector.query<{ exceptions: string; commands: string }>(
      `SELECT
         (SELECT count(*) FROM bm.unscheduled_work WHERE tenant_id=$1) AS exceptions,
         (SELECT count(*) FROM bm.idempotency_records
           WHERE tenant_id=$1 AND operation='timekeeping.unscheduled.submit') AS commands`,
      [target.tenantId]
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it("filters location-scoped read lists per row when no location parameter is supplied", async () => {
    const target = await fixture("bm015-lists");
    const subjectA = await employee(target, "bm015-lists-a", target.locationId);
    const subjectB = await employee(target, "bm015-lists-b", target.otherLocationId);
    const employeeLocationA = requireEmployeeLocationId(subjectA, "location A employee");
    const employeeLocationB = requireEmployeeLocationId(subjectB, "location B employee");
    const reviewer = await manager(target, "bm015-lists-manager", target.locationId);
    await grantOperations(target, reviewer.membershipId, target.locationId, ["view"]);

    const exceptionA = await submitUnscheduledWork(pool, {
      sessionId: subjectA.sessionId,
      employeeLocationId: employeeLocationA,
      startsAt: "2026-09-23T14:00:00Z",
      endsAt: "2026-09-23T18:00:00Z",
      breaks: [],
      reason: "Location A missed work",
      idempotencyKey: randomUUID()
    });
    const exceptionB = await submitUnscheduledWork(pool, {
      sessionId: subjectB.sessionId,
      employeeLocationId: employeeLocationB,
      startsAt: "2026-09-23T14:00:00Z",
      endsAt: "2026-09-23T18:00:00Z",
      breaks: [],
      reason: "Location B missed work",
      idempotencyKey: randomUUID()
    });
    const approvedA = await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: exceptionA.id,
      expectedVersion: exceptionA.version,
      decision: "approve",
      idempotencyKey: randomUUID()
    });
    const approvedB = await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: exceptionB.id,
      expectedVersion: exceptionB.version,
      decision: "approve",
      idempotencyKey: randomUUID()
    });

    const reviewable = await listUnscheduledWork(pool, {
      sessionId: reviewer.sessionId,
      limit: 10
    });
    expect(reviewable.items.map((item) => item.id)).toContain(exceptionA.id);
    expect(reviewable.items.map((item) => item.id)).not.toContain(exceptionB.id);
    expect(new Set(reviewable.items.map((item) => item.location_id))).toEqual(new Set([target.locationId]));

    const employeeLocations = await listEmployeeLocations(pool, {
      sessionId: reviewer.sessionId,
      limit: 10
    });
    expect(employeeLocations.items.map((item) => item.id)).toContain(employeeLocationA);
    expect(employeeLocations.items.map((item) => item.id)).not.toContain(employeeLocationB);
    expect(new Set(employeeLocations.items.map((item) => item.location_id))).toEqual(new Set([target.locationId]));

    const visibleLogs = await listTimeLogs(pool, {
      sessionId: reviewer.sessionId,
      limit: 10
    });
    expect(visibleLogs?.items.map((item) => item.id)).toContain(requireApprovedTimeLogId(approvedA, "location A approval"));
    expect(visibleLogs?.items.map((item) => item.id)).not.toContain(requireApprovedTimeLogId(approvedB, "location B approval"));
    expect(new Set(visibleLogs?.items.map((item) => item.location_id))).toEqual(new Set([target.locationId]));
  });

  it("rejects overlapping effective rates as a state conflict", async () => {
    const target = await fixture("bm015-rates");
    const subject = await employee(target, "bm015-rates-employee");
    const subjectEmployeeLocationId = requireEmployeeLocationId(subject, "rate employee");
    await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      hourlyRate: "12.00",
      currency: "USD",
      effectiveFrom: "2026-09-21T00:00:00Z",
      effectiveUntil: "2026-09-28T00:00:00Z",
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await expect(setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      hourlyRate: "13.00",
      currency: "USD",
      effectiveFrom: "2026-09-24T00:00:00Z",
      effectiveUntil: null,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ conflictKind: "STATE_CONFLICT" });
  });

  it("projects own pay from active approved time logs, rates, breaks, and payday coverage", async () => {
    const target = await fixture("bm015-pay");
    const subject = await employee(target, "bm015-pay-employee");
    const subjectEmployeeLocationId = requireEmployeeLocationId(subject, "pay employee");
    const week = await currentWeekTimes(inspector);
    await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      hourlyRate: "10.00",
      currency: "USD",
      effectiveFrom: week.rateStart,
      effectiveUntil: week.splitAt,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      hourlyRate: "20.00",
      currency: "USD",
      effectiveFrom: week.splitAt,
      effectiveUntil: null,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await setPayday(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      periodStart: week.periodStart,
      periodEnd: week.periodEnd,
      payDate: week.payDate,
      workweekPolicyId: null,
      scheduleLabel: "Weekly",
      idempotencyKey: randomUUID()
    });
    const exception = await submitUnscheduledWork(pool, {
      sessionId: subject.sessionId,
      employeeLocationId: subjectEmployeeLocationId,
      startsAt: week.logStart,
      endsAt: week.logEnd,
      breaks: [{ startsAt: week.breakStart, endsAt: week.breakEnd }],
      reason: "Forgot to clock in",
      idempotencyKey: randomUUID()
    });
    await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: exception.id,
      expectedVersion: exception.version,
      decision: "approve",
      notes: "approved for pay projection",
      idempotencyKey: randomUUID()
    });

    const ownPay = await getOwnPay(pool, {
      sessionId: subject.sessionId,
      limit: 10
    });
    const item = ownPay.items.find((entry) =>
      typeof entry === "object" && entry !== null &&
      "employee_location_id" in entry &&
      entry.employee_location_id === subjectEmployeeLocationId
    ) as Record<string, unknown> | undefined;
    expect(item).toMatchObject({
      employee_location_id: subjectEmployeeLocationId,
      location_id: target.locationId,
      period_start: week.periodStart,
      period_end: week.periodEnd,
      status: "estimated",
      earned: { currency: "USD", minor_units: "5750" },
      paid: { currency: "USD", minor_units: "0" },
      due: { currency: "USD", minor_units: "5750" },
      next_pay_date: week.payDate,
      pending_exception_ids: []
    });
    expect(Number(item?.worked_seconds)).toBe(13_500);
    expect(item?.calculation_version).toEqual(expect.any(String));
    expect(item?.pay_schedule_id).toEqual(expect.any(String));
    expect(item?.earning_segments).toEqual([
      expect.objectContaining({ hourly_rate: "10.000000", divisor_seconds_per_hour: "3600" }),
      expect.objectContaining({ hourly_rate: "20.000000", divisor_seconds_per_hour: "3600" })
    ]);
  });

  it("serializes permission revocation against replay in both deterministic lock orders", async () => {
    await proveBothSerializationOrders(async (ordering) => {
      const scheduled = await scheduledLogFixture(`bm015-permission-race-${ordering}`);
      const input = correctionInput(scheduled, `${ordering} permission replay`);
      const storedResponse = await correctTimeLog(pool, input);
      return {
        tenantId: scheduled.target.tenantId,
        timeLogId: scheduled.log.id,
        actorUserId: scheduled.subject.userId,
        paySessionId: scheduled.subject.sessionId,
        input,
        storedResponse,
        mutation: {
          statement: `UPDATE bm.permission_grants
                        SET revoked_at=transaction_timestamp(), version=version+1
                      WHERE tenant_id=$1 AND id=$2`,
          parameters: [scheduled.target.tenantId, scheduled.operationsPermissionId]
        }
      };
    });
  });

  it("serializes canonical session invalidation against replay in both deterministic lock orders", async () => {
    await proveBothSerializationOrders(async (ordering) => {
      const scheduled = await scheduledLogFixture(`bm015-session-race-${ordering}`);
      const input = correctionInput(scheduled, `${ordering} session replay`);
      const storedResponse = await correctTimeLog(pool, input);
      const sessionRow = (await inspector.query<{
        id: string;
        user_id: string;
        token: string;
        expires_at: Date;
        auth_method: string;
        authenticated_at: Date;
        selected_tenant_id: string | null;
        selected_support_grant_id: string | null;
      }>("SELECT * FROM bm_auth.sessions WHERE id=$1", [scheduled.subject.sessionId])).rows[0];
      if (sessionRow === undefined) throw new Error("Session race fixture has no authenticated session.");
      return {
        tenantId: scheduled.target.tenantId,
        timeLogId: scheduled.log.id,
        actorUserId: scheduled.subject.userId,
        paySessionId: scheduled.subject.sessionId,
        input,
        storedResponse,
        mutation: {
          statement: "DELETE FROM bm_auth.sessions WHERE id=$1",
          parameters: [scheduled.subject.sessionId]
        },
        restoreAuthority: async () => {
          await inspector.query(
            `INSERT INTO bm_auth.sessions
               (id,user_id,token,expires_at,auth_method,authenticated_at,
                selected_tenant_id,selected_support_grant_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [sessionRow.id, sessionRow.user_id, sessionRow.token, sessionRow.expires_at,
              sessionRow.auth_method, sessionRow.authenticated_at, sessionRow.selected_tenant_id,
              sessionRow.selected_support_grant_id]
          );
        }
      };
    });
  });

  it("serializes canonical user-status invalidation against replay in both deterministic lock orders", async () => {
    await proveBothSerializationOrders(async (ordering) => {
      const scheduled = await scheduledLogFixture(`bm015-user-status-race-${ordering}`);
      const input = correctionInput(scheduled, `${ordering} user-status replay`);
      const storedResponse = await correctTimeLog(pool, input);
      return {
        tenantId: scheduled.target.tenantId,
        timeLogId: scheduled.log.id,
        actorUserId: scheduled.subject.userId,
        paySessionId: scheduled.subject.sessionId,
        input,
        storedResponse,
        mutation: {
          statement: `UPDATE bm_auth.users
                        SET status='suspended', updated_at=transaction_timestamp()
                      WHERE id=$1`,
          parameters: [scheduled.subject.userId]
        },
        restoreAuthority: async () => {
          await inspector.query(
            "UPDATE bm_auth.users SET status='active', updated_at=transaction_timestamp() WHERE id=$1",
            [scheduled.subject.userId]
          );
        }
      };
    });
  });

  it("serializes support-grant revocation against replay in both deterministic lock orders", async () => {
    await proveBothSerializationOrders((ordering) =>
      supportReplayRace(`bm015-support-race-${ordering}`)
    );
  });

  it("serializes the resolved employee-location authority row in both deterministic lock orders", async () => {
    await proveBothSerializationOrders(async (ordering) => {
      const scheduled = await scheduledLogFixture(`bm015-relationship-race-${ordering}`);
      const input = correctionInput(scheduled, `${ordering} relationship replay`);
      const storedResponse = await correctTimeLog(pool, input);
      return {
        tenantId: scheduled.target.tenantId,
        timeLogId: scheduled.log.id,
        actorUserId: scheduled.subject.userId,
        paySessionId: scheduled.subject.sessionId,
        input,
        storedResponse,
        mutation: {
          statement: `UPDATE bm.employee_location_assignments
                        SET status='inactive', version=version+1,
                            updated_at=transaction_timestamp()
                      WHERE tenant_id=$1 AND id=$2`,
          parameters: [scheduled.target.tenantId, scheduled.employeeLocationId]
        }
      };
    });
  });

  it("serializes exact temporary stored-basis revocation in both deterministic lock orders", async () => {
    await proveBothSerializationOrders(async (ordering) => {
      const temporary = await temporaryLogFixture(`bm015-temporary-race-${ordering}`);
      const input: TimeLogCorrectionInput = {
        sessionId: temporary.subject.sessionId,
        locationId: temporary.target.locationId,
        timeLogId: temporary.log.id,
        expectedVersion: temporary.log.version,
        startsAt: "2026-09-17T12:00:00Z",
        endsAt: "2026-09-17T13:00:00Z",
        breaks: [],
        notes: `${ordering} temporary replay`,
        idempotencyKey: randomUUID()
      };
      const storedResponse = await correctTimeLog(pool, input);
      return {
        tenantId: temporary.target.tenantId,
        timeLogId: temporary.log.id,
        actorUserId: temporary.subject.userId,
        paySessionId: temporary.subject.sessionId,
        input,
        storedResponse,
        mutation: {
          statement: `UPDATE bm.temporary_coverage_grants
                        SET status='revoked', revoked_by_actor_id=$3,
                            revoked_at=transaction_timestamp(), version=version+1,
                            updated_at=transaction_timestamp()
                      WHERE tenant_id=$1 AND id=$2`,
          parameters: [
            temporary.target.tenantId,
            temporary.grant.temporaryCoverageGrantId,
            temporary.target.owner.userId
          ]
        }
      };
    });
  });

  it("serializes exact published schedule supersession in both deterministic lock orders", async () => {
    await proveBothSerializationOrders(async (ordering) => {
      const scheduled = await scheduledLogFixture(`bm015-published-race-${ordering}`);
      const input = correctionInput(scheduled, `${ordering} published replay`);
      const storedResponse = await correctTimeLog(pool, input);
      const schedule = (await inspector.query<{ schedule_version_id: string }>(
        `SELECT schedule_version_id
           FROM bm.shift_assignments
          WHERE tenant_id=$1 AND id=$2`,
        [scheduled.target.tenantId, scheduled.assignmentId]
      )).rows[0];
      if (schedule === undefined) throw new Error("Published race fixture has no schedule.");
      const successor = await createScheduleVersion(pool, {
        sessionId: scheduled.target.owner.sessionId,
        locationId: scheduled.target.locationId,
        label: `BM-015 ${ordering} superseding draft`,
        idempotencyKey: randomUUID()
      });
      return {
        tenantId: scheduled.target.tenantId,
        timeLogId: scheduled.log.id,
        actorUserId: scheduled.subject.userId,
        paySessionId: scheduled.subject.sessionId,
        input,
        storedResponse,
        mutation: {
          statement: `UPDATE bm.schedule_versions
                        SET status='superseded', superseded_by_schedule_version_id=$3,
                            version=version+1, updated_at=transaction_timestamp()
                      WHERE tenant_id=$1 AND id=$2`,
          parameters: [scheduled.target.tenantId, schedule.schedule_version_id, successor.scheduleVersionId]
        }
      };
    });
  });
});
