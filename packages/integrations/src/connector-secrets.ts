import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Passwords of store connections (register, tank gauge), sealed with AES-256-GCM under a key derived from the server
 * secret (migration 243). Shared by the web app (which seals and opens them) and the worker (which opens tank gauge
 * passwords for the secure tunnel).
 */
export function connectorSecret(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const s = env.REGISTER_KEY_SECRET ?? env.BETTER_AUTH_SECRET;
  if (s === undefined || s.length < 16) throw new Error("The connection encryption secret is missing.");
  return s;
}
function key(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "bm-register", "bm-register-v1", 32));
}
/** "v1.<base64url(iv | tag | ciphertext)>" */
export function sealConnectorSecrets(secret: string, values: Readonly<Record<string, string>>): string {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(values), "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}
export function openConnectorSecrets(secret: string, sealed: string): Record<string, string> {
  if (!sealed.startsWith("v1.")) throw new Error("Unknown register key format.");
  const raw = Buffer.from(sealed.slice(3), "base64url");
  if (raw.length < 29) throw new Error("Damaged register key.");
  const decipher = createDecipheriv("aes-256-gcm", key(secret), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  const value = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Damaged register key.");
  return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string"));
}
