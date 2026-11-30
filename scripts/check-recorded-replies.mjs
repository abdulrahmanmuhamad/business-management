// Plan W12 step 6: check the /api/v1 exchanges recorded during the browser suite (scripts/contract-recorder.mjs)
// against openapi.json. Each reply's status must be listed for its operation, its content type must be one the
// contract lists for that status, and a JSON reply must match the schema. A JSON request that the app accepted
// (2xx) must match the request schema.
//
// `node scripts/check-recorded-replies.mjs <recording.jsonl>` prints one line per mismatch and exits 1 when there is one.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import SwaggerParser from "../packages/contracts/node_modules/@apidevtools/swagger-parser/lib/index.js";
import Ajv2020 from "../packages/contracts/node_modules/ajv/dist/2020.js";
import addFormats from "../packages/contracts/node_modules/ajv-formats/dist/index.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function checkRecording(file, openapiPath = resolve(repoRoot, "packages/contracts/src/generated/openapi.json")) {
  const document = await SwaggerParser.dereference(openapiPath, { dereference: { circular: "ignore" } });
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: true });
  addFormats(ajv);
  const compiled = new Map();
  const validator = (schema) => { if (!compiled.has(schema)) compiled.set(schema, ajv.compile(schema)); return compiled.get(schema); };
  const routes = Object.keys(document.paths).map((path) => ({
    path, params: (path.match(/\{/gu) ?? []).length,
    pattern: new RegExp(`^${path.replace(/[.*+?^$()|[\]\\]/gu, "\\$&").replace(/\\?\{[^}]+\\?\}/gu, "[^/]+")}$`, "u")
  })).sort((a, b) => a.params - b.params);
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const problems = new Map(), seen = new Set(), checked = { exchanges: 0, replies: 0, requests: 0, validated: 0, incomplete: 0, exempt: {} };
  const exempt = (reason) => { checked.exempt[reason] = (checked.exempt[reason] ?? 0) + 1; };
  const incomplete = (key, text) => { checked.incomplete += 1; note(key, `incomplete: ${text}`); };
  const note = (key, text) => { if (!problems.has(key)) problems.set(key, new Set()); if (problems.get(key).size < 5) problems.get(key).add(text); };
  for (const entry of lines) {
    const url = new URL(entry.url, "http://recorded.invalid");
    const route = routes.find((r) => r.pattern.test(url.pathname.slice("/api/v1".length)));
    const method = entry.method.toLowerCase();
    if (route === undefined) { note(`${entry.method} ${url.pathname}`, "no operation in openapi.json matches this path"); continue; }
    const operation = document.paths[route.path][method];
    const key = `${entry.method} ${route.path}`;
    if (operation === undefined) {
      if (entry.status === 405 && !/json/iu.test(entry.contentType)) { exempt("framework 405"); continue; }
      if (method !== "head" && method !== "options") note(key, "no operation for this method");
      continue;
    }
    checked.exchanges += 1; seen.add(key);
    const requestSchema = operation.requestBody?.content?.["application/json"]?.schema;
    // x-bm-same-answer-for-any-body lists operations that answer a malformed body as they answer an unknown one
    // (enrollment status), so a 200 there says nothing about whether the body was valid.
    if (requestSchema !== undefined && entry.request !== undefined && entry.status >= 200 && entry.status < 300 && !(key in (document["x-bm-same-answer-for-any-body"] ?? {}))) {
      checked.requests += 1;
      const validate = validator(requestSchema);
      if (!validate(entry.request)) note(key, `accepted request: ${ajv.errorsText(validate.errors?.slice(0, 3), { separator: "; " })}`);
    }
    // Post-#240 audit CP13: every exchange is validated, exempt for a named reason, or incomplete (which fails).
    const listed = operation.responses[String(entry.status)];
    // Next.js itself answers a method the route does not export (405) and an uncaught throw (500), without a JSON
    // body. Those are not replies of the route code; a JSON 405/500 is the route's own and must be listed.
    if ((entry.status === 405 || entry.status === 500) && listed === undefined && !/json/iu.test(entry.contentType)) {
      exempt(`framework ${entry.status}`); continue;
    }
    const response = listed ?? operation.responses.default;
    if (response === undefined) { note(key, `status ${entry.status} is not listed (listed: ${Object.keys(operation.responses).join(", ")})`); continue; }
    const mediaType = entry.contentType.split(";")[0].trim().toLowerCase();
    const contents = response.content ?? {};
    const bodyless = method === "head" || entry.status === 204 || entry.status === 304;
    if (bodyless || Object.keys(contents).length === 0) {
      if (!bodyless && entry.reply !== undefined) { note(key, `status ${entry.status} has a JSON body the contract does not describe`); continue; }
      checked.validated += 1; continue;
    }
    if (mediaType === "") { note(key, `status ${entry.status} reply has no content type (listed: ${Object.keys(contents).join(", ")})`); continue; }
    const range = (type) => type.split(";")[0].trim().toLowerCase();
    const media = Object.entries(contents).find(([type]) => range(type) === mediaType)?.[1]
      ?? Object.entries(contents).find(([type]) => range(type).endsWith("/*") && (range(type) === "*/*" || mediaType.startsWith(range(type).slice(0, -1))))?.[1];
    if (media === undefined) { note(key, `status ${entry.status}: content type ${mediaType} is not listed (listed: ${Object.keys(contents).join(", ")})`); continue; }
    if (/json/iu.test(mediaType) && media.schema !== undefined) {
      if (entry.truncated) { incomplete(key, `status ${entry.status} reply was too large to record`); continue; }
      if (entry.reply === undefined) { note(key, `status ${entry.status} reply is empty where a JSON body is described`); continue; }
      if (entry.reply !== null && typeof entry.reply === "object" && entry.reply["x-bm-unparsed"] === true) { note(key, `status ${entry.status} reply is not valid JSON`); continue; }
      checked.replies += 1;
      const validate = validator(media.schema);
      if (!validate(entry.reply)) { note(key, `status ${entry.status} reply: ${ajv.errorsText(validate.errors?.slice(0, 3), { separator: "; " })}`); continue; }
    }
    checked.validated += 1;
  }
  return { problems, checked, operationsSeen: seen.size };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { problems, checked, operationsSeen } = await checkRecording(process.argv[2]);
  for (const [key, texts] of [...problems].sort(([a], [b]) => a.localeCompare(b))) for (const text of texts) console.log(`${key}: ${text}`);
  console.log(`Recorded API exchanges: ${checked.exchanges} across ${operationsSeen} operations; ${checked.validated} validated (${checked.replies} JSON bodies), ${checked.requests} accepted requests checked, exempt ${JSON.stringify(checked.exempt)}, ${checked.incomplete} incomplete; ${problems.size} operations disagree.`);
  if (problems.size > 0) process.exitCode = 1;
}
