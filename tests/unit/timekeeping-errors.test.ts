import { describe, expect, it } from "vitest";
import {
  classifyTimekeepingError,
  correctTimeLog,
  OperationsConflictError,
  TimekeepingAuthorizationError,
  type DatabasePool,
  type TimeLogCorrectionInput
} from "@bm/database";

const input: TimeLogCorrectionInput = {
  sessionId: "10000000-0000-4000-8000-000000000001",
  locationId: "10000000-0000-4000-8000-000000000002",
  timeLogId: "10000000-0000-4000-8000-000000000003",
  expectedVersion: 1,
  startsAt: "2026-09-17T12:00:00Z",
  endsAt: "2026-09-17T13:00:00Z",
  breaks: [],
  notes: "bounded error test",
  idempotencyKey: "timekeeping-error-test"
};

function rejectingPool(databaseError: unknown): DatabasePool {
  const client = {
    on: () => client,
    off: () => client,
    release: () => undefined,
    query: async (statement: string) => {
      if (statement.includes("bm.correct_time_log")) throw databaseError;
      return { rows: [], rowCount: 0 };
    }
  };
  return { connect: async () => client } as unknown as DatabasePool;
}

describe("BM-015 timekeeping error classification", () => {
  it("maps only BM403 to the bounded public authorization error", () => {
    const source = {
      code: "BM403",
      message: "private database authorization text",
      detail: "actor and tenant identifiers",
      hint: "private hint",
      schema: "bm",
      table: "time_logs",
      function: "bm.correct_time_log",
      routine: "exec_stmt_raise",
      constraint: "private_constraint",
      query: "SELECT private SQL",
      sql: "SELECT private SQL",
      actorId: "10000000-0000-4000-8000-000000000004",
      tenantId: "10000000-0000-4000-8000-000000000005",
      grantId: "10000000-0000-4000-8000-000000000006",
      response: { private: true }
    };
    const classified = classifyTimekeepingError(source);
    expect(classified).toBeInstanceOf(TimekeepingAuthorizationError);
    expect(classified).toMatchObject({
      name: "TimekeepingAuthorizationError",
      code: "FORBIDDEN",
      message: "Timekeeping access is not authorized."
    });
    expect(Object.keys(classified ?? {}).sort()).toEqual(["code", "name"]);
    expect(JSON.stringify(classified)).not.toContain("BM403");
    expect(JSON.stringify(classified)).not.toContain("private");
  });

  it.each([
    { code: "42501", message: "permission denied for table time_logs", table: "time_logs" },
    { code: "42501", message: "new row violates row-level security policy", schema: "bm" },
    { code: "42501", message: "permission denied to set role bm_queue_executor", routine: "aclcheck_error" }
  ])("leaves infrastructure 42501 unchanged for the internal path", (error) => {
    expect(classifyTimekeepingError(error)).toBeUndefined();
  });

  it("preserves BM409 conflict classification and unrelated internal errors", () => {
    expect(classifyTimekeepingError({
      code: "BM409", constraint: "operations_idempotency_conflict"
    })).toMatchObject({ code: "BM409", conflictKind: "IDEMPOTENCY_CONFLICT" });
    expect(classifyTimekeepingError({
      code: "BM409", constraint: "timekeeping_current_head_state_conflict"
    })).toBeInstanceOf(OperationsConflictError);
    expect(classifyTimekeepingError({ code: "XX000", detail: "internal" })).toBeUndefined();
  });

  it("exports canonical FORBIDDEN for BM403 without database fields", async () => {
    const source = { code: "BM403", detail: "private detail", response: { private: true } };
    await expect(correctTimeLog(rejectingPool(source), input)).rejects.toEqual(
      new TimekeepingAuthorizationError()
    );
  });

  it("does not turn infrastructure 42501 into FORBIDDEN at the exported boundary", async () => {
    const source = {
      code: "42501",
      message: "permission denied for table time_logs",
      table: "time_logs",
      detail: "executor ACL is missing"
    };
    await expect(correctTimeLog(rejectingPool(source), input)).rejects.toBe(source);
  });
});
