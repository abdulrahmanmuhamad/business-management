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

await SwaggerParser.validate(resolve(generated, "openapi.json"));

const schemasPath = resolve(generated, "schemas.json");
const schemaDocument = JSON.parse(await readFile(schemasPath, "utf8"));
const examples = JSON.parse(await readFile(resolve(generated, "examples.json"), "utf8"));
const events = JSON.parse(await readFile(resolve(generated, "events.json"), "utf8"));
const schemaUri = pathToFileURL(schemasPath).href;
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
}

function validateSemanticCase(example) {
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
