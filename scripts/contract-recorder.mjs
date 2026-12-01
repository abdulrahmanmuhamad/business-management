// Plan W12 step 6: during the browser suite every /api/v1 exchange passes through this proxy, which forwards it
// unchanged to the app and writes the method, path, status, content type and JSON bodies to a JSON-lines file.
// scripts/check-recorded-replies.mjs then checks each one against openapi.json.
import { createWriteStream } from "node:fs";
import http from "node:http";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

// Replies up to this size are recorded whole; a larger JSON reply is reported as incomplete by the check (CP13).
const MAX = 16 * 1024 * 1024;

export function startContractRecorder({ listenHost, listenPort, targetHost, targetPort, file }) {
  const out = createWriteStream(file, { flags: "a" });
  const server = http.createServer((request, response) => {
    const recorded = request.url?.startsWith("/api/v1/") === true;
    const requestChunks = []; let requestBytes = 0;
    const upstream = http.request({ host: targetHost, port: targetPort, method: request.method, path: request.url, headers: request.headers }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.statusMessage, reply.rawHeaders);
      const contentType = String(reply.headers["content-type"] ?? "");
      const keep = recorded && /json/iu.test(contentType);
      const replyChunks = []; let replyBytes = 0, truncated = false;
      reply.on("data", (chunk) => {
        response.write(chunk);
        if (keep && !truncated) { replyBytes += chunk.length; if (replyBytes > MAX) truncated = true; else replyChunks.push(chunk); }
      });
      reply.on("end", () => {
        response.end();
        if (!recorded) return;
        const entry = { method: request.method, url: request.url, status: reply.statusCode, contentType };
        // Post-#252 audit CP13: what arrived as the request body is always written down, so the check can tell a body
        // that was checked from one that was missing, malformed, not JSON or too large to keep.
        const requestType = String(request.headers["content-type"] ?? "");
        entry.requestBody = requestEvidence(requestType, requestBytes, Buffer.concat(requestChunks));
        if (entry.requestBody.state === "parsed") entry.request = JSON.parse(Buffer.concat(requestChunks).toString("utf8"));
        if (keep && !truncated) entry.reply = parse(decode(Buffer.concat(replyChunks), String(reply.headers["content-encoding"] ?? "")));
        if (truncated) entry.truncated = true;
        out.write(`${JSON.stringify(entry)}\n`);
      });
      reply.on("error", () => response.destroy());
    });
    upstream.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    request.on("data", (chunk) => { requestBytes += chunk.length; if (recorded && requestBytes <= MAX) requestChunks.push(chunk); });
    request.pipe(upstream);
    response.on("close", () => { if (!response.writableFinished) upstream.destroy(); });
  });
  server.on("upgrade", (request, socket) => socket.destroy());
  return new Promise((resolveStart, rejectStart) => {
    server.once("error", rejectStart);
    server.listen(listenPort, listenHost, () => resolveStart({
      close: () => new Promise((resolveClose) => { server.closeAllConnections?.(); server.close(() => out.end(resolveClose)); })
    }));
  });
}

function decode(buffer, encoding) {
  try {
    if (/gzip/iu.test(encoding)) return gunzipSync(buffer);
    if (/br/iu.test(encoding)) return brotliDecompressSync(buffer);
    if (/deflate/iu.test(encoding)) return inflateSync(buffer);
  } catch { return Buffer.from("\u0000"); }
  return buffer;
}
/** The request body as it arrived: absent, parsed JSON (null included), malformed, not JSON, or too large to keep. */
export function requestEvidence(contentType, bytes, buffer) {
  const base = { contentType, bytes };
  if (bytes === 0) return { ...base, state: "absent" };
  if (bytes > MAX) return { ...base, state: "truncated" };
  if (!/json/iu.test(contentType)) return { ...base, state: "not_json" };
  try { JSON.parse(buffer.toString("utf8")); return { ...base, state: "parsed" }; } catch { return { ...base, state: "malformed" }; }
}
function parse(buffer) {
  if (buffer.length === 0) return undefined;
  try { return JSON.parse(buffer.toString("utf8")); } catch { return { "x-bm-unparsed": true }; }
}
