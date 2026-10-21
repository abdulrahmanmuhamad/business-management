import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  parsePosReportCreate,
  parsePosIdempotencyKey,
  parseSalesCreate,
  posDatabaseError,
  projectPosReport,
  projectSalesReceipt
} from "../../apps/web/lib/pos-api.js";
import {
  BUSINESS_MUTATION_LIMIT,
  BUSINESS_READ_LIMIT,
  consumeBusinessMutationRateLimit,
  consumeBusinessReadRateLimit,
  createBusinessRateLimitStore
} from "../../apps/web/lib/business-rate-limit.js";

const ids = Array.from({ length: 10 }, () => randomUUID());
const id = (index: number) => ids[index] ?? randomUUID();
const money = (minorUnits: string) => ({ currency: "USD", minor_units: minorUnits });

describe("BM-017 POS HTTP boundary", () => {
  it("parses POS idempotency keys according to the BM-017 header contract", () => {
    expect(parsePosIdempotencyKey(null)).toBeNull();
    expect(parsePosIdempotencyKey("")).toBeNull();
    expect(parsePosIdempotencyKey("a")).toBe("a");
    expect(parsePosIdempotencyKey("1234567")).toBe("1234567");
    const max = "k".repeat(128);
    expect(parsePosIdempotencyKey(max)).toBe(max);
    expect(parsePosIdempotencyKey("k".repeat(129))).toBeNull();
    expect(parsePosIdempotencyKey("k".repeat(200))).toBeNull();
    const punctuation = "pos key !#$%&'()*+,/;<=>?@[\\]^`{|}~";
    expect(parsePosIdempotencyKey(punctuation)).toBe(punctuation);
    expect(parsePosIdempotencyKey("inner spaces remain unchanged")).toBe("inner spaces remain unchanged");
    expect(parsePosIdempotencyKey("line\nbreak")).toBeNull();
    expect(parsePosIdempotencyKey("tab\tkey")).toBeNull();
    expect(parsePosIdempotencyKey("delete\u007fkey")).toBeNull();
  });

  it("strictly parses contracted POS report bodies and replacement preconditions", () => {
    expect(parsePosReportCreate({
      business_date: "2026-09-14",
      shift_assignment_id: id(1),
      evidence_id: id(2),
      evidence_version: 1
    })).toMatchObject({ shift_assignment_id: id(1), evidence_version: 1 });
    expect(parsePosReportCreate({
      business_date: "2026-09-14",
      shift_assignment_id: null,
      evidence_id: id(2),
      evidence_version: 1,
      override_note: "Manager override",
      replaces_report_id: id(3),
      expected_replaced_version: 2
    })).toMatchObject({ replaces_report_id: id(3), expected_replaced_version: 2 });
    expect(parsePosReportCreate({
      business_date: "2026-09-14",
      shift_assignment_id: null,
      evidence_id: id(2),
      evidence_version: 1,
      expected_replaced_version: 2
    })).toBeNull();
    expect(parsePosReportCreate({
      business_date: "2026-09-14",
      shift_assignment_id: null,
      evidence_id: id(2),
      evidence_version: 1,
      tenant_id: id(4)
    })).toBeNull();
  });

  it("strictly parses sales money without Number coercion", () => {
    expect(parseSalesCreate({
      business_date: "2026-09-14",
      report_id: id(1),
      report_version: 1,
      gross_sales: money("9223372036854775807"),
      void_total: null,
      categories: [{ category_id: id(2), amount: money("0") }],
      evidence_id: id(3)
    })).toMatchObject({ gross_sales: { minor_units: "9223372036854775807" }, void_total: null });
    expect(parseSalesCreate({
      business_date: "2026-09-14",
      report_id: id(1),
      report_version: 1,
      gross_sales: money("9223372036854775808"),
      void_total: null,
      categories: [],
      evidence_id: id(3)
    })).toBeNull();
    expect(parseSalesCreate({
      business_date: "2026-09-14",
      report_id: id(1),
      report_version: 1,
      gross_sales: money("100"),
      void_total: { currency: "CAD", minor_units: "0" },
      categories: [],
      evidence_id: id(3)
    })).toBeNull();
    expect(parseSalesCreate({
      business_date: "2026-09-14",
      report_id: id(1),
      report_version: 1,
      gross_sales: money("100"),
      void_total: null,
      categories: [{ category_id: id(2), amount: money("1") }, { category_id: id(2), amount: money("2") }],
      evidence_id: id(3)
    })).toBeNull();
  });

  it("uses operation-isolated POS rate buckets", () => {
    const store = createBusinessRateLimitStore();
    for (let attempt = 0; attempt < BUSINESS_MUTATION_LIMIT; attempt += 1) {
      expect(consumeBusinessMutationRateLimit({
        actorUserId: id(1), tenantId: id(2), operation: "ingestion.pos_report.submit", now: 600_001, store
      }).allowed).toBe(true);
    }
    const exhausted = consumeBusinessMutationRateLimit({
      actorUserId: id(1), tenantId: id(2), operation: "ingestion.pos_report.submit", now: 600_001, store
    });
    expect(exhausted.allowed).toBe(false);
    expect(exhausted.retryAfterSeconds).toBeGreaterThan(0);
    expect(consumeBusinessMutationRateLimit({
      actorUserId: id(1), tenantId: id(2), operation: "ingestion.sales.record", now: 600_001, store
    }).allowed).toBe(true);

    for (let attempt = 0; attempt < BUSINESS_READ_LIMIT; attempt += 1) {
      expect(consumeBusinessReadRateLimit({
        actorUserId: id(1), tenantId: id(2), sessionId: id(3), supportGrantId: null,
        locationId: id(4), operation: "ingestion.pos_report.read", now: 700_001, store
      }).allowed).toBe(true);
    }
    expect(consumeBusinessReadRateLimit({
      actorUserId: id(1), tenantId: id(2), sessionId: id(3), supportGrantId: null,
      locationId: id(4), operation: "ingestion.pos_report.read", now: 700_001, store
    }).allowed).toBe(false);
    expect(consumeBusinessReadRateLimit({
      actorUserId: id(1), tenantId: id(2), sessionId: id(3), supportGrantId: null,
      locationId: id(5), operation: "ingestion.pos_report.read", now: 700_001, store
    }).allowed).toBe(true);
  });

  it("keeps serializers allow-listed and maps only structured errors", async () => {
    const persisted = {
      id: id(1), version: 1, business_date: "2026-09-14", evidence_id: id(2), evidence_version: 1,
      submitted_by: id(3), submitted_at: "2026-09-14T12:00:00Z", shift_assignment_id: null,
      receipt: "received" as const, review: "not_reviewed" as const, supersedes_id: null,
      saved_sales: { state: "recorded" as const, id: id(4), version: 1, void_total: { ...money("0"), private_source: "secret" }, private_note: "secret" }
    };
    expect(projectPosReport(persisted).saved_sales).toEqual({ state: "recorded", id: id(4), version: 1, void_total: money("0") });
    expect(projectPosReport({
      id: id(1), version: 1, business_date: "2026-09-14", evidence_id: id(2),
      evidence_version: 1, submitted_by: id(3), submitted_at: "2026-09-14T12:00:00Z",
      shift_assignment_id: null, receipt: "received", review: "not_reviewed", supersedes_id: null
    })).toEqual({
      id: id(1), version: 1, business_date: "2026-09-14", evidence_id: id(2),
      evidence_version: 1, submitted_by: id(3), submitted_at: "2026-09-14T12:00:00Z",
      shift_assignment_id: null, receipt: "received", review: "not_reviewed", supersedes_id: null
    });
    expect(projectSalesReceipt({ id: id(4), version: 1, status: "accepted", request_id: id(5) }))
      .toEqual({ id: id(4), version: 1, status: "accepted", request_id: id(5) });
    const acl = posDatabaseError({ code: "42501", detail: "permission denied for table pos_reports" });
    expect(acl.status).toBe(503);
    expect(JSON.stringify(await acl.json())).not.toMatch(/42501|permission|pos_reports|sql/iu);
    const exact = posDatabaseError({ code: "BM403", detail: "private report" }, true);
    expect(exact.status).toBe(404);
    expect(await exact.json()).toMatchObject({ code: "NOT_FOUND" });
  });
});
