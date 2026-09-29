import { describe, expect, it } from "vitest";
import {
  BUSINESS_READ_LIMIT,
  BUSINESS_READ_WINDOW_MILLISECONDS,
  BUSINESS_MUTATION_LIMIT,
  BUSINESS_MUTATION_WINDOW_MILLISECONDS,
  consumeBusinessReadRateLimit,
  consumeBusinessMutationRateLimit,
  consumeEnrollmentRateLimit,
  ENROLLMENT_OPERATION_LIMIT,
  createBusinessRateLimitStore,
  type BusinessMutationOperation
} from "../../apps/web/lib/business-rate-limit.js";

const actor = "10000000-0000-4000-8000-000000000001";
const tenant = "10000000-0000-4000-8000-000000000002";
const operation: BusinessMutationOperation = "schedule.template.create";

describe("BM-009 service-instance business mutation rate limit", () => {
  it("allows 30 attempts, rejects the 31st with Retry-After data, and resets next window", () => {
    const store = createBusinessRateLimitStore();
    const now = 120_001;
    for (let attempt = 1; attempt <= BUSINESS_MUTATION_LIMIT; attempt += 1) {
      expect(consumeBusinessMutationRateLimit({ actorUserId: actor, tenantId: tenant, operation, now, store }))
        .toEqual({ allowed: true, retryAfterSeconds: 0 });
    }
    const rejected = consumeBusinessMutationRateLimit({ actorUserId: actor, tenantId: tenant, operation, now, store });
    expect(rejected.allowed).toBe(false);
    expect(rejected.retryAfterSeconds).toBeGreaterThan(0);
    expect(consumeBusinessMutationRateLimit({
      actorUserId: actor,
      tenantId: tenant,
      operation,
      now: now + BUSINESS_MUTATION_WINDOW_MILLISECONDS,
      store
    }).allowed).toBe(true);
  });

  it("isolates quotas by actor, selected tenant, and operation", () => {
    const store = createBusinessRateLimitStore();
    const now = 180_001;
    for (let attempt = 0; attempt < BUSINESS_MUTATION_LIMIT; attempt += 1) {
      consumeBusinessMutationRateLimit({ actorUserId: actor, tenantId: tenant, operation, now, store });
    }
    expect(consumeBusinessMutationRateLimit({ actorUserId: `${actor}-b`, tenantId: tenant, operation, now, store }).allowed)
      .toBe(true);
    expect(consumeBusinessMutationRateLimit({ actorUserId: actor, tenantId: `${tenant}-b`, operation, now, store }).allowed)
      .toBe(true);
    expect(consumeBusinessMutationRateLimit({
      actorUserId: actor, tenantId: tenant, operation: "schedule.draft.create", now, store
    }).allowed).toBe(true);
    expect(consumeBusinessMutationRateLimit({
      actorUserId: actor, tenantId: tenant, operation: "support.request", now, store
    }).allowed).toBe(true);
  });

  it("does not invoke a mutation after the quota is exhausted", () => {
    const store = createBusinessRateLimitStore();
    let mutations = 0;
    for (let attempt = 0; attempt <= BUSINESS_MUTATION_LIMIT; attempt += 1) {
      const result = consumeBusinessMutationRateLimit({
        actorUserId: actor, tenantId: tenant, operation, now: 240_001, store
      });
      if (result.allowed) mutations += 1;
    }
    expect(mutations).toBe(BUSINESS_MUTATION_LIMIT);
  });
});

describe("controlled enrollment operation rate limits", () => {
  it("exhausts each operation independently and isolates actors, tenants and networks", () => {
    const store = createBusinessRateLimitStore();
    for (let attempt = 0; attempt < ENROLLMENT_OPERATION_LIMIT; attempt += 1) {
      expect(consumeEnrollmentRateLimit({ operation: "enrollment.otp", networkKey: "network-a", now: 420_001, store }).allowed).toBe(true);
    }
    expect(consumeEnrollmentRateLimit({ operation: "enrollment.otp", networkKey: "network-a", now: 420_001, store }).allowed).toBe(false);
    expect(consumeEnrollmentRateLimit({ operation: "enrollment.status", networkKey: "network-a", now: 420_001, store }).allowed).toBe(true);
    expect(consumeEnrollmentRateLimit({ operation: "enrollment.otp", networkKey: "network-b", now: 420_001, store }).allowed).toBe(true);
    expect(consumeEnrollmentRateLimit({ operation: "enrollment.invitation.create", actorUserId: actor, tenantId: tenant, sessionId: "session-a", now: 420_001, store }).allowed).toBe(true);
    expect(consumeEnrollmentRateLimit({ operation: "enrollment.invitation.create", actorUserId: actor, tenantId: `${tenant}-b`, sessionId: "session-a", now: 420_001, store }).allowed).toBe(true);
  });
});

describe("BM-014 service-instance business read rate limit", () => {
  const readInput = {
    actorUserId: actor,
    tenantId: tenant,
    sessionId: "10000000-0000-4000-8000-000000000003",
    supportGrantId: null,
    locationId: "10000000-0000-4000-8000-000000000004",
    operation: "operations.payout.revisions.read" as const
  };

  it("allows the configured read allowance, rejects the next read, and resets next window", () => {
    const store = createBusinessRateLimitStore();
    const now = 300_001;
    for (let attempt = 1; attempt <= BUSINESS_READ_LIMIT; attempt += 1) {
      expect(consumeBusinessReadRateLimit({ ...readInput, now, store }))
        .toEqual({ allowed: true, retryAfterSeconds: 0 });
    }
    const rejected = consumeBusinessReadRateLimit({ ...readInput, now, store });
    expect(rejected.allowed).toBe(false);
    expect(rejected.retryAfterSeconds).toBeGreaterThan(0);
    expect(consumeBusinessReadRateLimit({
      ...readInput,
      now: now + BUSINESS_READ_WINDOW_MILLISECONDS,
      store
    }).allowed).toBe(true);
  });

  it("isolates read quotas by actor, tenant, session, support grant, location, and operation", () => {
    const store = createBusinessRateLimitStore();
    const now = 360_001;
    for (let attempt = 0; attempt < BUSINESS_READ_LIMIT; attempt += 1) {
      consumeBusinessReadRateLimit({ ...readInput, now, store });
    }
    expect(consumeBusinessReadRateLimit({ ...readInput, actorUserId: `${actor}-b`, now, store }).allowed).toBe(true);
    expect(consumeBusinessReadRateLimit({ ...readInput, tenantId: `${tenant}-b`, now, store }).allowed).toBe(true);
    expect(consumeBusinessReadRateLimit({ ...readInput, sessionId: `${readInput.sessionId}-b`, now, store }).allowed)
      .toBe(true);
    expect(consumeBusinessReadRateLimit({ ...readInput, supportGrantId: "10000000-0000-4000-8000-000000000005",
      now, store }).allowed).toBe(true);
    expect(consumeBusinessReadRateLimit({ ...readInput, locationId: "10000000-0000-4000-8000-000000000006",
      now, store }).allowed).toBe(true);
    expect(consumeBusinessMutationRateLimit({
      actorUserId: readInput.actorUserId,
      tenantId: readInput.tenantId,
      operation: "operations.payout.correct",
      now,
      store
    }).allowed).toBe(true);
  });
});
