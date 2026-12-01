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
  // Post-#252 audit CP13: every observed exchange ends in exactly one class (validated, exempt with a reason,
  // incomplete, failed), so observed = validated + exempt + incomplete + failed; request and reply checks are counted apart.
  const problems = new Map(), seen = new Set(), checked = { observed: lines.length, exchanges: 0, replies: 0, requests: 0, validated: 0, incomplete: 0, failed: 0, exempt: {} };
  let outcome = "";
  const exempt = (reason) => { checked.exempt[reason] = (checked.exempt[reason] ?? 0) + 1; outcome = "exempt"; };
  const incomplete = (key, text) => { outcome = outcome === "failed" ? "failed" : "incomplete"; note(key, `incomplete: ${text}`, false); };
  const note = (key, text, fails = true) => { if (fails) outcome = "failed"; if (!problems.has(key)) problems.set(key, new Set()); if (problems.get(key).size < 5) problems.get(key).add(text); };
  for (const entry of lines) {
    outcome = "";
    classify(entry);
    if (outcome === "failed") checked.failed += 1; else if (outcome === "incomplete") checked.incomplete += 1; else if (outcome === "") checked.validated += 1;
  }
  function classify(entry) {
    const url = new URL(entry.url, "http://recorded.invalid");
    const route = routes.find((r) => r.pattern.test(url.pathname.slice("/api/v1".length)));
    const method = entry.method.toLowerCase();
    if (route === undefined) { note(`${entry.method} ${url.pathname}`, "no operation in openapi.json matches this path"); return; }
    const operation = document.paths[route.path][method];
    const key = `${entry.method} ${route.path}`;
    if (operation === undefined) {
      if (entry.status === 405 && !/json/iu.test(entry.contentType)) { exempt("framework 405"); return; }
      if (method === "head" || method === "options") { exempt(`framework ${entry.method.toUpperCase()}`); return; }
      note(key, "no operation for this method");
      return;
    }
    checked.exchanges += 1; seen.add(key);
    const requestSchema = operation.requestBody?.content?.["application/json"]?.schema;
    // x-bm-same-answer-for-any-body lists operations that answer a malformed body as they answer an unknown one
    // (enrollment status), so a 200 there says nothing about whether the body was valid.
    const accepted = entry.status >= 200 && entry.status < 300 && !(key in (document["x-bm-same-answer-for-any-body"] ?? {}));
    if (requestSchema !== undefined && accepted) {
      // Post-#252 audit CP13: a required body that was missing, malformed, not JSON or too large to keep is never
      // passed as checked. Recordings from before the request state was written need the body itself.
      const state = entry.requestBody?.state ?? (entry.request !== undefined ? "parsed" : "unrecorded");
      const required = operation.requestBody?.required === true;
      if (state === "parsed") {
        checked.requests += 1;
        const validate = validator(requestSchema);
        if (!validate(entry.request)) note(key, `accepted request: ${ajv.errorsText(validate.errors?.slice(0, 3), { separator: "; " })}`);
      } else if (state === "truncated") incomplete(key, "accepted request body was too large to record");
      else if (state === "unrecorded") { if (required) incomplete(key, "accepted request body was not recorded"); }
      else if (state === "absent") { if (required) note(key, "accepted with no request body where one is required"); }
      else note(key, `accepted a ${state === "malformed" ? "malformed JSON" : "non-JSON"} request body`);
    }
    // Post-#240 audit CP13: every exchange is validated, exempt for a named reason, or incomplete (which fails).
    const listed = operation.responses[String(entry.status)];
    // Next.js itself answers a method the route does not export (405) and an uncaught throw (500), without a JSON
    // body. Those are not replies of the route code; a JSON 405/500 is the route's own and must be listed.
    if ((entry.status === 405 || entry.status === 500) && listed === undefined && !/json/iu.test(entry.contentType)) {
      exempt(`framework ${entry.status}`); return;
    }
    const response = listed ?? operation.responses.default;
    if (response === undefined) { note(key, `status ${entry.status} is not listed (listed: ${Object.keys(operation.responses).join(", ")})`); return; }
    const mediaType = entry.contentType.split(";")[0].trim().toLowerCase();
    const contents = response.content ?? {};
    const bodyless = method === "head" || entry.status === 204 || entry.status === 304;
    if (bodyless || Object.keys(contents).length === 0) {
      if (!bodyless && entry.reply !== undefined) { note(key, `status ${entry.status} has a JSON body the contract does not describe`); return; }
      return;
    }
    if (mediaType === "") { note(key, `status ${entry.status} reply has no content type (listed: ${Object.keys(contents).join(", ")})`); return; }
    const range = (type) => type.split(";")[0].trim().toLowerCase();
    const media = Object.entries(contents).find(([type]) => range(type) === mediaType)?.[1]
      ?? Object.entries(contents).find(([type]) => range(type).endsWith("/*") && (range(type) === "*/*" || mediaType.startsWith(range(type).slice(0, -1))))?.[1];
    if (media === undefined) { note(key, `status ${entry.status}: content type ${mediaType} is not listed (listed: ${Object.keys(contents).join(", ")})`); return; }
    if (/json/iu.test(mediaType) && media.schema !== undefined) {
      if (entry.truncated) { incomplete(key, `status ${entry.status} reply was too large to record`); return; }
      if (entry.reply === undefined) { note(key, `status ${entry.status} reply is empty where a JSON body is described`); return; }
      if (entry.reply !== null && typeof entry.reply === "object" && entry.reply["x-bm-unparsed"] === true) { note(key, `status ${entry.status} reply is not valid JSON`); return; }
      checked.replies += 1;
      const validate = validator(media.schema);
      if (!validate(entry.reply)) { note(key, `status ${entry.status} reply: ${ajv.errorsText(validate.errors?.slice(0, 3), { separator: "; " })}`); return; }
    }
  }
  return { problems, checked, operationsSeen: seen.size };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { problems, checked, operationsSeen } = await checkRecording(process.argv[2]);
  for (const [key, texts] of [...problems].sort(([a], [b]) => a.localeCompare(b))) for (const text of texts) console.log(`${key}: ${text}`);
  const exemptTotal = Object.values(checked.exempt).reduce((sum, n) => sum + n, 0);
  console.log(`Recorded API exchanges: ${checked.observed} observed = ${checked.validated} validated + ${exemptTotal} exempt ${JSON.stringify(checked.exempt)} + ${checked.incomplete} incomplete + ${checked.failed} failed; ${checked.exchanges} matched an operation across ${operationsSeen} operations; ${checked.replies} JSON reply bodies and ${checked.requests} accepted request bodies checked; ${problems.size} operations disagree.`);
  if (problems.size > 0 || checked.incomplete > 0 || checked.observed !== checked.validated + exemptTotal + checked.incomplete + checked.failed) process.exitCode = 1;
}
