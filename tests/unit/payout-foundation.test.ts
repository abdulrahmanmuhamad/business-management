import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  payoutMethods,
  payoutPurposes,
  validatePayoutCreateInput,
  type CreatePayoutInput
} from "../../packages/database/src/operations.js";

const ids = {
  session: "20000000-0000-4000-8000-000000000001",
  location: "20000000-0000-4000-8000-000000000002",
  vendor: "20000000-0000-4000-8000-000000000003",
  subject: "20000000-0000-4000-8000-000000000004",
  evidence: "20000000-0000-4000-8000-000000000005"
} as const;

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
