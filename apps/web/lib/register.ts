import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomInt } from "node:crypto";
import { readRegisterDocument, type RegisterFormat } from "@bm/integrations";
import type { RegisterReceiveDoc } from "@bm/database";

/**
 * Live register connection, server side (owner, 6 Dec 2026; migration 243): passwords kept encrypted, pairing codes
 * and device keys kept only as hashes, and the files the store computer sends read into clean sales.
 */

// --- Encryption of the register passwords --------------------------------------------------------------------------

export function registerSecret(): string {
  const s = process.env.REGISTER_KEY_SECRET ?? process.env.BETTER_AUTH_SECRET;
  if (s === undefined || s.length < 16) throw new Error("The register encryption secret is missing.");
  return s;
}
function key(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "bm-register", "bm-register-v1", 32));
}
/** "v1.<base64url(iv | tag | ciphertext)>" */
export function sealRegisterSecrets(secret: string, values: Readonly<Record<string, string>>): string {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(values), "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}
export function openRegisterSecrets(secret: string, sealed: string): Record<string, string> {
  if (!sealed.startsWith("v1.")) throw new Error("Unknown register key format.");
  const raw = Buffer.from(sealed.slice(3), "base64url");
  if (raw.length < 29) throw new Error("Damaged register key.");
  const decipher = createDecipheriv("aes-256-gcm", key(secret), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  const value = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Damaged register key.");
  return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string"));
}

// --- Pairing codes and device keys ---------------------------------------------------------------------------------

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** "ABCD-2345": 8 characters without look-alikes (40 bits), valid 30 minutes, used once. */
export function newPairingCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
export function normalizePairingCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const s = value.toUpperCase().replace(/[\s-]/gu, "");
  return s.length === 8 && [...s].every((c) => CODE_ALPHABET.includes(c)) ? `${s.slice(0, 4)}-${s.slice(4)}` : null;
}
export const sha256Hex = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
export const newDeviceToken = (): string => `bmc_${randomBytes(32).toString("base64url")}`;
/** The device key from "Authorization: Bearer bmc_…", or null. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  const m = header === null ? null : /^Bearer (bmc_[A-Za-z0-9_-]{43})$/u.exec(header);
  return m === null ? null : m[1] as string;
}

// --- Reading files -------------------------------------------------------------------------------------------------

export interface IncomingDocument { readonly key: string; readonly content: string }
export const MAX_DOCUMENTS = 50, MAX_DOCUMENT_BYTES = 1_000_000, MAX_BATCH_BYTES = 4_000_000;

/** Check the store computer's batch: [{key, content}] with sane names and sizes. */
export function parseDocumentBatch(body: unknown): IncomingDocument[] | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const docs = (body as Record<string, unknown>).documents;
  if (Object.keys(body).length !== 1 || !Array.isArray(docs) || docs.length === 0 || docs.length > MAX_DOCUMENTS) return null;
  const out: IncomingDocument[] = [], keys = new Set<string>();
  for (const d of docs) {
    if (d === null || typeof d !== "object" || Array.isArray(d)) return null;
    const { key, content } = d as Record<string, unknown>;
    if (Object.keys(d).sort().join(",") !== "content,key") return null;
    if (typeof key !== "string" || key.length < 1 || key.length > 300 || /[\u0000-\u001f\u007f]/u.test(key) || keys.has(key)) return null;
    if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_DOCUMENT_BYTES) return null;
    keys.add(key); out.push({ key, content });
  }
  return out;
}

/** Read each file into sales. Nothing of the file itself is kept: only its name, its hash and the sales. */
export function readDocuments(format: RegisterFormat, docs: readonly IncomingDocument[], options?: { readonly strict?: boolean }): RegisterReceiveDoc[] {
  return docs.map((d) => {
    const read = readRegisterDocument(format, d.content, d.key, options);
    return { key: d.key, hash: sha256Hex(d.content), problem: read.problem, transactions: read.transactions,
      ...(options?.strict === true ? { validation_profile: "strict-v1" as const } : {}) };
  });
}

// --- A small fixed-window limit for the store computer's calls ------------------------------------------------------

const windows = new Map<string, { count: number; resetAt: number }>();
export function connectorRateLimit(keyParts: readonly string[], limit: number, windowMs = 60_000, now = Date.now()): boolean {
  if (windows.size > 10_000) for (const [k, v] of windows) if (v.resetAt <= now) windows.delete(k);
  const k = keyParts.join("|");
  const entry = windows.get(k);
  if (entry === undefined || entry.resetAt <= now) { windows.set(k, { count: 1, resetAt: now + windowMs }); return true; }
  entry.count += 1;
  return entry.count <= limit;
}
/** The caller's address as the proxy reports it (only used to slow down code guessing). */
export function networkKey(request: Request): string {
  return (request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown").slice(0, 64);
}

/** How to install the connector on the store computer. */
export function installCommands(origin: string, code: string) {
  return {
    linux: `curl -fsSL ${origin}/connector/install.sh | sudo bash -s -- ${origin} ${code}`,
    windows: `node bm-connector.mjs pair ${origin} ${code}`,
    download: `${origin}/connector/bm-connector.mjs`
  };
}
