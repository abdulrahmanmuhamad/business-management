import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(packageRoot, "../..");
const generated = resolve(packageRoot, "src/generated");
const canonical = resolve(repoRoot, "docs/m0/contracts");
const files = ["events.json", "examples.json", "openapi.json", "schemas.json"];

for (const file of files) {
  const [sourceBytes, generatedBytes] = await Promise.all([
    readFile(resolve(canonical, file)),
    readFile(resolve(generated, file))
  ]);
  if (!sourceBytes.equals(generatedBytes)) {
    throw new Error(`${file} drifted from docs/m0/contracts; run pnpm contracts:sync`);
  }
}

const openapiPath = resolve(generated, "openapi.json");
const openapiDocument = JSON.parse(await readFile(openapiPath, "utf8"));
await SwaggerParser.validate(openapiPath);

// The portable client catalogue is a subset of this exact served contract.
// No endpoint or accepted response is inferred from a UI or provider fixture.
{
  const { clientOperations } = await import(pathToFileURL(resolve(packageRoot, "src/client-boundary.ts")).href);
  for (const [name, entry] of Object.entries(clientOperations)) {
    const operation = openapiDocument.paths?.[entry.path]?.[entry.method.toLowerCase()];
    if (!operation || operation["x-bm-implemented"] === false || !operation.responses?.[String(entry.success)]) {
      throw new Error(`Portable operation ${name} does not match the served OpenAPI method/path/status.`);
    }
  }
  console.log(`Portable client: ${Object.keys(clientOperations).length} operations match the served contract.`);
}


const requiredRepaymentOperations = [
  ["/advances/{advanceId}/repayments", "post", "recordAdvanceRepayment"],
  ["/repayments/{repaymentId}/reversal", "post", "reverseAdvanceRepayment"],
  ["/advances/{advanceId}/repayments", "get", "listAdvanceRepaymentHistory"]
];
for (const [path, method, operationId] of requiredRepaymentOperations) {
  const operation = openapiDocument.paths?.[path]?.[method];
  if (operation?.operationId !== operationId) {
    throw new Error(`Missing BM-016 repayment contract operation ${method.toUpperCase()} ${path}`);
  }
}

const schemasPath = resolve(generated, "schemas.json");
const schemaDocument = JSON.parse(await readFile(schemasPath, "utf8"));
const examples = JSON.parse(await readFile(resolve(generated, "examples.json"), "utf8"));
const events = JSON.parse(await readFile(resolve(generated, "events.json"), "utf8"));
const schemaUri = pathToFileURL(schemasPath).href;
const restrictedPayrollFields = [
  "id",
  "version",
  "original_author_id",
  "business_date",
  "status",
  "purpose",
  "projection"
];
const restrictedPayrollForbiddenFields = [
  "revision_id",
  "revision_number",
  "correction_deadline_at",
  "is_active_for_operational_totals",
  "cancellation",
  "cancellation_reason",
  "cancelled_at",
  "cancelled_by"
];
const revisionHistoryMetadataFields = [
  "revision_id",
  "revision_number",
  "committed_at",
  "transition",
  "actor",
  "correction_deadline_at",
  "is_active_for_operational_totals",
  "cancellation",
  "cancellation_reason",
  "cancelled_at",
  "cancelled_by"
];
const distinctiveCancellationReason = "Duplicate payout entered in error.";
const bootstrapPayloadFields = [
  "tenant_id",
  "legal_entity_id",
  "location_id",
  "owner_user_id",
  "owner_membership_id"
];
const bootstrapPayloadForbiddenFields = [
  "owner_email",
  "requested_owner_email",
  "legal_name",
  "display_name",
  "location_name",
  "address",
  "address_text",
  "requested_address_text"
];

function sortedKeys(value) {
  return Object.keys(value).sort();
}

function assertExactSet(actual, expected, label) {
  const actualText = [...actual].sort().join("\u0000");
  const expectedText = [...expected].sort().join("\u0000");
  if (actualText !== expectedText) {
    throw new Error(`${label} must be exactly ${expected.join(", ")}, got ${[...actual].sort().join(", ")}`);
  }
}

function visitObjects(value, visitor) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) visitObjects(item, visitor);
    return;
  }
  visitor(value);
  for (const child of Object.values(value)) visitObjects(child, visitor);
}

const payoutRestrictedSchema = schemaDocument.$defs.PayoutRestricted;
assertExactSet(
  Object.keys(payoutRestrictedSchema.properties ?? {}),
  restrictedPayrollFields,
  "PayoutRestricted property set"
);
assertExactSet(
  payoutRestrictedSchema.required ?? [],
  restrictedPayrollFields,
  "PayoutRestricted required field set"
);
for (const field of restrictedPayrollForbiddenFields) {
  if (Object.hasOwn(payoutRestrictedSchema.properties ?? {}, field)) {
    throw new Error(`PayoutRestricted must not expose ${field}`);
  }
}
// JSON Schema permits conditional branches to require properties declared by a
// surrounding schema. The frozen document uses that valid pattern.
const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
  strictRequired: false,
  strictTypes: false
});
addFormats(ajv);
ajv.addSchema(schemaDocument, schemaUri);

let validCount = 0;
let invalidCount = 0;
for (const example of examples.cases) {
  const validate = ajv.compile({ $ref: `${schemaUri}#/$defs/${example.schema}` });
  const actual = validate(example.value);
  if (actual !== example.valid) {
    throw new Error(
      `Example ${JSON.stringify(example.name)} expected valid=${example.valid}, got ${actual}: ${ajv.errorsText(validate.errors)}`
    );
  }
  if (actual) validCount += 1;
  else invalidCount += 1;

  visitObjects(example.value, (object) => {
    if (example.valid && object.projection === "creator_amount") {
      if (Object.hasOwn(object, "reason")) {
        throw new Error(
          `Example ${JSON.stringify(example.name)} creator-amount projection exposes reason`
        );
      }
      if (
        object.cancellation &&
        typeof object.cancellation === "object" &&
        Object.hasOwn(object.cancellation, "reason")
      ) {
        throw new Error(
          `Example ${JSON.stringify(example.name)} creator-amount cancellation exposes reason`
        );
      }
    }
    if (object.purpose === "Payroll" && object.projection === "restricted") {
      for (const field of restrictedPayrollForbiddenFields) {
        if (Object.hasOwn(object, field)) {
          throw new Error(
            `Example ${JSON.stringify(example.name)} restricted Payroll projection exposes ${field}`
          );
        }
      }
      if (example.valid) {
        assertExactSet(
          sortedKeys(object),
          restrictedPayrollFields,
          `Example ${JSON.stringify(example.name)} restricted Payroll projection`
        );
      }
    }
    if (
      example.valid &&
      (object.projection === "creator_amount" || object.projection === "restricted") &&
      JSON.stringify(object).includes(distinctiveCancellationReason)
    ) {
      throw new Error(
        `Example ${JSON.stringify(example.name)} leaks the distinctive cancellation reason outside full projection`
      );
    }
  });

  if (example.schema === "PayoutRevisionPage" && example.valid) {
    visitObjects(example.value, (object) => {
      if (object.purpose === "Payroll" && object.projection === "restricted") {
        throw new Error(
          `Example ${JSON.stringify(example.name)} must not model restricted Payroll revision history as a public page`
        );
      }
      for (const field of revisionHistoryMetadataFields) {
        if (
          Object.hasOwn(object, field) &&
          object.purpose === "Payroll" &&
          object.projection === "restricted"
        ) {
          throw new Error(
            `Example ${JSON.stringify(example.name)} restricted revision payload exposes ${field}`
          );
        }
      }
    });
  }
}

const bootstrapPayloadSchema = schemaDocument.$defs.BootstrapCompletedPayload;
assertExactSet(
  Object.keys(bootstrapPayloadSchema.properties ?? {}),
  bootstrapPayloadFields,
  "BootstrapCompletedPayload property set"
);
assertExactSet(
  bootstrapPayloadSchema.required ?? [],
  bootstrapPayloadFields,
  "BootstrapCompletedPayload required field set"
);
for (const field of bootstrapPayloadForbiddenFields) {
  if (Object.hasOwn(bootstrapPayloadSchema.properties ?? {}, field)) {
    throw new Error(`BootstrapCompletedPayload must not expose ${field}`);
  }
}
const bootstrapEvent = events.events.find((event) => event.type === "business.bootstrap.completed.v1");
if (!bootstrapEvent) {
  throw new Error("Missing business.bootstrap.completed.v1 event binding");
}
if (bootstrapEvent.payload_schema !== "schemas.json#/$defs/BootstrapCompletedPayload") {
  throw new Error("business.bootstrap.completed.v1 must use BootstrapCompletedPayload");
}

function validateSemanticCase(example) {
  const canonicalInstant = (value) => value.replace(".000Z", "Z");

  if (example.rule === "permanent_vendor_create") {
    const requested = example.body?.location_ids ?? [];
    if (!requested.includes(example.path_location_id)) {
      return { valid: false, reason: "path location must be included in location_ids" };
    }
    for (const locationId of requested) {
      const location = example.locations?.[locationId];
      if (!location || location.tenant_id !== example.tenant_id) {
        return { valid: false, reason: "every location must belong to the path tenant" };
      }
      if (!location.active) return { valid: false, reason: "every location must be active" };
      if (!location.accessible) return { valid: false, reason: "every location must be accessible" };
    }
    const oneAuthorityCoversAll = (example.authority_sets ?? []).some((authoritySet) =>
      requested.every((locationId) => authoritySet.includes(locationId))
    );
    if (!oneAuthorityCoversAll) {
      return {
        valid: false,
        reason: "one authority context must cover every requested location"
      };
    }
    return { valid: true };
  }

  if (example.rule === "permanent_vendor_normalization") {
    const normalizeName = (value) =>
      value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
    const candidates = [example.name_input, ...(example.equivalent_names ?? [])];
    const valid = candidates.every(
      (candidate) => normalizeName(candidate) === example.expected_normalized
    );
    return valid
      ? { valid: true }
      : {
          valid: false,
          reason: "permanent-vendor normalization must match the exact ECMAScript algorithm"
        };
  }

  if (example.rule === "permanent_vendor_command_sequence") {
    if (example.concurrent === true && example.database_enforced !== true) {
      return {
        valid: false,
        reason: "concurrent permanent-vendor uniqueness must be database enforced"
      };
    }

    const normalizeName = (value) =>
      value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
    const idempotency = new Map();
    const vendors = new Set();
    const outcomes = [];

    for (const command of example.commands ?? []) {
      const idempotencyScope =
        command.tenant_id + "\u0000" + command.idempotency_key;
      const canonicalPayload = JSON.stringify(command.body);
      const priorCommand = idempotency.get(idempotencyScope);
      if (priorCommand) {
        outcomes.push(
          priorCommand.canonicalPayload === canonicalPayload
            ? { status: 201, code: null, committed: false, replay: true }
            : {
                status: 409,
                code: "IDEMPOTENCY_CONFLICT",
                committed: false,
                replay: false
              }
        );
        continue;
      }

      idempotency.set(idempotencyScope, { canonicalPayload });
      const identity =
        command.tenant_id + "\u0000" + normalizeName(command.body.name);
      if (vendors.has(identity)) {
        outcomes.push({
          status: 409,
          code: "STATE_CONFLICT",
          committed: false,
          replay: false
        });
        continue;
      }

      vendors.add(identity);
      outcomes.push({ status: 201, code: null, committed: true, replay: false });
    }

    const outcomesMatch =
      JSON.stringify(outcomes) === JSON.stringify(example.expected_outcomes);
    const countMatches = vendors.size === example.expected_committed_vendor_count;
    return outcomesMatch && countMatches
      ? { valid: true }
      : {
          valid: false,
          reason: "permanent-vendor command outcomes must preserve tenant uniqueness and idempotency"
        };
  }

  if (example.rule === "permanent_vendor_conflict_response") {
    const response = example.public_response ?? {};
    const exactKeys = ["code", "message", "request_id"];
    const valid =
      response.code === "STATE_CONFLICT" &&
      response.message === "The request conflicts with current state." &&
      typeof response.request_id === "string" &&
      response.request_id.length > 0 &&
      Object.keys(response).sort().join("\u0000") === exactKeys.sort().join("\u0000");
    return valid
      ? { valid: true }
      : {
          valid: false,
          reason: "permanent-vendor duplicate conflict must use the exact nondisclosing public envelope"
        };
  }

  if (example.rule === "payroll_subject") {
    const valid = example.subject?.tenant_id === example.tenant_id &&
      example.subject?.location_id === example.location_id &&
      example.subject?.active === true && example.subject?.effective === true;
    return valid
      ? { valid: true }
      : {
          valid: false,
          reason: "subject must be active and effective in the exact payout location"
        };
  }

  if (example.rule === "payout_cursor") {
    const dimensions = [
      "tenant", "location", "business_date", "filters", "limit_rule", "authorization", "snapshot"
    ];
    const valid = dimensions.every((dimension) =>
      example.bound?.[dimension] === example.request?.[dimension]
    );
    return valid
      ? { valid: true }
      : {
          valid: false,
        reason: "cursor continuation must preserve all bound scope and snapshot dimensions"
      };
  }

  if (example.rule === "payout_mutation_authority") {
    if (example.record_status === "cancelled") {
      return {
        valid: false,
        reason: "cancelled payouts cannot be mutated"
      };
    }

    if (example.current_authority !== true) {
      return { valid: false, reason: "current authority is required" };
    }

    if (example.actor_role === "manager" && example.exact_location_authority !== true) {
      return {
        valid: false,
        reason: "current exact-location authority is required"
      };
    }

    const deadlineMs = Date.parse(example.initial_created_at) + 36 * 60 * 60 * 1000;
    const expectedDeadline = canonicalInstant(new Date(deadlineMs).toISOString());
    if (expectedDeadline !== example.expected_deadline) {
      return {
        valid: false,
        reason: "correction deadline must equal initial server save plus 36 hours"
      };
    }

    const attemptedAtMs = Date.parse(example.attempted_at);
    const insideOriginalWindow = attemptedAtMs < deadlineMs;

    if (example.action === "correct") {
      if (example.actor_role === "employee" && example.own_record !== true) {
        return {
          valid: false,
          reason: "employee correction requires own eligible payout"
        };
      }
      if (!insideOriginalWindow && example.primary_owner !== true) {
        const role = example.actor_role;
        return {
          valid: false,
          reason: role === "employee" || role === "manager"
            ? "correction window is closed"
            : "after-window correction is restricted to primary owner"
        };
      }
      return { valid: true };
    }

    if (example.action === "cancel") {
      if (example.actor_role === "employee" && example.has_cancel_permission !== true) {
        return {
          valid: false,
          reason: "explicit cancellation permission is required"
        };
      }
      if (example.primary_owner === true) {
        const reason = example.cancellation_reason;
        if (typeof reason !== "string" || !/\S/u.test(reason)) {
          return {
            valid: false,
            reason: "primary-owner cancellation requires a nonblank reason"
          };
        }
      }
      return { valid: true };
    }
  }

  if (example.rule === "payout_deadline_anchor") {
    const expectedDeadline = canonicalInstant(new Date(
      Date.parse(example.initial_created_at) + 36 * 60 * 60 * 1000
    ).toISOString());
    return expectedDeadline === example.represented_deadline
      ? { valid: true }
      : {
          valid: false,
          reason: "correction deadline must remain anchored to initial server save"
        };
  }

  if (example.rule === "payout_precondition") {
    const valid =
      example.expected_version === example.current_version ||
      example.expected_revision_id === example.current_revision_id;
    return valid
      ? { valid: true }
      : {
          valid: false,
          reason: "expected current version or revision must match current head"
        };
  }

  if (example.rule === "payout_command_sequence") {
    const idempotency = new Map();
    let currentVersion = 1;
    let terminal = false;
    const outcomes = [];

    for (const command of example.commands ?? []) {
      const prior = idempotency.get(command.idempotency_key);
      if (prior) {
        if (prior.payload !== command.payload) {
          outcomes.push({
            status: 409,
            code: "IDEMPOTENCY_CONFLICT",
            committed: false,
            replay: false
          });
          continue;
        }
        if (command.authority !== true) {
          outcomes.push({
            status: 403,
            code: "FORBIDDEN",
            committed: false,
            replay: false
          });
          continue;
        }
        outcomes.push({
          status: 200,
          code: null,
          committed: false,
          replay: true
        });
        continue;
      }

      idempotency.set(command.idempotency_key, { payload: command.payload });
      if (command.authority !== true) {
        outcomes.push({
          status: 403,
          code: "FORBIDDEN",
          committed: false,
          replay: false
        });
        continue;
      }
      if (terminal || command.expected_version !== currentVersion) {
        outcomes.push({
          status: 409,
          code: "STATE_CONFLICT",
          committed: false,
          replay: false
        });
        continue;
      }
      currentVersion += 1;
      terminal = command.payload.startsWith("cancel-");
      outcomes.push({ status: 200, code: null, committed: true, replay: false });
    }

    const outcomesMatch =
      JSON.stringify(outcomes) === JSON.stringify(example.expected_outcomes);
    return outcomesMatch && currentVersion === example.expected_revision_count
      ? { valid: true }
      : {
          valid: false,
          reason: "payout command outcomes must preserve idempotency, authority revalidation and single-head concurrency"
        };
  }

  if (example.rule === "payout_active_totals") {
    const activeTotal = (example.records ?? [])
      .filter((record) => record.status === "active")
      .reduce((sum, record) => sum + BigInt(record.minor_units), 0n)
      .toString();
    return activeTotal === example.expected_active_total_minor_units
      ? { valid: true }
      : {
          valid: false,
          reason: "cancelled payouts must be excluded from active totals"
        };
  }

  if (example.rule === "payout_revision_history") {
    const revisionNumbers = (example.revisions ?? []).map((revision) => revision.revision_number);
    const ordered =
      JSON.stringify(revisionNumbers) === JSON.stringify(example.expected_order);
    const evidenceRetained = (example.revisions ?? []).every((revision, index, revisions) => {
      if (index === 0) return true;
      return revisions[index - 1].evidence_ids.every((id) => revision.evidence_ids.includes(id));
    });
    return ordered && evidenceRetained === example.evidence_retained
      ? { valid: true }
      : {
          valid: false,
          reason: "payout revisions must preserve immutable ordering and evidence associations"
        };
  }

  if (example.rule === "payout_revision_history_access") {
    if (example.projection !== "restricted") return { valid: true };
    const response = example.public_response ?? {};
    const exactKeys = ["code", "message", "request_id"];
    const valid =
      response.code === "NOT_FOUND" &&
      response.message === "The requested resource was not found." &&
      typeof response.request_id === "string" &&
      response.request_id.length > 0 &&
      Object.keys(response).sort().join("\u0000") === exactKeys.sort().join("\u0000");
    return valid
      ? { valid: true }
      : {
          valid: false,
          reason: "restricted Payroll revision history must use the exact nondisclosing public envelope"
        };
  }

  if (example.rule === "payout_restricted_revision_payload") {
    const payloads = example.restricted_payloads ?? [];
    const valid =
      payloads.length > 0 &&
      payloads.every((payload) => {
        assertExactSet(
          sortedKeys(payload),
          restrictedPayrollFields,
          `Semantic example ${JSON.stringify(example.name)} restricted Payroll payload`
        );
        return payload.purpose === "Payroll" && payload.projection === "restricted";
      }) &&
      payloads.every((payload) => JSON.stringify(payload) === JSON.stringify(payloads[0]));
    return valid
      ? { valid: true }
      : {
          valid: false,
          reason: "hidden Payroll revision variations must not change the restricted payload"
        };
  }

  if (example.rule === "payout_privacy_response") {
    const response = example.public_response ?? {};
    const exactKeys = ["code", "message", "request_id"];
    const valid =
      response.code === "NOT_FOUND" &&
      response.message === "The requested resource was not found." &&
      typeof response.request_id === "string" &&
      response.request_id.length > 0 &&
      Object.keys(response).sort().join("\u0000") === exactKeys.sort().join("\u0000");
    return valid
      ? { valid: true }
      : {
          valid: false,
          reason: "payout public error must use the exact nondisclosing envelope"
        };
  }

  if (example.rule === "payout_money_range") {
    const value = BigInt(example.minor_units);
    return value <= 9223372036854775807n && value >= -9223372036854775808n
      ? { valid: true }
      : {
          valid: false,
          reason: "money minor_units must fit signed PostgreSQL bigint"
        };
  }

  if (example.rule === "advance_payment_event_representation") {
    const paymentIds = example.advance?.payment_event_ids ?? [];
    const singular = example.advance?.payment_event_id ?? null;
    const expectedSingular = paymentIds.length === 1 ? paymentIds[0] : null;
    const unique = new Set(paymentIds);
    const valid =
      unique.size === paymentIds.length &&
      singular === expectedSingular;
    return valid
      ? { valid: true }
      : {
          valid: false,
          reason: "advance payment_event_id is null for unpaid or multi-payout states and equals the only ID for single-payout states"
        };
  }

  throw new Error(`Unknown semantic example rule ${JSON.stringify(example.rule)}`);
}

let semanticValidCount = 0;
let semanticInvalidCount = 0;
for (const example of examples.semantic_cases ?? []) {
  const actual = validateSemanticCase(example);
  if (actual.valid !== example.valid) {
    throw new Error(
      `Semantic example ${JSON.stringify(example.name)} expected valid=${example.valid}, got ${actual.valid}`
    );
  }
  if (!actual.valid && actual.reason !== example.rejection_reason) {
    throw new Error(
      `Semantic example ${JSON.stringify(example.name)} expected reason ${JSON.stringify(example.rejection_reason)}, got ${JSON.stringify(actual.reason)}`
    );
  }
  if (actual.valid) semanticValidCount += 1;
  else semanticInvalidCount += 1;
}

for (const event of events.events) {
  const [schemaFile, fragment] = event.schema.split("#");
  const [payloadFile, payloadFragment] = event.payload_schema.split("#");
  if (schemaFile !== "schemas.json" || payloadFile !== "schemas.json") {
    throw new Error(`Unsupported external schema reference for ${event.type}`);
  }
  ajv.compile({ $ref: `${schemaUri}#${fragment}` });
  ajv.compile({ $ref: `${schemaUri}#${payloadFragment}` });
}

console.log(
  `Validated OpenAPI 3.1 document, JSON Schema 2020-12 definitions, ${events.events.length} event bindings, ${examples.cases.length} schema examples (${validCount} valid, ${invalidCount} expected invalid), and ${(examples.semantic_cases ?? []).length} semantic examples (${semanticValidCount} valid, ${semanticInvalidCount} expected invalid with exact reasons).`
);

// Audit ARCH-01 (plan R21): the contract lists every route and method the web app serves, and nothing it does not.
// A new route without an openapi.json entry, a removed route still listed, or a designed-only operation that is now
// served (x-bm-implemented: false) fails this check.
{
  const { routeInventory } = await import(pathToFileURL(resolve(repoRoot, "scripts/api-route-inventory.mjs")).href);
  const routes = await routeInventory();
  const outside = openapiDocument["x-bm-outside-contract"] ?? {};
  const served = new Set();
  const problems = [];
  for (const route of routes) {
    // Post-#227 audit F15: a route file whose handlers cannot be read (an unfamiliar export form) fails clearly.
    if (route.methods.length === 0) { problems.push(`${route.file}: no HTTP method export recognised; export GET/POST/... directly`); continue; }
    if (route.unclassified.length > 0) problems.push(`${route.file}: exports ${route.unclassified.join(", ")}, which is neither an HTTP method nor a Next.js route setting`);
    if (route.path.startsWith("/..")) {
      const name = `/api${route.path.slice(3)}`;
      if (!(name in outside)) problems.push(`${route.file}: outside /api/v1 and not listed in x-bm-outside-contract`);
      continue;
    }
    for (const method of route.methods) {
      served.add(`${method} ${route.path}`);
      const operation = openapiDocument.paths?.[route.path]?.[method.toLowerCase()];
      if (operation === undefined) problems.push(`${method} ${route.path} (${route.file}) is served but missing from openapi.json`);
      else if (operation["x-bm-implemented"] === false) problems.push(`${method} ${route.path} is served but marked x-bm-implemented: false`);
    }
  }
  for (const [path, item] of Object.entries(openapiDocument.paths ?? {})) {
    for (const method of ["get", "head", "post", "put", "patch", "delete", "options"]) {
      const operation = item[method];
      if (operation === undefined || operation["x-bm-implemented"] === false) continue;
      if (!served.has(`${method.toUpperCase()} ${path}`)) problems.push(`${method.toUpperCase()} ${path} is in openapi.json but no route serves it`);
    }
  }
  for (const name of Object.keys(outside)) if (!routes.some((route) => `/api${route.path.slice(3)}` === name)) problems.push(`x-bm-outside-contract lists ${name}, which no route serves`);
  if (problems.length > 0) throw new Error(`API contract drift (${problems.length}):\n${problems.join("\n")}`);
  console.log(`Route coverage: ${served.size} served operations all listed in openapi.json; ${Object.keys(outside).length} routes outside /api/v1 classified.`);
}

// Post-#227 audit F15 / plan W12: entries at x-bm-contract-level "code" are written from the route code. A changed
// reply type, status, field, query parameter or header in a handler fails here until the contract is regenerated
// (node scripts/api-contract-from-code.mjs --write) in the same change.
{
  const { regenerate, serialize } = await import(pathToFileURL(resolve(repoRoot, "scripts/api-contract-from-code.mjs")).href);
  const current = await readFile(resolve(canonical, "openapi.json"), "utf8");
  const expected = serialize(regenerate(JSON.parse(current)));
  if (expected !== current) {
    const a = current.split("\n"), b = expected.split("\n");
    const line = a.findIndex((text, i) => text !== b[i]);
    throw new Error(`openapi.json does not match the route code (first difference at line ${line + 1}: ${JSON.stringify(a[line])} vs ${JSON.stringify(b[line])}). Run: node scripts/api-contract-from-code.mjs --write`);
  }
  const levels = Object.values(openapiDocument.paths).flatMap((item) => Object.values(item)).filter((operation) => operation?.["x-bm-contract-level"] === "inventory");
  if (levels.length > 0) throw new Error(`${levels.length} operations are still inventory-only`);
  console.log("Code-level contract entries match the route code.");
}
