import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OperationsConflictError } from "@bm/database";
import { parsePayoutCancellation, parsePayoutCorrection, parsePayoutCreate, parsePermanentVendorCreate,
  projectPayout, projectPayoutMutationResult, projectPayoutRevisionPage, projectPermanentVendor } from "@bm/domain";
import { consumeBusinessMutationRateLimit, createBusinessRateLimitStore } from "../../apps/web/lib/business-rate-limit.js";
import { isOperationsJsonRequest, operationsIdempotencyKey, payoutDatabaseError,
  permanentVendorDatabaseError, readOperationsJson } from "../../apps/web/lib/operations-api.js";
import { encodePayoutCursor, parsePayoutCursor, type PayoutCursorScope } from "../../apps/web/lib/payout-cursor.js";
import { encodePayoutRevisionCursor, parsePayoutRevisionCursor,
  type PayoutRevisionCursorScope } from "../../apps/web/lib/payout-revision-cursor.js";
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

  it.each([
    ["Vendor cash", { ...base, method: "Cash", check_number: undefined }],
    ["Payroll check", { occurred_at: base.occurred_at, shift_assignment_id: null, method: "Check",
      purpose: "Payroll", amount: { currency: "USD", minor_units: "9223372036854775807" },
      pay_subject_id: id(12), check_number: "PAY-1" }],
    ["Owner Expense check", { occurred_at: base.occurred_at, shift_assignment_id: null, method: "Check",
      purpose: "Owner Expense", amount: { currency: "USD", minor_units: "9223372036854775807" },
      check_number: "OWNER-1" }]
  ])("accepts the %s conditional form", (_label, value) => expect(parsePayoutCreate(value)).not.toBeNull());

  it.each([
    { ...base, evidence_ids: [id(1), id(1)] },
    { ...base, evidence_ids: { 0: id(1) } },
    { ...base, amount: { currency: "USD", minor_units: "9223372036854775808" } },
    { ...base, amount: { currency: "USD", minor_units: "-9223372036854775809" } },
    { ...base, amount: { currency: "USD", minor_units: "01" } },
    { ...base, vendor_id: { value: id(10) } },
    { ...base, amount: { currency: "USD", minor_units: "1", nested: true } }
  ])("rejects duplicate evidence, malformed nesting, and out-of-range money", (value) =>
    expect(parsePayoutCreate(value)).toBeNull());

  it("accepts only unique location IDs and server-owned vendor fields", () => {
    expect(parsePermanentVendorCreate({ name: " Acme ", location_ids: [id(1), id(2)] }))
      .toEqual({ name: "Acme", locationIds: [id(1), id(2)] });
    expect(parsePermanentVendorCreate({ name: "Acme", location_ids: [id(1), id(1)] })).toBeNull();
    expect(parsePermanentVendorCreate({ name: "Acme", location_ids: [id(1)], normalized_name: "acme" })).toBeNull();
  });
});

describe("BM-014 payout revision application requests", () => {
  it("parses exact correction and cancellation current-head contracts", () => {
    const correctionBase = Object.fromEntries(Object.entries(base).filter(([key]) => key !== "shift_assignment_id"));
    expect(parsePayoutCorrection({ ...correctionBase, expected_version: 1, shift_assignment_id: null })).toBeNull();
    expect(parsePayoutCorrection({ ...correctionBase, expected_version: 1 })).toMatchObject({
      expectedVersion: 1,
      amount: { minorUnits: "9007199254740993" }
    });
    expect(parsePayoutCorrection({ ...correctionBase, expected_revision_id: id(20) })).toMatchObject({
      expectedRevisionId: id(20)
    });
    expect(parsePayoutCorrection({ ...correctionBase })).toBeNull();
    expect(parsePayoutCorrection({ ...correctionBase, expected_version: 1, expected_revision_id: id(20) })).toBeNull();
    expect(parsePayoutCorrection({ ...correctionBase, expected_version: 1,
      amount: { currency: "USD", minor_units: "9223372036854775808" } }))
      .toBeNull();

    expect(parsePayoutCancellation({
      expected_revision_id: id(21),
      cancellation_reason: " Duplicate payout entered in error. "
    })).toEqual({ expectedRevisionId: id(21), cancellationReason: "Duplicate payout entered in error." });
    expect(parsePayoutCancellation({ expected_version: 1, cancellation_reason: "   " })).toBeNull();
    expect(parsePayoutCancellation({ expected_version: 1, cancellation_reason: "x", actor_id: id(1) })).toBeNull();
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

describe("BM-014 payout revision serializers", () => {
  const reason = "Duplicate payout entered in error.";
  const common = { id: id(1), tenantId: id(2), locationId: id(3), version: 2, revisionId: id(20),
    revisionNumber: 2, originalAuthorId: id(4), createdAt: "2026-09-18T16:01:00Z",
    updatedAt: "2026-09-18T16:05:00Z", occurredAt: "2026-09-18T16:00:00Z", businessDate: "2026-09-18",
    shiftAssignmentId: null, editableUntil: "2026-09-20T04:01:00Z",
    correctionDeadlineAt: "2026-09-20T04:01:00Z", sourceKind: "manual" as const,
    status: "cancelled" as const, isActiveForOperationalTotals: false, economicEventId: id(5),
    method: "Cash" as const };
  const actor = { id: id(4), kind: "user" as const };

  it("includes cancellation reason only for full projection", () => {
    const fullPayout = { ...common, projection: "authorized" as const, purpose: "Owner Expense" as const,
      notes: "n", evidenceIds: [id(6)], amount: { currency: "USD", minorUnits: "10" },
      cancellation: { cancelledAt: "2026-09-18T16:06:00Z", cancelledBy: id(4), reason } };
    const full = projectPayoutMutationResult({
      payout: fullPayout,
      revision: { revision_id: id(20), revision_number: 2, version: 2,
        committed_at: "2026-09-18T16:06:00Z", transition: "cancelled", actor, payout: fullPayout }
    });
    expect(JSON.stringify(full)).toContain(reason);
    expect(full).toMatchObject({ payout: { cancellation: { reason } },
      revision: { payout: { cancellation: { reason } } } });

    const creatorPayout = { ...common, projection: "creator_amount" as const, purpose: "Payroll" as const,
      amount: { currency: "USD", minorUnits: "10" },
      cancellation: { cancelledAt: "2026-09-18T16:06:00Z", cancelledBy: id(4) } };
    const creator = projectPayoutMutationResult({
      payout: creatorPayout,
      revision: { revision_id: id(20), revision_number: 2, version: 2,
        committed_at: "2026-09-18T16:06:00Z", transition: "cancelled", actor, payout: creatorPayout }
    });
    expect(JSON.stringify(creator)).not.toContain(reason);
    expect(JSON.stringify(creator)).not.toContain("\"reason\"");
    expect(creator).toMatchObject({ payout: { cancellation: { cancelled_by: id(4) } } });
  });

  it("keeps restricted projection exactly seven fields and rejects restricted history rows", () => {
    const restricted = projectPayout({ projection: "restricted", id: id(1), version: 2,
      originalAuthorId: id(4), businessDate: "2026-09-18", status: "cancelled", purpose: "Payroll" });
    expect(Object.keys(restricted)).toEqual(["id", "version", "original_author_id", "business_date",
      "status", "purpose", "projection"]);
    expect(() => projectPayoutRevisionPage([{
      revision_id: id(20), revision_number: 2, version: 2, committed_at: "2026-09-18T16:06:00Z",
      transition: "cancelled", actor, payout: { projection: "restricted", id: id(1), version: 2,
        originalAuthorId: id(4), businessDate: "2026-09-18", status: "cancelled", purpose: "Payroll" }
    }], null)).toThrow();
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
    expect(consumeBusinessMutationRateLimit({ ...input, operation: "operations.payout.correct" }).allowed).toBe(true);
    expect(consumeBusinessMutationRateLimit({ ...input, operation: "operations.payout.cancel" }).allowed).toBe(true);
  });

  it("isolates rate limits by actor, tenant, and operation and returns an exact retry window", () => {
    const store = createBusinessRateLimitStore(), now = 10_000;
    const consume = (actorUserId: string, tenantId: string, operation: "operations.payout.create" |
      "operations.vendor.create") => consumeBusinessMutationRateLimit({ actorUserId, tenantId, operation, now, store });
    for (let index = 0; index < 30; index += 1) expect(consume(id(1), id(2), "operations.payout.create").allowed).toBe(true);
    expect(consume(id(1), id(2), "operations.payout.create")).toEqual({ allowed: false, retryAfterSeconds: 50 });
    expect(consume(id(3), id(2), "operations.payout.create").allowed).toBe(true);
    expect(consume(id(1), id(4), "operations.payout.create").allowed).toBe(true);
    expect(consume(id(1), id(2), "operations.vendor.create").allowed).toBe(true);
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
    const parts = cursor.split(".");
    expect(parts).toHaveLength(3);
    const [version = "", payload = "", tag = ""] = parts;
    expect(tag).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const decodedTag = Buffer.from(tag, "base64url");
    expect(decodedTag).toHaveLength(32);
    expect(decodedTag.toString("base64url")).toBe(tag);
    const tamperedTag = `${tag[0] === "A" ? "B" : "A"}${tag.slice(1)}`;
    const tamperedCursor = `${version}.${payload}.${tamperedTag}`;
    expect(tamperedCursor).not.toBe(cursor);
    expect(tamperedCursor).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u);
    expect(Buffer.from(tamperedTag, "base64url")).not.toEqual(decodedTag);
    expect(parsePayoutCursor(tamperedCursor, secret, scope)).toBeNull();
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

  it("rejects every payout scope substitution and malformed token class", () => {
    const secret = "payout-secret-that-is-longer-than-thirty-two-encoded-bytes", hash = "a".repeat(64);
    const scope: PayoutCursorScope = { actorUserId: id(1), sessionId: id(2), tenantId: id(3), locationId: id(4),
      supportGrantId: id(5), businessDate: "2026-09-18", operationsAuthority: hash,
      payrollAuthority: hash, employeeAuthority: hash };
    const cursor = encodePayoutCursor(secret, scope, { snapshotId: id(6), asOf: "2026-09-20T00:00:00Z",
      limit: 2, after: { occurredAt: "2026-09-18T17:00:00Z", recordId: id(7) } });
    const substitutions: PayoutCursorScope[] = [
      { ...scope, actorUserId: id(8) }, { ...scope, sessionId: id(8) }, { ...scope, tenantId: id(8) },
      { ...scope, locationId: id(8) }, { ...scope, supportGrantId: null },
      { ...scope, businessDate: "2026-09-19" }, { ...scope, status: "cancelled" }, { ...scope, status: "all" }
    ];
    for (const changed of substitutions) expect(parsePayoutCursor(cursor, secret, changed)).toBeNull();
    for (const malformed of ["", cursor.slice(0, -1), `${cursor}x`, `${cursor}.x`, "x".repeat(2001),
      cursor.replace(/\./u, ".="), cursor.replace(/^v1/u, "v2")]) {
      expect(parsePayoutCursor(malformed, secret, scope)).toBeNull();
    }
    expect(parsePayoutCursor(cursor, secret, { ...scope, operationsAuthority: "b".repeat(64) }))
      .toMatchObject({ authorityChanged: true });
    expect(parsePayoutCursor(cursor, secret, { ...scope, payrollAuthority: "b".repeat(64) }))
      .toMatchObject({ authorityChanged: true });
    expect(parsePayoutCursor(cursor, secret, { ...scope, employeeAuthority: "b".repeat(64) }))
      .toMatchObject({ authorityChanged: true });
  });

  it("rejects signed payout state mutations, cursor-domain substitution, and noncanonical base64url", () => {
    const secret = "payout-secret-that-is-longer-than-thirty-two-encoded-bytes", hash = "a".repeat(64);
    const scope: PayoutCursorScope = { actorUserId: id(1), sessionId: id(2), tenantId: id(3), locationId: id(4),
      supportGrantId: null, businessDate: "2026-09-18", operationsAuthority: hash,
      payrollAuthority: hash, employeeAuthority: hash };
    const cursor = encodePayoutCursor(secret, scope, { snapshotId: id(5), asOf: "2026-09-20T00:00:00Z",
      limit: 2, after: { occurredAt: "2026-09-18T17:00:00Z", recordId: id(6) } });
    const resign = (change: (payload: Record<string, unknown>) => void) => {
      const payload = JSON.parse(Buffer.from(cursor.split(".")[1] as string, "base64url").toString()) as Record<string, unknown>;
      change(payload);
      const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url"), signed = `v1.${encoded}`;
      const key = createHmac("sha256", secret).update("bm:payout-cursor:v1").digest();
      return `${signed}.${createHmac("sha256", key).update(signed).digest("base64url")}`;
    };
    for (const mutation of [
      (p: Record<string, unknown>) => { p.f = "complete"; },
      (p: Record<string, unknown>) => { p.n = 101; },
      (p: Record<string, unknown>) => { p.z = "invalid"; },
      (p: Record<string, unknown>) => { p.k = { o: "invalid", r: id(6) }; },
      (p: Record<string, unknown>) => { p.extra = true; }
    ]) expect(parsePayoutCursor(resign(mutation), secret, scope)).toBeNull();
    const vendorCursor = encodePermanentVendorCursor(secret, { actorUserId: id(1), sessionId: id(2),
      tenantId: id(3), locationId: id(4), supportGrantId: null, authorityVersion: hash },
    { limit: 2, lastVendorId: id(6) });
    expect(parsePayoutCursor(vendorCursor, secret, scope)).toBeNull();
    const [version, payload, signature] = cursor.split(".");
    expect(parsePayoutCursor(`${version}.${payload}=.${signature}`, secret, scope)).toBeNull();
  });

  it("rejects vendor scope substitutions, authority changes, and malformed tokens", () => {
    const secret = "vendor-secret-that-is-longer-than-thirty-two-encoded-bytes", hash = "b".repeat(64);
    const scope: PermanentVendorCursorScope = { actorUserId: id(1), sessionId: id(2), tenantId: id(3),
      locationId: id(4), supportGrantId: id(5), authorityVersion: hash };
    const cursor = encodePermanentVendorCursor(secret, scope, { limit: 50, lastVendorId: id(7) });
    for (const changed of [{ ...scope, actorUserId: id(8) }, { ...scope, sessionId: id(8) },
      { ...scope, tenantId: id(8) }, { ...scope, locationId: id(8) }, { ...scope, supportGrantId: null }]) {
      expect(parsePermanentVendorCursor(cursor, secret, changed)).toBeNull();
    }
    expect(parsePermanentVendorCursor(cursor, secret, { ...scope, authorityVersion: "c".repeat(64) }))
      .toMatchObject({ authorityChanged: true });
    for (const malformed of ["", cursor.slice(0, -1), `${cursor}x`, `${cursor}.x`, "x".repeat(2001),
      cursor.replace(/^v1/u, "v2")]) expect(parsePermanentVendorCursor(malformed, secret, scope)).toBeNull();
    expect(Buffer.from(cursor.split(".")[1] as string, "base64url").toString()).not.toMatch(/normalized|name|count/iu);
  });

  it("authenticates BM-014 revision history cursor scope without private data", () => {
    const secret = "revision-secret-that-is-longer-than-thirty-two-encoded-bytes";
    const scope: PayoutRevisionCursorScope = { actorUserId: id(1), sessionId: id(2), tenantId: id(3),
      locationId: id(4), recordId: id(5), supportGrantId: null, authorityVersion: "d".repeat(64) };
    const cursor = encodePayoutRevisionCursor(secret, scope, { limit: 2, afterRevisionNumber: 3 });
    expect(parsePayoutRevisionCursor(cursor, secret, scope)).toEqual({
      limit: 2, afterRevisionNumber: 3, authorityChanged: false
    });
    expect(Buffer.from(cursor.split(".")[1] ?? "", "base64url").toString()).not.toMatch(/reason|Duplicate payout/iu);
    for (const changed of [
      { ...scope, actorUserId: id(8) }, { ...scope, sessionId: id(8) }, { ...scope, tenantId: id(8) },
      { ...scope, locationId: id(8) }, { ...scope, recordId: id(8) }, { ...scope, supportGrantId: id(8) }
    ]) expect(parsePayoutRevisionCursor(cursor, secret, changed)).toBeNull();
    expect(parsePayoutRevisionCursor(cursor, secret, { ...scope, authorityVersion: "e".repeat(64) }))
      .toMatchObject({ authorityChanged: true });
    const vendorCursor = encodePermanentVendorCursor(secret, { actorUserId: id(1), sessionId: id(2),
      tenantId: id(3), locationId: id(4), supportGrantId: null, authorityVersion: "d".repeat(64) },
    { limit: 2, lastVendorId: id(6) });
    expect(parsePayoutRevisionCursor(vendorCursor, secret, scope)).toBeNull();
  });
});

describe("BM-013 HTTP request boundary helpers", () => {
  const request = (body: BodyInit, contentType = "application/json") => new Request("http://localhost/test", {
    method: "POST", headers: { "content-type": contentType }, body, duplex: "half"
  } as RequestInit & { duplex: "half" });

  it.each(["application/json", "application/json; charset=utf-8", "Application/JSON ; Charset=UTF-8"])(
    "accepts supported JSON content type %s", (contentType) => expect(isOperationsJsonRequest(request("{}", contentType))).toBe(true));
  it.each(["text/plain", "application/problem+json", "application/jsonp", "application/json; boundary=x"])(
    "rejects unsupported content type %s", (contentType) => expect(isOperationsJsonRequest(request("{}", contentType))).toBe(false));

  it("enforces the exact 65,536-byte limit for declared and chunked bodies", async () => {
    const exact = JSON.stringify({ value: "x".repeat(65_524) });
    expect(Buffer.byteLength(exact)).toBe(65_536);
    await expect(readOperationsJson(request(exact))).resolves.toEqual({ value: "x".repeat(65_524) });
    const oversized = JSON.stringify({ value: "x".repeat(65_525) });
    await expect(readOperationsJson(request(oversized))).rejects.toThrow();
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode("x".repeat(40_000)));
      controller.enqueue(new TextEncoder().encode("x".repeat(25_537)));
      controller.close();
    } });
    await expect(readOperationsJson(request(stream))).rejects.toThrow();
  });

  it("rejects malformed JSON and invalid idempotency keys", async () => {
    await expect(readOperationsJson(request("{"))).rejects.toThrow();
    for (const key of [null, "", "x".repeat(129), "control\u0001key"]) {
      const headers = new Headers(); if (key !== null) headers.set("idempotency-key", key);
      expect(operationsIdempotencyKey(new Request("http://localhost", { headers }))).toBeNull();
    }
    expect(operationsIdempotencyKey(new Request("http://localhost", {
      headers: { "idempotency-key": "x".repeat(128) } }))).toBe("x".repeat(128));
  });
});
