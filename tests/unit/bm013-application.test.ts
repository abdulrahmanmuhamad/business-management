import { describe, expect, it } from "vitest";
import { OperationsConflictError } from "@bm/database";
import { parsePayoutCreate, parsePermanentVendorCreate, projectPayout, projectPermanentVendor } from "@bm/domain";
import { consumeBusinessMutationRateLimit, createBusinessRateLimitStore } from "../../apps/web/lib/business-rate-limit.js";
import { payoutDatabaseError, permanentVendorDatabaseError } from "../../apps/web/lib/operations-api.js";
import { encodePayoutCursor, parsePayoutCursor, type PayoutCursorScope } from "../../apps/web/lib/payout-cursor.js";
import { encodePermanentVendorCursor, parsePermanentVendorCursor,
  type PermanentVendorCursorScope } from "../../apps/web/lib/permanent-vendor-cursor.js";

const id = (tail: number) => `10000000-0000-4000-8000-${String(tail).padStart(12, "0")}`;
const base = { occurred_at: "2026-09-18T12:00:00-04:00", shift_assignment_id: null,
  method: "Check", purpose: "Vendor", amount: { currency: "USD", minor_units: "9007199254740993" },
  vendor_id: id(10), invoice_number: " INV-1 ", check_number: " 42 " };

describe("BM-013 strict application requests", () => {
  it("preserves exact money and normalizes applicable text", () => {
    expect(parsePayoutCreate(base)).toMatchObject({ amount: { minorUnits: "9007199254740993" },
      invoiceNumber: "INV-1", checkNumber: "42", vendor: { kind: "permanent", vendorId: id(10) } });
    expect(parsePayoutCreate({ ...base, amount: { currency: "USD", minor_units: "9223372036854775807" } }))
      .toMatchObject({ amount: { minorUnits: "9223372036854775807" } });
  });

  it.each([
    { ...base, surprise: true },
    { ...base, vendor_id: undefined, other_name: undefined },
    { ...base, other_name: "Other" },
    { ...base, invoice_number: "  " },
    { ...base, pay_subject_id: id(11) },
    { ...base, method: "Cash", check_number: "42" },
    { ...base, amount: { currency: "USD", minor_units: 100 } }
  ])("rejects unknown or contradictory payout input", (value) => expect(parsePayoutCreate(value)).toBeNull());

  it("enforces Payroll and Owner Expense identities", () => {
    const common = { occurred_at: base.occurred_at, shift_assignment_id: null, method: "Cash",
      amount: { currency: "USD", minor_units: "1" } };
    expect(parsePayoutCreate({ ...common, purpose: "Payroll", pay_subject_id: id(12) })).not.toBeNull();
    expect(parsePayoutCreate({ ...common, purpose: "Payroll" })).toBeNull();
    expect(parsePayoutCreate({ ...common, purpose: "Owner Expense" })).not.toBeNull();
    expect(parsePayoutCreate({ ...common, purpose: "Owner Expense", other_name: "x" })).toBeNull();
  });

  it("accepts only unique location IDs and server-owned vendor fields", () => {
    expect(parsePermanentVendorCreate({ name: " Acme ", location_ids: [id(1), id(2)] }))
      .toEqual({ name: "Acme", locationIds: [id(1), id(2)] });
    expect(parsePermanentVendorCreate({ name: "Acme", location_ids: [id(1), id(1)] })).toBeNull();
    expect(parsePermanentVendorCreate({ name: "Acme", location_ids: [id(1)], normalized_name: "acme" })).toBeNull();
  });
});

describe("BM-013 public allow-list projections", () => {
  const common = { id: id(1), tenantId: id(2), locationId: id(3), version: 1, originalAuthorId: id(4),
    createdAt: "2026-09-18T16:01:00Z", updatedAt: "2026-09-18T16:01:00Z",
    occurredAt: "2026-09-18T16:00:00Z", businessDate: "2026-09-18", shiftAssignmentId: null,
    editableUntil: "2026-09-20T04:01:00Z", sourceKind: "manual" as const, status: "active" as const,
    economicEventId: id(5), method: "Check" as const };

  it("emits exact full, creator, and seven-field restricted shapes", () => {
    const full = projectPayout({ ...common, projection: "authorized", purpose: "Vendor", notes: "n",
      evidenceIds: [id(6)], amount: { currency: "USD", minorUnits: "9007199254740993" },
      vendor: { otherName: "Repair" }, invoiceNumber: "I-1", checkNumber: "C-1" });
    expect(Object.keys(full)).toEqual(["id", "tenant_id", "location_id", "version", "original_author_id",
      "created_at", "updated_at", "occurred_at", "business_date", "shift_assignment_id", "editable_until",
      "source_kind", "status", "economic_event_id", "method", "notes", "evidence_ids", "purpose", "amount",
      "other_name", "invoice_number", "check_number", "projection"]);
    expect(projectPayout({ ...common, projection: "creator_amount", purpose: "Payroll",
      amount: { currency: "USD", minorUnits: "10" } })).not.toHaveProperty("pay_subject_id");
    const restricted = projectPayout({ projection: "restricted", id: id(1), version: 1,
      originalAuthorId: id(4), businessDate: "2026-09-18", status: "active", purpose: "Payroll" });
    expect(Object.keys(restricted)).toEqual(["id", "version", "original_author_id", "business_date",
      "status", "purpose", "projection"]);
  });

  it("rejects inconsistent Foundation projections", () => {
    expect(() => projectPayout({ ...common, projection: "authorized", purpose: "Vendor", notes: "",
      evidenceIds: [], amount: { currency: "USD", minorUnits: "1" } })).toThrow();
    const vendor = projectPermanentVendor({ id: id(7), version: 1, name: "Acme",
      locationBindings: [{ locationId: id(3) }] });
    expect(vendor).toEqual({ id: id(7), version: 1, name: "Acme", location_bindings: [{ location_id: id(3) }] });
    expect(vendor).not.toHaveProperty("normalized_name");
  });
});

describe("BM-013 typed errors, rate buckets, and cursors", () => {
  it("maps only typed vendor conflicts and fails unrelated SQL closed", async () => {
    expect((await permanentVendorDatabaseError(new OperationsConflictError("STATE_CONFLICT")).json())).toMatchObject({ code: "STATE_CONFLICT" });
    expect((await permanentVendorDatabaseError(new OperationsConflictError("IDEMPOTENCY_CONFLICT")).json())).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(permanentVendorDatabaseError({ code: "23505", message: "secret" }).status).toBe(503);
    expect(payoutDatabaseError({ code: "BM409" }, "create").status).toBe(503);
  });

  it("isolates payout and vendor rate-limit buckets", () => {
    const store = createBusinessRateLimitStore(), input = { actorUserId: id(1), tenantId: id(2), now: 1, store };
    for (let index = 0; index < 30; index += 1) expect(consumeBusinessMutationRateLimit({ ...input,
      operation: "operations.payout.create" }).allowed).toBe(true);
    expect(consumeBusinessMutationRateLimit({ ...input, operation: "operations.payout.create" }).allowed).toBe(false);
    expect(consumeBusinessMutationRateLimit({ ...input, operation: "operations.vendor.create" }).allowed).toBe(true);
  });

  it("authenticates payout scope, state, canonical encoding, tampering, and secret rotation", () => {
    const hash = "a".repeat(64), secret = "payout-secret-that-is-longer-than-thirty-two-encoded-bytes";
    const scope: PayoutCursorScope = { actorUserId: id(1), sessionId: id(2), tenantId: id(3), locationId: id(4),
      supportGrantId: null, businessDate: "2026-09-18", operationsAuthority: hash,
      payrollAuthority: hash, employeeAuthority: hash };
    const state = { snapshotId: id(5), asOf: "2026-09-20T00:00:00Z", limit: 2,
      after: { occurredAt: "2026-09-18T17:00:00Z", recordId: id(6) } };
    const cursor = encodePayoutCursor(secret, scope, state);
    expect(parsePayoutCursor(cursor, secret, scope)).toEqual({ ...state, authorityChanged: false });
    expect(parsePayoutCursor(cursor, `${secret}-rotated`, scope)).toBeNull();
    expect(parsePayoutCursor(`${cursor.slice(0, -1)}A`, secret, scope)).toBeNull();
    expect(parsePayoutCursor(cursor, secret, { ...scope, businessDate: "2026-09-19" })).toBeNull();
  });

  it("authenticates vendor scope and keyset without counts or identity", () => {
    const secret = "vendor-secret-that-is-longer-than-thirty-two-encoded-bytes";
    const scope: PermanentVendorCursorScope = { actorUserId: id(1), sessionId: id(2), tenantId: id(3),
      locationId: id(4), supportGrantId: null, authorityVersion: "b".repeat(64) };
    const cursor = encodePermanentVendorCursor(secret, scope, { limit: 50, lastVendorId: id(7) });
    expect(parsePermanentVendorCursor(cursor, secret, scope)).toEqual({ limit: 50, lastVendorId: id(7),
      authorityChanged: false });
    expect(parsePermanentVendorCursor(cursor, secret, { ...scope, locationId: id(8) })).toBeNull();
    expect(Buffer.from(cursor.split(".")[1] ?? "", "base64url").toString()).not.toContain("Acme");
  });
});
