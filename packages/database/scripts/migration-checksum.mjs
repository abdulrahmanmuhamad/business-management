import { createHash } from "node:crypto";

// Work on bytes: remove only CR immediately followed by LF. Do not decode,
// trim, remove a BOM, change lone CR, or otherwise rewrite migration content.
export function canonicalMigrationBytes(source) {
  const result = Buffer.allocUnsafe(source.length);
  let length = 0;
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === 13 && source[index + 1] === 10) continue;
    result[length++] = source[index];
  }
  return result.subarray(0, length);
}

export function migrationChecksums(source) {
  const canonical = canonicalMigrationBytes(source);
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  // Pre-R2 migrators hashed raw checkout content. Recognize precisely the CRLF
  // representation of the SAME canonical bytes, without updating recorded rows.
  const crlf = [];
  for (const byte of canonical) {
    if (byte === 10) crlf.push(13);
    crlf.push(byte);
  }
  return { checksum: hash(canonical), legacyCrlfChecksum: hash(Buffer.from(crlf)) };
}
