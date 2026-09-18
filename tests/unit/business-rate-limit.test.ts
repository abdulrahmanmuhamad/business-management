import { describe, expect, it } from "vitest";
import {
  BUSINESS_MUTATION_LIMIT,
  BUSINESS_MUTATION_WINDOW_MILLISECONDS,
  consumeBusinessMutationRateLimit,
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
