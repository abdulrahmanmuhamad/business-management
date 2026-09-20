import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  classifyOperationsConflict,
  OperationsConflictError,
  payoutMethods,
  payoutPurposes,
  validatePayoutCreateInput,
  type CreatePayoutInput
} from "../../packages/database/src/operations.js";
import { normalizePermanentVendorName } from "../../packages/domain/src/operations.js";

const ids = {
  session: "20000000-0000-4000-8000-000000000001",
  location: "20000000-0000-4000-8000-000000000002",
  vendor: "20000000-0000-4000-8000-000000000003",
  subject: "20000000-0000-4000-8000-000000000004",
  evidence: "20000000-0000-4000-8000-000000000005"
} as const;

describe("BM-013 permanent-vendor identity", () => {
  it.each([
    ["  ACME\t\n Supply  ", "acme supply"],
    ["ＡＣＭＥ", "acme"],
    ["Cafe\u0301", "café"],
    ["\u00a0Straße\u2028WAREHOUSE\u3000", "straße warehouse"],
    ["İSTANBUL", "i̇stanbul"]
  ])("uses exact ECMAScript NFKC/whitespace/default-case semantics", (input, expected) => {
    expect(normalizePermanentVendorName(input)).toMatchObject({ normalizedName: expected });
  });

  it("keeps the display name separate from internal identity", () => {
    expect(normalizePermanentVendorName("  ACME\t Supply  ")).toEqual({
      displayName: "ACME\t Supply",
      normalizedName: "acme supply"
    });
  });

  it.each(["", " \t\r\n\u00a0", "\u3000"])("rejects empty normalized input", (input) => {
    expect(() => normalizePermanentVendorName(input)).toThrow(/empty/iu);
  });

  it("enforces the 200-code-unit contract boundary", () => {
    expect(normalizePermanentVendorName("x".repeat(200)).normalizedName).toHaveLength(200);
    expect(() => normalizePermanentVendorName("x".repeat(201))).toThrow(/200/iu);
  });

  it.each([
    ["U+0009 CHARACTER TABULATION", "\u0009"],
    ["U+000A LINE FEED", "\u000a"],
    ["U+000B LINE TABULATION", "\u000b"],
    ["U+000C FORM FEED", "\u000c"],
    ["U+000D CARRIAGE RETURN", "\u000d"],
    ["U+0020 SPACE", "\u0020"],
    ["U+00A0 NO-BREAK SPACE", "\u00a0"],
    ["U+1680 OGHAM SPACE MARK", "\u1680"],
    ...Array.from({ length: 11 }, (_, index) => {
      const point = 0x2000 + index;
      return [`U+${point.toString(16).toUpperCase()}`, String.fromCodePoint(point)] as const;
    }),
    ["U+2028 LINE SEPARATOR", "\u2028"],
    ["U+2029 PARAGRAPH SEPARATOR", "\u2029"],
    ["U+202F NARROW NO-BREAK SPACE", "\u202f"],
    ["U+205F MEDIUM MATHEMATICAL SPACE", "\u205f"],
    ["U+3000 IDEOGRAPHIC SPACE", "\u3000"],
    ["U+FEFF ZERO WIDTH NO-BREAK SPACE", "\ufeff"]
  ])("collapses pinned-runtime ECMAScript whitespace %s", (_label, whitespace) => {
    expect(normalizePermanentVendorName(`Alpha${whitespace}${whitespace}Beta`))
      .toMatchObject({ normalizedName: "alpha beta" });
  });

  it("does not silently collapse U+200B ZERO WIDTH SPACE", () => {
    expect(normalizePermanentVendorName("Alpha\u200BBeta").normalizedName)
      .toBe("alpha\u200bbeta");
  });

  it("uses structured conflict discriminants and leaves unrelated violations unclassified", () => {
    expect(classifyOperationsConflict({
      code: "BM409", constraint: "permanent_vendor_normalized_name_state_conflict",
      message: "arbitrary"
    })).toMatchObject({ code: "BM409", conflictKind: "STATE_CONFLICT" });
    expect(classifyOperationsConflict({
      code: "BM409", constraint: "operations_idempotency_conflict",
      message: "arbitrary"
    })).toMatchObject({ code: "BM409", conflictKind: "IDEMPOTENCY_CONFLICT" });
    expect(classifyOperationsConflict({
      code: "23505", constraint: "unrelated_unique_constraint",
      message: "permanent vendor state conflict"
    })).toBeUndefined();
    expect(new OperationsConflictError("STATE_CONFLICT").message)
      .not.toMatch(/vendor|normalized|binding/iu);
  });
});

function validInput(overrides: Partial<CreatePayoutInput> = {}): CreatePayoutInput {
  return {
    sessionId: ids.session,
    locationId: ids.location,
    occurredAt: "2026-09-17T12:00:00-04:00",
    shiftAssignmentId: null,
    method: "Cash",
    purpose: "Vendor",
    amount: { currency: "USD", minorUnits: "1250" },
    vendor: { kind: "permanent", vendorId: ids.vendor },
    invoiceNumber: "INV-100",
    idempotencyKey: "payout-1",
    ...overrides
  };
}

describe("MG-04 Payout Foundation input boundary", () => {
  it("freezes the exact method and purpose labels", () => {
    expect(payoutMethods).toEqual(["Cash", "Check"]);
    expect(payoutPurposes).toEqual(["Vendor", "Payroll", "Owner Expense"]);
  });

  it("preserves exact money text and normalizes bounded text/evidence", () => {
    expect(validatePayoutCreateInput(validInput({
      method: "Check",
      checkNumber: "  CK-7  ",
      evidenceIds: [ids.evidence, ids.evidence],
      invoiceNumber: " INV-100 "
    }))).toMatchObject({
      sourceUtcOffsetMinutes: -240,
      evidenceIds: [ids.evidence],
      invoiceNumber: "INV-100",
      checkNumber: "CK-7",
      vendorId: ids.vendor
    });
  });

  it.each(["0", "-1", "1.2", "1e3", "+1", "01", "9223372036854775808"])(
    "rejects noncanonical or overflowing money %s",
    (minorUnits) => expect(() => validatePayoutCreateInput(validInput({
      amount: { currency: "USD", minorUnits }
    }))).toThrow()
  );

  it("accepts the signed-bigint ceiling without Number conversion", () => {
    expect(() => validatePayoutCreateInput(validInput({
      amount: { currency: "USD", minorUnits: "9223372036854775807" }
    }))).not.toThrow();
  });

  it.each([undefined, "", "   "])("requires a nonblank Vendor invoice (%s)", (invoiceNumber) => {
    expect(() => validatePayoutCreateInput(validInput({ invoiceNumber }))).toThrow(/invoice/iu);
  });

  it("enforces permanent vendor XOR transaction-only Other", () => {
    expect(() => validatePayoutCreateInput(validInput({ vendor: undefined }))).toThrow(/exactly one/iu);
    expect(validatePayoutCreateInput(validInput({
      vendor: { kind: "other", otherName: "  Local Plumber " }
    }))).toMatchObject({ vendorId: null, otherVendorName: "Local Plumber" });
    expect(() => validatePayoutCreateInput(validInput({
      purpose: "Owner Expense", vendor: { kind: "other", otherName: "No" }
    }))).toThrow(/only valid/iu);
  });

  it("requires stable employee-location identity only for Payroll", () => {
    expect(validatePayoutCreateInput(validInput({
      purpose: "Payroll", vendor: undefined, invoiceNumber: undefined,
      paySubjectId: ids.subject
    }))).toMatchObject({ paySubjectId: ids.subject });
    expect(() => validatePayoutCreateInput(validInput({
      purpose: "Payroll", vendor: undefined, invoiceNumber: undefined
    }))).toThrow(/paySubjectId/iu);
    expect(() => validatePayoutCreateInput(validInput({
      purpose: "Owner Expense", vendor: undefined, invoiceNumber: undefined,
      paySubjectId: ids.subject
    }))).toThrow(/paySubjectId/iu);
  });

  it("keeps check number optional for Check and invalid for Cash", () => {
    expect(() => validatePayoutCreateInput(validInput({ method: "Check" }))).not.toThrow();
    expect(() => validatePayoutCreateInput(validInput({ checkNumber: "C-1" })))
      .toThrow(/only valid/iu);
  });

  it("bounds idempotency, notes, evidence, and explicit-offset instants", () => {
    expect(() => validatePayoutCreateInput(validInput({ idempotencyKey: "x".repeat(129) }))).toThrow();
    expect(() => validatePayoutCreateInput(validInput({ notes: "x".repeat(4001) }))).toThrow();
    expect(() => validatePayoutCreateInput(validInput({
      evidenceIds: Array.from({ length: 21 }, (_, index) =>
        `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`)
    }))).toThrow();
    expect(() => validatePayoutCreateInput(validInput({
      occurredAt: "2026-09-17T12:00:00"
    }))).toThrow(/offset/iu);
  });

  it("keeps projection, audit, and cursor privacy inside migration 034", () => {
    const migration = readFileSync(
      "packages/database/migrations/034_mg04_operations_payouts.sql", "utf8"
    );
    const audit = migration.split("Generic audit metadata deliberately omits")[1]
      ?.split("INSERT INTO bm.outbox_events")[0];
    const list = migration.split("CREATE FUNCTION bm.list_payouts(")[1]
      ?.split("CREATE FUNCTION bm.create_permanent_vendor(")[0];
    expect(audit).toBeDefined();
    expect(audit).not.toContain("amount_minor_units");
    expect(audit).not.toContain("pay_subject_id");
    expect(audit).not.toContain("evidence_ids");
    expect(list).toContain("record.current_revision_id");
    expect(list).toContain("business_day_id = day_row.id");
    expect(list).not.toContain("amount_minor_units");
    expect(migration).toContain("'projection', 'restricted'");
    expect(migration).toContain("'projection', 'creator_amount'");
    expect(migration).toContain("'projection', 'authorized'");
  });
});
