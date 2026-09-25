import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  encodePayrollCursor, parseAdvanceCreate, parseAdvanceDecision, parseManagerAdvanceCreate,
  parsePayAllocation, parsePayrollCursor, parseRepaymentCreate, parseRepaymentReversal,
  payrollExactTargetError,
  type PayrollCursorScope
} from "../../apps/web/lib/payroll-api.js";
import {
  BUSINESS_MUTATION_LIMIT, consumeBusinessMutationRateLimit, createBusinessRateLimitStore
} from "../../apps/web/lib/business-rate-limit.js";

const ids = Array.from({ length: 12 }, () => randomUUID());
const id = (index: number) => ids[index] ?? randomUUID();
const secret = "synthetic-bm016-payroll-cursor-secret-longer-than-thirty-two-bytes";
const scope: PayrollCursorScope = {
  kind: "authorized_advances", actorUserId: id(1), sessionId: id(2),
  tenantId: id(3), supportGrantId: null, limit: 2
};
const cursor = { v: 1, kind: "authorized_advances", after: id(4), limit: 2 } as const;

describe("BM-016 payroll HTTP boundary", () => {
  it("strictly parses contracted payroll bodies without numeric money coercion", () => {
    const amount = { currency: "USD", minor_units: "9223372036854775807" };
    expect(parseAdvanceCreate({ employee_location_id: id(5), requested_amount: amount,
      requested_date: "2026-09-24", notes: "Private request" })).toMatchObject({ amount: { minorUnits: amount.minor_units } });
    expect(parseAdvanceCreate({ employee_location_id: id(5), requested_amount: { ...amount,
      minor_units: "9223372036854775808" }, requested_date: "2026-09-24" })).toBeNull();
    expect(parseAdvanceCreate({ employee_location_id: id(5), requested_amount: amount,
      requested_date: "2026-09-24", tenant_id: id(3) })).toBeNull();
    expect(parseManagerAdvanceCreate({ employee_location_id: id(5), amount })).not.toBeNull();
    expect(parseAdvanceDecision({ expected_version: 1, decision: "approve", notes: "Approved" })).toEqual({
      expectedVersion: 1, decision: "approve", reason: "Approved"
    });
    expect(parseAdvanceDecision({ expected_version: 0, decision: "approve" })).toBeNull();
    expect(parsePayAllocation({ payment_event_id: id(6), expected_payment_version: 1,
      pay_period_id: id(7), advance_id: null, amount, employee_location_id: id(5) })).toMatchObject({ payPeriodId: id(7) });
    expect(parsePayAllocation({ payment_event_id: id(6), expected_payment_version: 1,
      pay_period_id: id(7), advance_id: id(8), amount, employee_location_id: id(5) })).toBeNull();
    expect(parseRepaymentCreate({ amount, actual_repayment_at: "2026-09-24T12:00:00-04:00" })).not.toBeNull();
    expect(parseRepaymentReversal({ reason: "Wrong repayment selected" })).toEqual({ reason: "Wrong repayment selected" });
  });

  it("encrypts and binds payroll cursors to actor, session, tenant, support, operation and limit", () => {
    const token = encodePayrollCursor(secret, scope, cursor);
    expect(token).not.toContain(scope.tenantId);
    expect(token).not.toContain(cursor.after);
    expect(parsePayrollCursor(token, secret, scope)).toEqual(cursor);
    for (const changed of [
      { ...scope, kind: "own_advances" as const }, { ...scope, actorUserId: id(9) },
      { ...scope, sessionId: id(9) }, { ...scope, tenantId: id(9) },
      { ...scope, supportGrantId: id(9) }, { ...scope, limit: 3 }
    ]) expect(parsePayrollCursor(token, secret, changed)).toBeNull();
    expect(parsePayrollCursor(token, secret, { ...scope, limit: null })).toEqual(cursor);
    expect(parsePayrollCursor(`${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`, secret, scope)).toBeNull();
    expect(parsePayrollCursor(token, `${secret}-other`, scope)).toBeNull();
  });

  it("isolates payroll mutation rate buckets by operation", () => {
    const store = createBusinessRateLimitStore();
    for (let attempt = 0; attempt < BUSINESS_MUTATION_LIMIT; attempt += 1) {
      consumeBusinessMutationRateLimit({ actorUserId: id(1), tenantId: id(3),
        operation: "payroll.advance.request", now: 500_001, store });
    }
    expect(consumeBusinessMutationRateLimit({ actorUserId: id(1), tenantId: id(3),
      operation: "payroll.advance.request", now: 500_001, store }).allowed).toBe(false);
    expect(consumeBusinessMutationRateLimit({ actorUserId: id(1), tenantId: id(3),
      operation: "payroll.repayment.record", now: 500_001, store }).allowed).toBe(true);
  });

  it("maps only Foundation BM403 exact-target denials to nondisclosing not found", async () => {
    const denied = payrollExactTargetError({ code: "BM403", detail: "private row" }, "The requested advance was not found.");
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual({ code: "NOT_FOUND", request_id: expect.any(String),
      message: "The requested advance was not found." });

    const acl = payrollExactTargetError({ code: "42501", detail: "permission denied" }, "The requested advance was not found.");
    expect(acl.status).toBe(503);
    expect(JSON.stringify(await acl.json())).not.toMatch(/42501|permission|private row/iu);

    const conflict = payrollExactTargetError({ code: "BM409", constraint: "payroll_repayment_overage" },
      "The requested advance was not found.");
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: "STATE_CONFLICT" });
  });
});
