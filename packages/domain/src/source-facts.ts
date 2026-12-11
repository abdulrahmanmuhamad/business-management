import { z } from "zod";
import { roundDecimalHalfAwayFromZero } from "./money.js";

/** Internal adapter contract only. Parsing a fact establishes neither access nor posting authority. */
export const SOURCE_FACT_VERSION = 1;
const sourceText = z.string().min(1).max(200).refine((s) => s.trim() === s && !/[\u0000-\u001f\u007f]/u.test(s));
const sourceUuid = z.string().uuid();
const sourceTime = z.string().datetime({ offset: true });
const canonicalIntegerPattern = /^(?:0|-?[1-9]\d{0,18})$/u;
const decimalPattern = /^[+-]?\d+(?:\.\d+)?$/u;
const canonicalInteger = z.string().regex(canonicalIntegerPattern);
const decimalText = z.string().max(100).regex(decimalPattern);
const canonicalQuantity = z.string().max(60).regex(/^(?:0|[1-9]\d*|(?:0|[1-9]\d*)\.\d*[1-9]|-(?:[1-9]\d*|(?:0|[1-9]\d*)\.\d*[1-9]))$/u);
const minimumMinor = -(2n ** 63n), maximumMinor = 2n ** 63n - 1n;

export const sourceMoneySchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/u),
  precision: z.number().int().min(0).max(18),
  minor_units: canonicalInteger.refine((s) => !canonicalIntegerPattern.test(s) || (BigInt(s) >= minimumMinor && BigInt(s) <= maximumMinor)),
  source_value: decimalText
}).superRefine((v, ctx) => {
  // Zod can continue refinements after a regex/range failure. Never evaluate invalid numeric text.
  if (!canonicalIntegerPattern.test(v.minor_units) || v.source_value.length > 100 || !decimalPattern.test(v.source_value) ||
    !Number.isInteger(v.precision) || v.precision < 0 || v.precision > 18) return;
  const fraction = v.source_value.split(".")[1] ?? "";
  if (/[^0]/u.test(fraction.slice(v.precision))) {
    ctx.addIssue({ code: "custom", message: "Source amount requires an explicit rounding policy." });
    return;
  }
  const exact = BigInt(roundDecimalHalfAwayFromZero(v.source_value, v.precision).replace(".", ""));
  if (exact.toString() !== v.minor_units) ctx.addIssue({ code: "custom", message: "Source and normalized amounts disagree." });
});
export type SourceMoney = z.infer<typeof sourceMoneySchema>;

/** Precision is supplied by the approved profile, never guessed from a currency name. No rounding occurs. */
export function exactSourceMoney(source: string, currency: string, precision: number): SourceMoney {
  const value = decimalText.parse(source);
  z.number().int().min(0).max(18).parse(precision);
  if (/[^0]/u.test((value.split(".")[1] ?? "").slice(precision))) {
    throw new RangeError("Source amount requires an explicit rounding policy.");
  }
  return sourceMoneySchema.parse({ currency, precision, source_value: value,
    minor_units: BigInt(roundDecimalHalfAwayFromZero(value, precision).replace(".", "")).toString() });
}

export const sourceQuantitySchema = z.strictObject({
  unit: z.enum(["count", "us_gallon", "litre", "kilogram"]),
  value: canonicalQuantity,
  source_value: decimalText,
  maximum_scale: z.number().int().min(0).max(18)
}).superRefine((v, ctx) => {
  const parsed = normalizeSourceDecimal(v.source_value, v.maximum_scale);
  if (parsed === null || parsed !== v.value) ctx.addIssue({ code: "custom", message: "Quantity cannot be represented exactly at the declared scale." });
});
export type SourceQuantity = z.infer<typeof sourceQuantitySchema>;

/** Fuel prices commonly have three or more decimals while sale totals use currency minor units. */
export const sourceUnitPriceSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/u), per_unit: sourceQuantitySchema.shape.unit,
  value: canonicalQuantity, source_value: decimalText, maximum_scale: z.number().int().min(0).max(18)
}).superRefine((v, ctx) => {
  const parsed = normalizeSourceDecimal(v.source_value, v.maximum_scale);
  if (parsed === null || parsed !== v.value) ctx.addIssue({ code: "custom", message: "Unit price cannot be represented exactly at the declared scale." });
});
export type SourceUnitPrice = z.infer<typeof sourceUnitPriceSchema>;

function normalizeSourceDecimal(source: string, maximumScale: number): string | null {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/u.exec(source);
  if (match === null) return null;
  const fraction = (match[3] ?? "").replace(/0+$/u, "");
  if (fraction.length > maximumScale) return null;
  const whole = BigInt(match[2] ?? "0").toString();
  const value = fraction === "" ? whole : `${whole}.${fraction}`;
  return match[1] === "-" && value !== "0" ? `-${value}` : value;
}

export function exactSourceQuantity(source: string, unit: SourceQuantity["unit"], maximumScale: number): SourceQuantity {
  const value = decimalText.parse(source);
  z.number().int().min(0).max(18).parse(maximumScale);
  const normalized = normalizeSourceDecimal(value, maximumScale);
  if (normalized === null) throw new RangeError("Quantity cannot be represented exactly at the declared scale.");
  return sourceQuantitySchema.parse({ unit, value: normalized, source_value: value, maximum_scale: maximumScale });
}
export function exactSourceUnitPrice(source: string, currency: string, perUnit: SourceUnitPrice["per_unit"], maximumScale: number): SourceUnitPrice {
  const quantity = exactSourceQuantity(source, perUnit, maximumScale);
  return sourceUnitPriceSchema.parse({ currency, per_unit: perUnit, value: quantity.value, source_value: quantity.source_value,
    maximum_scale: maximumScale });
}

export const unavailableSourceValueSchema = z.strictObject({
  state: z.literal("unavailable"),
  reason: z.enum(["not_supported", "not_supplied", "unreadable", "not_applicable"])
});
export function sourceValueSchema<T extends z.ZodType>(valueSchema: T) {
  return z.discriminatedUnion("state", [z.strictObject({ state: z.literal("available"), value: valueSchema }), unavailableSourceValueSchema]);
}

export const sourceCapabilities = ["completed_sales", "item_lines", "fuel_lines", "discounts", "taxes", "tenders",
  "refunds", "voids", "no_sales", "paid_ins", "paid_outs", "safe_drops", "closes", "historical_recovery",
  "open_baskets", "pump_status", "tank_readings"] as const;
export const sourceCapabilitySchema = z.record(z.enum(sourceCapabilities), z.enum(["supported", "unavailable", "unverified"]));

/** These coordinates must be bound to the connection by the server, not trusted from source payloads. */
export const sourceIdentitySchema = z.strictObject({
  tenant_id: sourceUuid, location_id: sourceUuid, connection_id: sourceUuid,
  provider: sourceText, provider_account_id: sourceText, site_id: sourceText,
  controller_id: sourceText.nullable(), terminal_id: sourceText.nullable(),
  native_id_scope: z.enum(["site", "controller", "terminal"]),
  reset_namespace: sourceText, native_event_id: sourceText, native_version_id: sourceText
}).superRefine((s, ctx) => {
  if ((s.native_id_scope === "controller" || s.native_id_scope === "terminal") && s.controller_id === null) {
    ctx.addIssue({ code: "custom", message: "Controller-scoped identity requires a controller." });
  }
  if (s.native_id_scope === "terminal" && s.terminal_id === null) {
    ctx.addIssue({ code: "custom", message: "Terminal-scoped identity requires a terminal." });
  }
});
export type SourceIdentity = z.infer<typeof sourceIdentitySchema>;

/** Replacing a connection/device does not invent another native event. No normalization of native IDs is inferred. */
export function sourceEventKey(identity: SourceIdentity): string {
  const s = sourceIdentitySchema.parse(identity);
  const controller = s.native_id_scope === "site" ? null : s.controller_id;
  const terminal = s.native_id_scope === "terminal" ? s.terminal_id : null;
  return `source-event-v1:${JSON.stringify([s.tenant_id, s.location_id, s.provider, s.provider_account_id, s.site_id,
    controller, terminal, s.native_id_scope, s.reset_namespace, s.native_event_id])}`;
}
export function sourceVersionKey(identity: SourceIdentity): string {
  const s = sourceIdentitySchema.parse(identity);
  return `source-version-v1:${JSON.stringify([sourceEventKey(s), s.native_version_id])}`;
}

const lineSchema = z.strictObject({
  native_line_id: sourceText,
  kind: z.enum(["item", "department", "fuel", "prepay", "discount", "void"]),
  description: sourceValueSchema(z.string().max(200)),
  department: sourceValueSchema(sourceText), grade: sourceValueSchema(sourceText),
  quantity: sourceValueSchema(sourceQuantitySchema), unit_price: sourceValueSchema(sourceUnitPriceSchema),
  amount: sourceValueSchema(sourceMoneySchema)
});
const tenderSchema = z.strictObject({
  native_tender_id: sourceText,
  kind: z.enum(["cash", "credit", "debit", "ebt", "check", "gift", "fleet", "mobile", "coupon", "other"]),
  amount: sourceMoneySchema, is_change: z.boolean()
});

export const sourceFactSchema = z.strictObject({
  schema_version: z.literal(SOURCE_FACT_VERSION),
  source: sourceIdentitySchema,
  provenance: z.strictObject({
    adapter_id: sourceText, adapter_version: sourceText, source_schema_version: sourceText,
    sanitized_evidence_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    source_business_date: sourceValueSchema(z.string().date()),
    source_occurred_at: sourceValueSchema(sourceTime), source_published_at: sourceValueSchema(sourceTime),
    received_at: sourceTime, processed_at: sourceTime
  }),
  event_type: z.enum(["sale", "refund", "void", "no_sale", "pay_in", "pay_out", "safe_drop", "close",
    "invoice", "payment", "credit", "fuel_delivery", "tank_reading"]),
  stage: z.enum(["intermediate", "final", "reversal"]),
  relationships: z.array(z.strictObject({
    kind: z.enum(["supersedes", "completes", "refunds"]), native_event_id: sourceText, native_version_id: sourceText
  })).max(100),
  capabilities: sourceCapabilitySchema,
  amounts: z.strictObject({
    gross_sales: sourceValueSchema(sourceMoneySchema), discounts: sourceValueSchema(sourceMoneySchema),
    tax: sourceValueSchema(sourceMoneySchema), net_sales: sourceValueSchema(sourceMoneySchema),
    tender_total: sourceValueSchema(sourceMoneySchema), payment: sourceValueSchema(sourceMoneySchema)
  }),
  lines: sourceValueSchema(z.array(lineSchema).max(500)), tenders: sourceValueSchema(z.array(tenderSchema).max(50))
}).superRefine((f, ctx) => {
  if (Date.parse(f.provenance.processed_at) < Date.parse(f.provenance.received_at)) {
    ctx.addIssue({ code: "custom", message: "Processing precedes durable receipt." });
  }
  const eventCapability = f.event_type === "sale" && f.stage === "final" ? "completed_sales" :
    f.event_type === "refund" ? "refunds" : f.event_type === "void" ? "voids" : f.event_type === "no_sale" ? "no_sales" :
    f.event_type === "pay_in" ? "paid_ins" : f.event_type === "pay_out" ? "paid_outs" :
    f.event_type === "safe_drop" ? "safe_drops" : f.event_type === "close" ? "closes" :
    f.event_type === "tank_reading" ? "tank_readings" : null;
  if (eventCapability !== null && f.capabilities[eventCapability] !== "supported") {
    ctx.addIssue({ code: "custom", message: "Event capability is unavailable." });
  }
  const fields = [f.amounts.gross_sales, f.amounts.discounts, f.amounts.tax, f.amounts.net_sales, f.amounts.tender_total,
    f.amounts.payment, ...(f.tenders.state === "available" ? f.tenders.value.map((t) => ({ state: "available" as const, value: t.amount })) : []),
    ...(f.lines.state === "available" ? f.lines.value.map((l) => l.amount) : [])];
  const units = new Set(fields.flatMap((field) => field.state === "available" ? [`${field.value.currency}:${field.value.precision}`] : []));
  if (units.size > 1) ctx.addIssue({ code: "custom", message: "A fact cannot silently combine currencies or precisions." });
  const currencies = new Set([...fields.flatMap((field) => field.state === "available" ? [field.value.currency] : []),
    ...(f.lines.state === "available" ? f.lines.value.flatMap((l) => l.unit_price.state === "available" ? [l.unit_price.value.currency] : []) : [])]);
  if (currencies.size > 1) ctx.addIssue({ code: "custom", message: "Unit price currency differs from the transaction." });
  const capabilities: readonly [typeof f.tenders | typeof f.amounts.tax | typeof f.amounts.discounts, typeof sourceCapabilities[number]][] =
    [[f.tenders, "tenders"], [f.amounts.tax, "taxes"], [f.amounts.discounts, "discounts"]];
  for (const [field, capability] of capabilities) {
    if (field.state === "available" && f.capabilities[capability] !== "supported") {
      ctx.addIssue({ code: "custom", message: "Available facts require a declared supported capability." });
    }
  }
  if (f.lines.state === "available") {
    const ids = f.lines.value.map((l) => l.native_line_id);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "Native line identities repeat." });
    for (const line of f.lines.value) {
      const capability = line.kind === "fuel" || line.kind === "prepay" ? "fuel_lines" :
        line.kind === "discount" ? "discounts" : line.kind === "void" ? "voids" : "item_lines";
      if (f.capabilities[capability] !== "supported") ctx.addIssue({ code: "custom", message: "Line capability is unavailable." });
    }
  }
  if (f.tenders.state === "available" && new Set(f.tenders.value.map((t) => t.native_tender_id)).size !== f.tenders.value.length) {
    ctx.addIssue({ code: "custom", message: "Native tender identities repeat." });
  }
});
export type SourceFact = z.infer<typeof sourceFactSchema>;

/** Equality describes native facts only; different source IDs require independently verified business-event matching. */
export function compareSourceVersions(previous: SourceFact, incoming: SourceFact): "different_event" | "duplicate" | "version_conflict" | "correction_candidate" | "unlinked_version" {
  const before = sourceFactSchema.parse(previous), next = sourceFactSchema.parse(incoming);
  if (sourceEventKey(before.source) !== sourceEventKey(next.source)) return "different_event";
  if (sourceVersionKey(before.source) === sourceVersionKey(next.source)) {
    const content = (f: SourceFact) => JSON.stringify([f.event_type, f.stage, f.relationships, f.capabilities, f.amounts,
      f.lines, f.tenders, f.provenance.source_business_date, f.provenance.source_occurred_at, f.provenance.source_published_at]);
    return content(before) === content(next) ? "duplicate" : "version_conflict";
  }
  return next.relationships.some((r) => r.kind === "supersedes" && r.native_event_id === before.source.native_event_id &&
    r.native_version_id === before.source.native_version_id) ? "correction_candidate" : "unlinked_version";
}

/** Native-source identity, business event, evidence, settlement and journal entry remain separate identities. */
export const economicEventLinkSchema = z.strictObject({
  tenant_id: sourceUuid, location_id: sourceUuid, business_event_id: sourceUuid,
  source: sourceIdentitySchema, evidence_id: sourceUuid,
  verification: z.enum(["verified_native_cross_reference", "authorized_review"]), verification_receipt_id: sourceUuid
}).superRefine((link, ctx) => {
  if (link.tenant_id !== link.source.tenant_id || link.location_id !== link.source.location_id) {
    ctx.addIssue({ code: "custom", message: "Cross-scope event equivalence is forbidden." });
  }
});

export const sourceAuthorityPolicySchema = z.strictObject({
  version: sourceText, owner_approval_id: sourceUuid,
  fields: z.record(sourceText, z.array(sourceText).min(1).max(20).refine((v) => new Set(v).size === v.length)),
  closed_period: z.enum(["reopen", "adjustment"])
});
export type SourceAuthorityPolicy = z.infer<typeof sourceAuthorityPolicySchema>;
export type SourceFieldDecision = "shadow_only" | "policy_required" | "requires_reopen" | "requires_adjustment" |
  "preserve_owner_correction" | "source_conflict" | "candidate_allowed";
const sourceFieldDecisionInputSchema = z.strictObject({
  mode: z.enum(["posting", "shadow"]), field: sourceText, incoming_source: sourceText, current_source: sourceText.nullable(),
  current_is_owner_correction: z.boolean(), closed_period: z.boolean(), policy: sourceAuthorityPolicySchema.nullable()
});

/** Returns a candidate decision, never a write command. Current authority and matching must still be checked atomically. */
export function decideSourceField(input: {
  readonly mode: "posting" | "shadow";
  readonly field: string;
  readonly incoming_source: string;
  readonly current_source: string | null;
  readonly current_is_owner_correction: boolean;
  readonly closed_period: boolean;
  readonly policy: SourceAuthorityPolicy | null;
}): SourceFieldDecision {
  const request = sourceFieldDecisionInputSchema.parse(input);
  if (request.mode === "shadow") return "shadow_only";
  if (request.current_is_owner_correction) return "preserve_owner_correction";
  if (request.policy === null) return "policy_required";
  const policy = request.policy;
  const priority = Object.hasOwn(policy.fields, request.field) ? policy.fields[request.field] : undefined;
  if (priority === undefined) return "policy_required";
  const incomingRank = priority.indexOf(request.incoming_source);
  const currentRank = request.current_source === null ? null : priority.indexOf(request.current_source);
  if (incomingRank < 0 || currentRank === -1 || (currentRank !== null && incomingRank >= currentRank)) return "source_conflict";
  if (request.closed_period) return policy.closed_period === "reopen" ? "requires_reopen" : "requires_adjustment";
  return "candidate_allowed";
}

/** A posting source must be explicit. This alone does not authorize any economic effect. */
export function sourcePostingMode(identity: SourceIdentity, postingConnectionId: string | null): "posting" | "shadow" {
  const source = sourceIdentitySchema.parse(identity);
  if (postingConnectionId === null) return "shadow";
  return source.connection_id === sourceUuid.parse(postingConnectionId) ? "posting" : "shadow";
}
