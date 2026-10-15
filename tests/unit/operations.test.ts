import { describe, expect, it } from "vitest";
import {
  isSafeDropBusinessDate,
  parseSafeDropCreate,
  projectSafeDrop,
  projectSafeDropPage,
  type SafeDropSourceProjection
} from "../../packages/domain/src/operations.js";
import {
  operationsDatabaseError,
  parseSafeDropLimit,
  safeDropIdempotencyKey
} from "../../apps/web/lib/operations-api.js";

const ids = {
  record: "10000000-0000-4000-8000-000000000001",
  tenant: "10000000-0000-4000-8000-000000000002",
  location: "10000000-0000-4000-8000-000000000003",
  author: "10000000-0000-4000-8000-000000000004",
  assignment: "10000000-0000-4000-8000-000000000005",
  event: "10000000-0000-4000-8000-000000000006",
  evidence: "10000000-0000-4000-8000-000000000007",
  machine: "10000000-0000-4000-8000-000000000008",
  snapshot: "10000000-0000-4000-8000-000000000009"
} as const;

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    occurred_at: "2026-09-18T02:30:00-04:00",
    shift_assignment_id: ids.assignment,
    notes: "Sealed",
    evidence_ids: [ids.evidence],
    category: "PNC Safe",
    amount: { currency: "USD", minor_units: "90000" },
    pnc_machine_id: ids.machine,
    ...overrides
  };
}

function source(overrides: Partial<SafeDropSourceProjection> = {}): SafeDropSourceProjection {
  return {
    id: ids.record,
    tenantId: ids.tenant,
    locationId: ids.location,
    version: 1,
    originalAuthorId: ids.author,
    createdAt: "2026-09-18T06:31:00Z",
    updatedAt: "2026-09-18T06:31:00Z",
    occurredAt: "2026-09-18T06:30:00Z",
    businessDate: "2026-09-17",
    shiftAssignmentId: ids.assignment,
    editableUntil: "2026-09-19T18:31:00Z",
    sourceKind: "manual",
    status: "active",
    economicEventId: ids.event,
    notes: "Sealed",
    evidenceIds: [ids.evidence],
    category: "PNC Safe",
    amount: { currency: "USD", minorUnits: "9007199254740993" },
    pncMachineId: ids.machine,
    ...overrides
  };
}

describe("BM-012 SafeDropCreate request boundary", () => {
  it("accepts only the frozen shape and preserves above-JS-safe money as text", () => {
    const parsed = parseSafeDropCreate(validBody({
      amount: { currency: "USD", minor_units: "9007199254740993" }
    }));
    expect(parsed).toEqual({
      occurredAt: "2026-09-18T02:30:00-04:00",
      shiftAssignmentId: ids.assignment,
      notes: "Sealed",
      evidenceIds: [ids.evidence],
      category: "PNC Safe",
      amount: { currency: "USD", minorUnits: "9007199254740993" },
      pncMachineId: ids.machine
    });
    expect(typeof parsed?.amount.minorUnits).toBe("string");
  });

  it.each([
    "tenant_id", "actor_id", "original_author_id", "original_author_kind", "business_date",
    "business_day_id", "employee_location_id", "authority_id", "support_grant_id", "source_kind",
    "economic_event_id", "version", "first_saved_at", "editable_until", "created_at", "updated_at",
    "status", "snapshot_id", "pnc_machine_label", "audit"
  ])("rejects client authority or internal field %s", (field) => {
    expect(parseSafeDropCreate({ ...validBody(), [field]: ids.tenant })).toBeNull();
  });

  it("enforces category-dependent machine attribution without label normalization", () => {
    expect(parseSafeDropCreate(validBody({ pnc_machine_id: null }))).not.toBeNull();
    expect(parseSafeDropCreate(validBody({ category: "Reg Safe", pnc_machine_id: ids.machine }))).toBeNull();
    expect(parseSafeDropCreate(validBody({ category: "Liquid Cash", pnc_machine_id: ids.machine }))).toBeNull();
    expect(parseSafeDropCreate(validBody({ category: "Reg", pnc_machine_id: null }))).toBeNull();
    expect(parseSafeDropCreate(validBody({ category: "Reg Safe", pnc_machine_id: null }))).not.toBeNull();
    expect(parseSafeDropCreate(validBody({ category: "Liquid Cash", pnc_machine_id: null }))).not.toBeNull();
  });

  it("rejects malformed money, instants, missing required nulls, and invalid evidence", () => {
    for (const minor_units of [90000, "0", "-1", "01", "1.0", "1e3", "92233720368547758070"]) {
      expect(parseSafeDropCreate(validBody({ amount: { currency: "USD", minor_units } }))).toBeNull();
    }
    expect(parseSafeDropCreate(validBody({ occurred_at: "2026-09-18T02:30:00" }))).toBeNull();
    expect(parseSafeDropCreate(validBody({ occurred_at: "2026-02-30T02:30:00Z" }))).toBeNull();
    const missingShift = validBody();
    delete (missingShift as { shift_assignment_id?: string }).shift_assignment_id;
    expect(parseSafeDropCreate(missingShift)).toBeNull();
    expect(parseSafeDropCreate(validBody({ evidence_ids: [ids.evidence, ids.evidence] }))).toBeNull();
    expect(parseSafeDropCreate(validBody({
      evidence_ids: Array.from({ length: 21 }, (_, index) =>
        `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`)
    }))).toBeNull();
  });

  it("validates strict business dates and list limits", () => {
    expect(isSafeDropBusinessDate("2026-02-28")).toBe(true);
    expect(isSafeDropBusinessDate("2026-02-29")).toBe(false);
    expect(isSafeDropBusinessDate("2026-2-28")).toBe(false);
    expect(parseSafeDropLimit(null)).toBe(50);
    expect(parseSafeDropLimit("1")).toBe(1);
    expect(parseSafeDropLimit("100")).toBe(100);
    expect(parseSafeDropLimit("0")).toBeNull();
    expect(parseSafeDropLimit("101")).toBeNull();
    expect(parseSafeDropLimit("1.5")).toBeNull();
  });

  it("uses the frozen one-to-128 character idempotency header", () => {
    const request = (value?: string) => new Request("http://localhost", {
      headers: value === undefined ? {} : { "idempotency-key": value }
    });
    expect(safeDropIdempotencyKey(request())).toBeNull();
    expect(safeDropIdempotencyKey(request("x"))).toBe("x");
    expect(safeDropIdempotencyKey(request("x".repeat(128)))).toHaveLength(128);
    expect(safeDropIdempotencyKey(request("x".repeat(129)))).toBeNull();
    const controlCharacterRequest = {
      headers: { get: () => "x\nkey" }
    } as unknown as Request;
    expect(safeDropIdempotencyKey(controlCharacterRequest)).toBeNull();
  });
});

describe("BM-012 public projection", () => {
  it("returns exactly the frozen SafeDrop keys and no Foundation receipts or internals", () => {
    const value = source() as SafeDropSourceProjection & {
      readonly auditId: string;
      readonly commandId: string;
      readonly originalAuthorKind: string;
      readonly machineLabel: string;
    };
    Object.assign(value, {
      auditId: ids.snapshot,
      commandId: ids.snapshot,
      originalAuthorKind: "tenant_membership",
      machineLabel: "Hidden"
    });
    const projected = projectSafeDrop(value);
    expect(Object.keys(projected)).toEqual([
      "id", "tenant_id", "location_id", "version", "original_author_id", "created_at", "updated_at",
      "occurred_at", "business_date", "shift_assignment_id", "editable_until", "source_kind", "status",
      "economic_event_id", "notes", "evidence_ids", "category", "amount", "pnc_machine_id"
    ]);
    expect(projected.amount).toEqual({ currency: "USD", minor_units: "9007199254740993" });
    expect(projected).not.toHaveProperty("auditId");
    expect(projected).not.toHaveProperty("originalAuthorKind");
    expect(projected).not.toHaveProperty("machineLabel");
  });

  it("returns exactly SafeDropPage and SafeDropTotals with full-day string totals", () => {
    const page = projectSafeDropPage({
      items: [source()],
      nextCursor: "opaque",
      totals: {
        businessDate: "2026-09-17",
        asOf: "2026-09-19T02:00:00Z",
        snapshotId: ids.snapshot,
        pncSafe: { currency: "USD", minorUnits: "165000" },
        regSafe: { currency: "USD", minorUnits: "50000" },
        liquidCash: { currency: "USD", minorUnits: "20000" },
        total: { currency: "USD", minorUnits: "235000" }
      }
    });
    expect(Object.keys(page)).toEqual(["items", "next_cursor", "safe_drop_totals"]);
    expect(Object.keys(page.safe_drop_totals)).toEqual([
      "business_date", "as_of", "snapshot_id", "pnc_safe", "reg_safe", "liquid_cash", "total"
    ]);
    expect(page.safe_drop_totals).toMatchObject({
      pnc_safe: { minor_units: "165000" },
      reg_safe: { minor_units: "50000" },
      liquid_cash: { minor_units: "20000" },
      total: { minor_units: "235000" }
    });
  });
});

describe("BM-012 bounded Foundation error mapping", () => {
  it.each([
    [{ code: "42501" }, "create", 403, "FORBIDDEN"],
    [{ code: "BM404" }, "create", 404, "NOT_FOUND"],
    [{ code: "BM409" }, "create", 409, "IDEMPOTENCY_CONFLICT"],
    [{ code: "BM409" }, "list", 409, "STATE_CONFLICT"],
    [{ code: "BM422", message: "private SQL detail" }, "create", 422, "INVALID_FIELDS"],
    [{ code: "22003" }, "list", 422, "INVALID_FIELDS"],
    [{ code: "BM503" }, "list", 503, "UNAVAILABLE"],
    [{ code: "57P01" }, "get", 503, "UNAVAILABLE"]
  ] as const)("maps %o during %s to HTTP %i", async (error, operation, status, code) => {
    const response = operationsDatabaseError(error, operation);
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store, private");
    expect(await response.json()).toMatchObject({ code });
    expect(JSON.stringify(await operationsDatabaseError(error, operation).json()))
      .not.toContain("private SQL detail");
  });

  it("separates malformed application input from semantic overflow", async () => {
    expect(operationsDatabaseError(new TypeError("bad"), "create").status).toBe(400);
    expect(operationsDatabaseError(new RangeError("overflow"), "create").status).toBe(422);
  });
});
