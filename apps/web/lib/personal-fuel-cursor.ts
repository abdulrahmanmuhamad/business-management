import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { encodeBoundedCursor, parseBoundedCursor, type BoundedCursorScope, type BoundedCursorState } from "./bounded-cursor";

const DOMAIN = "bm:personal-fuel-cursor:v1";
function key(secret: string): Buffer {
  if (Buffer.byteLength(secret, "utf8") < 32) throw new TypeError("Cursor secret is invalid.");
  return createHash("sha256").update(DOMAIN).update("\0").update(secret).digest();
}
// Retain the canonical scope/keyset validation and conceal its internal fences.
export function encodePersonalFuelCursor(secret: string, scope: BoundedCursorScope, state: BoundedCursorState): string {
  const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key(secret), nonce);
  cipher.setAAD(Buffer.from(DOMAIN));
  const encrypted = Buffer.concat([cipher.update(encodeBoundedCursor(secret, scope, state), "utf8"), cipher.final()]);
  const token = `v1.${nonce.toString("base64url")}.${encrypted.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
  if (token.length > 2000) throw new TypeError("Cursor is too long.");
  return token;
}
export function parsePersonalFuelCursor(token: string, secret: string, scope: BoundedCursorScope): BoundedCursorState | null {
  if (token.length > 2000) return null;
  const [version, n, e, t, extra] = token.split(".");
  if (version !== "v1" || !n || !e || !t || extra !== undefined) return null;
  try {
    const nonce = Buffer.from(n, "base64url"), encrypted = Buffer.from(e, "base64url"), tag = Buffer.from(t, "base64url");
    if (nonce.length !== 12 || tag.length !== 16 || n !== nonce.toString("base64url") ||
        e !== encrypted.toString("base64url") || t !== tag.toString("base64url")) return null;
    const decipher = createDecipheriv("aes-256-gcm", key(secret), nonce);
    decipher.setAAD(Buffer.from(DOMAIN)); decipher.setAuthTag(tag);
    return parseBoundedCursor(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8"), secret, scope);
  } catch { return null; }
}
