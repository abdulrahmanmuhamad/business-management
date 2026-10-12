import { describe, expect, it, vi } from "vitest";
import type {
  DatabasePool,
  PersonalScheduleAssignment,
  PersonalSchedulePage,
  TemporaryCoverageProjection,
  TemporaryCoverageResult
} from "@bm/database";
import {
  evaluateOwnEntryCorrection,
  evaluateOwnEntryRead,
  type OwnEntryPolicyFacts,
  type OwnEntryPolicySubject
} from "@bm/domain";
import {
  encodePersonalScheduleCursor,
  parsePersonalScheduleCursor,
  personalScheduleCursorMatchesSnapshot,
  type PersonalScheduleCursorScope,
  type PersonalScheduleCursorState
} from "../../apps/web/lib/personal-schedule-cursor.js";
import {
  coverageGrantIntervalIsValid,
  coverageRevocationReason,
  parseCoverageGrantBody,
  parseCoverageRevokeBody
} from "../../apps/web/lib/scheduling-api.js";
import {
  evaluateWorkforceLiveAccess,
  evaluateWorkforceWorkCoverage,
  listWorkforcePersonalSchedulePage,
  projectCoverageMutationReceipt,
  projectTemporaryCoverage,
  projectPersonalScheduleAssignment
} from "../../apps/web/lib/workforce-access.js";
import {
  BUSINESS_MUTATION_LIMIT,
  consumeBusinessMutationRateLimit,
  createBusinessRateLimitStore
} from "../../apps/web/lib/business-rate-limit.js";

const secret = "synthetic-personal-schedule-cursor-secret-32-bytes";
const actorId = "10000000-0000-4000-8000-000000000001";
const tenantId = "10000000-0000-4000-8000-000000000002";
const membershipId = "10000000-0000-4000-8000-000000000003";
const assignmentId = "10000000-0000-4000-8000-000000000004";
const locationId = "10000000-0000-4000-8000-000000000005";
const sessionId = "10000000-0000-4000-8000-000000000006";

const cursorScope: PersonalScheduleCursorScope = { actorUserId: actorId, tenantId };
const cursorState: PersonalScheduleCursorState = {
  membershipId,
  membershipVersion: 7,
  projectionVersion: 11,
  limit: 2,
  after: {
    localDate: "2026-09-17",
    resolvedStartAt: "2026-09-17T10:00:00.000Z",
    assignmentId
  }
};

const coverageBody = {
  subject_membership_id: membershipId,
  starts_at: "2026-09-17T10:00:00Z",
  ends_at: "2026-09-17T18:00:00Z",
  actions: ["view", "create"],
  fields: ["amount", "notes"]
};

describe("BM-010 coverage transport parsing and privacy projection", () => {
  it("accepts exactly the frozen create body and rejects unknown or unsupported authority fields", () => {
    const parsed = parseCoverageGrantBody(coverageBody);
    expect(parsed).toEqual(coverageBody);
    expect(parsed === null ? false : coverageGrantIntervalIsValid(parsed)).toBe(true);
    expect(parseCoverageGrantBody({ ...coverageBody, actor_id: actorId })).toBeNull();
    expect(parseCoverageGrantBody({ ...coverageBody, notes: "Lunch coverage" }))
      .toEqual({ ...coverageBody, notes: "Lunch coverage" });
    expect(parseCoverageGrantBody({ ...coverageBody, notes: "  " })).toBeNull();
    expect(parseCoverageGrantBody({ ...coverageBody, actions: ["manage_assignments"] })).toBeNull();
    expect(parseCoverageGrantBody({ ...coverageBody, fields: ["amount", "amount"] })).toBeNull();
    expect(parseCoverageGrantBody({ ...coverageBody, starts_at: "not-an-instant" })).toBeNull();
    const reversed = parseCoverageGrantBody({
      ...coverageBody,
      starts_at: "2026-09-17T18:00:00Z",
      ends_at: "2026-09-17T10:00:00Z"
    });
    expect(reversed).not.toBeNull();
    expect(reversed === null ? true : coverageGrantIntervalIsValid(reversed)).toBe(false);
  });

  it("accepts only the frozen revoke body and uses a stable server reason only when notes are absent", () => {
    expect(parseCoverageRevokeBody({ expected_version: 1 })).toEqual({ expected_version: 1 });
    expect(parseCoverageRevokeBody({ expected_version: 1, notes: "Coverage no longer needed" }))
      .toEqual({ expected_version: 1, notes: "Coverage no longer needed" });
    expect(parseCoverageRevokeBody({ expected_version: 1, reason: "injected" })).toBeNull();
    expect(coverageRevocationReason({ expected_version: 1 }))
      .toBe("Coverage revoked through the public API.");
    expect(coverageRevocationReason({ expected_version: 1, notes: "  " })).toBeNull();
  });

  it("projects only the frozen mutation receipt and no Foundation internals", () => {
    const result: TemporaryCoverageResult = {
      temporaryCoverageGrantId: assignmentId,
      version: 2,
      status: "revoked",
      outboxEventId: "10000000-0000-4000-8000-000000000099",
      responsibilityAuthority: "descriptive_labels_only"
    };
    expect(projectCoverageMutationReceipt(result, "cancelled", "request-1")).toEqual({
      id: assignmentId,
      version: 2,
      status: "cancelled",
      request_id: "request-1"
    });
  });

  it("projects persisted coverage without database authority internals", () => {
    const result: TemporaryCoverageProjection = {
      temporaryCoverageGrantId: assignmentId,
      version: 3,
      subjectMembershipId: membershipId,
      employeeLabel: "Synthetic Employee",
      locationId,
      locationLabel: "Synthetic Location",
      timezone: "America/New_York",
      startsAt: "2026-09-17T10:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      actions: ["view", "create"],
      fields: ["operations.*"],
      status: "active",
      canRevoke: true,
      responsibilityAuthority: "descriptive_labels_only"
    };
    expect(projectTemporaryCoverage(result)).toEqual({
      id: assignmentId,
      version: 3,
      subject_membership_id: membershipId,
      employee_label: "Synthetic Employee",
      location_id: locationId,
      location_label: "Synthetic Location",
      timezone: "America/New_York",
      starts_at: "2026-09-17T10:00:00Z",
      ends_at: "2026-09-17T18:00:00Z",
      actions: ["view", "create"],
      fields: ["operations.*"],
      status: "active",
      can_revoke: true,
      scope_semantics: "separate_record_no_implicit_union",
      responsibility_semantics: "descriptive_labels_only"
    });
  });

  it("rate-limits create and revoke as separate actor/tenant/operation buckets", () => {
    const store = createBusinessRateLimitStore();
    for (let attempt = 0; attempt < BUSINESS_MUTATION_LIMIT; attempt += 1) {
      expect(consumeBusinessMutationRateLimit({
        actorUserId: actorId,
        tenantId,
        operation: "schedule.coverage.create",
        now: 60_001,
        store
      }).allowed).toBe(true);
    }
    expect(consumeBusinessMutationRateLimit({
      actorUserId: actorId,
      tenantId,
      operation: "schedule.coverage.create",
      now: 60_001,
      store
    }).allowed).toBe(false);
    expect(consumeBusinessMutationRateLimit({
      actorUserId: actorId,
      tenantId,
      operation: "schedule.coverage.revoke",
      now: 60_001,
      store
    }).allowed).toBe(true);
  });
});

describe("BM-010 personal schedule cursor", () => {
  it("round-trips a signed keyset bound to actor, tenant, membership, snapshot, and limit", () => {
    const token = encodePersonalScheduleCursor(secret, cursorScope, cursorState);
    expect(parsePersonalScheduleCursor(token, secret, cursorScope)).toEqual(cursorState);
    expect(token).not.toContain(assignmentId);
    expect(token).not.toContain(membershipId);
  });

  it("rejects tampering and cross-user or cross-tenant reuse", () => {
    const token = encodePersonalScheduleCursor(secret, cursorScope, cursorState);
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect(parsePersonalScheduleCursor(tampered, secret, cursorScope)).toBeNull();
    expect(parsePersonalScheduleCursor(token, secret, { ...cursorScope, actorUserId: assignmentId })).toBeNull();
    expect(parsePersonalScheduleCursor(token, secret, { ...cursorScope, tenantId: assignmentId })).toBeNull();
  });

  it("binds membership/projection versions and validates the complete keyset", () => {
    expect(personalScheduleCursorMatchesSnapshot(cursorState, {
      membershipId,
      membershipVersion: 7,
      projectionVersion: 11
    })).toBe(true);
    expect(personalScheduleCursorMatchesSnapshot(cursorState, {
      membershipId,
      membershipVersion: 8,
      projectionVersion: 11
    })).toBe(false);
    expect(personalScheduleCursorMatchesSnapshot(cursorState, {
      membershipId,
      membershipVersion: 7,
      projectionVersion: 12
    })).toBe(false);
    expect(() => encodePersonalScheduleCursor(secret, cursorScope, {
      ...cursorState,
      after: { ...cursorState.after, localDate: "2026-02-30" }
    })).toThrow(TypeError);
    expect(() => encodePersonalScheduleCursor(secret, cursorScope, {
      ...cursorState,
      after: { ...cursorState.after, resolvedStartAt: "not-an-instant" }
    })).toThrow(TypeError);
    expect(() => encodePersonalScheduleCursor(secret, cursorScope, { ...cursorState, limit: 101 }))
      .toThrow(TypeError);
  });
});

const ownSubject: OwnEntryPolicySubject = {
  currentMembershipId: membershipId,
  membershipActive: true
};
const ownManualEntry: OwnEntryPolicyFacts = {
  subjectMembershipId: membershipId,
  originalAuthorMembershipId: membershipId,
  originalCreatedAt: "2026-09-17T10:00:00.000Z",
  source: "manual",
  state: "active"
};

describe("BM-010 record-bound own-entry policy", () => {
  it("allows only the active immutable original author/current self to read", () => {
    expect(evaluateOwnEntryRead(ownSubject, ownManualEntry)).toEqual({
      allowed: true,
      reason: "original_author_self"
    });
    expect(evaluateOwnEntryRead(ownSubject, {
      ...ownManualEntry,
      subjectMembershipId: assignmentId
    })).toMatchObject({ allowed: false, reason: "not_subject_self" });
    expect(evaluateOwnEntryRead(ownSubject, {
      ...ownManualEntry,
      originalAuthorMembershipId: assignmentId
    })).toMatchObject({ allowed: false, reason: "not_original_author" });
    expect(evaluateOwnEntryRead({ ...ownSubject, membershipActive: false }, ownManualEntry))
      .toMatchObject({ allowed: false, reason: "membership_inactive" });
  });

  it("allows T+35h59m and denies the exact immutable T+36h boundary", () => {
    expect(evaluateOwnEntryCorrection({
      subject: ownSubject,
      entry: ownManualEntry,
      evaluatedAt: "2026-09-18T21:59:00.000Z"
    })).toMatchObject({
      allowed: true,
      editableUntil: "2026-09-18T22:00:00.000Z"
    });
    expect(evaluateOwnEntryCorrection({
      subject: ownSubject,
      entry: ownManualEntry,
      evaluatedAt: "2026-09-18T22:00:00.000Z"
    })).toMatchObject({
      allowed: false,
      reason: "original_window_expired",
      editableUntil: "2026-09-18T22:00:00.000Z"
    });
  });

  it("does not let retry/revision time move the deadline or history imply correction/live/work authority", () => {
    const first = evaluateOwnEntryCorrection({
      subject: ownSubject,
      entry: ownManualEntry,
      evaluatedAt: "2026-09-18T21:59:59.999Z"
    });
    const retry = evaluateOwnEntryCorrection({
      subject: ownSubject,
      entry: ownManualEntry,
      evaluatedAt: "2026-09-18T22:00:00.001Z"
    });
    expect(first).toMatchObject({ allowed: true, editableUntil: "2026-09-18T22:00:00.000Z" });
    expect(retry).toMatchObject({ allowed: false, editableUntil: "2026-09-18T22:00:00.000Z" });
    expect(evaluateOwnEntryRead(ownSubject, ownManualEntry).allowed).toBe(true);
    expect(Object.keys(evaluateOwnEntryRead(ownSubject, ownManualEntry))).not.toContain("liveAccess");
    expect(Object.keys(evaluateOwnEntryRead(ownSubject, ownManualEntry))).not.toContain("workCoverage");
  });
});

function assignment(): PersonalScheduleAssignment {
  return {
    assignmentId,
    version: 2,
    scheduleVersionId: "10000000-0000-4000-8000-000000000010",
    subjectMembershipId: membershipId,
    locationId,
    locationLabel: "Synthetic A",
    timezone: "America/New_York",
    localDate: "2026-09-17",
    localStartAt: "2026-09-17T06:00:00",
    localEndAt: "2026-09-17T18:00:00",
    resolvedStartAt: "2026-09-17T10:00:00Z",
    resolvedEndAt: "2026-09-17T22:00:00Z",
    graceBeforeSeconds: 1800,
    graceAfterSeconds: 3600,
    responsibilities: ["operations"],
    state: "published"
  };
}

function instrumentedPool(results: {
  readonly live?: unknown;
  readonly work?: unknown;
  readonly personal?: PersonalSchedulePage;
}) {
  const query = vi.fn(async (statement: string) => {
    if (statement.startsWith("SELECT bm.evaluate_live_location_access")) return { rows: [{ result: results.live }] };
    if (statement.startsWith("SELECT bm.evaluate_work_coverage")) return { rows: [{ result: results.work }] };
    if (statement.startsWith("SELECT bm.list_personal_schedule_page")) {
      return { rows: [{ result: results.personal }] };
    }
    return { rows: [] };
  });
  const client = { query, on: vi.fn(), off: vi.fn(), release: vi.fn() };
  return { pool: { connect: vi.fn(async () => client) } as unknown as DatabasePool, query };
}

describe("BM-010 Workforce Foundation adapters", () => {
  it("uses exactly one live decision and does not broaden server action/field scope", async () => {
    const database = instrumentedPool({
      live: { allowed: false, authority: null, authorityId: null, employeeLocationId: null }
    });
    await expect(evaluateWorkforceLiveAccess(database.pool, {
      sessionId,
      locationId,
      policy: { action: "create", fields: ["amount"] }
    })).resolves.toMatchObject({ allowed: false });
    const calls = database.query.mock.calls.filter(([statement]) =>
      String(statement).startsWith("SELECT bm.evaluate_live_location_access")
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]).toEqual([sessionId, null, locationId, "create", ["amount"]]);
  });

  it("uses one distinct work decision so live grace/history cannot substitute for coverage", async () => {
    const database = instrumentedPool({
      work: { covered: false, authority: null, authorityId: null, employeeLocationId: null }
    });
    await expect(evaluateWorkforceWorkCoverage(database.pool, {
      sessionId,
      locationId,
      workStartAt: "2026-09-17T09:45:00Z",
      workEndAt: "2026-09-17T10:15:00Z",
      policy: { action: "create", fields: ["time_log"] }
    })).resolves.toMatchObject({ covered: false });
    expect(database.query.mock.calls.filter(([statement]) =>
      String(statement).startsWith("SELECT bm.evaluate_work_coverage")
    )).toHaveLength(1);
    expect(database.query.mock.calls.some(([statement]) =>
      String(statement).includes("evaluate_live_location_access")
    )).toBe(false);
  });

  it.each([1, 100])("uses one personal projection call for limit=%i and maps only public fields", async (limit) => {
    const item = assignment();
    const database = instrumentedPool({
      personal: {
        snapshot: { membershipId, membershipVersion: 7, projectionVersion: 11 },
        items: [item],
        hasMore: false,
        nextKey: null
      }
    });
    const page = await listWorkforcePersonalSchedulePage(database.pool, { sessionId, limit });
    expect(page?.items).toEqual([item]);
    expect(database.query.mock.calls.filter(([statement]) =>
      String(statement).startsWith("SELECT bm.list_personal_schedule_page")
    )).toHaveLength(1);
    expect(projectPersonalScheduleAssignment(item)).toEqual({
      id: assignmentId,
      version: 2,
      schedule_version_id: "10000000-0000-4000-8000-000000000010",
      subject_membership_id: membershipId,
      location_id: locationId,
      location_label: "Synthetic A",
      timezone: "America/New_York",
      local_date: "2026-09-17",
      starts_at: "2026-09-17T10:00:00Z",
      ends_at: "2026-09-17T22:00:00Z",
      grace_before_minutes: 30,
      grace_after_minutes: 60,
      responsibilities: ["operations"],
      state: "published"
    });
  });

  it("fails closed when Foundation grace cannot be represented by the frozen minute contract", () => {
    expect(() => projectPersonalScheduleAssignment({ ...assignment(), graceBeforeSeconds: 1 }))
      .toThrow(TypeError);
  });
});
