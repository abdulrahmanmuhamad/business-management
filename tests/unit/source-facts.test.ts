import { describe, expect, it } from "vitest";
import {
  compareSourceVersions, decideSourceField, economicEventLinkSchema, exactSourceMoney, exactSourceQuantity, exactSourceUnitPrice,
  sourceAuthorityPolicySchema, sourceCapabilities, sourceCapabilitySchema, sourceEventKey, sourceFactSchema,
  sourceIdentitySchema, sourceMoneySchema, sourcePostingMode, sourceQuantitySchema, sourceVersionKey,
  type SourceAuthorityPolicy, type SourceFact, type SourceIdentity
} from "@bm/domain";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const unavailable = { state: "unavailable" as const, reason: "not_supplied" as const };
const available = <T>(value: T) => ({ state: "available" as const, value });
function identity(): SourceIdentity {
  return { tenant_id: uuid(1), location_id: uuid(2), connection_id: uuid(3), provider: "synthetic_pjr",
    provider_account_id: "account-1", site_id: "site-1", controller_id: "controller-1", terminal_id: "terminal-1",
    native_id_scope: "terminal", reset_namespace: "device-install-2026-12", native_event_id: "000001", native_version_id: "v1" };
}
function fact(): SourceFact {
  return sourceFactSchema.parse({ schema_version: 1, source: identity(),
    provenance: { adapter_id: "synthetic-adapter", adapter_version: "1", source_schema_version: "lab-1",
      sanitized_evidence_sha256: "a".repeat(64), source_business_date: available("2026-12-10"),
      source_occurred_at: available("2026-12-10T09:00:00-05:00"), source_published_at: unavailable,
      received_at: "2026-12-10T14:00:01Z", processed_at: "2026-12-10T14:00:02Z" },
    event_type: "sale", stage: "final", relationships: [],
    capabilities: { ...Object.fromEntries(sourceCapabilities.map((c) => [c, "unverified"])), completed_sales: "supported" },
    amounts: { gross_sales: available(exactSourceMoney("10.00", "USD", 2)), discounts: unavailable, tax: unavailable,
      net_sales: unavailable, tender_total: unavailable, payment: unavailable }, lines: unavailable, tenders: unavailable });
}
const policy: SourceAuthorityPolicy = { version: "approved-1", owner_approval_id: uuid(10),
  fields: { invoice_total: ["supplier_verified", "manual_unconfirmed"] }, closed_period: "adjustment" };
function decision(overrides: Partial<Parameters<typeof decideSourceField>[0]> = {}) {
  return decideSourceField({ mode: "posting", field: "invoice_total", incoming_source: "supplier_verified",
    current_source: "manual_unconfirmed", current_is_owner_correction: false, closed_period: false, policy, ...overrides });
}

describe("exact normalized source values", () => {
  it("preserves original text while normalizing exactly beyond JavaScript's integer range", () => {
    expect(exactSourceMoney("+09007199254740993.01", "USD", 2)).toEqual({ currency: "USD", precision: 2,
      source_value: "+09007199254740993.01", minor_units: "900719925474099301" });
    expect(exactSourceMoney("-0.0000", "USD", 2).minor_units).toBe("0");
    expect(exactSourceMoney("1.2300", "USD", 2).minor_units).toBe("123");
  });
  it.each(["1.001", "-0.005", "999.99999"])("requires an explicit rounding policy for %s", (value) => {
    expect(() => exactSourceMoney(value, "USD", 2)).toThrow();
  });
  it.each(["1e3", " 1.00", "1,000", "NaN", "Infinity", "", ".1", "1."])("rejects malformed source money %s", (value) => {
    expect(() => exactSourceMoney(value, "USD", 2)).toThrow();
  });
  it.each([1.005, 1n, null, {}, ["1.00"]])("rejects non-string source money", (value) => {
    expect(() => exactSourceMoney(value as unknown as string, "USD", 2)).toThrow();
  });
  it("accepts signed storage boundaries and refuses overflow rather than converting through number", () => {
    expect(exactSourceMoney("92233720368547758.07", "USD", 2).minor_units).toBe("9223372036854775807");
    expect(exactSourceMoney("-92233720368547758.08", "USD", 2).minor_units).toBe("-9223372036854775808");
    expect(() => exactSourceMoney("92233720368547758.08", "USD", 2)).toThrow();
    expect(() => exactSourceMoney("-92233720368547758.09", "USD", 2)).toThrow();
  });
  it("refuses mismatched normalized amount and original source text", () => {
    expect(sourceMoneySchema.safeParse({ ...exactSourceMoney("1.00", "USD", 2), minor_units: "101" }).success).toBe(false);
    expect(sourceMoneySchema.safeParse({ ...exactSourceMoney("1.00", "USD", 2), minor_units: "-0" }).success).toBe(false);
  });
  it.each(["NaN", "1e3", "", "--1", "1.1", "9".repeat(500)])("returns validation failure without throwing on malformed minor units %s", (text) => {
    const invalid = { ...exactSourceMoney("1.00", "USD", 2), minor_units: text };
    expect(() => sourceMoneySchema.safeParse(invalid)).not.toThrow();
    expect(sourceMoneySchema.safeParse(invalid).success).toBe(false);
  });
  it.each(["NaN", "1e3", "", "1.", "9".repeat(500)])("returns validation failure without throwing on malformed source text %s", (text) => {
    const invalid = { ...exactSourceMoney("1.00", "USD", 2), source_value: text };
    expect(() => sourceMoneySchema.safeParse(invalid)).not.toThrow();
    expect(sourceMoneySchema.safeParse(invalid).success).toBe(false);
  });
  it.each([-1, 19, 0.5])("returns validation failure without throwing on invalid precision %s", (precision) => {
    const invalid = { ...exactSourceMoney("1.00", "USD", 2), precision };
    expect(() => sourceMoneySchema.safeParse(invalid)).not.toThrow();
    expect(sourceMoneySchema.safeParse(invalid).success).toBe(false);
  });
  it("preserves all supplied gallon precision and refuses truncation beyond an explicit scale", () => {
    expect(exactSourceQuantity("+0012.1234567800", "us_gallon", 8)).toEqual({ unit: "us_gallon", value: "12.12345678",
      source_value: "+0012.1234567800", maximum_scale: 8 });
    expect(() => exactSourceQuantity("12.12345678", "us_gallon", 4)).toThrow();
    expect(exactSourceQuantity("-000.0000", "count", 0).value).toBe("0");
    expect(exactSourceQuantity("-0.000000000000000001", "us_gallon", 18).value).toBe("-0.000000000000000001");
  });
  it("refuses quantity/source disagreement and invalid precision", () => {
    expect(sourceQuantitySchema.safeParse({ ...exactSourceQuantity("12.0001", "us_gallon", 4), value: "12" }).success).toBe(false);
    expect(() => exactSourceQuantity("1", "count", 19)).toThrow();
    expect(() => exactSourceMoney("1", "USD", -1)).toThrow();
  });
});

describe("native source identity and business equivalence are separate", () => {
  it.each(["tenant_id", "location_id", "provider", "provider_account_id", "site_id", "controller_id", "terminal_id",
    "reset_namespace", "native_event_id"] as const)("isolates native event coordinate %s", (field) => {
    const changed = { ...identity(), [field]: field.endsWith("_id") && ["tenant_id", "location_id"].includes(field) ? uuid(99) : "other" };
    expect(sourceEventKey(changed)).not.toBe(sourceEventKey(identity()));
  });
  it("retains native identity across connection replacement but versions remain distinct", () => {
    const original = identity(), replacement = { ...original, connection_id: uuid(99), native_version_id: "v2" };
    expect(sourceEventKey(replacement)).toBe(sourceEventKey(original));
    expect(sourceVersionKey(replacement)).not.toBe(sourceVersionKey(original));
  });
  it("excludes incidental out-of-scope terminal/controller labels from the native event key", () => {
    const site = { ...identity(), native_id_scope: "site" as const };
    expect(sourceEventKey({ ...site, controller_id: "new-label", terminal_id: "new-label" })).toBe(sourceEventKey(site));
    const controller = { ...identity(), native_id_scope: "controller" as const };
    expect(sourceEventKey({ ...controller, terminal_id: "new-label" })).toBe(sourceEventKey(controller));
    expect(sourceEventKey({ ...controller, controller_id: "other-controller" })).not.toBe(sourceEventKey(controller));
  });
  it("does not collide delimiters or normalize source IDs", () => {
    expect(sourceEventKey({ ...identity(), provider_account_id: "a:b", site_id: "c" })).not.toBe(
      sourceEventKey({ ...identity(), provider_account_id: "a", site_id: "b:c" }));
    expect(sourceEventKey({ ...identity(), native_event_id: "1" })).not.toBe(sourceEventKey(identity()));
  });
  it("requires controller/terminal scope and a reset namespace rather than guessing missing native identity", () => {
    expect(sourceIdentitySchema.safeParse({ ...identity(), terminal_id: null }).success).toBe(false);
    expect(sourceIdentitySchema.safeParse({ ...identity(), controller_id: null }).success).toBe(false);
    expect(sourceIdentitySchema.safeParse({ ...identity(), reset_namespace: "" }).success).toBe(false);
    expect(sourceIdentitySchema.safeParse({ ...identity(), native_event_id: null }).success).toBe(false);
    expect(sourceIdentitySchema.safeParse({ ...identity(), native_id_scope: "site", terminal_id: null, controller_id: null }).success).toBe(true);
  });
  it("does not turn a provider's different external ID into an equivalent economic event", () => {
    const a = fact(), b = fact(); b.source.native_event_id = "different-provider-reference";
    expect(compareSourceVersions(a, b)).toBe("different_event");
    const link = { tenant_id: uuid(1), location_id: uuid(2), business_event_id: uuid(4), source: identity(), evidence_id: uuid(5),
      verification: "authorized_review", verification_receipt_id: uuid(6) };
    expect(economicEventLinkSchema.safeParse(link).success).toBe(true);
    expect(economicEventLinkSchema.safeParse({ ...link, tenant_id: uuid(999) }).success).toBe(false);
    expect(economicEventLinkSchema.safeParse({ ...link, verification_receipt_id: undefined }).success).toBe(false);
    expect(economicEventLinkSchema.safeParse({ ...link, payment_id: uuid(8) }).success).toBe(false);
  });
});

describe("strict canonical facts", () => {
  it("keeps unavailable tax distinct from supplied zero and EBT tender distinct from revenue", () => {
    const f = fact();
    expect(f.amounts.tax).toEqual(unavailable);
    f.capabilities.taxes = "supported"; f.amounts.tax = available(exactSourceMoney("0", "USD", 2));
    f.capabilities.tenders = "supported";
    f.tenders = available([{ native_tender_id: "t1", kind: "ebt", amount: exactSourceMoney("10.00", "USD", 2), is_change: false }]);
    expect(sourceFactSchema.parse(f).amounts.gross_sales).toEqual(available(exactSourceMoney("10.00", "USD", 2)));
    expect(sourceFactSchema.parse(f).amounts.tax).toEqual(available(exactSourceMoney("0", "USD", 2)));
  });
  it("refuses incomplete capabilities, unavailable event support and extra fields at every boundary", () => {
    const f = fact();
    expect(sourceCapabilitySchema.safeParse({ completed_sales: "supported" }).success).toBe(false);
    expect(sourceFactSchema.safeParse({ ...f, schema_version: 2 }).success).toBe(false);
    expect(sourceFactSchema.safeParse({ ...f, card_number: "synthetic-card-value" }).success).toBe(false);
    expect(sourceFactSchema.safeParse({ ...f, source: { ...f.source, created_by: uuid(9) } }).success).toBe(false);
    expect(sourceFactSchema.safeParse({ ...f, capabilities: { ...f.capabilities, completed_sales: "unverified" } }).success).toBe(false);
  });
  it("refuses supplied taxes when the capability is unavailable", () => {
    const f = fact(); f.amounts.tax = available(exactSourceMoney("0", "USD", 2));
    expect(sourceFactSchema.safeParse(f).success).toBe(false);
  });
  it("keeps source, publication, receipt and processing clocks independent", () => {
    const f = fact();
    expect(sourceFactSchema.parse(f).provenance.source_occurred_at).toEqual(available("2026-12-10T09:00:00-05:00"));
    expect(sourceFactSchema.safeParse({ ...f, provenance: { ...f.provenance, processed_at: "2026-12-10T14:00:00Z" } }).success).toBe(false);
    expect(sourceFactSchema.safeParse({ ...f, provenance: { ...f.provenance, source_business_date: available("2026-02-30") } }).success).toBe(false);
  });
  it("refuses mixed currencies or precision in one event", () => {
    const f = fact(); f.capabilities.taxes = "supported";
    f.amounts.tax = available(exactSourceMoney("1", "EUR", 2));
    expect(sourceFactSchema.safeParse(f).success).toBe(false);
    f.amounts.tax = available(exactSourceMoney("1", "USD", 3));
    expect(sourceFactSchema.safeParse(f).success).toBe(false);
  });
  it("requires each observed line capability and unique native line/tender IDs", () => {
    const f = fact(); f.capabilities.fuel_lines = "supported";
    const line = { native_line_id: "line-1", kind: "fuel" as const, description: unavailable, department: unavailable,
      grade: available("Regular"), quantity: available(exactSourceQuantity("2.12345678", "us_gallon", 8)),
      unit_price: unavailable, amount: available(exactSourceMoney("10", "USD", 2)) };
    f.lines = available([line]); expect(sourceFactSchema.safeParse(f).success).toBe(true);
    f.lines = available([{ ...line, kind: "item" }]); expect(sourceFactSchema.safeParse(f).success).toBe(false);
    f.lines = available([line, line]); expect(sourceFactSchema.safeParse(f).success).toBe(false);
    f.lines = unavailable; f.capabilities.tenders = "supported";
    const tender = { native_tender_id: "t1", kind: "cash" as const, amount: exactSourceMoney("10", "USD", 2), is_change: false };
    f.tenders = available([tender, tender]); expect(sourceFactSchema.safeParse(f).success).toBe(false);
  });
  it("retains three-decimal per-gallon unit prices beside cent totals without rounding", () => {
    const f = fact(); f.capabilities.fuel_lines = "supported";
    f.lines = available([{ native_line_id: "fuel-1", kind: "fuel", description: unavailable, department: unavailable,
      grade: available("Regular"), quantity: available(exactSourceQuantity("10", "us_gallon", 4)),
      unit_price: available(exactSourceUnitPrice("3.259", "USD", "us_gallon", 3)),
      amount: available(exactSourceMoney("32.59", "USD", 2)) }]);
    f.amounts.gross_sales = available(exactSourceMoney("32.59", "USD", 2));
    expect(sourceFactSchema.safeParse(f).success).toBe(true);
    const line = f.lines.value[0];
    expect(line?.unit_price).toEqual(available({ currency: "USD", per_unit: "us_gallon", value: "3.259", source_value: "3.259", maximum_scale: 3 }));
    expect(() => exactSourceUnitPrice("3.259", "USD", "us_gallon", 2)).toThrow();
    f.lines = available([{ ...(line as NonNullable<typeof line>), unit_price: available(exactSourceUnitPrice("3.259", "EUR", "us_gallon", 3)) }]);
    expect(sourceFactSchema.safeParse(f).success).toBe(false);
  });
});

describe("source replay and correction candidates", () => {
  it("deduplicates semantic native facts despite another evidence file, connection or receipt time", () => {
    const a = fact(), b = fact(); b.source.connection_id = uuid(99);
    b.provenance.sanitized_evidence_sha256 = "b".repeat(64); b.provenance.received_at = "2026-12-10T14:00:02Z";
    b.provenance.processed_at = "2026-12-10T14:00:03Z";
    expect(compareSourceVersions(a, b)).toBe("duplicate");
  });
  it("does not treat an altered fact with the same version as a duplicate even if evidence hash repeats", () => {
    const a = fact(), b = fact(); b.amounts.gross_sales = available(exactSourceMoney("11", "USD", 2));
    expect(compareSourceVersions(a, b)).toBe("version_conflict");
  });
  it("requires explicit supersession rather than ordering arbitrary version strings", () => {
    const a = fact(), b = fact(); b.source.native_version_id = "version-z";
    expect(compareSourceVersions(a, b)).toBe("unlinked_version");
    b.relationships = [{ kind: "supersedes", native_event_id: a.source.native_event_id, native_version_id: a.source.native_version_id }];
    expect(compareSourceVersions(a, b)).toBe("correction_candidate");
  });
});

describe("field authority, closed periods and one posting source", () => {
  it("defaults to shadow unless a connection is explicitly designated", () => {
    expect(sourcePostingMode(identity(), null)).toBe("shadow");
    expect(sourcePostingMode(identity(), uuid(99))).toBe("shadow");
    expect(sourcePostingMode(identity(), uuid(3))).toBe("posting");
    expect(decision({ mode: "shadow", policy: null })).toBe("shadow_only");
  });
  it("requires approved field-specific policy and never assumes a latest-wins default", () => {
    expect(decision({ policy: null })).toBe("policy_required");
    expect(decision({ field: "tax" })).toBe("policy_required");
    expect(decision({ field: "toString" })).toBe("policy_required");
    expect(decision({ incoming_source: "unknown_feed" })).toBe("source_conflict");
    expect(decision({ current_source: "unknown_feed" })).toBe("source_conflict");
    expect(decision({ incoming_source: "manual_unconfirmed", current_source: "supplier_verified" })).toBe("source_conflict");
    expect(decision()).toBe("candidate_allowed");
  });
  it("protects explicit owner corrections even against the highest-ranked import", () => {
    expect(decision({ current_is_owner_correction: true })).toBe("preserve_owner_correction");
    expect(decision({ current_is_owner_correction: true, policy: null })).toBe("preserve_owner_correction");
  });
  it("never authorizes a closed-period automatic overwrite", () => {
    expect(decision({ closed_period: true, policy: null })).toBe("policy_required");
    expect(decision({ closed_period: true })).toBe("requires_adjustment");
    expect(decision({ closed_period: true, policy: { ...policy, closed_period: "reopen" } })).toBe("requires_reopen");
  });
  it("refuses ambiguous duplicate priorities, forged runtime booleans and extra policy defaults", () => {
    expect(sourceAuthorityPolicySchema.safeParse({ ...policy, fields: { invoice_total: ["same", "same"] } }).success).toBe(false);
    expect(sourceAuthorityPolicySchema.safeParse({ ...policy, latest_wins: true }).success).toBe(false);
    expect(() => decision({ closed_period: "false" as unknown as boolean })).toThrow();
  });
});
