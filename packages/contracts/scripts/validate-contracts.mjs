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
  `Validated OpenAPI 3.1 document, JSON Schema 2020-12 definitions, ${events.events.length} event bindings, and ${examples.cases.length} examples (${validCount} valid, ${invalidCount} expected invalid).`
);
