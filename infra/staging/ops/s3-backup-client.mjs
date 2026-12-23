import { createHash, createHmac } from "node:crypto";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const encode = text => encodeURIComponent(text).replace(/[!'()*]/gu, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const hmac = (key, text) => createHmac("sha256", key).update(text).digest();
const empty = digest("");

/** AWS's documented SigV4 single-payload algorithm. Only backup GET/HEAD/PUT
 * operations are supported. Credentials never enter URLs or diagnostics.
 */
export function signS3BackupRequest({ method, url, region, accessKeyId, secretAccessKey, payloadSha256 = empty, headers = {}, now = Date.now() }) {
  if (!["GET", "HEAD", "PUT"].includes(method) || !/^[a-z0-9-]{2,32}$/u.test(region) || !/^[A-Za-z0-9_-]{8,128}$/u.test(accessKeyId) ||
      typeof secretAccessKey !== "string" || secretAccessKey.length < 16 || secretAccessKey.length > 512 || /[\r\n]/u.test(secretAccessKey) ||
      !/^[a-f0-9]{64}$/u.test(payloadSha256) || !Number.isFinite(now)) throw new Error("INVALID_S3_SIGNING_INPUT");
  const target = new URL(url);
  if (target.protocol !== "https:" || target.username || target.password || target.hash) throw new Error("HTTPS_S3_ENDPOINT_REQUIRED");
  const path = target.pathname.split("/").map(segment => encode(decodeURIComponent(segment))).join("/");
  const query = [...target.searchParams].map(([key, value]) => [encode(key), encode(value)]).sort(([ak, av], [bk, bv]) => ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0).map(([key, value]) => key + "=" + value).join("&");
  const stamp = new Date(now).toISOString().replace(/[:-]|\.\d{3}/gu, ""), day = stamp.slice(0, 8);
  const normalized = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[A-Za-z0-9-]+$/u.test(name) || typeof value !== "string" || /[\r\n]/u.test(value)) throw new Error("INVALID_S3_HEADER");
    normalized[name.toLowerCase()] = value.trim().replace(/\s+/gu, " ");
  }
  Object.assign(normalized, { host: target.host, "x-amz-date": stamp, "x-amz-content-sha256": payloadSha256 });
  const names = Object.keys(normalized).sort(), signed = names.join(";");
  const canonical = [method, path, query, names.map(name => name + ":" + normalized[name] + "\n").join(""), signed, payloadSha256].join("\n");
  const scope = day + "/" + region + "/s3/aws4_request";
  const key = hmac(hmac(hmac(hmac("AWS4" + secretAccessKey, day), region), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(["AWS4-HMAC-SHA256", stamp, scope, digest(canonical)].join("\n")).digest("hex");
  normalized.authorization = "AWS4-HMAC-SHA256 Credential=" + accessKeyId + "/" + scope + ",SignedHeaders=" + signed + ",Signature=" + signature;
  target.pathname = path; target.search = query;
  return { url: target.toString(), headers: normalized };
}

export async function readS3Body(response, maximum) {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximum)) throw new Error("S3_RESPONSE_SIZE_LIMIT");
  const chunks = []; let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.length; if (bytes > maximum) throw new Error("S3_RESPONSE_SIZE_LIMIT"); chunks.push(Buffer.from(chunk));
  }
  if (declared !== null && bytes !== Number(declared)) throw new Error("S3_RESPONSE_TRUNCATED");
  return Buffer.concat(chunks);
}

const version = response => {
  const id = response.headers.get("x-amz-version-id");
  if (!id || id === "null" || id.length > 1024 || /[\u0000-\u0020\u007f]/u.test(id)) throw new Error("S3_OBJECT_VERSION_REQUIRED");
  return id;
};
const xmlText = text => {
  if (/<!DOCTYPE|<!ENTITY/iu.test(text)) throw new Error("UNSAFE_S3_METADATA");
  return text.replace(/&(amp|lt|gt|quot|apos);/gu, (_, entity) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[entity]);
};

/** A deliberately narrow client with no bucket creation, policy mutation,
 * version deletion, overwrite pointer or DELETE method. Versioning must already
 * be enabled by the owner; provider permission verification remains a live gate.
 */
export function createVersionedS3BackupClient({ endpoint, region, bucket, prefix, accessKeyId, secretAccessKey, fetcher = fetch, now = Date.now, signal, requestTimeoutMs = 30_000 }) {
  const base = new URL(endpoint);
  if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(bucket) || /\.\.|^\d+\.\d+\.\d+\.\d+$/u.test(bucket) ||
      !/^[A-Za-z0-9][A-Za-z0-9/_-]{0,127}$/u.test(prefix) || prefix.endsWith("/") || prefix.includes("//")) throw new Error("INVALID_S3_BACKUP_TARGET");
  const keyAllowed = key => typeof key === "string" && key.startsWith(prefix + "/") && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(key) && !key.includes("..") && key.length <= 1024;
  async function request(method, key, query = {}, body, sha256 = empty, extra = {}) {
    if (key !== null && !keyAllowed(key)) throw new Error("S3_BACKUP_KEY_OUTSIDE_SCOPE");
    const target = new URL(base); target.pathname = "/" + bucket + (key === null ? "" : "/" + key);
    for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);
    const signed = signS3BackupRequest({ method, url: target, region, accessKeyId, secretAccessKey, payloadSha256: sha256, headers: extra, now: now() });
    const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]) : AbortSignal.timeout(requestTimeoutMs);
    let response;
    try { response = await fetcher(signed.url, { method, headers: signed.headers, body, ...(body && !Buffer.isBuffer(body) ? { duplex: "half" } : {}), redirect: "error", signal: combined }); }
    catch { throw new Error("S3_BACKUP_REQUEST_FAILED"); }
    if (!response.ok) { await response.body?.cancel(); throw new Error("S3_BACKUP_REQUEST_REFUSED"); }
    return response;
  }
  return Object.freeze({
    prefix,
    async requireVersioning() {
      const response = await request("GET", null, { versioning: "" }), text = (await readS3Body(response, 65_536)).toString("utf8");
      if (/<!|<!--/u.test(text) || !/<VersioningConfiguration(?:\s[^>]*)?>/u.test(text) || !/<Status>\s*Enabled\s*<\/Status>/u.test(text)) throw new Error("S3_BUCKET_VERSIONING_REQUIRED");
    },
    async putObject(key, { body, bytes, sha256 }) {
      if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 268_435_456 || !/^[a-f0-9]{64}$/u.test(sha256)) throw new Error("INVALID_S3_BACKUP_ARTIFACT");
      const response = await request("PUT", key, {}, body, sha256, { "content-length": String(bytes), "content-type": "application/octet-stream", "x-amz-acl": "private",
        // Locked (Object Lock) buckets ask for an MD5 as well as the signed SHA-256.
        ...(Buffer.isBuffer(body) ? { "content-md5": createHash("md5").update(body).digest("base64") } : {}) });
      const versionId = version(response); await response.body?.cancel(); return { key, versionId, bytes, sha256 };
    },
    async getObject(key, versionId) {
      if (typeof versionId !== "string" || versionId.length < 1 || versionId.length > 1024 || /[\u0000-\u0020\u007f]/u.test(versionId) || versionId === "null") throw new Error("S3_OBJECT_VERSION_REQUIRED");
      const response = await request("GET", key, { versionId });
      if (version(response) !== versionId) { await response.body?.cancel(); throw new Error("S3_VERSION_SUBSTITUTED"); }
      return response;
    },
    async currentVersion(key) {
      const response = await request("HEAD", key);
      const versionId = version(response); await response.body?.cancel(); return versionId;
    },
    /** Every key below one folder of this backup, in name order. */
    async listKeys(folder, { maximum = 100_000 } = {}) {
      const scope = prefix + "/" + folder;
      if (!keyAllowed(scope) || !scope.endsWith("/")) throw new Error("S3_BACKUP_KEY_OUTSIDE_SCOPE");
      const keys = []; let token;
      do {
        const response = await request("GET", null, { "list-type": "2", prefix: scope, "max-keys": "1000", ...(token ? { "continuation-token": token } : {}) });
        const text = (await readS3Body(response, 4_194_304)).toString("utf8"); xmlText(text);
        const page = [...text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gu)].map(match => xmlText(match[1].match(/<Key>([^<]*)<\/Key>/u)?.[1] ?? ""));
        if (page.some(key => !keyAllowed(key) || !key.startsWith(scope))) throw new Error("INVALID_S3_LIST_RESPONSE");
        keys.push(...page); if (keys.length > maximum) throw new Error("S3_LIST_LIMIT");
        const next = text.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/u)?.[1];
        if (/<IsTruncated>\s*true\s*<\/IsTruncated>/u.test(text) && !next) throw new Error("S3_LIST_CONTINUATION_MISSING");
        token = next ? xmlText(next) : undefined;
      } while (token);
      return keys;
    },
    /** All stored versions of one object, newest first. A recovery uses them when the newest version is not the right one. */
    async listVersions(key) {
      if (!keyAllowed(key)) throw new Error("S3_BACKUP_KEY_OUTSIDE_SCOPE");
      const response = await request("GET", null, { versions: "", prefix: key, "max-keys": "1000" });
      const text = (await readS3Body(response, 4_194_304)).toString("utf8"); xmlText(text);
      return [...text.matchAll(/<Version>([\s\S]*?)<\/Version>/gu)]
        .filter(match => xmlText(match[1].match(/<Key>([^<]*)<\/Key>/u)?.[1] ?? "") === key)
        .map(match => xmlText(match[1].match(/<VersionId>([^<]*)<\/VersionId>/u)?.[1] ?? "")).filter(id => id !== "" && id !== "null");
    },
    async listCompletePage({ continuationToken, maximum = 100 } = {}) {
      if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 1000 || continuationToken !== undefined && (typeof continuationToken !== "string" || continuationToken.length > 4096)) throw new Error("INVALID_S3_LIST_PAGE");
      const response = await request("GET", null, { "list-type": "2", prefix: prefix + "/complete/", "max-keys": String(maximum), ...(continuationToken ? { "continuation-token": continuationToken } : {}) });
      const text = (await readS3Body(response, 2_097_152)).toString("utf8"); xmlText(text);
      const keys = [...text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gu)].map(match => xmlText(match[1].match(/<Key>([^<]*)<\/Key>/u)?.[1] ?? ""));
      if (keys.length > maximum || keys.some(key => !keyAllowed(key) || !key.startsWith(prefix + "/complete/"))) throw new Error("INVALID_S3_LIST_RESPONSE");
      const next = text.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/u)?.[1];
      if (/<IsTruncated>\s*true\s*<\/IsTruncated>/u.test(text) && !next) throw new Error("S3_LIST_CONTINUATION_MISSING");
      return { keys, nextContinuationToken: next ? xmlText(next) : null };
    }
  });
}
